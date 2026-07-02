from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Literal

from fastapi import HTTPException

from srcs.core.modules import UserModuleContext
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json

from . import service, storage
from .models import AIRequest

logger = logging.getLogger(__name__)

RunKind = Literal["proposal", "operation"]
RunStatus = Literal["queued", "running", "done", "failed"]

_STREAM_QUEUE_SIZE = 256
_RUNNING_STALE_AFTER_SECONDS = 45 * 60


@dataclass
class _RunState:
    task: asyncio.Task[None]
    subscribers: set[asyncio.Queue[str]] = field(default_factory=set)


_RUNS: dict[tuple[str, str], _RunState] = {}
_RUNS_LOCK = asyncio.Lock()


def _key(user_id: str, run_id: str) -> tuple[str, str]:
    return (str(user_id), str(run_id))


def _sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _parse_dt(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _load_index(user_id: str) -> dict[str, Any]:
    raw = read_json(storage.runs_index_path(user_id), {})
    return raw if isinstance(raw, dict) else {}


def _save_index(user_id: str, payload: dict[str, Any]) -> None:
    write_json(storage.runs_index_path(user_id), payload)


def _load_events(user_id: str, run_id: str) -> list[dict[str, Any]]:
    raw = read_json(storage.run_events_path(user_id, run_id), [])
    return raw if isinstance(raw, list) else []


def _append_event(user_id: str, run_id: str, event: dict[str, Any]) -> dict[str, Any]:
    payload = {"created_at": utc_now(), **event}
    events = _load_events(user_id, run_id)
    events.append(payload)
    write_json(storage.run_events_path(user_id, run_id), events[-500:])
    return payload


def _update_run(user_id: str, run_id: str, **patch: Any) -> dict[str, Any]:
    index = _load_index(user_id)
    run = index.get(run_id)
    if not isinstance(run, dict):
        raise HTTPException(status_code=404, detail="Document run not found")
    run = {**run, **patch, "updated_at": utc_now()}
    index[run_id] = run
    _save_index(user_id, index)
    return run


def _broadcast(key: tuple[str, str], frame: str) -> None:
    state = _RUNS.get(key)
    if not state:
        return
    for queue in list(state.subscribers):
        try:
            queue.put_nowait(frame)
        except asyncio.QueueFull:
            logger.warning("Document run stream queue full for %s; dropping frame", key)


def _run_title(ctx: UserModuleContext, body: AIRequest, kind: RunKind) -> str:
    doc = storage.get_document(ctx.user_id, body.document_id) or {}
    name = str(doc.get("name") or doc.get("filename") or "Document")
    action = "Modification" if kind == "proposal" else "Question"
    return f"{action} · {name}"


def create_run(ctx: UserModuleContext, body: AIRequest, kind: RunKind) -> dict[str, Any]:
    service.get_document_payload(ctx, body.document_id)
    run_id = safe_id("doc-run")
    now = utc_now()
    run = {
        "id": run_id,
        "document_id": body.document_id,
        "operation": body.operation,
        "prompt": body.prompt,
        "kind": kind,
        "status": "queued",
        "title": _run_title(ctx, body, kind),
        "base_version_id": body.base_version_id,
        "selection_context": body.selection_context,
        "result": None,
        "error": None,
        "created_at": now,
        "updated_at": now,
        "started_at": None,
        "finished_at": None,
    }
    index = _load_index(ctx.user_id)
    index[run_id] = run
    _save_index(ctx.user_id, index)
    _append_event(ctx.user_id, run_id, {"kind": "created", "run": run})
    return run


def get_run(ctx: UserModuleContext, run_id: str) -> dict[str, Any]:
    run = _load_index(ctx.user_id).get(run_id)
    if not isinstance(run, dict):
        raise HTTPException(status_code=404, detail="Document run not found")
    return _terminalize_stale_run(ctx, run)


def list_runs(ctx: UserModuleContext, document_id: str | None = None, active_only: bool = False) -> dict[str, Any]:
    runs = [run for run in _load_index(ctx.user_id).values() if isinstance(run, dict)]
    runs = [_terminalize_stale_run(ctx, run) for run in runs]
    if document_id:
        runs = [run for run in runs if str(run.get("document_id") or "") == document_id]
    if active_only:
        runs = [run for run in runs if str(run.get("status") or "") in {"queued", "running"}]
    runs.sort(key=lambda item: str(item.get("updated_at") or item.get("created_at") or ""), reverse=True)
    return {"runs": runs}


def list_events(ctx: UserModuleContext, run_id: str) -> dict[str, Any]:
    get_run(ctx, run_id)
    return {"events": _load_events(ctx.user_id, run_id)}


def _terminalize_stale_run(ctx: UserModuleContext, run: dict[str, Any]) -> dict[str, Any]:
    if str(run.get("status") or "") not in {"queued", "running"}:
        return run
    key = _key(ctx.user_id, str(run.get("id") or ""))
    state = _RUNS.get(key)
    if state is not None and not state.task.done():
        return run

    last_seen = _parse_dt(run.get("updated_at")) or _parse_dt(run.get("created_at"))
    if last_seen is None:
        return run
    if (datetime.now(timezone.utc) - last_seen).total_seconds() < _RUNNING_STALE_AFTER_SECONDS:
        return run

    detail = "Le traitement du document s'est interrompu avant la fin."
    _append_event(ctx.user_id, str(run.get("id") or ""), {"kind": "error", "detail": detail})
    _append_event(ctx.user_id, str(run.get("id") or ""), {"kind": "done", "ok": False})
    return _update_run(
        ctx.user_id,
        str(run.get("id") or ""),
        status="failed",
        error=detail,
        finished_at=utc_now(),
    )


async def _execute_run(ctx: UserModuleContext, run_id: str) -> None:
    user_id = ctx.user_id
    key = _key(user_id, run_id)
    run = get_run(ctx, run_id)
    body = AIRequest(
        document_id=str(run.get("document_id") or ""),
        operation=str(run.get("operation") or "freeform"),
        prompt=run.get("prompt"),
        save_mode="new_version",
        replace_version_id=None,
        base_version_id=run.get("base_version_id"),
        persist_result=False if run.get("kind") == "proposal" else False,
        selection_context=run.get("selection_context") if isinstance(run.get("selection_context"), dict) else None,
    )

    try:
        run = _update_run(user_id, run_id, status="running", started_at=utc_now(), error=None)
        event = _append_event(user_id, run_id, {"kind": "status", "label": "Traitement du document en cours…"})
        _broadcast(key, _sse("run", {"run": run}))
        _broadcast(key, _sse("status", {"label": event["label"]}))

        if run.get("kind") == "proposal":
            result = await service.create_ai_proposal(ctx, body)
        else:
            result = await service.run_ai_operation(ctx, body)

        run = _update_run(user_id, run_id, status="done", result=result, finished_at=utc_now())
        _append_event(user_id, run_id, {"kind": "result", "result": result})
        _append_event(user_id, run_id, {"kind": "done", "ok": True})
        _broadcast(key, _sse("result", {"result": result}))
        _broadcast(key, _sse("run", {"run": run}))
        _broadcast(key, _sse("done", {"ok": True, "run_id": run_id}))
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        detail = getattr(exc, "detail", None) or str(exc) or "Erreur inconnue."
        logger.warning("Document run crashed for %s: %s", run_id, detail, exc_info=True)
        run = _update_run(user_id, run_id, status="failed", error=detail, finished_at=utc_now())
        _append_event(user_id, run_id, {"kind": "error", "detail": detail})
        _append_event(user_id, run_id, {"kind": "done", "ok": False})
        _broadcast(key, _sse("error", {"detail": detail}))
        _broadcast(key, _sse("run", {"run": run}))
        _broadcast(key, _sse("done", {"ok": False, "run_id": run_id}))
    finally:
        async with _RUNS_LOCK:
            _RUNS.pop(key, None)


async def ensure_started(ctx: UserModuleContext, run_id: str) -> dict[str, Any]:
    run = get_run(ctx, run_id)
    if str(run.get("status") or "") not in {"queued", "running"}:
        return run
    key = _key(ctx.user_id, run_id)
    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state is None or state.task.done():
            if str(run.get("status") or "") == "running":
                detail = "Le traitement du document s'est interrompu avant la fin."
                _append_event(ctx.user_id, run_id, {"kind": "error", "detail": detail})
                _append_event(ctx.user_id, run_id, {"kind": "done", "ok": False})
                return _update_run(ctx.user_id, run_id, status="failed", error=detail, finished_at=utc_now())
            state = _RunState(task=asyncio.create_task(_execute_run(ctx, run_id)))
            _RUNS[key] = state
    return run


async def stream_run(ctx: UserModuleContext, run_id: str) -> AsyncIterator[str]:
    run = await ensure_started(ctx, run_id)
    for event in _load_events(ctx.user_id, run_id):
        frame = _frame_from_event(event, run)
        if frame:
            yield frame
    if str(run.get("status") or "") not in {"queued", "running"}:
        yield _sse("done", {"ok": run.get("status") == "done", "run_id": run_id})
        return

    key = _key(ctx.user_id, run_id)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=_STREAM_QUEUE_SIZE)
    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state is not None:
            state.subscribers.add(queue)
    try:
        while True:
            frame = await queue.get()
            yield frame
            if frame.startswith("event: done\n"):
                return
    finally:
        async with _RUNS_LOCK:
            state = _RUNS.get(key)
            if state is not None:
                state.subscribers.discard(queue)


def _frame_from_event(event: dict[str, Any], run: dict[str, Any]) -> str | None:
    kind = event.get("kind")
    if kind == "created":
        return _sse("run", {"run": event.get("run") or run})
    if kind == "status":
        return _sse("status", {"label": event.get("label") or ""})
    if kind == "result":
        return _sse("result", {"result": event.get("result")})
    if kind == "error":
        return _sse("error", {"detail": event.get("detail") or "Erreur inconnue."})
    return None
