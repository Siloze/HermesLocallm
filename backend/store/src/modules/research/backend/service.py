"""Research module backend router.

Reuses the shared session router for all standard CRUD/preferences/status
endpoints, and overrides ``/sessions/{id}/run`` with the multi-phase research
workflow (discovery → diversification → selection → extraction → rolling
synthesis → verification → final report).
"""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, AsyncIterator

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from srcs.core.auth import get_user_id
from srcs.core.modules.shared.storage import read_json
from modules.shared.backend.session_module import build_session_router

from . import store
from .workflow.orchestrator import run_workflow

logger = logging.getLogger(__name__)

_MODULE_ID = "research"
_RUNNING_STALE_AFTER_SECONDS = 180.0
_STREAM_QUEUE_SIZE = 256


class RunRequest(BaseModel):
    query: str | None = None
    prompt: str | None = None

    model_config = {"extra": "allow"}

    def resolved_query(self) -> str:
        return (self.query or self.prompt or "").strip()


def _sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _read_preferences(ctx) -> dict[str, Any]:
    prefs = read_json(ctx.path("preferences.json"), {})
    return prefs if isinstance(prefs, dict) else {}


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        text = str(value).replace("Z", "+00:00")
        parsed = datetime.fromisoformat(text)
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def _last_event(events: list[dict[str, Any]]) -> dict[str, Any] | None:
    for event in reversed(events):
        if isinstance(event, dict):
            return event
    return None


def _terminalize_stale_run(ctx, session: dict[str, Any]) -> dict[str, Any]:
    """Mark orphaned SSE-driven runs as failed once their timeline is stale."""
    if session.get("status") != "running":
        return session

    events = store.load_events(ctx, str(session.get("id") or ""))
    last_event = _last_event(events)
    last_seen = _parse_dt((last_event or {}).get("created_at")) or _parse_dt(session.get("updated_at"))
    if last_seen is None:
        return session

    age = (datetime.now(timezone.utc) - last_seen).total_seconds()
    if age < _RUNNING_STALE_AFTER_SECONDS:
        return session

    phase = ""
    for event in reversed(events):
        if isinstance(event, dict) and event.get("kind") == "phase":
            phase = str(event.get("label") or event.get("phase") or "").strip()
            break
    detail = (
        "Le workflow research s'est interrompu avant le rapport final"
        f"{f' pendant : {phase}' if phase else ''}. "
        "La session SSE a probablement été coupée ou un appel Hermes a expiré."
    )
    if not last_event or last_event.get("kind") != "error":
        store.append_event(ctx, str(session.get("id") or ""), {"kind": "error", "detail": detail})
        store.append_event(ctx, str(session.get("id") or ""), {"kind": "done", "ok": False})
    return store.update_session(
        ctx,
        str(session.get("id") or ""),
        status="failed",
        last_error=detail,
    )


def _terminalize_stale_runs(ctx, sessions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [_terminalize_stale_run(ctx, session) for session in sessions]


# ─── Event mapping: orchestrator events → SSE frames ─────────────────────────

def _map_event(event: dict[str, Any], session: dict[str, Any]) -> str | None:
    """Translate one orchestrator event into an SSE frame string."""
    kind = event.get("kind")

    if kind == "phase":
        return _sse("phase", {
            "phase": event.get("phase"),
            "label": event.get("label"),
            "index": event.get("index"),
            "total": event.get("total"),
        })
    if kind == "metric":
        return _sse("metric", {k: v for k, v in event.items() if k != "kind"})
    if kind == "note":
        return _sse("note", {"text": event.get("text", "")})
    if kind == "result":
        return _sse("result", {"parsed": event.get("parsed")})
    if kind == "error":
        return _sse("error", {"detail": event.get("detail", "Erreur inconnue.")})
    if kind == "done":
        return _sse("done", {"ok": bool(event.get("ok")), "session_id": session.get("id")})
    return None


@dataclass
class _RunState:
    task: asyncio.Task[None]
    subscribers: set[asyncio.Queue[str]] = field(default_factory=set)


_RUNS: dict[tuple[str, str], _RunState] = {}
_RUNS_LOCK = asyncio.Lock()


def _run_key(user_id: str, session_id: str) -> tuple[str, str]:
    return (str(user_id), str(session_id))


def _broadcast(key: tuple[str, str], frame: str) -> None:
    state = _RUNS.get(key)
    if not state:
        return
    for queue in list(state.subscribers):
        try:
            queue.put_nowait(frame)
        except asyncio.QueueFull:
            logger.warning("Research stream queue full for %s; dropping frame", key)


def _persist_timeline_event(ctx, session_id: str, event: dict[str, Any]) -> None:
    if event.get("kind") in ("phase", "note", "metric", "error", "done"):
        store.append_event(ctx, session_id, {k: v for k, v in event.items()})


async def _execute_research_run(user_id: str, session_id: str, query: str) -> None:
    key = _run_key(user_id, session_id)
    ctx = store.context(user_id)
    final_parsed: dict[str, Any] | None = None
    error_detail: str | None = None

    try:
        session = store.update_session(
            ctx, session_id,
            query=query,
            title=query[:80],
            status="running",
            last_error=None,
            parsed_result=None,
            last_run_at=store.utc_now(),
        )
        store.append_event(ctx, session_id, {"kind": "query", "query": query})
        _broadcast(key, _sse("session", {"session": session}))
        _broadcast(key, _sse("status", {"status": "running", "label": "Recherche en cours…"}))

        prefs = _read_preferences(ctx)
        async for event in run_workflow(user_id, query, prefs):
            if event.get("kind") == "result":
                final_parsed = event.get("parsed")
            elif event.get("kind") == "error":
                error_detail = event.get("detail")

            # The final transport event is emitted after the session is persisted,
            # otherwise reconnecting clients can observe "done" before the index is updated.
            if event.get("kind") == "done":
                continue

            _persist_timeline_event(ctx, session_id, event)

            frame = _map_event(event, session)
            if frame:
                _broadcast(key, frame)

    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("Research run crashed for %s: %s", session_id, exc, exc_info=True)
        error_detail = f"Échec du workflow : {exc}"
        event = {"kind": "error", "detail": error_detail}
        _persist_timeline_event(ctx, session_id, event)
        _broadcast(key, _sse("error", {"detail": error_detail}))

    if final_parsed:
        session = store.update_session(
            ctx, session_id,
            status=str(final_parsed.get("task_status") or "done"),
            parsed_result=final_parsed,
            last_reply=None,
            last_error=None,
            source_count=len(final_parsed.get("sources") or []),
            confidence=final_parsed.get("confidence"),
        )
    else:
        session = store.update_session(
            ctx, session_id,
            status="failed",
            last_error=error_detail or "Aucun résultat produit.",
        )

    _broadcast(key, _sse("session", {"session": session}))
    done_payload = {"ok": bool(final_parsed), "session_id": session_id}
    _persist_timeline_event(ctx, session_id, {"kind": "done", **done_payload})
    _broadcast(key, _sse("done", done_payload))

    async with _RUNS_LOCK:
        _RUNS.pop(key, None)


async def _subscribe_run(user_id: str, session_id: str, query: str) -> asyncio.Queue[str]:
    key = _run_key(user_id, session_id)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=_STREAM_QUEUE_SIZE)

    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state is None or state.task.done():
            task = asyncio.create_task(_execute_research_run(user_id, session_id, query))
            state = _RunState(task=task)
            _RUNS[key] = state
        state.subscribers.add(queue)

    return queue


async def _unsubscribe_run(user_id: str, session_id: str, queue: asyncio.Queue[str]) -> None:
    key = _run_key(user_id, session_id)
    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state:
            state.subscribers.discard(queue)


def build_research_router() -> APIRouter:
    router = APIRouter()
    override = APIRouter(prefix=f"/m/{_MODULE_ID}", tags=[_MODULE_ID])

    @override.get("/sessions")
    async def list_sessions(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
        ctx = store.context(user_id)
        items = [item for item in store.load_index(ctx).values() if isinstance(item, dict)]
        items = _terminalize_stale_runs(ctx, items)
        items.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
        return {"sessions": items}

    @override.get("/sessions/{session_id}")
    async def get_session(session_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
        ctx = store.context(user_id)
        session = store.get_session(ctx, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="Session not found")
        return _terminalize_stale_run(ctx, session)

    @override.get("/sessions/{session_id}/events")
    async def get_session_events(session_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
        ctx = store.context(user_id)
        session = store.get_session(ctx, session_id)
        if session:
            _terminalize_stale_run(ctx, session)
        return {"events": store.load_events(ctx, session_id)}

    @override.post("/sessions/{session_id}/run")
    async def run(session_id: str, body: RunRequest, user_id: str = Depends(get_user_id)) -> StreamingResponse:
        query = body.resolved_query()

        async def events() -> AsyncIterator[str]:
            if not query:
                yield _sse("error", {"detail": "La requête de recherche est vide."})
                yield _sse("done", {"ok": False})
                return

            queue = await _subscribe_run(user_id, session_id, query)
            try:
                while True:
                    frame = await queue.get()
                    yield frame
                    if frame.startswith("event: done\n"):
                        return
            finally:
                await _unsubscribe_run(user_id, session_id, queue)

        return StreamingResponse(events(), media_type="text/event-stream")

    router.include_router(override)
    router.include_router(build_session_router(_MODULE_ID))
    return router


router = build_research_router()
