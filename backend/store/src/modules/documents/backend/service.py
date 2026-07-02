from __future__ import annotations

import asyncio
import base64
import difflib
import html
import io
import json
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

from fastapi import HTTPException

from srcs.config import settings
from srcs.core.modules import UserModuleContext, module_context, run_due_cleanups
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json
from modules.agent import run_module_prompt
from . import storage
from .models import AIRequest
from srcs.skill_handlers.documents import resolve_document_handler
from srcs.skill_handlers.documents.base import DocumentSkillHandler


PromptRunner = Callable[[str, str, str, str | None, float], Awaitable[str]]

ANSWER_OPERATIONS = {"summarize", "key_points", "action_items", "extract_data", "tone", "qa"}
FILE_OPERATIONS = {"translate", "rewrite"}

OPERATION_LABELS = {
    "summarize": "Resume",
    "key_points": "Points cles",
    "action_items": "Actions",
    "translate": "Traduction",
    "rewrite": "Reecriture",
    "extract_data": "Donnees",
    "tone": "Ton & Style",
    "qa": "Question",
    "freeform": "Prompt libre",
}

ANSWER_TIMEOUT_SECONDS = 120.0
DOCUMENT_ARTIFACT_TIMEOUT_SECONDS = 420.0
POST_TIMEOUT_ARTIFACT_GRACE_SECONDS = 90.0


class MissingArtifactError(RuntimeError):
    pass


def _ctx(context: UserModuleContext) -> UserModuleContext:
    return context


def list_documents(context: UserModuleContext) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    docs = list(storage.load_index(user_id).values())
    docs.sort(key=lambda item: item.get("updated_at") or item.get("created_at") or "", reverse=True)
    return {"documents": docs, "total": len(docs)}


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


async def run_retention_cleanup(context: UserModuleContext, policy: dict[str, Any]) -> dict[str, Any]:
    user_id = context.user_id
    try:
        retention_days = int(policy.get("document_retention_days") or 180)
    except (TypeError, ValueError):
        retention_days = 180
    retention_days = max(1, retention_days)
    cutoff = datetime.now(timezone.utc) - timedelta(days=retention_days)

    index = storage.load_index(user_id)
    if not isinstance(index, dict):
        index = {}
    kept: dict[str, Any] = {}
    removed_doc_ids: list[str] = []
    for doc_id, payload in index.items():
        if not isinstance(payload, dict):
            removed_doc_ids.append(str(doc_id))
            continue
        last_activity = _parse_timestamp(
            str(payload.get("updated_at") or payload.get("uploaded_at") or payload.get("created_at") or "")
        )
        if last_activity is not None and last_activity < cutoff:
            removed_doc_ids.append(str(doc_id))
            continue
        kept[str(doc_id)] = payload
    if len(kept) != len(index):
        storage.save_index(user_id, kept)

    removed_dirs = 0
    for doc_id in removed_doc_ids:
        target = storage.docs_root(user_id) / doc_id
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
            removed_dirs += 1

    orphan_dirs_removed = 0
    root = storage.docs_root(user_id)
    for child in root.iterdir():
        if not child.is_dir():
            continue
        if child.name in kept:
            continue
        shutil.rmtree(child, ignore_errors=True)
        orphan_dirs_removed += 1

    return {
        "document_retention_days": retention_days,
        "documents_removed": len(removed_doc_ids),
        "document_dirs_removed": removed_dirs,
        "orphan_dirs_removed": orphan_dirs_removed,
        "kept_documents": len(kept),
    }


def get_document_payload(context: UserModuleContext, doc_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    doc = _require_doc(user_id, doc_id)
    path = storage.resolve_stored_path(str(doc.get("path") or ""))
    skill: dict[str, Any] | None = None
    if path.exists():
        try:
            handler = resolve_document_handler(path)
            skill = {"id": handler.skill_id, "name": handler.name, "metadata": handler.metadata(path)}
        except Exception as exc:
            skill = {"id": None, "name": "unavailable", "error": str(exc)}
    history = _load_document_history(user_id, doc_id)
    return {
        "info": doc,
        "document": doc,
        "versions": doc.get("versions", []),
        "messages": history,
        "assistant_messages": history,
        "session_key": _document_session_key(doc_id),
        "mime_type": storage.mime_type(str(doc.get("filename") or doc.get("name") or "")),
        "skill": skill,
    }


def read_document_content(context: UserModuleContext, doc_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    doc = _require_doc(user_id, doc_id)
    path = storage.resolve_stored_path(str(doc["path"]))
    try:
        handler = resolve_document_handler(path)
        text = handler.read_text(path)
        skill: dict[str, Any] | None = {
            "id": handler.skill_id,
            "name": handler.name,
            "metadata": handler.metadata(path),
        }
    except Exception as exc:
        text = ""
        skill = {"id": None, "name": "unavailable", "error": str(exc)}
    history = _load_document_history(user_id, doc_id)
    return {
        "content": text,
        "text": text,
        "document": doc,
        "info": doc,
        "versions": doc.get("versions", []),
        "messages": history,
        "assistant_messages": history,
        "session_key": _document_session_key(doc_id),
        "mime_type": storage.mime_type(str(doc.get("filename") or doc.get("name") or "")),
        "skill": skill,
    }


def document_history(context: UserModuleContext, doc_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    _require_doc(user_id, doc_id)
    messages = _load_document_history(user_id, doc_id)
    return {
        "document_id": doc_id,
        "session_key": _document_session_key(doc_id),
        "messages": messages,
        "total": len(messages),
    }


def preview_document(context: UserModuleContext, doc_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    doc = _require_doc(user_id, doc_id)
    return preview_path(storage.resolve_stored_path(str(doc["path"])))


def preview_version(context: UserModuleContext, doc_id: str, version_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    return preview_path(version_raw_path(context, doc_id, version_id))


def preview_proposal(context: UserModuleContext, doc_id: str, proposal_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    return preview_path(proposal_raw_path(context, doc_id, proposal_id))


def preview_path(path: Path) -> dict[str, Any]:
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        return _pdf_preview_payload(path)
    if suffix not in {".xlsx", ".xlsm"}:
        raise HTTPException(status_code=415, detail="Preview renderer is only available for XLSX files")
    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")
    return _xlsx_preview_payload(path)


async def run_ai_operation(
    context: UserModuleContext,
    body: AIRequest,
    *,
    runner: PromptRunner | None = None,
) -> dict[str, Any]:
    user_id = context.user_id
    doc = _require_doc(user_id, body.document_id)
    source_path = _source_path_for_request(doc, body.base_version_id)
    if not source_path.exists():
        raise HTTPException(status_code=404, detail="Source file not found")

    handler = resolve_document_handler(source_path)
    operation = _normalize_operation(body.operation)
    version_id = _select_version_id(user_id, body)
    expects_artifact = bool(body.persist_result and _expects_artifact(handler, source_path, operation, body.prompt))
    target_path = _target_output_path(user_id, doc, version_id, handler, source_path, operation, body.prompt) if expects_artifact else None
    runtime_source_path = _stage_source_for_opencode(user_id, doc, source_path, body.base_version_id)
    runtime_target_path = (
        _target_opencode_output_path(user_id, doc, version_id, handler, source_path, operation, body.prompt, group="versions")
        if expects_artifact
        else None
    )
    _prepare_runtime_artifact_target(runtime_target_path)
    context_label = _history_context_label(body.base_version_id, body.selection_context)

    prompt = _build_runtime_prompt(
        doc=doc,
        source_path=runtime_source_path,
        handler=handler,
        operation=operation,
        user_prompt=body.prompt or "",
        base_version_id=body.base_version_id,
        request_kind="direct_version" if body.persist_result else "answer_only",
        pending_id=version_id if body.persist_result else None,
        selection_context=body.selection_context,
        expects_artifact=expects_artifact,
        target_path=runtime_target_path,
        storage_source_path=source_path,
        storage_target_path=target_path,
    )
    _append_document_history(user_id, body.document_id, "user", body.prompt or "", context=context_label)
    try:
        try:
            text = await _run_prompt(
                user_id=user_id,
                prompt=prompt,
                session_key=_document_session_key(body.document_id),
                timeout_seconds=DOCUMENT_ARTIFACT_TIMEOUT_SECONDS if expects_artifact else ANSWER_TIMEOUT_SECONDS,
                runner=runner,
            )
            if _looks_like_runtime_failure(text):
                raise HTTPException(status_code=503, detail=text)
        except Exception as exc:
            recovered = await _recover_runtime_artifact_after_prompt_error(
                error=exc,
                runtime_target_path=runtime_target_path,
                storage_target_path=target_path,
                storage_source_path=source_path,
                runtime_source_path=runtime_source_path,
            )
            if recovered is None:
                raise
            text = recovered
        _copy_runtime_artifact_to_storage(runtime_target_path, target_path)
        _copy_inplace_runtime_source_if_modified(
            storage_source_path=source_path,
            runtime_source_path=runtime_source_path,
            storage_target_path=target_path,
        )

        if not body.persist_result:
            parsed = _parse_response(text)
            _append_document_history(
                user_id,
                body.document_id,
                "assistant",
                _history_text_from_result(parsed),
                metadata={"operation": operation, "base_version_id": body.base_version_id},
            )
            return {
                "operation": operation,
                "document_id": body.document_id,
                "result": parsed,
                "content": parsed,
                "version_id": None,
                "version": None,
                "output_type": None,
                "wrote_file": False,
            }

        version = _persist_result(
            user_id=user_id,
            doc=doc,
            version_id=version_id,
            operation=operation,
            prompt=body.prompt,
            response_text=text,
            target_path=target_path,
            source_path=source_path,
            handler=handler,
            replace=body.save_mode == "replace",
            base_version_id=body.base_version_id,
        )
        _append_document_history(
            user_id,
            body.document_id,
            "assistant",
            _history_text_from_result(version.get("content")),
            metadata={"operation": operation, "version_id": version.get("id"), "base_version_id": body.base_version_id},
        )
        return {
            "operation": operation,
            "document_id": body.document_id,
            "result": version.get("content"),
            "content": version.get("content"),
            "version_id": version.get("id"),
            "version_label": version.get("label"),
            "version": version,
            "output_type": version.get("output_type"),
            "wrote_file": version.get("wrote_file", False),
        }
    except Exception as exc:
        _append_document_history(user_id, body.document_id, "assistant", f"Je n'ai pas pu terminer cette demande: {_exception_message(exc)}")
        raise


async def create_ai_proposal(
    context: UserModuleContext,
    body: AIRequest,
    *,
    runner: PromptRunner | None = None,
) -> dict[str, Any]:
    user_id = context.user_id
    doc = _require_doc(user_id, body.document_id)
    source_path = _source_path_for_request(doc, body.base_version_id)
    if not source_path.exists():
        raise HTTPException(status_code=404, detail="Source file not found")

    handler = resolve_document_handler(source_path)
    operation = _normalize_operation(body.operation)
    proposal_id = safe_id("proposal")
    expects_artifact = _expects_artifact(handler, source_path, operation, body.prompt)
    target_path = _target_proposal_output_path(user_id, doc, proposal_id, handler, source_path, operation, body.prompt) if expects_artifact else None
    runtime_source_path = _stage_source_for_opencode(user_id, doc, source_path, body.base_version_id)
    runtime_target_path = (
        _target_opencode_output_path(user_id, doc, proposal_id, handler, source_path, operation, body.prompt, group="proposals")
        if expects_artifact
        else None
    )
    _prepare_runtime_artifact_target(runtime_target_path)
    context_label = _history_context_label(body.base_version_id, body.selection_context)

    prompt = _build_runtime_prompt(
        doc=doc,
        source_path=runtime_source_path,
        handler=handler,
        operation=operation,
        user_prompt=body.prompt or "",
        base_version_id=body.base_version_id,
        request_kind="proposal",
        pending_id=proposal_id,
        selection_context=body.selection_context,
        expects_artifact=expects_artifact,
        target_path=runtime_target_path,
        storage_source_path=source_path,
        storage_target_path=target_path,
    )
    _append_document_history(user_id, body.document_id, "user", body.prompt or "", context=context_label)
    try:
        text = await _run_prompt(
            user_id=user_id,
            prompt=prompt,
            session_key=_document_session_key(body.document_id),
            timeout_seconds=DOCUMENT_ARTIFACT_TIMEOUT_SECONDS if expects_artifact else ANSWER_TIMEOUT_SECONDS,
            runner=runner,
        )
        if _looks_like_runtime_failure(text):
            raise HTTPException(status_code=503, detail=text)
    except Exception as exc:
        recovered = await _recover_runtime_artifact_after_prompt_error(
            error=exc,
            runtime_target_path=runtime_target_path,
            storage_target_path=target_path,
            storage_source_path=source_path,
            runtime_source_path=runtime_source_path,
        )
        if recovered is None:
            raise
        text = recovered
    try:
        _copy_runtime_artifact_to_storage(runtime_target_path, target_path)
        _copy_inplace_runtime_source_if_modified(
            storage_source_path=source_path,
            runtime_source_path=runtime_source_path,
            storage_target_path=target_path,
        )

        parsed = _parse_response(text)
        output_file: str | None = None
        output_type: str | None = None
        wrote_file = False
        validation: dict[str, Any] | None = None
        content: Any = parsed

        if target_path is not None:
            if not target_path.exists() or target_path.stat().st_size <= 0:
                raise HTTPException(
                    status_code=502,
                    detail=(
                        "Hermes did not create the expected document artifact. "
                        f"Expected output file: {target_path}"
                    ),
                )
            try:
                validation = handler.validate_artifact(target_path)
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"Generated artifact is invalid: {exc}") from exc
            if not validation.get("valid", False):
                raise HTTPException(status_code=502, detail=f"Generated artifact failed validation: {validation}")
            if _same_file_bytes(source_path, target_path):
                raise HTTPException(status_code=502, detail="Generated artifact is identical to the source file.")
            output_file = str(target_path)
            output_type = target_path.suffix.lower().lstrip(".") or "file"
            wrote_file = True
            content = _artifact_summary(parsed, target_path, validation)

        proposal = {
            "id": proposal_id,
            "proposal_id": proposal_id,
            "document_id": body.document_id,
            "operation": operation,
            "label": OPERATION_LABELS.get(operation, operation),
            "prompt": body.prompt,
            "base_version_id": body.base_version_id,
            "content": content,
            "raw_response": text,
            "output_file": output_file,
            "output_type": output_type or "md",
            "wrote_file": wrote_file,
            "validation": validation,
            "created_at": utc_now(),
        }
        _proposal_path(user_id, body.document_id, proposal_id).write_text(
            json.dumps(proposal, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        _append_document_history(
            user_id,
            body.document_id,
            "assistant",
            _history_text_from_result(content) or "J'ai prepare une proposition de modification.",
            proposal_for=True,
            metadata={"operation": operation, "proposal_id": proposal_id, "base_version_id": body.base_version_id},
        )
        return {
            "operation": operation,
            "document_id": body.document_id,
            "result": content,
            "content": content,
            "proposal_id": proposal_id,
            "version_id": None,
            "version": None,
            "version_label": proposal["label"],
            "output_type": proposal["output_type"],
            "wrote_file": wrote_file,
            "proposal": proposal,
        }
    except Exception as exc:
        _append_document_history(user_id, body.document_id, "assistant", f"Je n'ai pas pu terminer cette demande: {_exception_message(exc)}")
        raise


def accept_ai_proposal(context: UserModuleContext, doc_id: str, proposal_id: str, *, base_version_id: str | None = None) -> dict[str, Any]:
    user_id = context.user_id
    doc = _require_doc(user_id, doc_id)
    proposal = _load_proposal(user_id, doc_id, proposal_id)
    _ensure_version_can_become_current(doc, proposal)
    version_id = storage.next_version_id(user_id, doc_id)
    version = _persist_prepared_result(
        user_id=user_id,
        doc=doc,
        version_id=version_id,
        proposal=proposal,
        base_version_id=base_version_id if base_version_id is not None else proposal.get("base_version_id"),
    )
    shutil.rmtree(storage.proposal_dir(user_id, doc_id, proposal_id), ignore_errors=True)
    _mark_history_proposal(user_id, doc_id, proposal_id, "accepted")
    _append_document_history(
        user_id,
        doc_id,
        "assistant",
        "Proposition appliquee et enregistree dans l'historique des versions.",
        status="accepted",
        metadata={"proposal_id": proposal_id, "version_id": version.get("id")},
    )
    return {
        "success": True,
        "operation": version.get("operation"),
        "document_id": doc_id,
        "result": version.get("content"),
        "content": version.get("content"),
        "version_id": version.get("id"),
        "version_label": version.get("label"),
        "version": version,
        "output_type": version.get("output_type"),
        "wrote_file": version.get("wrote_file", False),
    }


def reject_ai_proposal(context: UserModuleContext, doc_id: str, proposal_id: str) -> dict[str, Any]:
    user_id = context.user_id
    _require_doc(user_id, doc_id)
    path = storage.proposal_dir(user_id, doc_id, proposal_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Proposal not found")
    shutil.rmtree(path, ignore_errors=True)
    _mark_history_proposal(user_id, doc_id, proposal_id, "rejected")
    _append_document_history(
        user_id,
        doc_id,
        "assistant",
        "Proposition refusee.",
        status="rejected",
        metadata={"proposal_id": proposal_id},
    )
    return {"success": True, "document_id": doc_id, "proposal_id": proposal_id}


def proposal_raw_path(context: UserModuleContext, doc_id: str, proposal_id: str) -> Path:
    user_id = context.user_id
    proposal = _load_proposal(user_id, doc_id, proposal_id)
    path = storage.resolve_stored_path(str(proposal.get("output_file") or ""))
    if not path.exists():
        raise HTTPException(status_code=404, detail="Proposal file not found")
    return path


def restore_version(context: UserModuleContext, doc_id: str, version_id: str) -> dict[str, Any]:
    user_id = context.user_id
    doc = _require_doc(user_id, doc_id)
    source = _find_version(doc, version_id)
    _ensure_version_can_become_current(doc, source)
    new_id = storage.next_version_id(user_id, doc_id)
    now = utc_now()
    content = source.get("content")
    output_file: str | None = None
    result_path = storage.version_dir(user_id, doc_id, new_id) / "result.md"
    wrote_file = bool(source.get("wrote_file") and source.get("output_file"))

    if wrote_file:
        source_path = storage.resolve_stored_path(str(source["output_file"]))
        if not source_path.exists():
            raise HTTPException(status_code=404, detail="Version file not found")
        target_path = storage.version_dir(user_id, doc_id, new_id) / source_path.name
        shutil.copy2(source_path, target_path)
        output_file = str(target_path)
        result_path.write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        result_path.write_text(_stringify_content(content), encoding="utf-8")

    version = {
        "id": new_id,
        "version_id": new_id,
        "operation": "restore",
        "label": "Version restauree",
        "prompt": f"Restore {version_id}",
        "base_version_id": version_id,
        "content": content,
        "path": str(output_file or result_path),
        "result_file": str(result_path),
        "output_file": output_file,
        "output_type": source.get("output_type") or "md",
        "wrote_file": wrote_file,
        "validation": source.get("validation"),
        "created_at": now,
    }
    doc["versions"] = _versions_before_base(user_id, doc, version_id) + [version]
    doc["updated_at"] = now
    storage.save_document(user_id, doc)
    _append_document_history(
        user_id,
        doc_id,
        "assistant",
        "Version restauree et ajoutee comme nouvelle version courante.",
        metadata={"operation": "restore", "version_id": new_id, "base_version_id": version_id},
    )
    return {
        "success": True,
        "operation": "restore",
        "document_id": doc_id,
        "result": version.get("content"),
        "content": version.get("content"),
        "version_id": version.get("id"),
        "version_label": version.get("label"),
        "version": version,
        "output_type": version.get("output_type"),
        "wrote_file": wrote_file,
    }


def version_content(context: UserModuleContext, doc_id: str, version_id: str) -> dict[str, Any]:
    user_id = context.user_id
    version = _find_version(_require_doc(user_id, doc_id), version_id)
    return {"content": version.get("content", ""), "result": version.get("content", ""), "version": version}


def version_raw_path(context: UserModuleContext, doc_id: str, version_id: str) -> Path:
    user_id = context.user_id
    version = _find_version(_require_doc(user_id, doc_id), version_id)
    path = storage.resolve_stored_path(str(version.get("output_file") or version.get("path") or ""))
    if not path.exists():
        raise HTTPException(status_code=404, detail="Version file not found")
    return path


def compare_versions(context: UserModuleContext, doc_id: str, from_version_id: str | None, to_version_id: str | None) -> dict[str, Any]:
    user_id = context.user_id
    doc = _require_doc(user_id, doc_id)
    original = _read_version_or_original_text(doc, None)
    left = _read_version_or_original_text(doc, from_version_id) if from_version_id else original
    right = _read_version_or_original_text(doc, to_version_id) if to_version_id else _latest_text(doc, original)
    diff = "\n".join(
        difflib.unified_diff(
            str(left or "").splitlines(),
            str(right or "").splitlines(),
            fromfile=from_version_id or "original",
            tofile=to_version_id or "latest",
            lineterm="",
        )
    )
    return {
        "document_id": doc_id,
        "left_ref": from_version_id or "original",
        "right_ref": to_version_id or "latest",
        "identical": left == right,
        "summary": {
            "added_lines": sum(1 for line in diff.splitlines() if line.startswith("+") and not line.startswith("+++")),
            "removed_lines": sum(1 for line in diff.splitlines() if line.startswith("-") and not line.startswith("---")),
        },
        "diff": diff,
    }


def _history_path(user_id: str, doc_id: str) -> Path:
    return storage.docs_root(user_id) / doc_id / "conversation.json"


def _load_document_history(user_id: str, doc_id: str) -> list[dict[str, Any]]:
    raw = read_json(_history_path(user_id, doc_id), [])
    if isinstance(raw, list) and raw:
        return raw
    bootstrapped = _bootstrap_document_history(user_id, doc_id)
    if bootstrapped:
        _save_document_history(user_id, doc_id, bootstrapped)
        return bootstrapped
    return raw if isinstance(raw, list) else []


def _save_document_history(user_id: str, doc_id: str, messages: list[dict[str, Any]]) -> None:
    write_json(_history_path(user_id, doc_id), messages[-500:])


def _append_document_history(
    user_id: str,
    doc_id: str,
    role: str,
    text: str,
    *,
    context: str | None = None,
    status: str | None = None,
    proposal_for: bool = False,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    messages = _load_document_history(user_id, doc_id)
    message = {
        "id": safe_id("msg"),
        "role": role,
        "text": text,
        "content": text,
        "context": context,
        "status": status,
        "proposal_for": proposal_for,
        "proposalFor": proposal_for,
        "metadata": metadata or {},
        "created_at": utc_now(),
        "timestamp": utc_now(),
    }
    messages.append(message)
    _save_document_history(user_id, doc_id, messages)
    return message


def _mark_history_proposal(user_id: str, doc_id: str, proposal_id: str, status: str) -> None:
    messages = _load_document_history(user_id, doc_id)
    for message in reversed(messages):
        metadata = message.get("metadata") if isinstance(message.get("metadata"), dict) else {}
        if metadata.get("proposal_id") == proposal_id or metadata.get("proposalId") == proposal_id:
            message["proposal_for"] = False
            message["proposalFor"] = False
            message["status"] = status
            break
    _save_document_history(user_id, doc_id, messages)


def _bootstrap_document_history(user_id: str, doc_id: str) -> list[dict[str, Any]]:
    doc = storage.get_document(user_id, doc_id)
    if not doc:
        return []

    messages: list[dict[str, Any]] = []
    messages.extend(_history_from_hermes_sessions(user_id, doc))
    messages.extend(_history_from_document_versions(doc))
    messages.sort(key=lambda item: str(item.get("created_at") or item.get("timestamp") or ""))
    return _dedupe_history(messages)


def _history_from_hermes_sessions(user_id: str, doc: dict[str, Any]) -> list[dict[str, Any]]:
    profile_dir = settings.profiles_path / f"user-{user_id}" / "sessions"
    try:
        if not profile_dir.exists():
            return []
        session_files = sorted(profile_dir.glob("session_*.json"))
    except OSError:
        return []

    needles = _document_history_needles(doc)
    if not needles:
        return []

    messages: list[dict[str, Any]] = []
    for session_file in session_files:
        payload = read_json(session_file, {})
        session_messages = payload.get("messages") if isinstance(payload, dict) else None
        if not isinstance(session_messages, list):
            continue

        session_text = "\n".join(_message_text(message) for message in session_messages)
        if not any(needle and needle in session_text for needle in needles):
            continue

        session_time = str(payload.get("session_start") or payload.get("last_updated") or utc_now())
        for index, message in enumerate(session_messages):
            if message.get("role") != "user":
                continue
            content = _message_text(message)
            if not any(needle and needle in content for needle in needles):
                continue

            prompt = _extract_document_instruction(content)
            if not prompt:
                continue
            operation = _extract_document_operation(content)
            assistant_text = _next_assistant_reply(session_messages, index + 1)

            messages.append(_history_message("user", prompt, created_at=session_time, metadata={
                "source": "hermes_session",
                "session_file": session_file.name,
                "operation": operation,
            }))
            if assistant_text:
                messages.append(_history_message("assistant", assistant_text, created_at=session_time, metadata={
                    "source": "hermes_session",
                    "session_file": session_file.name,
                    "operation": operation,
                }))

    return messages


def _history_from_document_versions(doc: dict[str, Any]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    versions = doc.get("versions")
    if not isinstance(versions, list):
        return messages

    for version in versions:
        if not isinstance(version, dict):
            continue
        prompt = str(version.get("prompt") or "").strip()
        created_at = str(version.get("created_at") or doc.get("updated_at") or utc_now())
        operation = str(version.get("operation") or "")
        version_id = str(version.get("version_id") or version.get("id") or "")
        label = str(version.get("label") or OPERATION_LABELS.get(operation) or operation or "Modification")
        if prompt:
            messages.append(_history_message("user", prompt, created_at=created_at, context=label, metadata={
                "source": "document_version",
                "version_id": version_id,
                "operation": operation,
            }))
        summary = _version_summary(version)
        if summary:
            messages.append(_history_message("assistant", summary, created_at=created_at, context=label, status="accepted", metadata={
                "source": "document_version",
                "version_id": version_id,
                "operation": operation,
            }))
    return messages


def _document_history_needles(doc: dict[str, Any]) -> list[str]:
    needles: list[str] = []
    for value in [doc.get("path"), doc.get("filename"), doc.get("name")]:
        text = str(value or "").strip()
        if text:
            needles.append(text)
            resolved = storage.resolve_stored_path(text)
            if str(resolved) != text:
                needles.append(str(resolved))
    return list(dict.fromkeys(needles))


def _message_text(message: Any) -> str:
    if not isinstance(message, dict):
        return ""
    content = message.get("content") or message.get("text") or ""
    if isinstance(content, str):
        return content
    return json.dumps(content, ensure_ascii=False)


def _extract_document_instruction(content: str) -> str:
    match = re.search(
        r"User instructions:\s*(.*?)(?=\n(?:If you create|Answer directly|Selected context|Selection context|Document path|Document operation|Current version|Base version|TURN_CONTEXT)\b|$)",
        content,
        flags=re.DOTALL,
    )
    if not match:
        return ""
    return match.group(1).strip()


def _extract_document_operation(content: str) -> str:
    match = re.search(r"Document operation:\s*([^\n]+)", content)
    return match.group(1).strip() if match else ""


def _next_assistant_reply(session_messages: list[Any], start_index: int) -> str:
    reply = ""
    for message in session_messages[start_index:]:
        if not isinstance(message, dict):
            continue
        if message.get("role") == "user":
            break
        if message.get("role") != "assistant":
            continue
        content = _message_text(message).strip()
        if content:
            reply = content
            if message.get("finish_reason") == "stop":
                break
    return reply


def _history_message(
    role: str,
    text: str,
    *,
    created_at: str,
    context: str | None = None,
    status: str | None = None,
    proposal_for: bool = False,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": safe_id("msg"),
        "role": role,
        "text": text,
        "content": text,
        "context": context,
        "status": status,
        "proposal_for": proposal_for,
        "proposalFor": proposal_for,
        "metadata": metadata or {},
        "created_at": created_at,
        "timestamp": created_at,
    }


def _version_summary(version: dict[str, Any]) -> str:
    content = version.get("content")
    if isinstance(content, dict):
        for key in ("summary", "answer", "result"):
            value = content.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return json.dumps(content, ensure_ascii=False, indent=2)
    if isinstance(content, str) and content.strip():
        return content.strip()
    return ""


def _dedupe_history(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen: set[tuple[str, str, str]] = set()
    deduped: list[dict[str, Any]] = []
    for message in messages:
        key = (
            str(message.get("role") or ""),
            str(message.get("text") or message.get("content") or "").strip(),
            str((message.get("metadata") or {}).get("version_id") or (message.get("metadata") or {}).get("session_file") or ""),
        )
        if not key[1] or key in seen:
            continue
        seen.add(key)
        deduped.append(message)
    return deduped


def _history_context_label(base_version_id: str | None, selection_context: dict[str, Any] | None) -> str | None:
    if selection_context:
        label = str(selection_context.get("label") or "").strip()
        if label:
            return label
    return f"Version {base_version_id}" if base_version_id else None


def _history_text_from_result(result: Any) -> str:
    if result is None:
        return ""
    if isinstance(result, str):
        return result
    if isinstance(result, dict):
        for key in ("summary", "answer", "translation", "rewritten", "executive_summary", "message"):
            value = result.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        if isinstance(result.get("points"), list):
            return "\n".join(f"- {item}" for item in result["points"])
        if isinstance(result.get("actions"), list):
            return "\n".join(f"- {item.get('task', item) if isinstance(item, dict) else item}" for item in result["actions"])
    return json.dumps(result, ensure_ascii=False, indent=2)


def _exception_message(exc: Exception) -> str:
    detail = getattr(exc, "detail", None)
    return str(detail or exc)


def _source_path_for_request(doc: dict[str, Any], base_version_id: str | None) -> Path:
    if not base_version_id:
        return storage.resolve_stored_path(str(doc["path"]))
    version = _find_version(doc, base_version_id)
    path = storage.resolve_stored_path(str(version.get("output_file") or version.get("path") or ""))
    if path.exists():
        return path
    raise HTTPException(status_code=404, detail=f"Base version file not found: {base_version_id}")


def _opencode_workspace_dir(user_id: str) -> Path:
    return settings.state_path / "users" / str(user_id) / "opencode" / "workspace"


def _safe_workspace_filename(filename: str) -> str:
    stem = Path(filename).stem
    suffix = Path(filename).suffix
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or "document"
    safe_suffix = re.sub(r"[^A-Za-z0-9.]+", "", suffix)[:24]
    return f"{safe_stem}{safe_suffix}"


def _stage_source_for_opencode(user_id: str, doc: dict[str, Any], source_path: Path, base_version_id: str | None) -> Path:
    if not source_path.exists():
        raise HTTPException(status_code=404, detail="Source file not found")

    doc_id = str(doc.get("id") or "document")
    active_ref = _safe_workspace_filename(base_version_id or "original")
    filename = _safe_workspace_filename(str(doc.get("filename") or doc.get("name") or source_path.name))
    destination = _opencode_workspace_dir(user_id) / "documents" / doc_id / "active" / active_ref / filename
    destination.parent.mkdir(parents=True, exist_ok=True)

    try:
        needs_copy = (
            not destination.exists()
            or destination.stat().st_size != source_path.stat().st_size
            or destination.stat().st_mtime_ns < source_path.stat().st_mtime_ns
        )
    except OSError:
        needs_copy = True
    if needs_copy:
        shutil.copy2(source_path, destination)
    return destination


def _target_opencode_output_path(
    user_id: str,
    doc: dict[str, Any],
    output_id: str,
    handler: DocumentSkillHandler,
    source_path: Path,
    operation: str,
    prompt: str | None,
    *,
    group: str,
) -> Path:
    extension = handler.output_extension(source_path, operation, prompt)
    if not extension.startswith("."):
        extension = f".{extension}"
    filename = f"{_document_output_stem(doc, source_path)}__{operation}{extension}"
    safe_group = re.sub(r"[^A-Za-z0-9._-]+", "_", group).strip("._") or "outputs"
    safe_output_id = re.sub(r"[^A-Za-z0-9._-]+", "_", output_id).strip("._") or "output"
    target = _opencode_workspace_dir(user_id) / "documents" / str(doc.get("id") or "document") / safe_group / safe_output_id / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


def _prepare_runtime_artifact_target(runtime_target_path: Path | None) -> None:
    if runtime_target_path is None or not runtime_target_path.exists():
        return
    if runtime_target_path.is_dir():
        shutil.rmtree(runtime_target_path)
        return
    runtime_target_path.unlink()


def _copy_runtime_artifact_to_storage(runtime_target_path: Path | None, storage_target_path: Path | None) -> None:
    if runtime_target_path is None or storage_target_path is None:
        return
    artifact_path = _resolve_runtime_artifact_path(runtime_target_path, storage_target_path)
    if artifact_path is None or artifact_path.stat().st_size <= 0:
        return
    storage_target_path.parent.mkdir(parents=True, exist_ok=True)
    if artifact_path.resolve() == storage_target_path.resolve():
        return
    shutil.copy2(artifact_path, storage_target_path)


def _copy_inplace_runtime_source_if_modified(
    *,
    storage_source_path: Path,
    runtime_source_path: Path,
    storage_target_path: Path | None,
) -> None:
    if storage_target_path is None or storage_target_path.exists():
        return
    if not runtime_source_path.exists() or not runtime_source_path.is_file() or runtime_source_path.stat().st_size <= 0:
        return
    if _same_file_bytes(storage_source_path, runtime_source_path):
        return
    storage_target_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(runtime_source_path, storage_target_path)


async def _recover_runtime_artifact_after_prompt_error(
    *,
    error: Exception,
    runtime_target_path: Path | None,
    storage_target_path: Path | None,
    storage_source_path: Path,
    runtime_source_path: Path,
) -> str | None:
    """Recover artifacts produced after the HTTP request timed out.

    The gateway manager can time out while Opencode is still finishing the
    file.  If the requested artifact appears shortly after that, keep the
    generated file instead of returning a false failure to the UI.
    """

    if runtime_target_path is None or storage_target_path is None:
        return None

    loop = asyncio.get_running_loop()
    deadline = loop.time() + POST_TIMEOUT_ARTIFACT_GRACE_SECONDS
    while True:
        _copy_runtime_artifact_to_storage(runtime_target_path, storage_target_path)
        _copy_inplace_runtime_source_if_modified(
            storage_source_path=storage_source_path,
            runtime_source_path=runtime_source_path,
            storage_target_path=storage_target_path,
        )
        if storage_target_path.is_file() and storage_target_path.stat().st_size > 0:
            return json.dumps(
                {
                    "status": "saved",
                    "summary": (
                        "Hermes produced the document artifact after the request ended. "
                        f"Original runtime error: {_exception_message(error)}"
                    ),
                    "output_path": str(storage_target_path),
                },
                ensure_ascii=False,
            )
        if loop.time() >= deadline:
            return None
        await asyncio.sleep(2.0)


def _resolve_runtime_artifact_path(runtime_target_path: Path, storage_target_path: Path) -> Path | None:
    if runtime_target_path.is_file():
        return runtime_target_path
    if not runtime_target_path.exists():
        legacy = _resolve_legacy_runtime_artifact_path(runtime_target_path, storage_target_path)
        if legacy is not None:
            return legacy
        return None
    if not runtime_target_path.is_dir():
        return None

    suffix = storage_target_path.suffix.lower()
    candidates = [
        item for item in runtime_target_path.rglob("*")
        if item.is_file() and item.stat().st_size > 0 and (not suffix or item.suffix.lower() == suffix)
    ]
    if len(candidates) == 1:
        return candidates[0]
    return None


def _resolve_legacy_runtime_artifact_path(runtime_target_path: Path, storage_target_path: Path) -> Path | None:
    """Recover files written to older workspace proposal/version layouts.

    Opencode sometimes follows a shorter ``workspace/proposals/<id>`` layout
    even though the canonical target is
    ``workspace/documents/<doc-id>/proposals/<id>/<filename>``.  Keep recovery
    scoped to the same output id and filename/suffix so we never pick an
    unrelated document artifact.
    """

    output_id = runtime_target_path.parent.name
    filename = runtime_target_path.name
    suffix = storage_target_path.suffix.lower()

    workspace_root: Path | None = None
    for parent in runtime_target_path.parents:
        if parent.name == "workspace":
            workspace_root = parent
            break
    if workspace_root is None:
        return None

    exact_candidates = [
        workspace_root / "proposals" / output_id / filename,
        workspace_root / "versions" / output_id / filename,
    ]
    for candidate in exact_candidates:
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate

    scoped_dirs = [
        workspace_root / "proposals" / output_id,
        workspace_root / "versions" / output_id,
    ]
    candidates = [
        item
        for scoped_dir in scoped_dirs
        if scoped_dir.is_dir()
        for item in scoped_dir.rglob("*")
        if item.is_file() and item.stat().st_size > 0 and (not suffix or item.suffix.lower() == suffix)
    ]
    if len(candidates) == 1:
        return candidates[0]
    return None


def _versions_before_base(user_id: str, doc: dict[str, Any], base_version_id: str | None) -> list[dict[str, Any]]:
    versions = list(doc.get("versions") or [])
    if not base_version_id:
        _delete_version_dirs(user_id, str(doc["id"]), versions)
        return []

    keep: list[dict[str, Any]] = []
    remove: list[dict[str, Any]] = []
    found = False
    for version in versions:
        keep.append(version)
        if version.get("id") == base_version_id or version.get("version_id") == base_version_id:
            found = True
            continue
        if found:
            remove.append(keep.pop())

    if not found:
        _find_version(doc, base_version_id)

    _delete_version_dirs(user_id, str(doc["id"]), remove)
    return keep


def _delete_version_dirs(user_id: str, doc_id: str, versions: list[dict[str, Any]]) -> None:
    for version in versions:
        version_id = str(version.get("id") or version.get("version_id") or "").strip()
        if version_id:
            shutil.rmtree(storage.versions_dir(user_id, doc_id) / version_id, ignore_errors=True)


def _require_doc(user_id: str, doc_id: str) -> dict[str, Any]:
    doc = storage.get_document(user_id, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    return doc


def _normalize_operation(operation: str) -> str:
    value = (operation or "freeform").strip().lower()
    return value if value in ANSWER_OPERATIONS | FILE_OPERATIONS | {"freeform"} else "freeform"


def _ensure_version_can_become_current(doc: dict[str, Any], candidate: dict[str, Any]) -> None:
    current_file_path = _current_document_file_path(doc)
    if current_file_path is None:
        return
    if candidate.get("wrote_file") and candidate.get("output_file"):
        return
    raise HTTPException(
        status_code=422,
        detail=(
            "Cette proposition contient seulement une réponse texte et ne peut pas remplacer "
            f"le fichier {current_file_path.suffix.lower() or 'document'} courant."
        ),
    )


def _current_document_file_path(doc: dict[str, Any]) -> Path | None:
    versions = list(doc.get("versions") or [])
    for version in reversed(versions):
        if version.get("wrote_file") and version.get("output_file"):
            path = storage.resolve_stored_path(str(version.get("output_file") or ""))
            if path.suffix:
                return path
    path = storage.resolve_stored_path(str(doc.get("path") or ""))
    return path if path.suffix else None


def _document_session_key(doc_id: str) -> str:
    doc_token = re.sub(r"[^A-Za-z0-9._-]+", "-", str(doc_id or "")).strip("-._")
    return f"documents-{doc_token or 'document'}"


def _select_version_id(user_id: str, body: AIRequest) -> str:
    if not body.persist_result:
        return "ephemeral"
    if body.save_mode == "replace":
        if not body.replace_version_id:
            raise HTTPException(status_code=400, detail="replace_version_id is required for replace mode")
        return body.replace_version_id
    if body.save_mode != "new_version":
        raise HTTPException(status_code=400, detail="Invalid save mode")
    return storage.next_version_id(user_id, body.document_id)


def _expects_artifact(handler: DocumentSkillHandler, source_path: Path, operation: str, prompt: str | None) -> bool:
    if operation in FILE_OPERATIONS:
        return True
    return handler.expects_artifact(source_path, operation, prompt)


def _target_output_path(
    user_id: str,
    doc: dict[str, Any],
    version_id: str,
    handler: DocumentSkillHandler,
    source_path: Path,
    operation: str,
    prompt: str | None,
) -> Path:
    extension = handler.output_extension(source_path, operation, prompt)
    if not extension.startswith("."):
        extension = f".{extension}"
    filename = f"{_document_output_stem(doc, source_path)}__{operation}{extension}"
    return storage.version_dir(user_id, str(doc["id"]), version_id) / filename


def _target_proposal_output_path(
    user_id: str,
    doc: dict[str, Any],
    proposal_id: str,
    handler: DocumentSkillHandler,
    source_path: Path,
    operation: str,
    prompt: str | None,
) -> Path:
    extension = handler.output_extension(source_path, operation, prompt)
    if not extension.startswith("."):
        extension = f".{extension}"
    filename = f"{_document_output_stem(doc, source_path)}__{operation}{extension}"
    return storage.proposal_dir(user_id, str(doc["id"]), proposal_id) / filename


def _document_output_stem(doc: dict[str, Any], source_path: Path) -> str:
    original_name = str(doc.get("filename") or doc.get("name") or source_path.name)
    stem = Path(original_name).stem or source_path.stem
    return re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or "document"


def _build_runtime_prompt(
    *,
    doc: dict[str, Any],
    source_path: Path,
    handler: DocumentSkillHandler,
    operation: str,
    user_prompt: str,
    base_version_id: str | None,
    request_kind: str,
    pending_id: str | None,
    selection_context: dict[str, Any] | None,
    expects_artifact: bool,
    target_path: Path | None,
    storage_source_path: Path | None = None,
    storage_target_path: Path | None = None,
) -> str:
    lines = [
        "You are operating inside a document workspace.",
        f"Document id: {doc.get('id')}",
        f"Persistent document session key: {_document_session_key(str(doc.get('id') or ''))}",
        f"Workspace-accessible document path: {source_path}",
        f"Original storage document path, for reference only: {storage_source_path or source_path}",
        f"Document type: {source_path.suffix.lower().lstrip('.') or 'file'}",
        f"Document handler: {handler.name}",
        f"Operation: {operation}",
        f"User request: {user_prompt}",
        "",
        "This conversation is the persistent session for this document. Use earlier turns as context,",
        "but treat the current TURN_CONTEXT below as authoritative for the active source/version.",
        "",
        "TURN_CONTEXT:",
        _document_turn_context(
            doc=doc,
            source_path=source_path,
            base_version_id=base_version_id,
            request_kind=request_kind,
            pending_id=pending_id,
        ),
        "",
        "Use the native Hermes document skill/workflow that matches the file type when it is useful.",
        "Preserve the existing structure, formatting, sheets, slides, formulas, and document conventions as much as possible.",
    ]
    selected_prompt = handler.selection_prompt_context(source_path, selection_context)
    if selected_prompt:
        lines.extend(["", "SELECTION_CONTEXT:", selected_prompt])
    if expects_artifact:
        lines.extend(
            [
                "",
                "This request must produce a real output artifact.",
                f"Write the final file exactly here inside the workspace: {target_path}",
                f"The path above is a file path, not a directory. Create only its parent directory: {target_path.parent if target_path else ''}",
                "Do not modify the workspace-accessible source file in place as the final result. Read or copy it, then write the edited document to the exact final file path above.",
                "If a converter only accepts an output directory, write to a temporary or parent directory, then move the produced file to the exact final file path.",
                "Before replying, verify the exact final path exists as a non-empty file, not a directory.",
                f"Backend storage target, for reference only: {storage_target_path or target_path}",
                handler.artifact_prompt_context(source_path, target_path, operation) if target_path else "",
                "Do not treat a Markdown snippet, explanation, or code block as the final artifact.",
                "After writing the file, reply briefly with JSON only: {\"status\":\"saved\",\"summary\":\"...\",\"output_path\":\"...\"}.",
            ]
        )
    else:
        lines.extend(
            [
                "",
                "This request is answer-only. Do not create or modify files.",
                "Return the final answer directly. Use JSON only when the requested operation asks for structured data.",
            ]
        )
    return "\n".join(line for line in lines if line is not None)


def _document_turn_context(
    *,
    doc: dict[str, Any],
    source_path: Path,
    base_version_id: str | None,
    request_kind: str,
    pending_id: str | None,
) -> str:
    versions = list(doc.get("versions") or [])
    active_ref = base_version_id or "original"
    active_version = None
    if base_version_id:
        active_version = next(
            (version for version in versions if version.get("id") == base_version_id or version.get("version_id") == base_version_id),
            None,
        )

    lines = [
        f"- Request kind: {request_kind}",
        f"- Document filename: {doc.get('filename') or doc.get('name') or source_path.name}",
        f"- Active version id for this turn: {active_ref}",
        f"- Active source file for this turn: {source_path}",
        f"- Existing saved versions before this turn: {len(versions)}",
    ]
    if pending_id:
        lines.append(f"- Pending output/proposal id for this turn: {pending_id}")
    if active_version:
        lines.extend(
            [
                f"- Active version operation: {active_version.get('operation') or 'unknown'}",
                f"- Active version created at: {active_version.get('created_at') or 'unknown'}",
                f"- Active version prompt: {active_version.get('prompt') or ''}",
            ]
        )
    elif base_version_id:
        lines.append("- Active version metadata: not found in document index; rely on the active source path above.")
    else:
        lines.append("- Active version metadata: original uploaded document.")
    return "\n".join(lines)


def _proposal_path(user_id: str, doc_id: str, proposal_id: str) -> Path:
    return storage.proposal_dir(user_id, doc_id, proposal_id) / "proposal.json"


def _load_proposal(user_id: str, doc_id: str, proposal_id: str) -> dict[str, Any]:
    path = _proposal_path(user_id, doc_id, proposal_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Proposal not found")
    raw = read_json(path, {})
    if not isinstance(raw, dict) or raw.get("document_id") != doc_id:
        raise HTTPException(status_code=404, detail="Proposal not found")
    return raw


async def _run_prompt(
    *,
    user_id: str,
    prompt: str,
    session_key: str,
    timeout_seconds: float,
    runner: PromptRunner | None,
) -> str:
    if runner is not None:
        return await runner(user_id, "documents", prompt, session_key, timeout_seconds)
    return await run_module_prompt(
        user_id,
        "documents",
        prompt,
        session_key=session_key,
        timeout_seconds=timeout_seconds,
    )


def _persist_result(
    *,
    user_id: str,
    doc: dict[str, Any],
    version_id: str,
    operation: str,
    prompt: str | None,
    response_text: str,
    target_path: Path | None,
    source_path: Path,
    handler: DocumentSkillHandler,
    replace: bool,
    base_version_id: str | None,
) -> dict[str, Any]:
    now = utc_now()
    parsed = _parse_response(response_text)
    output_file: str | None = None
    output_type = "md"
    wrote_file = False
    validation: dict[str, Any] | None = None
    content: Any = parsed
    result_path = storage.version_dir(user_id, str(doc["id"]), version_id) / "result.md"

    if target_path is not None:
        if not target_path.exists() or target_path.stat().st_size <= 0:
            raise HTTPException(
                status_code=502,
                detail=(
                    "Hermes did not create the expected document artifact. "
                    f"Expected output file: {target_path}"
                ),
            )
        try:
            validation = handler.validate_artifact(target_path)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Generated artifact is invalid: {exc}") from exc
        if not validation.get("valid", False):
            raise HTTPException(status_code=502, detail=f"Generated artifact failed validation: {validation}")
        if _same_file_bytes(source_path, target_path):
            raise HTTPException(status_code=502, detail="Generated artifact is identical to the source file.")
        output_file = str(target_path)
        output_type = target_path.suffix.lower().lstrip(".") or "file"
        wrote_file = True
        content = _artifact_summary(parsed, target_path, validation)
        result_path.write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        result_path.write_text(response_text, encoding="utf-8")

    version = {
        "id": version_id,
        "version_id": version_id,
        "operation": operation,
        "label": OPERATION_LABELS.get(operation, operation),
        "prompt": prompt,
        "base_version_id": base_version_id,
        "content": content,
        "path": str(output_file or result_path),
        "result_file": str(result_path),
        "output_file": output_file,
        "output_type": output_type,
        "wrote_file": wrote_file,
        "validation": validation,
        "created_at": now,
    }

    versions = _versions_before_base(user_id, doc, base_version_id)
    if replace:
        versions = [item for item in versions if item.get("id") != version_id and item.get("version_id") != version_id]
    versions.append(version)
    doc["versions"] = versions
    doc["updated_at"] = now
    storage.save_document(user_id, doc)
    return version


def _persist_prepared_result(
    *,
    user_id: str,
    doc: dict[str, Any],
    version_id: str,
    proposal: dict[str, Any],
    base_version_id: str | None = None,
) -> dict[str, Any]:
    now = utc_now()
    output_file: str | None = None
    output_type = str(proposal.get("output_type") or "md")
    wrote_file = bool(proposal.get("wrote_file"))
    content = proposal.get("content")
    result_path = storage.version_dir(user_id, str(doc["id"]), version_id) / "result.md"

    if wrote_file:
        draft_path = storage.resolve_stored_path(str(proposal.get("output_file") or ""))
        if not draft_path.exists() or draft_path.stat().st_size <= 0:
            raise HTTPException(status_code=404, detail="Proposal artifact not found")
        target_path = storage.version_dir(user_id, str(doc["id"]), version_id) / draft_path.name
        shutil.copy2(draft_path, target_path)
        output_file = str(target_path)
        result_path.write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        result_path.write_text(_stringify_content(content), encoding="utf-8")

    version = {
        "id": version_id,
        "version_id": version_id,
        "operation": proposal.get("operation") or "freeform",
        "label": proposal.get("label") or OPERATION_LABELS.get(str(proposal.get("operation") or ""), "Version IA"),
        "prompt": proposal.get("prompt"),
        "base_version_id": base_version_id,
        "content": content,
        "path": str(output_file or result_path),
        "result_file": str(result_path),
        "output_file": output_file,
        "output_type": output_type,
        "wrote_file": wrote_file,
        "validation": proposal.get("validation"),
        "created_at": now,
    }

    doc["versions"] = _versions_before_base(user_id, doc, base_version_id) + [version]
    doc["updated_at"] = now
    storage.save_document(user_id, doc)
    return version


def _stringify_content(content: Any) -> str:
    if isinstance(content, str):
        return content
    return json.dumps(content, ensure_ascii=False, indent=2)


def _same_file_bytes(left: Path, right: Path) -> bool:
    try:
        if not left.is_file() or not right.is_file():
            return False
        if left.resolve() == right.resolve():
            return True
        if left.stat().st_size != right.stat().st_size:
            return False
        return left.read_bytes() == right.read_bytes()
    except OSError:
        return False


def _artifact_summary(parsed: Any, target_path: Path, validation: dict[str, Any]) -> dict[str, Any]:
    summary = ""
    if isinstance(parsed, dict):
        summary = str(parsed.get("summary") or parsed.get("message") or "").strip()
    if not summary and isinstance(parsed, str):
        summary = parsed.strip()
    return {
        "summary": summary or f"Fichier genere: {target_path.name}",
        "output_file": str(target_path),
        "validation": validation,
    }


def _parse_response(text: str) -> Any:
    raw = (text or "").strip()
    if not raw:
        return ""
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw, flags=re.IGNORECASE)
    if fenced:
        try:
            return json.loads(fenced.group(1).strip())
        except json.JSONDecodeError:
            pass
    for start_char, end_char in (("{", "}"), ("[", "]")):
        start = raw.find(start_char)
        end = raw.rfind(end_char)
        if start >= 0 and end > start:
            try:
                return json.loads(raw[start : end + 1])
            except json.JSONDecodeError:
                pass
    return raw


def _find_version(doc: dict[str, Any], version_id: str) -> dict[str, Any]:
    for version in doc.get("versions", []):
        if version.get("id") == version_id or version.get("version_id") == version_id:
            return version
    raise HTTPException(status_code=404, detail="Version not found")


def _read_version_or_original_text(doc: dict[str, Any], version_id: str | None) -> str:
    if not version_id:
        path = storage.resolve_stored_path(str(doc["path"]))
    else:
        version = _find_version(doc, version_id)
        path = storage.resolve_stored_path(str(version.get("output_file") or version.get("path") or ""))
    try:
        return resolve_document_handler(path).read_text(path)
    except Exception as exc:
        return f"[Extraction failed: {exc}]"


def _latest_text(doc: dict[str, Any], fallback: str) -> str:
    versions = list(doc.get("versions") or [])
    if not versions:
        return fallback
    latest = versions[-1]
    version_id = str(latest.get("id") or latest.get("version_id") or "")
    return _read_version_or_original_text(doc, version_id) if version_id else fallback


def _looks_like_runtime_failure(text: str) -> bool:
    lowered = (text or "").lower()
    return "rate limit" in lowered or "llm configuration is incomplete" in lowered or "api key" in lowered and "missing" in lowered


def _xlsx_preview_payload(path: Path) -> dict[str, Any]:
    from openpyxl import load_workbook
    from openpyxl.cell.cell import MergedCell

    workbook = load_workbook(path, data_only=False)
    try:
        sheet = workbook.worksheets[0]
        max_rows = min(sheet.max_row or 0, 200)
        max_cols = min(sheet.max_column or 0, 60)
        merged = _xlsx_merge_maps(sheet)
        rows: list[str] = []

        for row_index in range(1, max_rows + 1):
            cells: list[str] = []
            for col_index in range(1, max_cols + 1):
                key = (row_index, col_index)
                if key in merged["skip"]:
                    continue
                cell = sheet.cell(row=row_index, column=col_index)
                if isinstance(cell, MergedCell):
                    continue
                span = merged["span"].get(key, (1, 1))
                comment = cell.comment.text if cell.comment else ""
                attrs = [
                    f'data-cell="{html.escape(cell.coordinate)}"',
                    f'style="{html.escape(_xlsx_cell_css(cell))}"',
                    f'title="{html.escape(comment)}"' if comment else "",
                    'class="xlsx-commented"' if comment else "",
                    f'rowspan="{span[0]}"' if span[0] > 1 else "",
                    f'colspan="{span[1]}"' if span[1] > 1 else "",
                ]
                attrs_text = " ".join(item for item in attrs if item)
                text = html.escape(_xlsx_cell_text(cell))
                marker = '<span class="xlsx-comment-dot" aria-hidden="true"></span>' if comment else ""
                cells.append(f"<td {attrs_text}>{text}{marker}</td>")
            rows.append(f"<tr>{''.join(cells)}</tr>")

        return {
            "type": "html",
            "format": "xlsx",
            "sheet_name": sheet.title,
            "truncated": bool((sheet.max_row or 0) > max_rows or (sheet.max_column or 0) > max_cols),
            "max_rows": max_rows,
            "max_cols": max_cols,
            "html": f"<table>{''.join(rows)}</table>",
        }
    finally:
        workbook.close()


def _pdf_preview_payload(path: Path) -> dict[str, Any]:
    from pypdf import PdfReader
    import pypdfium2 as pdfium

    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")

    reader = PdfReader(str(path))
    pdf = pdfium.PdfDocument(str(path))
    pages: list[dict[str, Any]] = []
    try:
        total_pages = min(len(pdf), 80)
        for index in range(total_pages):
            page = pdf[index]
            bitmap = page.render(scale=1.55)
            image = bitmap.to_pil()
            buffer = io.BytesIO()
            image.save(buffer, format="PNG", optimize=True)
            text = reader.pages[index].extract_text() if index < len(reader.pages) else ""
            pages.append(
                {
                    "page": index + 1,
                    "image": "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii"),
                    "text": text or "",
                    "width": image.width,
                    "height": image.height,
                }
            )
    finally:
        pdf.close()

    return {
        "type": "pdf-pages",
        "format": "pdf",
        "pages": pages,
        "page_count": len(reader.pages),
        "truncated": len(reader.pages) > len(pages),
    }


def _xlsx_merge_maps(sheet: Any) -> dict[str, Any]:
    span: dict[tuple[int, int], tuple[int, int]] = {}
    skip: set[tuple[int, int]] = set()
    for merged_range in sheet.merged_cells.ranges:
        min_row, min_col = merged_range.min_row, merged_range.min_col
        max_row, max_col = merged_range.max_row, merged_range.max_col
        span[(min_row, min_col)] = (max_row - min_row + 1, max_col - min_col + 1)
        for row in range(min_row, max_row + 1):
            for col in range(min_col, max_col + 1):
                if row == min_row and col == min_col:
                    continue
                skip.add((row, col))
    return {"span": span, "skip": skip}


def _xlsx_cell_text(cell: Any) -> str:
    value = cell.value
    if value is None:
        return ""
    return str(value)


def _xlsx_cell_css(cell: Any) -> str:
    parts: list[str] = []
    font = cell.font
    fill = cell.fill
    alignment = cell.alignment

    color = _openpyxl_color(font.color)
    if color:
        parts.append(f"color: {color}")
    if font.bold:
        parts.append("font-weight: 700")
    if font.italic:
        parts.append("font-style: italic")
    if font.sz:
        parts.append(f"font-size: {font.sz}px")

    fill_color = _openpyxl_color(fill.fgColor)
    if fill_color and fill.fill_type:
        parts.append(f"background: {fill_color}")

    if alignment.horizontal:
        parts.append(f"text-align: {alignment.horizontal}")
    if alignment.vertical:
        parts.append(f"vertical-align: {alignment.vertical}")

    return "; ".join(parts)


def _openpyxl_color(color: Any) -> str:
    if not color:
        return ""
    rgb = getattr(color, "rgb", None)
    if isinstance(rgb, str) and len(rgb) >= 6:
        value = rgb[-6:]
        if value.upper() != "000000":
            return f"#{value}"
    return ""
