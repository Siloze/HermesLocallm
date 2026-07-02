from __future__ import annotations

import mimetypes
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field

from srcs.core.auth import get_user_id
from srcs.core.modules import UserModuleContext, module_context
from srcs.core.rag import browse_rag_source_files, format_hits_for_humans, query_rag, upload_file_to_rag
from srcs.core.modules.shared.storage import count_files, dir_size, read_json, safe_id, utc_now, write_json
from modules.agent import run_module_prompt
from srcs.skill_handlers.knowledge.registry import (
    knowledge_connection_schema,
    resolve_knowledge_action_handler,
    resolve_knowledge_handler,
)
from srcs.skill_handlers.registry_utils import sync_runtime_credentials_for_handler

router = APIRouter(prefix="/m/knowledge", tags=["knowledge"])

_MANUAL_SOURCE_IDS = {"manual", "manual_uploads", "manual-uploads", "uploads", "local"}


class ConnectionRequest(BaseModel):
    provider: str
    name: str | None = None
    access_token: str | None = Field(None, alias="accessToken")
    refresh_token: str | None = Field(None, alias="refreshToken")
    config: dict[str, Any] = Field(default_factory=dict)

    model_config = {"populate_by_name": True}


class OAuthStartRequest(BaseModel):
    name: str | None = None
    scopes: list[str] | None = None
    redirect_uri: str | None = None
    return_url: str | None = None
    config: dict[str, Any] = Field(default_factory=dict)


class AssistRequest(BaseModel):
    prompt: str
    connection_ids: list[str] = Field(default_factory=list)
    upload_ids: list[str] = Field(default_factory=list)


def _uploads_path(context: UserModuleContext) -> Path:
    return context.path("uploads.json")


def _connections_path(context: UserModuleContext) -> Path:
    return context.path("connections.json")


def _actions_path(context: UserModuleContext) -> Path:
    return context.path("oauth_actions.json")


def _files_root(context: UserModuleContext) -> Path:
    path = context.root / "files"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _normalize_source_id(source_id: str | None) -> str:
    return (source_id or "").strip().strip("/")


def _is_manual_source(source_id: str | None) -> bool:
    return _normalize_source_id(source_id).lower() in _MANUAL_SOURCE_IDS


def _load_uploads(context: UserModuleContext) -> dict[str, Any]:
    data = read_json(_uploads_path(context), {})
    return data if isinstance(data, dict) else {}


def _save_uploads(context: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_uploads_path(context), payload)


def _load_connections(context: UserModuleContext) -> dict[str, Any]:
    data = read_json(_connections_path(context), {})
    return data if isinstance(data, dict) else {}


def _save_connections(context: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_connections_path(context), payload)


def _load_actions(context: UserModuleContext) -> dict[str, Any]:
    data = read_json(_actions_path(context), {})
    return data if isinstance(data, dict) else {}


def _save_actions(context: UserModuleContext, payload: dict[str, Any]) -> None:
    write_json(_actions_path(context), payload)


def _public_connection(connection: dict[str, Any]) -> dict[str, Any]:
    public = {
        key: value
        for key, value in connection.items()
        if key not in {"access_token", "accessToken", "refresh_token", "refreshToken", "token_type", "scope", "scopes", "expires_in"}
    }
    public["enabled"] = connection.get("enabled", connection.get("status") != "disabled")
    return public


def _handler_for_connection(connection: dict[str, Any]):
    provider = str(connection.get("source_provider") or connection.get("provider") or "")
    return resolve_knowledge_handler(provider, connection.get("config"))


async def _refresh_and_sync_connection(context: UserModuleContext, connection: dict[str, Any]) -> dict[str, Any]:
    handler = _handler_for_connection(connection)
    if handler is None:
        return connection
    refreshed = await handler.refresh_connection(connection)
    if refreshed != connection:
        refreshed["connected"] = True
        refreshed["updated_at"] = utc_now()
        data = _load_connections(context)
        data[str(refreshed.get("id") or connection.get("id"))] = refreshed
        _save_connections(context, data)
        connection = refreshed
    await sync_runtime_credentials_for_handler(user_id=context.user_id, handler=handler, connection=connection)
    return connection


def _manual_file_entries(context: UserModuleContext, path: str = "", recursive: bool = False) -> list[dict[str, Any]]:
    uploads = _load_uploads(context)
    base = _files_root(context).resolve()
    requested = (path or "").strip().strip("/")
    entries: list[dict[str, Any]] = []
    for item in uploads.values():
        if not isinstance(item, dict):
            continue
        file_path = Path(item.get("path") or "")
        try:
            resolved = file_path.resolve()
            relative = resolved.relative_to(base).as_posix()
        except Exception:
            relative = str(item.get("filename") or item.get("name") or file_path.name)
        if requested:
            if recursive:
                if not relative.startswith(f"{requested}/") and relative != requested:
                    continue
            elif Path(relative).parent.as_posix().strip(".") != requested:
                continue
        entries.append(
            {
                "path": relative,
                "name": str(item.get("filename") or item.get("name") or file_path.name),
                "isDir": False,
                "is_dir": False,
                "size": item.get("size"),
                "mod_time": item.get("updated_at") or item.get("created_at"),
                "mime_type": item.get("mime_type"),
                "rag_document_id": item.get("rag_document_id"),
                "rag_status": item.get("rag_status"),
            }
        )
    entries.sort(key=lambda entry: str(entry.get("name") or "").lower())
    return entries


async def _browse_source_files(
    context: UserModuleContext,
    connection_id: str,
    *,
    path: str = "",
    recursive: bool = False,
) -> dict[str, Any]:
    normalized_connection_id = _normalize_source_id(connection_id)
    source_id = "manual" if _is_manual_source(normalized_connection_id) else normalized_connection_id
    rag_result = await browse_rag_source_files(
        source_id,
        user_id=context.user_id,
        path=path,
        recursive=recursive,
        raise_on_error=False,
    )
    rag_items = rag_result.get("items") if isinstance(rag_result, dict) else None
    if isinstance(rag_items, list) and rag_items:
        return rag_result

    if _is_manual_source(normalized_connection_id):
        items = _manual_file_entries(context, path=path, recursive=recursive)
        return {"source_id": "manual", "path": path, "items": items, "files": items, "count": len(items)}

    connection = _load_connections(context).get(normalized_connection_id)
    files = connection.get("files", []) if isinstance(connection, dict) else []
    return {
        "source_id": normalized_connection_id,
        "path": path,
        "items": files if isinstance(files, list) else [],
        "files": files if isinstance(files, list) else [],
        "count": len(files) if isinstance(files, list) else 0,
    }


@router.get("/stats")
async def stats(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    root = context.root
    uploads = _load_uploads(context)
    connections = _load_connections(context)
    return {
        "uploads": len(uploads),
        "connections": len(connections),
        "knowledgeDocs": len(uploads),
        "connectorSources": len(connections),
        "bytes": dir_size(root),
        "files": count_files(root),
        "runtime": "hermes-agent",
    }


@router.get("/uploads")
async def uploads(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    items = list(_load_uploads(module_context(user_id, "knowledge")).values())
    items.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
    return {"uploads": items}


@router.post("/upload")
async def upload(file: UploadFile = File(...), user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    content = await file.read()
    upload_id = safe_id("upload")
    filename = Path(file.filename or "untitled").name
    content_type = file.content_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    rag_payload = await upload_file_to_rag(
        filename,
        content,
        user_id=context.user_id,
        content_type=content_type,
        raise_on_error=False,
    )
    rag_document = rag_payload.get("document") if isinstance(rag_payload.get("document"), dict) else {}
    target = _files_root(context) / upload_id / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    item = {
        "id": upload_id,
        "name": filename,
        "filename": filename,
        "size": len(content),
        "mime_type": content_type,
        "path": str(target),
        "rag_document_id": rag_document.get("id") or rag_payload.get("document_id"),
        "rag_job_id": rag_payload.get("job_id") or rag_payload.get("jobId"),
        "rag_status": "submitted" if rag_payload else "local",
        "chunk_count": rag_document.get("chunk_count") or rag_payload.get("chunk_count"),
        "created_at": utc_now(),
        "updated_at": utc_now(),
    }
    data = _load_uploads(context)
    data[upload_id] = item
    _save_uploads(context, data)
    return item


@router.get("/uploads/{upload_id}/download")
async def download_upload(upload_id: str, user_id: str = Depends(get_user_id)):
    item = _load_uploads(module_context(user_id, "knowledge")).get(upload_id)
    if not item:
        raise HTTPException(status_code=404, detail="Upload not found")
    path = Path(item.get("path") or "")
    if not path.exists():
        raise HTTPException(status_code=404, detail="Upload file not found")
    return FileResponse(path, filename=item.get("filename") or path.name)


@router.get("/connections")
async def connections(user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    return {"connections": [_public_connection(item) for item in _load_connections(module_context(user_id, "knowledge")).values() if isinstance(item, dict)]}


@router.get("/connect/schema")
async def connect_schema() -> dict[str, Any]:
    return knowledge_connection_schema()


@router.post("/connections")
async def create_connection(body: ConnectionRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    connections_data = _load_connections(context)
    connection_id = safe_id("conn")
    handler = resolve_knowledge_handler(body.provider, body.config)
    connection = {
        "id": connection_id,
        "provider": handler.ui_provider if handler is not None and handler.ui_provider else body.provider,
        "source_provider": handler.provider if handler is not None else body.provider,
        "name": body.name or body.provider,
        "access_token": body.access_token or body.config.get("access_token") or body.config.get("accessToken"),
        "refresh_token": body.refresh_token or body.config.get("refresh_token") or body.config.get("refreshToken"),
        "config": body.config,
        "status": "configured",
        "connected": True,
        "files": [],
        "created_at": utc_now(),
        "updated_at": utc_now(),
    }
    if handler is not None:
        usable, reason = handler.is_connected(connection)
        if not usable:
            connection["connected"] = False
            connection["last_error"] = reason
            connections_data[connection_id] = connection
            _save_connections(context, connections_data)
            raise HTTPException(status_code=400, detail=reason or "Knowledge source setup required")
    connections_data[connection_id] = connection
    _save_connections(context, connections_data)
    if handler is not None:
        await sync_runtime_credentials_for_handler(user_id=context.user_id, handler=handler, connection=connection)
    return _public_connection(connection)


@router.delete("/connections/{connection_id}")
async def delete_connection(connection_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    data = _load_connections(context)
    data.pop(connection_id, None)
    _save_connections(context, data)
    return {"ok": True}


@router.post("/connections/{connection_id}/sync")
async def sync_connection(connection_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    data = _load_connections(context)
    connection = data.get(connection_id)
    if not connection:
        raise HTTPException(status_code=404, detail="Connection not found")
    handler = _handler_for_connection(connection)
    if handler is not None:
        try:
            connection = await _refresh_and_sync_connection(context, connection)
            listing = await handler.list_files(connection, recursive=True)
        except RuntimeError as exc:
            connection["status"] = "error"
            connection["last_error"] = str(exc)
            connection["updated_at"] = utc_now()
            data[connection_id] = connection
            _save_connections(context, data)
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        files = listing.get("items") if isinstance(listing, dict) else []
        indexed = []
        skipped = []
        for item in files if isinstance(files, list) else []:
            if item.get("isDir") or item.get("is_dir"):
                continue
            size = item.get("size")
            if isinstance(size, int) and size > 10_000_000:
                skipped.append({"id": item.get("id") or item.get("path"), "reason": "too_large"})
                continue
            if len(indexed) >= 20:
                skipped.append({"id": item.get("id") or item.get("path"), "reason": "sync_limit"})
                continue
            file_id = str(item.get("id") or item.get("path") or "")
            if not file_id:
                continue
            try:
                filename, content, content_type = await handler.download_file(connection, file_id)
                rag_payload = await upload_file_to_rag(filename, content, user_id=context.user_id, content_type=content_type, raise_on_error=False)
                indexed.append({"id": file_id, "name": filename, "rag_status": "submitted" if rag_payload else "local"})
            except Exception as exc:
                skipped.append({"id": file_id, "reason": str(exc)[:200]})
        connection["files"] = files
        connection["status"] = "synced"
        connection["last_sync_at"] = utc_now()
        connection["sync_summary"] = {"files": len(files) if isinstance(files, list) else 0, "indexed": len(indexed), "skipped": skipped[:20]}
        data[connection_id] = connection
        _save_connections(context, data)
        return {"ok": True, "connection": _public_connection(connection), "indexed": indexed, "skipped": skipped}
    connection["status"] = "synced"
    connection["last_sync_at"] = utc_now()
    data[connection_id] = connection
    _save_connections(context, data)
    return {"ok": True, "connection": _public_connection(connection)}


@router.get("/connections/{connection_id}/files")
async def connection_files(
    connection_id: str,
    path: str = "",
    recursive: bool = False,
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    normalized_connection_id = _normalize_source_id(connection_id)
    if _is_manual_source(normalized_connection_id):
        return await _browse_source_files(context, normalized_connection_id, path=path, recursive=recursive)

    if normalized_connection_id not in _load_connections(context):
        rag_result = await browse_rag_source_files(
            normalized_connection_id,
            user_id=context.user_id,
            path=path,
            recursive=recursive,
            raise_on_error=False,
        )
        if rag_result.get("items"):
            return rag_result
        raise HTTPException(status_code=404, detail="Connection not found")
    connection = _load_connections(context)[normalized_connection_id]
    handler = _handler_for_connection(connection)
    if handler is not None:
        try:
            connection = await _refresh_and_sync_connection(context, connection)
            return await handler.list_files(connection, path=path, recursive=recursive)
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
    return await _browse_source_files(context, normalized_connection_id, path=path, recursive=recursive)


@router.post("/connections/{connection_id}/groups/{group_id}/memberships/sync")
async def sync_group_memberships(connection_id: str, group_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = _load_connections(module_context(user_id, "knowledge")).get(connection_id)
    if not connection:
        raise HTTPException(status_code=404, detail="Connection not found")
    return {"ok": True, "connection_id": connection_id, "group_id": group_id, "synced_at": utc_now()}


@router.delete("/connections/{connection_id}/groups/{group_id}")
async def delete_group(connection_id: str, group_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = _load_connections(module_context(user_id, "knowledge")).get(connection_id)
    if not connection:
        raise HTTPException(status_code=404, detail="Connection not found")
    return {"ok": True, "connection_id": connection_id, "group_id": group_id}


@router.post("/connections/{connection_id}/outbox/publish")
async def publish_outbox(connection_id: str, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    connection = _load_connections(module_context(user_id, "knowledge")).get(connection_id)
    if not connection:
        raise HTTPException(status_code=404, detail="Connection not found")
    return {"ok": True, "published_at": utc_now(), "connection": connection}


@router.post("/oauth/{provider}/start")
async def oauth_start(provider: str, body: OAuthStartRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    handler = resolve_knowledge_handler(provider, body.config)
    if handler is None:
        raise HTTPException(status_code=400, detail=f"Knowledge provider '{provider}' is not supported by active handlers.")
    action_id = getattr(handler, "oauth_action_id", "")
    action_handler = resolve_knowledge_action_handler(action_id, provider)
    if action_handler is None:
        raise HTTPException(status_code=400, detail=f"Knowledge provider '{provider}' does not support OAuth.")
    redirect_uri = (body.redirect_uri or "").strip()
    if not redirect_uri:
        raise HTTPException(status_code=400, detail="redirect_uri is required")
    state = safe_id("oauth")
    actions = _load_actions(context)
    actions[state] = {
        "provider": provider,
        "action_id": action_id,
        "name": body.name or handler.name,
        "redirect_uri": redirect_uri,
        "return_url": (body.return_url or "").strip() or None,
        "created_at": utc_now(),
    }
    _save_actions(context, actions)
    try:
        return await action_handler.start_connection_action(
            action_id=action_id,
            user_id=context.user_id,
            provider=provider,
            payload=body.config,
            redirect_uri=redirect_uri,
            return_url=actions[state].get("return_url") or "",
            state=state,
        )
    except RuntimeError as exc:
        actions = _load_actions(context)
        actions.pop(state, None)
        _save_actions(context, actions)
        raise HTTPException(status_code=424, detail=str(exc)) from exc


@router.get("/oauth/{provider}/callback")
async def oauth_callback(
    provider: str,
    code: str = Query(""),
    state: str = Query(""),
    user_id: str = Depends(get_user_id),
):
    context = module_context(user_id, "knowledge")
    actions = _load_actions(context)
    action = actions.get(state)
    if not isinstance(action, dict):
        raise HTTPException(status_code=400, detail="Invalid OAuth state")
    handler = resolve_knowledge_action_handler(action.get("action_id") or "", action.get("provider") or provider)
    if handler is None:
        raise HTTPException(status_code=400, detail="OAuth action is not supported.")
    try:
        token = await handler.complete_connection_action(
            action_id=action.get("action_id") or "",
            user_id=context.user_id,
            provider=action.get("provider") or provider,
            code=code,
            state=action,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    connection_id = safe_id("conn")
    scope = token.get("scope")
    connection = {
        "id": connection_id,
        "provider": handler.ui_provider or handler.provider,
        "source_provider": handler.provider,
        "name": action.get("name") or "Google Drive",
        "connected": True,
        "status": "configured",
        "access_token": token.get("access_token"),
        "refresh_token": token.get("refresh_token"),
        "token_type": token.get("token_type"),
        "expires_in": token.get("expires_in"),
        "scope": scope,
        "scopes": scope.split() if isinstance(scope, str) else None,
        "files": [],
        "created_at": utc_now(),
        "updated_at": utc_now(),
    }
    data = _load_connections(context)
    data[connection_id] = connection
    _save_connections(context, data)
    await sync_runtime_credentials_for_handler(user_id=context.user_id, handler=handler, connection=connection)
    actions.pop(state, None)
    _save_actions(context, actions)
    return HTMLResponse("<html><body>Connexion Google Drive terminée. Vous pouvez fermer cette fenêtre.</body></html>")


@router.post("/assist")
async def assist(body: AssistRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    context = module_context(user_id, "knowledge")
    uploads_data = _load_uploads(context)
    hits = await query_rag(
        body.prompt,
        user_id=context.user_id,
        limit=8,
        include_payload=False,
        raise_on_error=False,
    )
    if body.prompt and body.prompt.strip().lower() == "__health__":
        return {"result": "ok", "hits": hits, "count": len(hits)}
    if body.prompt and body.prompt.strip() and hits and not body.upload_ids:
        prompt = (
            "Réponds avec l'aide de cette base de connaissance RAG utilisateur.\n\n"
            f"Résultats RAG:\n{format_hits_for_humans(hits)}\n\n"
            f"Question:\n{body.prompt}"
        )
        result = await run_module_prompt(context.user_id, "knowledge", prompt, session_key="knowledge")
        return {"result": result, "hits": hits, "count": len(hits)}

    selected = body.upload_ids or list(uploads_data.keys())[:8]
    snippets: list[str] = []
    for upload_id in selected:
        item = uploads_data.get(upload_id)
        if not item:
            continue
        path = Path(item.get("path") or "")
        if not path.exists() or path.stat().st_size > 2_000_000:
            continue
        try:
            snippets.append(f"--- {item.get('filename')} ---\n{path.read_text(encoding='utf-8', errors='replace')[:8000]}")
        except Exception:
            snippets.append(f"--- {item.get('filename')} ---\n(binary file available at {path})")
    prompt = f"Réponds avec l'aide de cette base de connaissance utilisateur.\n\nContexte:\n{chr(10).join(snippets)}\n\nQuestion:\n{body.prompt}"
    result = await run_module_prompt(context.user_id, "knowledge", prompt, session_key="knowledge")
    return {"content": result, "sources": [uploads_data[item] for item in selected if item in uploads_data]}
