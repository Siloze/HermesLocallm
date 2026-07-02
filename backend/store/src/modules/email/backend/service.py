from __future__ import annotations

import json
import re
from collections import Counter
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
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
from srcs.skill_handlers.email.registry import (
    email_connection_schema,
    resolve_email_action_handler,
    resolve_email_handler,
)
from srcs.skill_handlers.oauth_actions import load_actions, redirect_after_action, resolve_action_context, save_actions
from srcs.skill_handlers.registry_utils import sync_runtime_credentials_for_handler

router = APIRouter(prefix="/m/email", tags=["email"])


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


class SendRequest(BaseModel):
    to: str
    subject: str = ""
    body: str = ""


class SummarizeRequest(BaseModel):
    email_id: str | None = None
    content: str | None = None


class SuggestReplyRequest(BaseModel):
    email_id: str | None = None
    tone: str | None = None
    instructions: str | None = None


class UpdateEmailRequest(BaseModel):
    read: bool | None = None
    labels: list[str] | None = None


def _email_date(value: Any) -> datetime:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value or "").strip()
    if not text:
        return datetime.now(timezone.utc)
    if text.isdigit():
        try:
            timestamp = int(text)
            if timestamp > 10_000_000_000:
                timestamp = timestamp / 1000
            return datetime.fromtimestamp(timestamp, timezone.utc)
        except (OSError, ValueError, OverflowError):
            return datetime.now(timezone.utc)
    try:
        parsed = parsedate_to_datetime(text)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError, IndexError, OverflowError):
        pass
    normalized = text.replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(normalized)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.now(timezone.utc)


def _is_today(email: dict[str, Any], now: datetime | None = None) -> bool:
    now = now or datetime.now(timezone.utc)
    return _email_date(email.get("date")).astimezone(timezone.utc).date() == now.date()


def _sender_key(email: dict[str, Any]) -> tuple[str, str]:
    sender = email.get("sender")
    if isinstance(sender, dict):
        name = str(sender.get("name") or "").strip()
        address = str(sender.get("email") or "").strip()
        return name or address, address
    raw = str(email.get("from") or "").strip()
    return raw, raw


def _email_text(email: dict[str, Any]) -> str:
    return " ".join(
        str(email.get(key) or "")
        for key in ("subject", "snippet", "body")
    ).lower()


def _category(email: dict[str, Any]) -> str:
    labels = " ".join(str(item).lower() for item in email.get("labels") or [])
    text = f"{labels} {_email_text(email)}"
    if any(word in text for word in ("urgent", "asap", "important", "deadline", "échéance", "retard")):
        return "urgent"
    if any(word in text for word in ("facture", "invoice", "contrat", "devis", "rendez-vous", "meeting")):
        return "important"
    if any(word in text for word in ("newsletter", "unsubscribe", "désabonner")):
        return "newsletter"
    if any(word in text for word in ("promotion", "promo", "offre", "sale")):
        return "promotional"
    return "other"


def _read(email: dict[str, Any]) -> bool:
    return bool(email.get("read", email.get("isRead", False)))


def _summary_cache_path(context: UserModuleContext):
    return context.path("daily_summary.json")


def _summary_signature(emails: list[dict[str, Any]]) -> list[str]:
    signature: list[str] = []
    for email in emails[:40]:
        marker = (
            email.get("id")
            or email.get("thread_id")
            or email.get("threadId")
            or "|".join(str(email.get(key) or "") for key in ("date", "subject", "from"))
        )
        signature.append(str(marker))
    return signature


def _compact_email(email: dict[str, Any], index: int) -> dict[str, Any]:
    sender_name, sender_email = _sender_key(email)
    snippet = str(email.get("snippet") or email.get("body") or "").strip()
    if len(snippet) > 900:
        snippet = f"{snippet[:900].rstrip()}..."
    return {
        "index": index,
        "subject": str(email.get("subject") or "(Sans objet)").strip(),
        "sender": sender_name,
        "sender_email": sender_email,
        "date": _email_date(email.get("date")).isoformat(),
        "read": _read(email),
        "labels": email.get("labels") or [],
        "snippet": snippet,
        "automatic_category_hint": _category(email),
    }


def _extract_json_object(raw: str) -> dict[str, Any] | None:
    text = str(raw or "").strip()
    if not text:
        return None
    candidates = [text]
    fenced = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL)
    candidates.extend(fenced)
    inline = re.findall(r"(\{.*\})", text, flags=re.DOTALL)
    candidates.extend(inline)
    for candidate in candidates:
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


def _priority_item(value: Any) -> dict[str, Any] | None:
    if isinstance(value, str):
        title = value.strip()
        return {"title": title, "sender": "", "why": "", "due": None} if title else None
    if not isinstance(value, dict):
        return None
    title = str(value.get("title") or value.get("subject") or "").strip()
    sender = str(value.get("sender") or value.get("from") or value.get("relatedTo") or "").strip()
    why = str(value.get("why") or value.get("reason") or "").strip()
    due = value.get("due")
    if not title and not sender and not why:
        return None
    return {
        "title": title or "(Sans objet)",
        "sender": sender,
        "why": why,
        "due": str(due).strip() if due not in (None, "") else None,
    }


def _action_item(value: Any) -> dict[str, Any] | None:
    if isinstance(value, str):
        action = value.strip()
        return {"action": action, "priority": "normal", "relatedTo": "", "why": "", "due": None} if action else None
    if not isinstance(value, dict):
        return None
    action = str(value.get("action") or value.get("title") or "").strip()
    if not action:
        return None
    priority = str(value.get("priority") or "normal").strip().lower()
    if priority not in {"urgent", "important", "normal"}:
        priority = "normal"
    due = value.get("due")
    return {
        "action": action,
        "priority": priority,
        "relatedTo": str(value.get("relatedTo") or value.get("related_to") or "").strip(),
        "why": str(value.get("why") or value.get("reason") or "").strip(),
        "due": str(due).strip() if due not in (None, "") else None,
    }


def _fallback_digest(source: list[dict[str, Any]], overview_count: int, overview_scope: str) -> dict[str, Any]:
    urgent = [
        {
            "title": email.get("subject") or "(Sans objet)",
            "sender": _sender_key(email)[0],
            "why": "Signal détecté automatiquement: urgence, échéance ou demande prioritaire.",
            "due": None,
        }
        for email in source
        if _category(email) == "urgent"
    ][:5]
    important = [
        {
            "title": email.get("subject") or "(Sans objet)",
            "sender": _sender_key(email)[0],
            "why": "Signal détecté automatiquement: rendez-vous, contrat, facture ou sujet professionnel.",
            "due": None,
        }
        for email in source
        if _category(email) == "important"
    ][:5]
    normal = [
        {
            "title": email.get("subject") or "(Sans objet)",
            "sender": _sender_key(email)[0],
            "why": "À consulter si tu veux compléter le tri de la journée.",
            "due": None,
        }
        for email in source
        if _category(email) not in {"urgent", "important"}
    ][:5]
    topics = [item.get("subject") or "" for item in source[:6] if item.get("subject")]
    return {
        "overview": (
            "Je n’ai pas pu générer la synthèse IA complète pour l’instant. "
            f"Voici donc une priorisation automatique basée sur {overview_count} email"
            f"{'s' if overview_count != 1 else ''} {overview_scope}, avec les messages qui semblent demander "
            "une attention rapide en premier."
        ),
        "priorities": {"urgent": urgent, "important": important, "normal": normal},
        "recommendedActions": [
            {
                "action": f"Répondre ou vérifier: {item['title']}",
                "priority": "urgent",
                "relatedTo": item["sender"],
                "why": item.get("why") or "",
                "due": None,
            }
            for item in urgent[:3]
        ],
        "keyTopics": topics,
    }


def _normalize_digest(raw: dict[str, Any] | None, fallback: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return fallback
    overview = str(raw.get("overview") or raw.get("summary") or "").strip()
    if len(overview) < 60:
        overview = fallback["overview"]

    raw_priorities = raw.get("priorities") if isinstance(raw.get("priorities"), dict) else {}
    priorities: dict[str, list[dict[str, Any]]] = {}
    for key in ("urgent", "important", "normal"):
        values = raw_priorities.get(key) if isinstance(raw_priorities, dict) else []
        if not isinstance(values, list):
            values = []
        priorities[key] = [item for item in (_priority_item(value) for value in values) if item][:6]
        if key not in raw_priorities:
            priorities[key] = list(fallback.get("priorities", {}).get(key, []))

    raw_actions = raw.get("recommendedActions") or raw.get("recommended_actions") or raw.get("actions") or []
    if not isinstance(raw_actions, list):
        raw_actions = []
    recommended_actions = [item for item in (_action_item(value) for value in raw_actions) if item][:6]
    if not any(key in raw for key in ("recommendedActions", "recommended_actions", "actions")):
        recommended_actions = list(fallback.get("recommendedActions", []))

    raw_topics = raw.get("keyTopics") or raw.get("key_topics") or raw.get("topics") or []
    if not isinstance(raw_topics, list):
        raw_topics = []
    key_topics = [str(topic).strip() for topic in raw_topics if str(topic or "").strip()][:8]
    if not key_topics:
        key_topics = list(fallback.get("keyTopics", []))

    return {
        "overview": overview,
        "priorities": priorities,
        "recommendedActions": recommended_actions,
        "keyTopics": key_topics,
    }


async def _generate_daily_digest(
    user_id: str,
    source: list[dict[str, Any]],
    *,
    overview_count: int,
    overview_scope: str,
) -> dict[str, Any]:
    fallback = _fallback_digest(source, overview_count, overview_scope)
    compact = [_compact_email(email, index + 1) for index, email in enumerate(source[:40])]
    prompt = (
        "Tu es l'assistant email quotidien d'un employé de bureau. "
        "Analyse les emails fournis et rédige une vraie synthèse utile en français.\n\n"
        "Objectif:\n"
        "- Écrire un paragraphe de synthèse naturel de 3 à 5 phrases.\n"
        "- Mettre en avant les urgences réelles, les rendez-vous, signatures, demandes clients, incidents, sécurité ou paiements.\n"
        "- Ne pas simplement répéter le nombre d'emails analysés.\n"
        "- Ne pas lister tous les emails.\n"
        "- Les newsletters, promotions et notifications automatiques ne doivent pas devenir urgentes sauf signal très clair.\n"
        "- N'invente rien: utilise uniquement les sujets, expéditeurs et extraits fournis.\n\n"
        "Réponds uniquement avec un JSON valide, sans markdown, au format exact:\n"
        "{\n"
        '  "overview": "paragraphe rédigé",\n'
        '  "priorities": {\n'
        '    "urgent": [{"title": "", "sender": "", "why": "", "due": null}],\n'
        '    "important": [{"title": "", "sender": "", "why": "", "due": null}],\n'
        '    "normal": [{"title": "", "sender": "", "why": "", "due": null}]\n'
        "  },\n"
        '  "recommendedActions": [{"action": "", "priority": "urgent|important|normal", "relatedTo": "", "why": "", "due": null}],\n'
        '  "keyTopics": [""]\n'
        "}\n\n"
        f"Périmètre: {overview_count} email(s) {overview_scope}.\n"
        f"Emails:\n{json.dumps(compact, ensure_ascii=False)}"
    )
    try:
        raw = await run_module_prompt(
            user_id,
            "email",
            prompt,
            session_key="email-daily-summary",
            timeout_seconds=180,
        )
    except Exception:
        return fallback
    return _normalize_digest(_extract_json_object(raw), fallback)


async def _fetch_messages_page(
    connection: dict[str, Any],
    *,
    query: str | None,
    folder: str,
    page: int,
    limit: int,
) -> tuple[list[dict[str, Any]], int, bool]:
    page = max(1, page)
    limit = max(1, min(limit, 100))
    requested = (page * limit) + 1
    fetched = await _handler(connection).list_messages(
        connection,
        query=query,
        folder=folder,
        limit=requested,
    )
    start = (page - 1) * limit
    end = start + limit
    items = fetched[start:end]
    has_more = len(fetched) > end
    total = end + 1 if has_more else start + len(items)
    return items, total, has_more


def _config_path(context: UserModuleContext):
    return context.path("connection.json")


def _load(context: UserModuleContext) -> dict[str, Any]:
    data = read_json(_config_path(context), {})
    return data if isinstance(data, dict) else {}


def _save(context: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_config_path(context), payload)


def _connection_action_provider(provider: str | None) -> str | None:
    normalized = normalize_provider(provider)
    if normalized in {"", "email", "mail"}:
        return None
    return normalized


def _is_usable(connection: dict[str, Any]) -> tuple[bool, str | None]:
    provider = normalize_provider(connection.get("provider"))
    handler = resolve_email_handler(provider, connection.get("config"))
    if handler is None:
        return False, "Aucun provider mail actif dans le contrat."
    return handler.is_connected(connection)


def _handler(connection: dict[str, Any]):
    provider = normalize_provider(connection.get("provider"))
    handler = resolve_email_handler(provider, connection.get("config"))
    if handler is None:
        raise HTTPException(status_code=424, detail=f"No email handler configured for provider '{provider}'.")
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
            raise HTTPException(status_code=424, detail=reason or "Email setup required")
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
        "email": data.get("email"),
        "needs_setup": not usable,
        "setup_reason": None if usable else reason,
        "runtime": "hermes-agent",
        "updated_at": data.get("updated_at"),
        "last_error": data.get("last_error"),
    }


@router.get("/status")
async def get_status(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    return await get_status_for_context(module_context(user_id, "email"))


@router.get("/connect/schema")
async def get_connect_schema() -> dict[str, Any]:
    return email_connection_schema()


@router.post("/connect")
async def connect(body: ConnectRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "email")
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
    context = module_context(user_id, "email")
    body = body or ConnectionActionStartRequest()
    provider = _connection_action_provider(body.provider or body.payload.get("provider"))
    handler = resolve_email_action_handler(action_id, provider)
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
    context, actions, action = resolve_action_context(user_id=user_id, module_id="email", state=state)
    if not isinstance(action, dict):
        raise HTTPException(status_code=400, detail="Invalid OAuth state")
    provider = _connection_action_provider(action.get("provider"))
    handler = resolve_email_action_handler(action.get("action_id") or action_id, provider)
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
    connection = {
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
    }
    _save(context, connection)
    await _sync_runtime_credentials(context, connection)
    actions.pop(state, None)
    save_actions(context, actions)
    return redirect_after_action(action, "/email")


@router.post("/test-connection")
async def test_connection(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return await _handler(connection).test_connection(connection)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/disconnect")
async def disconnect(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "email")
    _save(context, {"connected": False, "provider": None, "updated_at": utc_now()})
    return await get_status_for_context(context)


@router.get("/folders")
async def list_folders(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return {"folders": await _handler(connection).list_folders(connection)}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/emails")
@router.get("/search")
async def list_emails(
    q: str | None = Query(None),
    folder: str = Query("INBOX"),
    page: int = Query(1),
    limit: int = Query(20),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        emails, total, has_more = await _fetch_messages_page(
            connection,
            query=q,
            folder=folder,
            page=page,
            limit=limit,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"emails": emails, "total": total, "has_more": has_more, "needs_setup": False}


@router.get("/emails/{email_id}")
async def get_email(email_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return {"email": await _handler(connection).get_message(connection, email_id)}
    except NotImplementedError as exc:
        raise HTTPException(status_code=400, detail="Direct message lookup is not supported for this provider.") from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.put("/emails/{email_id}")
async def update_email(email_id: str, body: UpdateEmailRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return await _handler(connection).update_message(
            connection,
            email_id,
            read=body.read,
            labels=body.labels,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/emails/{email_id}/archive")
async def archive_email(email_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return await _handler(connection).archive_message(connection, email_id)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.delete("/emails/{email_id}")
async def delete_email(email_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return await _handler(connection).delete_message(connection, email_id)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.post("/send")
async def send_email(body: SendRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = await _connection(module_context(user_id, "email"))
    try:
        return await _handler(connection).send_message(
            connection,
            to=body.to,
            subject=body.subject,
            body=body.body,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/summary")
async def summary(
    force: bool = Query(False),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    context = module_context(user_id, "email")
    status = await get_status_for_context(context)
    if status["needs_setup"]:
        return {"needs_setup": True, "unread": 0, "recent": []}
    now = datetime.now(timezone.utc)
    cache = read_json(_summary_cache_path(context), {})
    if not force and isinstance(cache, dict):
        cached_response = cache.get("response")
        if cache.get("date") == now.date().isoformat() and isinstance(cached_response, dict):
            return cached_response | {"cached": True}

    connection = await _connection(context)
    emails, _total, _has_more = await _fetch_messages_page(
        connection,
        query=None,
        folder="INBOX",
        page=1,
        limit=75,
    )
    todays = [email for email in emails if _is_today(email, now)]
    source = todays or emails[:25]
    categories = Counter(_category(email) for email in source)
    top_senders_counter = Counter(_sender_key(email) for email in source)
    top_senders = [
        {"contact": {"name": name, "email": address}, "count": count}
        for (name, address), count in top_senders_counter.most_common(5)
    ]
    overview_count = len(todays) if todays else len(source)
    overview_scope = "aujourd'hui" if todays else "dans les derniers emails chargés"
    signature = _summary_signature(source)
    cache = read_json(_summary_cache_path(context), {})
    digest = None
    if not force and isinstance(cache, dict):
        cached_digest = cache.get("aiDigest")
        if (
            cache.get("date") == now.date().isoformat()
            and cache.get("signature") == signature
            and isinstance(cached_digest, dict)
        ):
            digest = _normalize_digest(cached_digest, _fallback_digest(source, overview_count, overview_scope))
    if digest is None:
        digest = await _generate_daily_digest(
            user_id,
            source,
            overview_count=overview_count,
            overview_scope=overview_scope,
        )

    urgent = digest.get("priorities", {}).get("urgent", [])
    important = digest.get("priorities", {}).get("important", [])
    topics = digest.get("keyTopics", [])
    response = {
        "date": now.isoformat(),
        "needs_setup": False,
        "totalEmails": overview_count,
        "unreadCount": sum(1 for item in source if not _read(item)),
        "urgentCount": len(urgent),
        "importantCount": len(important),
        "categories": dict(categories),
        "topSenders": top_senders,
        "keyTopics": topics,
        "actionItems": [
            item.get("action") or f"Traiter: {item.get('title') or '(Sans objet)'}"
            for item in digest.get("recommendedActions", [])[:3]
        ],
        "aiDigest": digest,
        "unread": sum(1 for item in source if not _read(item)),
        "recent": emails[:5],
    }
    write_json(
        _summary_cache_path(context),
        {
            "date": now.date().isoformat(),
            "created_at": now.isoformat(),
            "signature": signature,
            "aiDigest": digest,
            "response": response,
        },
    )
    return response


@router.post("/ai/summarize")
async def summarize_ai(body: SummarizeRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    content = body.content
    if body.email_id and not content:
        content = json.dumps((await get_email(body.email_id, user_id)).get("email", {}), ensure_ascii=False)
    prompt = f"Résume cet email de façon claire et utile pour un employé de bureau:\n\n{content or ''}"
    result = await run_module_prompt(user_id, "email", prompt, session_key="email")
    return {"content": result}


@router.post("/ai/suggest-reply")
async def suggest_reply_ai(body: SuggestReplyRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    email_content = ""
    if body.email_id:
        email_content = json.dumps((await get_email(body.email_id, user_id)).get("email", {}), ensure_ascii=False)
    prompt = (
        "Propose une réponse d'email professionnelle et concise.\n"
        f"Ton: {body.tone or 'professionnel'}\n"
        f"Instructions: {body.instructions or ''}\n"
        f"Email source: {email_content}"
    )
    result = await run_module_prompt(user_id, "email", prompt, session_key="email")
    return {"content": result}


@router.post("/ai/freeform")
async def freeform_ai(body: FreeformRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    try:
        result = await run_module_prompt(user_id, "email", body.prompt, session_key="email-assistant-v5")
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"content": result}


@router.get("/analytics")
async def analytics(
    period: str = Query("week"),
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    data = await summary(user_id=user_id)
    recent = data.get("recent", [])
    period_days = {"day": 1, "week": 7, "month": 30}.get(period, 7)
    cutoff = datetime.now(timezone.utc) - timedelta(days=period_days)
    context = module_context(user_id, "email")
    connection = await _connection(context, require=False)
    emails_page: list[dict[str, Any]] = []
    if not data.get("needs_setup", False):
        emails_page, _total, _has_more = await _fetch_messages_page(
            connection,
            query=None,
            folder="INBOX",
            page=1,
            limit=75,
        )
    emails = [
        item for item in emails_page
        if _email_date(item.get("date")) >= cutoff
    ]
    contacts = Counter(_sender_key(email) for email in emails)
    categories = Counter(_category(email) for email in emails)
    return {
        "period": period if period in {"day", "week", "month"} else "week",
        "needs_setup": data.get("needs_setup", False),
        "totalReceived": len(emails),
        "totalSent": 0,
        "avgResponseTime": 0,
        "peakHours": [],
        "topContacts": [
            {"contact": {"name": name, "email": address}, "sent": 0, "received": count}
            for (name, address), count in contacts.most_common(5)
        ],
        "categoryBreakdown": [
            {"category": category, "count": count}
            for category, count in categories.most_common()
        ],
        "unread": data.get("unread", 0),
        "recent_count": len(recent),
        "provider": (await get_status_for_context(context)).get("provider"),
    }
