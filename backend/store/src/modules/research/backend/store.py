"""Session persistence for the research module.

Mirrors the shared session schema (``sessions.json`` index) so the standard
CRUD/status endpoints from ``session_module`` keep working unchanged, while the
custom workflow ``/run`` endpoint updates the same records here.
"""

from __future__ import annotations

from typing import Any

from srcs.core.modules import UserModuleContext, module_context
from srcs.core.modules.shared.storage import read_json, utc_now, write_json

_MODULE_ID = "research"


def context(user_id: str) -> UserModuleContext:
    return module_context(user_id, _MODULE_ID)


def _index_path(ctx: UserModuleContext):
    return ctx.path("sessions.json")


def _events_path(ctx: UserModuleContext, session_id: str):
    return ctx.path("sessions", f"{session_id}.json")


def load_index(ctx: UserModuleContext) -> dict[str, Any]:
    data = read_json(_index_path(ctx), {})
    return data if isinstance(data, dict) else {}


def save_index(ctx: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_index_path(ctx), payload)


def get_session(ctx: UserModuleContext, session_id: str) -> dict[str, Any] | None:
    session = load_index(ctx).get(session_id)
    return session if isinstance(session, dict) else None


def update_session(ctx: UserModuleContext, session_id: str, **updates: Any) -> dict[str, Any]:
    """Patch a session record, preserving the shared schema fields."""
    index = load_index(ctx)
    now = utc_now()
    existing = index.get(session_id) if isinstance(index.get(session_id), dict) else {}
    session = {
        "id": session_id,
        "title": existing.get("title") or updates.get("query") or "Nouvelle recherche",
        "status": "idle",
        "created_at": existing.get("created_at") or now,
        "updated_at": now,
        "query": existing.get("query", ""),
        "last_reply": existing.get("last_reply"),
        "parsed_result": existing.get("parsed_result"),
        "last_error": existing.get("last_error"),
        "last_run_at": existing.get("last_run_at"),
        "source_count": existing.get("source_count", 0),
        "confidence": existing.get("confidence"),
        "gateway_session_key": existing.get("gateway_session_key"),
        "event_count": existing.get("event_count", 0),
    }
    session.update(updates)
    session["updated_at"] = now
    index[session_id] = session
    save_index(ctx, index)
    return session


# ─── Workflow event log (append-only timeline per session) ───────────────────

def load_events(ctx: UserModuleContext, session_id: str) -> list[dict[str, Any]]:
    data = read_json(_events_path(ctx, session_id), [])
    return data if isinstance(data, list) else []


def append_event(ctx: UserModuleContext, session_id: str, event: dict[str, Any]) -> None:
    events = load_events(ctx, session_id)
    events.append({"created_at": utc_now(), **event})
    write_json(_events_path(ctx, session_id), events)
