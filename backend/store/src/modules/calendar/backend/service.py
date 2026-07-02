from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from srcs.core.auth import get_user_id
from srcs.core.modules import UserModuleContext, module_context
from srcs.core.providers import (
    normalize_provider,
)
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json
from modules.agent import run_module_prompt
from srcs.skill_handlers.calendar.registry import (
    calendar_connection_schema,
    resolve_calendar_action_handler,
    resolve_calendar_handler,
)
from srcs.skill_handlers.oauth_actions import load_actions, redirect_after_action, resolve_action_context, save_actions
from srcs.skill_handlers.registry_utils import sync_runtime_credentials_for_handler

router = APIRouter(prefix="/m/calendar", tags=["calendar"])


class ConnectRequest(BaseModel):
    provider: str | None = None
    email: str | None = None
    access_token: str | None = Field(None, alias="accessToken")
    refresh_token: str | None = Field(None, alias="refreshToken")
    config: dict[str, Any] = Field(default_factory=dict)

    model_config = {"populate_by_name": True}


class ConnectionActionStartRequest(BaseModel):
    provider: str | None = None
    payload: dict[str, Any] = Field(default_factory=dict)
    redirect_uri: str | None = None
    return_url: str | None = None


class FreeformRequest(BaseModel):
    prompt: str


class EventRequest(BaseModel):
    title: str | None = None
    summary: str | None = None
    description: str | None = None
    start: str
    end: str
    timezone: str | None = "UTC"
    calendar_id: str | None = None
    attendees: list[str] = Field(default_factory=list)
    location: str | None = None


class EventUpdateRequest(BaseModel):
    title: str | None = None
    summary: str | None = None
    description: str | None = None
    start: str | None = None
    end: str | None = None
    timezone: str | None = None
    calendar_id: str | None = None
    attendees: list[str] | None = None
    location: str | None = None


class PrepBriefRequest(BaseModel):
    event_id: str | None = None
    date: str | None = None
    instructions: str | None = None


def _config_path(context: UserModuleContext):
    return context.path("connection.json")


def _agenda_cache_path(context: UserModuleContext):
    return context.path("agenda_summary.json")


def _load(context: UserModuleContext) -> dict[str, Any]:
    data = read_json(_config_path(context), {})
    return data if isinstance(data, dict) else {}


def _save(context: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_config_path(context), payload)


def _parse_datetime(value: str | None, *, default: datetime) -> datetime:
    if not value:
        return default
    raw = str(value).strip()
    if not raw:
        return default
    if raw.endswith("Z"):
        raw = f"{raw[:-1]}+00:00"
    if len(raw) == 10 and raw[4] == "-" and raw[7] == "-":
        return datetime.fromisoformat(raw).replace(tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(raw)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _rfc3339(value: str | datetime | None, *, default: datetime, date_end: bool = False) -> str:
    if isinstance(value, datetime):
        parsed = value
    else:
        raw = str(value or "").strip()
        parsed = _parse_datetime(raw, default=default)
        if date_end and len(raw) == 10:
            parsed = parsed + timedelta(days=1)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.isoformat()


def _event_start_dt(event: dict[str, Any]) -> datetime:
    return _parse_datetime(str(event.get("start") or ""), default=datetime.max.replace(tzinfo=timezone.utc))


def _frontend_event(event: dict[str, Any]) -> dict[str, Any]:
    start = str(event.get("start") or "")
    end = str(event.get("end") or start)
    return {
        **event,
        "id": str(event.get("id") or ""),
        "calendarId": event.get("calendarId") or event.get("calendar_id"),
        "title": event.get("title") or event.get("summary") or "(Sans titre)",
        "start": start,
        "end": end,
        "allDay": bool(event.get("allDay") or (len(start) == 10 and "T" not in start)),
        "recurring": bool(event.get("recurring")),
    }


def _format_event_line(event: dict[str, Any]) -> str:
    title = event.get("title") or "(Sans titre)"
    start = str(event.get("start") or "")
    try:
        parsed = _parse_datetime(start, default=datetime.now(timezone.utc))
        when = parsed.strftime("%d/%m %H:%M")
    except Exception:
        when = start
    return f"{when} - {title}"


def _agenda_signature(events: list[dict[str, Any]]) -> str:
    parts = [
        "|".join(
            [
                str(event.get("id") or ""),
                str(event.get("title") or event.get("summary") or ""),
                str(event.get("start") or ""),
                str(event.get("end") or ""),
            ]
        )
        for event in events
    ]
    return str(hash("\n".join(parts)))


def _extract_json_object(raw: str) -> dict[str, Any] | None:
    text = (raw or "").strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        try:
            parsed = json.loads(text[start : end + 1])
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None
    return None


def _fallback_weekly_digest(today_events: list[dict[str, Any]], week_events: list[dict[str, Any]]) -> dict[str, Any]:
    next_event = week_events[0] if week_events else None
    summary = (
        f"{len(week_events)} événement(s) dans les 7 prochains jours."
        if week_events
        else "Aucun événement prévu dans les 7 prochains jours."
    )
    if next_event:
        summary += f" Prochain rendez-vous: {_format_event_line(next_event)}."
    important = [
        {"title": _format_event_line(event), "due": str(event.get("start") or "")[:10]}
        for event in week_events[:5]
    ]
    return {
        "summary": summary,
        "priorities": {
            "urgent": [],
            "important": important,
        },
        "recommendedActions": [],
        "keyTopics": [event.get("title") for event in week_events[:4] if event.get("title")],
        "source": "fallback",
    }


async def _generate_weekly_digest(user_id: str, *, today_events: list[dict[str, Any]], week_events: list[dict[str, Any]]) -> dict[str, Any]:
    fallback = _fallback_weekly_digest(today_events, week_events)
    if not week_events:
        return fallback
    compact_events = [
        {
            "title": event.get("title"),
            "start": event.get("start"),
            "end": event.get("end"),
            "location": event.get("location"),
            "attendees": event.get("attendees", [])[:5] if isinstance(event.get("attendees"), list) else [],
            "description": (event.get("description") or "")[:500],
        }
        for event in week_events[:30]
    ]
    prompt = (
        "Tu es l'assistant agenda d'un utilisateur de bureau. Analyse les événements des 7 prochains jours, "
        "pas uniquement la journée en cours. Réponds uniquement en JSON valide, sans markdown autour.\n"
        "Schéma attendu:\n"
        "{\n"
        '  "summary": "résumé naturel en 2-4 phrases sur la semaine",\n'
        '  "priorities": {"urgent": [{"title":"...","due":"..."}], "important": [{"title":"...","due":"..."}]},\n'
        '  "recommendedActions": [{"action":"...","due":"...","priority":"urgent|important|normal"}],\n'
        '  "keyTopics": ["..."],\n'
        '  "source": "ai"\n'
        "}\n"
        "Ne marque urgent que s'il y a un vrai risque: conflit, préparation nécessaire, deadline courte, réunion imminente importante.\n"
        f"Date actuelle: {datetime.now(timezone.utc).date().isoformat()}\n"
        f"Événements aujourd'hui: {json.dumps(today_events, ensure_ascii=False)}\n"
        f"Événements 7 prochains jours: {json.dumps(compact_events, ensure_ascii=False)}"
    )
    try:
        raw = await run_module_prompt(user_id, "calendar", prompt, session_key="calendar-agenda-summary-v1")
        parsed = _extract_json_object(raw)
        if not parsed:
            return fallback
        priorities = parsed.get("priorities") if isinstance(parsed.get("priorities"), dict) else {}
        return {
            "summary": str(parsed.get("summary") or fallback["summary"]).strip(),
            "priorities": {
                "urgent": priorities.get("urgent") if isinstance(priorities.get("urgent"), list) else [],
                "important": priorities.get("important") if isinstance(priorities.get("important"), list) else [],
            },
            "recommendedActions": parsed.get("recommendedActions") if isinstance(parsed.get("recommendedActions"), list) else [],
            "keyTopics": parsed.get("keyTopics") if isinstance(parsed.get("keyTopics"), list) else [],
            "source": "ai",
        }
    except Exception:
        return fallback


def _connection_action_provider(provider: str | None) -> str | None:
    normalized = normalize_provider(provider)
    if normalized in {"", "calendar", "cal"}:
        return None
    return normalized


def _is_usable(connection: dict[str, Any]) -> tuple[bool, str | None]:
    provider = normalize_provider(connection.get("provider"))
    handler = resolve_calendar_handler(provider, connection.get("config"))
    if handler is None:
        return False, "Aucun provider calendrier actif dans le contrat."
    return handler.is_connected(connection)


def _handler(connection: dict[str, Any]):
    provider = normalize_provider(connection.get("provider"))
    handler = resolve_calendar_handler(provider, connection.get("config"))
    if handler is None:
        raise HTTPException(status_code=424, detail=f"No calendar handler configured for provider '{provider}'.")
    return handler


async def _sync_runtime_credentials(context: UserModuleContext, connection: dict[str, Any]) -> None:
    await sync_runtime_credentials_for_handler(
        user_id=context.user_id,
        handler=_handler(connection),
        connection=connection,
    )


async def _connection(context: UserModuleContext, *, require: bool = True) -> dict[str, Any]:
    connection = _load(context)
    usable, reason = _is_usable(connection)
    if not usable:
        if require:
            raise HTTPException(status_code=424, detail=reason or "Calendar setup required")
        return connection
    provider = normalize_provider(connection.get("provider"))
    if connection.get("refresh_token"):
        try:
            refreshed = await _handler(connection).refresh_connection(connection)
            if refreshed != connection:
                refreshed["connected"] = True
                _save(context, refreshed)
                connection = refreshed
                await _sync_runtime_credentials(context, connection)
        except RuntimeError as exc:
            connection["connected"] = False
            connection["last_error"] = str(exc)
            _save(context, connection)
            raise HTTPException(status_code=401, detail=f"Token refresh failed: {exc}") from exc
    return connection


async def get_status_for_context(context: UserModuleContext) -> dict[str, Any]:
    data = _load(context)
    provider = normalize_provider(data.get("provider"))
    usable, reason = _is_usable(data)
    return {
        "connected": usable,
        "provider": provider or data.get("provider"),
        "accountName": data.get("email"),
        "needs_setup": not usable,
        "setup_reason": None if usable else reason,
        "runtime": "hermes-agent",
        "updated_at": data.get("updated_at"),
        "last_error": data.get("last_error"),
    }


@router.get("/status")
async def get_status(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    return await get_status_for_context(module_context(user_id, "calendar"))


@router.get("/connect/schema")
async def get_connect_schema() -> dict[str, Any]:
    return calendar_connection_schema()


@router.post("/connect")
async def connect(body: ConnectRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "calendar")
    provider = normalize_provider(body.provider or body.config.get("provider"))
    payload = {
        "connected": True,
        "provider": provider,
        "email": body.email or body.config.get("email"),
        "access_token": body.access_token or body.config.get("access_token") or body.config.get("accessToken"),
        "refresh_token": body.refresh_token or body.config.get("refresh_token") or body.config.get("refreshToken"),
        "config": body.config,
        "updated_at": utc_now(),
    }
    usable, reason = _is_usable(payload)
    if not usable:
        payload["connected"] = False
        payload["last_error"] = reason
        _save(context, payload)
        raise HTTPException(status_code=400, detail=reason)
    _save(context, payload)
    try:
        await _sync_runtime_credentials(context, payload)
    except RuntimeError as exc:
        payload["connected"] = False
        payload["last_error"] = str(exc)
        _save(context, payload)
        raise HTTPException(status_code=424, detail=str(exc)) from exc
    return await get_status_for_context(context)


@router.post("/connect/actions/{action_id}/start")
async def start_connect_action(
    action_id: str,
    body: ConnectionActionStartRequest | None = None,
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    context = module_context(user_id, "calendar")
    body = body or ConnectionActionStartRequest()
    provider = _connection_action_provider(body.provider or body.payload.get("provider"))
    handler = resolve_calendar_action_handler(action_id, provider)
    if handler is None:
        raise HTTPException(status_code=400, detail=f"Connection action '{action_id}' is not supported.")
    provider = provider or handler.provider
    state = safe_id("oauth")
    redirect_uri = (body.redirect_uri or "").strip() or None
    if not redirect_uri:
        raise HTTPException(status_code=400, detail="redirect_uri is required")
    actions = load_actions(context)
    actions[state] = {
        "provider": provider,
        "action_id": action_id,
        "redirect_uri": redirect_uri,
        "return_url": (body.return_url or "").strip() or None,
        "created_at": utc_now(),
    }
    save_actions(context, actions)
    try:
        return await handler.start_connection_action(
            action_id=action_id,
            user_id=context.user_id,
            provider=provider,
            payload=body.payload,
            redirect_uri=redirect_uri,
            return_url=actions[state].get("return_url") or "",
            state=state,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=424, detail=str(exc)) from exc


@router.get("/connect/actions/{action_id}/callback")
async def connect_callback(
    action_id: str,
    code: str = Query(""),
    state: str = Query(""),
    user_id: str = Depends(get_user_id),
):
    context, actions, action = resolve_action_context(user_id=user_id, module_id="calendar", state=state)
    if not isinstance(action, dict):
        raise HTTPException(status_code=400, detail="Invalid OAuth state")
    provider = _connection_action_provider(action.get("provider"))
    handler = resolve_calendar_action_handler(action.get("action_id") or action_id, provider)
    if handler is None:
        raise HTTPException(status_code=400, detail=f"Connection action '{action_id}' is not supported.")
    try:
        token = await handler.complete_connection_action(
            action_id=action.get("action_id") or action_id,
            user_id=context.user_id,
            provider=provider,
            code=code,
            state=action,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _save(context, {
        "connected": True,
        "provider": provider,
        "email": None,
        "access_token": token.get("access_token"),
        "refresh_token": token.get("refresh_token"),
        "token_type": token.get("token_type"),
        "expires_in": token.get("expires_in"),
        "scope": token.get("scope"),
        "scopes": token.get("scope").split() if isinstance(token.get("scope"), str) else None,
        "updated_at": utc_now(),
    })
    await _sync_runtime_credentials(context, _load(context))
    actions.pop(state, None)
    save_actions(context, actions)
    return redirect_after_action(action, "/calendar")


@router.post("/disconnect")
async def disconnect(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "calendar")
    _save(context, {"connected": False, "provider": None, "updated_at": utc_now()})
    return await get_status_for_context(context)


@router.get("/calendars")
async def list_calendars(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "calendar"))
    try:
        return {"calendars": await _handler(connection).list_calendars(connection)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


async def _list_events(
    user_id: str,
    *,
    calendar_id: str | None = None,
    start: str | None = None,
    end: str | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    connection = await _connection(module_context(user_id, "calendar"))
    now = datetime.now(timezone.utc)
    start_value = _rfc3339(start, default=now)
    end_value = _rfc3339(end, default=now + timedelta(days=30), date_end=True)
    handler = _handler(connection)
    events = await handler.list_events(
        connection,
        calendar_id=calendar_id,
        start=start_value,
        end=end_value,
        limit=limit,
    )
    normalized = [_frontend_event(event) for event in events]
    return sorted(normalized, key=_event_start_dt)


@router.get("/events")
async def list_events(
    calendar_id: str | None = Query(None),
    start: str | None = Query(None),
    end: str | None = Query(None),
    limit: int = Query(50),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    try:
        events = await _list_events(
            user_id,
            calendar_id=calendar_id,
            start=start,
            end=end,
            limit=limit,
        )
        return {"events": events, "total": len(events)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/events/{event_id}")
async def get_event(
    event_id: str,
    calendar_id: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    return {"event": await _get_event(user_id, event_id, calendar_id=calendar_id)}


async def _get_event(user_id: str, event_id: str, *, calendar_id: str | None = None) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "calendar"))
    try:
        return _frontend_event(await _handler(connection).get_event(connection, event_id, calendar_id=calendar_id))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/events")
async def create_event(body: EventRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "calendar"))
    try:
        return {"event": await _handler(connection).create_event(connection, body)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.put("/events/{event_id}")
async def update_event(event_id: str, body: EventUpdateRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "calendar"))
    try:
        return {"event": await _handler(connection).update_event(connection, event_id, body)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.delete("/events/{event_id}")
async def delete_event(
    event_id: str,
    calendar_id: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "calendar"))
    try:
        return await _handler(connection).delete_event(connection, event_id, calendar_id=calendar_id)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/agenda/daily")
async def daily_agenda(
    date: str | None = Query(None),
    force: bool = Query(False),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    return await _daily_agenda(user_id=user_id, date=date, force=force)


async def _daily_agenda(user_id: str, date: str | None = None, *, force: bool = False) -> dict[str, Any]:
    context = module_context(user_id, "calendar")
    day = _parse_datetime(date, default=datetime.now(timezone.utc))
    start = day.replace(hour=0, minute=0, second=0, microsecond=0).isoformat()
    end = (day.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)).isoformat()
    week_end = (day.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=7)).isoformat()
    today_events = await _list_events(user_id, start=start, end=end, limit=100)
    week_events = await _list_events(user_id, start=start, end=week_end, limit=100)
    next_event = week_events[0] if week_events else None
    highlights = [_format_event_line(event) for event in today_events[:5]]
    signature = _agenda_signature(week_events)
    cache = read_json(_agenda_cache_path(context), {})
    digest: dict[str, Any] | None = None
    if not force and isinstance(cache, dict):
        cached_digest = cache.get("digest")
        if (
            cache.get("date") == day.date().isoformat()
            and cache.get("signature") == signature
            and isinstance(cached_digest, dict)
        ):
            digest = cached_digest
    if digest is None:
        digest = await _generate_weekly_digest(user_id, today_events=today_events, week_events=week_events)
        write_json(
            _agenda_cache_path(context),
            {
                "date": day.date().isoformat(),
                "signature": signature,
                "created_at": utc_now(),
                "digest": digest,
            },
        )
    return {
        "date": day.date().isoformat(),
        "events": today_events,
        "eventsToday": len(today_events),
        "eventsThisWeek": len(week_events),
        "nextEvent": next_event,
        "highlights": highlights,
        "aiDigest": digest,
        "aiContract": {
            "task_status": "done" if digest.get("source") == "ai" else "partial",
            "summary": digest.get("summary"),
            "details": digest.get("keyTopics") or [],
            "outputs": [
                *(item.get("title") if isinstance(item, dict) else str(item) for item in digest.get("priorities", {}).get("urgent", []) or []),
                *(item.get("title") if isinstance(item, dict) else str(item) for item in digest.get("priorities", {}).get("important", []) or []),
            ],
            "calendar_action": "weekly_agenda_summary",
            "raw_format": "json",
        },
        "digestSource": digest.get("source"),
    }


@router.post("/ai/prep-brief")
async def prep_brief(body: PrepBriefRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context: dict[str, Any]
    if body.event_id:
        context = {"event": await _get_event(user_id, body.event_id)}
    else:
        context = await _daily_agenda(user_id=user_id, date=body.date)
    prompt = (
        "Prépare un brief de réunion clair, avec objectifs, points d'attention et prochaines actions.\n"
        f"Instructions: {body.instructions or ''}\n"
        f"Contexte calendrier: {json.dumps(context, ensure_ascii=False)}"
    )
    result = await run_module_prompt(user_id, "calendar", prompt, session_key="calendar")
    return {"content": result}


@router.post("/ai/freeform")
async def freeform_ai(body: FreeformRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    try:
        result = await run_module_prompt(user_id, "calendar", body.prompt, session_key="calendar-assistant-v2")
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"content": result}


@router.post("/sync")
async def sync_calendar(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "calendar")
    status = await get_status_for_context(context)
    if status["needs_setup"]:
        return {"ok": False, "needs_setup": True, "detail": status.get("setup_reason")}
    calendars = await list_calendars(user_id)
    agenda = await _daily_agenda(user_id=user_id)
    return {"ok": True, "calendars": calendars.get("calendars", []), "today": agenda.get("events", []), "synced_at": utc_now()}
