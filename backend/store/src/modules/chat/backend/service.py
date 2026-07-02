from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from srcs.config import settings
from srcs.core.auth import get_user_id
from srcs.core.modules import UserModuleContext, module_context, run_due_cleanups
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json
from modules.agent import build_runtime_instructions, module_runtime_toolsets
from srcs.runtime.process.manager import get_process_manager


router = APIRouter(prefix="/m/chat", tags=["chat"])
logger = logging.getLogger(__name__)

_STREAM_QUEUE_SIZE = 256
_RUN_RETENTION_SECONDS = 90.0

CHAT_ATTACHMENT_INSTRUCTIONS = (
    "The current user turn includes files that were uploaded into the user's OpenCode workspace. "
    "Use opencode_run for reading, inspecting, editing, creating, deleting, converting, or validating those attached "
    "local files or any files derived from them. Keep web research, current facts, account actions, RSS, email, "
    "calendar, and product orchestration in Hermes/native tools; delegate only bounded local workspace file/code/document "
    "operations to OpenCode. Inspect opencode_run results before reporting success."
)
class ChatAttachment(BaseModel):
    id: str
    name: str
    path: str
    size: int = 0
    content_type: str | None = None


class ChatMessageRequest(BaseModel):
    message: str
    session_key: str | None = None
    turn_id: str | None = None
    attachments: list[ChatAttachment] = Field(default_factory=list)


class CreateConversationRequest(BaseModel):
    title: str | None = None


class RenameConversationRequest(BaseModel):
    title: str


def _sse(event: str, payload: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


@dataclass
class _ChatRunState:
    task: asyncio.Task[None] | None = None
    subscribers: set[asyncio.Queue[str]] = field(default_factory=set)
    session_key: str = ""
    turn_id: str | None = None
    reply: str = ""
    saw_delta: bool = False
    status: str = "Thinking..."
    terminal: bool = False
    ok: bool = False
    error_detail: str | None = None


_RUNS: dict[tuple[str, str], _ChatRunState] = {}
_RUNS_LOCK = asyncio.Lock()


def _run_key(user_id: str, session_key: str) -> tuple[str, str]:
    return (str(user_id), str(session_key))


def _snapshot_frames(state: _ChatRunState) -> list[str]:
    frames = [
        _sse("session", {"session_key": state.session_key, "turn_id": state.turn_id}),
        _sse("thinking", {"status": state.status, "session_key": state.session_key}),
    ]
    if state.reply:
        frames.append(_sse("reply_replace", {"reply": state.reply, "session_key": state.session_key}))
    if state.terminal:
        if state.error_detail:
            frames.append(
                _sse(
                    "error",
                    {
                        "detail": state.error_detail,
                        "reply": state.reply,
                        "session_key": state.session_key,
                    },
                )
            )
        else:
            frames.append(_sse("done", {"ok": state.ok, "session_key": state.session_key}))
    return frames


def _broadcast(key: tuple[str, str], frame: str) -> None:
    state = _RUNS.get(key)
    if not state:
        return
    for queue in list(state.subscribers):
        try:
            queue.put_nowait(frame)
        except asyncio.QueueFull:
            logger.warning("Chat stream queue full for %s; dropping frame", key)


async def _cleanup_run_later(key: tuple[str, str]) -> None:
    await asyncio.sleep(_RUN_RETENTION_SECONDS)
    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state and state.terminal:
            _RUNS.pop(key, None)


def _opencode_workspace_dir(user_id: str) -> Path:
    return settings.state_path / "users" / str(user_id) / "opencode" / "workspace"


def _safe_workspace_filename(filename: str) -> str:
    stem = Path(filename or "attachment").stem
    suffix = Path(filename or "").suffix
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or "attachment"
    safe_suffix = re.sub(r"[^A-Za-z0-9.]+", "", suffix)[:24]
    return f"{safe_stem}{safe_suffix}"


def _safe_workspace_segment(value: str, fallback: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", value or "").strip("._")
    return safe[:80] or fallback


def _attachment_prompt(message: str, attachments: list[ChatAttachment]) -> str:
    text = message.strip() or "Analyse les fichiers joints."
    if not attachments:
        return text
    lines = [
        text,
        "",
        "Fichiers joints disponibles dans le workspace OpenCode:",
    ]
    for attachment in attachments:
        lines.append(
            f"- {attachment.name}: {attachment.path} ({attachment.size} octets)"
        )
    return "\n".join(lines)


def _prompt_for_request(context: UserModuleContext, session_key: str, message: str, attachments: list[ChatAttachment]) -> str:
    del context, session_key
    return _attachment_prompt(message, attachments)


async def _runtime_for_request(
    context: UserModuleContext,
    session_key: str,
    message: str,
    attachments: list[ChatAttachment],
) -> tuple[str, list[str]]:
    user_id = context.user_id
    prompt = _prompt_for_request(context, session_key, message, attachments)
    instructions = await build_runtime_instructions(user_id, "chat", prompt)
    toolsets = module_runtime_toolsets("chat")
    if attachments:
        instructions = "\n\n".join([instructions, CHAT_ATTACHMENT_INSTRUCTIONS])
        if "opencode" not in toolsets:
            toolsets = [*toolsets, "opencode"]
    return instructions, toolsets


def _store_path(context: UserModuleContext):
    return context.root / "conversations.json"


def _history_path(context: UserModuleContext, session_key: str):
    return context.path("history", f"{session_key}.json")


def _history_root(context: UserModuleContext) -> Path:
    path = context.root / "history"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _load_conversations(context: UserModuleContext) -> dict:
    return read_json(_store_path(context), {})


def _save_conversations(context: UserModuleContext, payload: dict) -> None:
    write_json(_store_path(context), payload)


def _upsert_conversation(context: UserModuleContext, session_key: str, title: str | None = None) -> dict:
    data = _load_conversations(context)
    now = utc_now()
    current = data.get(session_key) if isinstance(data.get(session_key), dict) else {}
    item = {
        "id": session_key,
        "title": current.get("title") or title or "New chat",
        "created_at": current.get("created_at") or now,
        "updated_at": now,
        "has_messages": True,
    }
    data[session_key] = item
    _save_conversations(context, data)
    return item


def _append_history(context: UserModuleContext, session_key: str, role: str, content: str) -> None:
    path = _history_path(context, session_key)
    history = read_json(path, [])
    history.append({"role": role, "content": content, "timestamp": utc_now()})
    write_json(path, history)


def _parse_timestamp(value: str | None) -> datetime | None:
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


async def run_retention_cleanup(context: UserModuleContext, policy: dict) -> dict:
    try:
        retention_days = int(policy.get("conversation_retention_days") or 90)
    except (TypeError, ValueError):
        retention_days = 90
    retention_days = max(1, retention_days)
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)

    data = _load_conversations(context)
    if not isinstance(data, dict):
        data = {}
    kept: dict[str, dict] = {}
    removed_ids: list[str] = []
    for session_key, payload in data.items():
        if not isinstance(payload, dict):
            removed_ids.append(str(session_key))
            continue
        last_activity = _parse_timestamp(
            str(payload.get("updated_at") or payload.get("last_message_at") or payload.get("created_at") or "")
        )
        if last_activity is not None and last_activity < cutoff:
            removed_ids.append(str(session_key))
            continue
        kept[str(session_key)] = payload
    if len(kept) != len(data):
        _save_conversations(context, kept)
    removed_history_files = 0
    for session_key in removed_ids:
        history_path = _history_path(context, session_key)
        if history_path.exists():
            history_path.unlink(missing_ok=True)
            removed_history_files += 1
    orphan_history_removed = 0
    for history_file in _history_root(context).glob("*.json"):
        session_key = history_file.stem
        if session_key not in kept:
            history_file.unlink(missing_ok=True)
            orphan_history_removed += 1
    return {
        "conversation_retention_days": retention_days,
        "conversations_removed": len(removed_ids),
        "history_files_removed": removed_history_files,
        "orphan_history_files_removed": orphan_history_removed,
        "kept_conversations": len(kept),
    }


@router.post("/warmup")
async def warmup_runtime(user_id: str = Depends(get_user_id)) -> dict:
    from srcs.runtime.process.manager import get_process_manager

    handle = await get_process_manager().get_or_start(user_id)
    return {"ready": handle.ready, "status": get_process_manager().status(user_id)}


@router.post("/attachments")
async def upload_attachments(
    files: list[UploadFile] = File(...),
    session_key: str | None = Form(None),
    user_id: str = Depends(get_user_id),
) -> dict:
    if not files:
        raise HTTPException(status_code=400, detail="No files provided")

    session_segment = _safe_workspace_segment(session_key or safe_id("chat"), "chat")
    upload_segment = safe_id("upload")
    root = _opencode_workspace_dir(user_id) / "chat" / session_segment / upload_segment
    root.mkdir(parents=True, exist_ok=True)

    attachments: list[dict] = []
    for index, upload in enumerate(files, start=1):
        filename = _safe_workspace_filename(upload.filename or f"attachment-{index}")
        destination = root / filename
        if destination.exists():
            destination = root / f"{destination.stem}-{index}{destination.suffix}"
        try:
            with destination.open("wb") as handle:
                shutil.copyfileobj(upload.file, handle)
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to store attachment: {filename}") from exc
        finally:
            await upload.close()

        relative_path = destination.relative_to(_opencode_workspace_dir(user_id)).as_posix()
        attachments.append(
            {
                "id": safe_id("att"),
                "name": upload.filename or filename,
                "path": relative_path,
                "size": destination.stat().st_size,
                "content_type": upload.content_type,
            }
        )
    return {"attachments": attachments}


async def send_message_for_context(context: UserModuleContext, body: ChatMessageRequest) -> dict:
    user_id = context.user_id
    session_key = body.session_key or safe_id("chat")
    title = " ".join(body.message.split())[:60] or "New chat"
    _upsert_conversation(context, session_key, title)
    _append_history(context, session_key, "user", body.message)
    try:
        prompt = _prompt_for_request(context, session_key, body.message, body.attachments)
        instructions, toolsets = await _runtime_for_request(context, session_key, body.message, body.attachments)
        reply = await get_process_manager().complete(
            user_id,
            prompt,
            instructions=instructions,
            session_key=session_key,
            timeout_seconds=180.0,
            toolsets=toolsets,
        )
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    _append_history(context, session_key, "assistant", reply)
    return {"reply": reply, "session_key": session_key, "conversation": _upsert_conversation(context, session_key)}


@router.post("/send")
async def send_message(body: ChatMessageRequest, user_id: str = Depends(get_user_id)) -> dict:
    return await send_message_for_context(module_context(user_id, "chat"), body)


async def _execute_chat_run(user_id: str, body: ChatMessageRequest, session_key: str) -> None:
    key = _run_key(user_id, session_key)
    context = module_context(user_id, "chat")
    title = " ".join(body.message.split())[:60] or "New chat"
    prompt = _prompt_for_request(context, session_key, body.message, body.attachments)
    state = _RUNS.get(key)
    reply = ""
    final_text = ""
    saw_delta = False

    try:
        _upsert_conversation(context, session_key, title)
        _append_history(context, session_key, "user", body.message)
        instructions, toolsets = await _runtime_for_request(context, session_key, body.message, body.attachments)

        if state:
            state.status = "Thinking..."
        _broadcast(key, _sse("session", {"session_key": session_key, "turn_id": body.turn_id}))
        _broadcast(key, _sse("thinking", {"status": "Thinking...", "session_key": session_key}))

        async for item in get_process_manager().stream_complete(
            user_id,
            prompt,
            instructions=instructions,
            session_key=session_key,
            timeout_seconds=180.0,
            toolsets=toolsets,
        ):
            item_type = str(item.get("type") or "")
            if item_type == "delta":
                delta = str(item.get("delta") or "")
                if not delta:
                    continue
                saw_delta = True
                reply += delta
                if state:
                    state.reply = reply
                    state.saw_delta = True
                    state.status = "Responding..."
                _broadcast(
                    key,
                    _sse(
                        "reply_delta",
                        {
                            "delta": delta,
                            "reply": reply,
                            "session_key": session_key,
                        },
                    ),
                )
                continue

            if item_type == "text_done":
                text = str(item.get("text") or "")
                if text:
                    final_text = text
                continue

            if item_type == "completed":
                text = str(item.get("text") or "")
                if text:
                    final_text = text
                continue

            if item_type in {"tool_call", "tool_output"}:
                tool_id = str(item.get("id") or "")
                phase = str(item.get("phase") or "running")
                tool_name = str(item.get("name") or "Tool")
                event_name = "tool_call_update" if item_type == "tool_output" or phase == "completed" else "tool_call"
                if state:
                    state.status = f"{tool_name}..."
                _broadcast(
                    key,
                    _sse(
                        event_name,
                        {
                            "id": tool_id,
                            "name": tool_name,
                            "input": item.get("input"),
                            "output": item.get("output"),
                            "status": "completed" if phase == "completed" else "running",
                            "session_key": session_key,
                        },
                    ),
                )
                continue

            if item_type == "error":
                raise RuntimeError(str(item.get("detail") or "Hermes stream failed."))

        if final_text and final_text != reply:
            reply = final_text
            if state:
                state.reply = reply
                state.saw_delta = saw_delta
                state.status = "Responding..."
            _broadcast(
                key,
                _sse(
                    "reply_replace" if saw_delta else "reply",
                    {"reply": reply, "session_key": session_key},
                ),
            )

        if reply:
            _append_history(context, session_key, "assistant", reply)
        _upsert_conversation(context, session_key)
        if state:
            state.reply = reply
            state.terminal = True
            state.ok = True
            state.status = "Ready"
        _broadcast(key, _sse("done", {"ok": True, "session_key": session_key}))
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("Chat run crashed for %s: %s", session_key, exc, exc_info=True)
        if reply:
            _append_history(context, session_key, "assistant", reply)
        detail = str(exc)
        if state:
            state.reply = reply
            state.terminal = True
            state.ok = False
            state.error_detail = detail
            state.status = "Error"
        _broadcast(key, _sse("error", {"detail": detail, "reply": reply, "session_key": session_key}))
    finally:
        if state:
            state.terminal = True
        asyncio.create_task(_cleanup_run_later(key))


async def _subscribe_chat_run(
    user_id: str,
    session_key: str,
    body: ChatMessageRequest | None = None,
) -> tuple[asyncio.Queue[str], list[str]]:
    key = _run_key(user_id, session_key)
    queue: asyncio.Queue[str] = asyncio.Queue(maxsize=_STREAM_QUEUE_SIZE)

    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        snapshot: list[str] = []
        if body is not None and (state is None or state.terminal):
            state = _ChatRunState(session_key=session_key, turn_id=body.turn_id)
            state.subscribers.add(queue)
            _RUNS[key] = state
            state.task = asyncio.create_task(_execute_chat_run(user_id, body, session_key))
            return queue, []

        if state is not None:
            state.subscribers.add(queue)
            snapshot = _snapshot_frames(state)
            return queue, snapshot

    return queue, []


async def _unsubscribe_chat_run(user_id: str, session_key: str, queue: asyncio.Queue[str]) -> None:
    key = _run_key(user_id, session_key)
    async with _RUNS_LOCK:
        state = _RUNS.get(key)
        if state:
            state.subscribers.discard(queue)


async def stream_message_for_context(context: UserModuleContext, body: ChatMessageRequest) -> StreamingResponse:
    user_id = context.user_id
    async def events() -> AsyncIterator[str]:
        session_key = body.session_key or safe_id("chat")
        queue, snapshot = await _subscribe_chat_run(user_id, session_key, body)
        try:
            for frame in snapshot:
                yield frame
                if frame.startswith("event: done\n") or frame.startswith("event: error\n"):
                    return
            while True:
                frame = await queue.get()
                yield frame
                if frame.startswith("event: done\n") or frame.startswith("event: error\n"):
                    return
        finally:
            await _unsubscribe_chat_run(user_id, session_key, queue)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/stream")
async def stream_message(body: ChatMessageRequest, user_id: str = Depends(get_user_id)) -> StreamingResponse:
    return await stream_message_for_context(module_context(user_id, "chat"), body)


@router.get("/stream")
async def stream_session(
    session_key: str | None = Query(None),
    user_id: str = Depends(get_user_id),
) -> StreamingResponse:
    context = module_context(user_id, "chat")
    async def events() -> AsyncIterator[str]:
        if not session_key:
            yield _sse("history", {"messages": [], "session_key": None})
            return

        payload = await get_history_for_context(context, session_key=session_key, limit=50)
        yield "event: history\n"
        yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

        queue, snapshot = await _subscribe_chat_run(user_id, session_key, None)
        if not snapshot:
            return

        try:
            for frame in snapshot:
                yield frame
                if frame.startswith("event: done\n") or frame.startswith("event: error\n"):
                    return
            while True:
                frame = await queue.get()
                yield frame
                if frame.startswith("event: done\n") or frame.startswith("event: error\n"):
                    return
        finally:
            await _unsubscribe_chat_run(user_id, session_key, queue)

    return StreamingResponse(events(), media_type="text/event-stream")


async def list_conversations_for_context(context: UserModuleContext) -> dict:
    await run_due_cleanups(context.user_id, module_ids=["chat"])
    data = _load_conversations(context)
    items = [item for item in data.values() if isinstance(item, dict)]
    items.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
    return {"conversations": items}


@router.get("/conversations")
async def list_conversations(user_id: str = Depends(get_user_id)) -> dict:
    return await list_conversations_for_context(module_context(user_id, "chat"))


async def create_conversation_for_context(context: UserModuleContext, body: CreateConversationRequest) -> dict:
    await run_due_cleanups(context.user_id, module_ids=["chat"])
    session_key = safe_id("chat")
    conversation = _upsert_conversation(context, session_key, body.title or "New chat")
    conversation["has_messages"] = False
    data = _load_conversations(context)
    data[session_key] = conversation
    _save_conversations(context, data)
    return conversation


@router.post("/conversations")
async def create_conversation(body: CreateConversationRequest, user_id: str = Depends(get_user_id)) -> dict:
    return await create_conversation_for_context(module_context(user_id, "chat"), body)


async def rename_conversation_for_context(
    context: UserModuleContext,
    conversation_id: str,
    body: RenameConversationRequest,
) -> dict:
    data = _load_conversations(context)
    if conversation_id not in data:
        raise HTTPException(status_code=404, detail="Conversation not found")
    data[conversation_id]["title"] = body.title
    data[conversation_id]["updated_at"] = utc_now()
    _save_conversations(context, data)
    return data[conversation_id]


@router.patch("/conversations/{conversation_id}")
async def rename_conversation(
    conversation_id: str,
    body: RenameConversationRequest,
    user_id: str = Depends(get_user_id),
) -> dict:
    return await rename_conversation_for_context(module_context(user_id, "chat"), conversation_id, body)


async def delete_conversation_for_context(context: UserModuleContext, conversation_id: str) -> dict:
    data = _load_conversations(context)
    data.pop(conversation_id, None)
    _save_conversations(context, data)
    _history_path(context, conversation_id).unlink(missing_ok=True)
    return {"ok": True}


@router.delete("/conversations/{conversation_id}")
async def delete_conversation(conversation_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return await delete_conversation_for_context(module_context(user_id, "chat"), conversation_id)


async def get_history_for_context(
    context: UserModuleContext,
    session_key: str | None = Query(None),
    limit: int = Query(50),
) -> dict:
    await run_due_cleanups(context.user_id, module_ids=["chat"])
    if not session_key:
        return {"messages": [], "session_key": None, "active_run": False}
    history = read_json(_history_path(context, session_key), [])
    state = _RUNS.get(_run_key(context.user_id, session_key))
    return {
        "messages": history[-max(1, limit):],
        "session_key": session_key,
        "active_run": bool(state and not state.terminal),
    }


@router.get("/history")
async def get_history(
    session_key: str | None = Query(None),
    limit: int = Query(50),
    user_id: str = Depends(get_user_id),
) -> dict:
    return await get_history_for_context(module_context(user_id, "chat"), session_key=session_key, limit=limit)
