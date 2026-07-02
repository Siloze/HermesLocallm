from __future__ import annotations

import shutil
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, StreamingResponse

from srcs.core.auth import get_user_id
from srcs.core.modules import module_context, run_due_cleanups
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json
from . import runs, service, storage
from .models import AIRunCreateRequest, AIRequest, AnnotationRequest, ProposalCommitRequest


router = APIRouter(prefix="/m/documents", tags=["documents"])


@router.get("/")
async def list_documents(user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    await run_due_cleanups(context.user_id, module_ids=["documents"])
    return service.list_documents(context)


@router.post("/upload")
async def upload_document(file: UploadFile = File(...), user_id: str = Depends(get_user_id)) -> dict:
    content = await file.read()
    filename = Path(file.filename or "untitled").name
    provisional = storage.make_document_record(Path(filename), len(content))
    target_dir = storage.original_dir(user_id, provisional["id"])
    path = target_dir / filename
    path.write_bytes(content)
    doc = storage.make_document_record(path, len(content))
    doc["id"] = provisional["id"]
    storage.save_document(user_id, doc)
    return {"success": True, "document": doc, **doc}


@router.get("/{doc_id}")
async def get_document(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    await run_due_cleanups(context.user_id, module_ids=["documents"])
    return service.get_document_payload(context, doc_id)


@router.delete("/{doc_id}")
async def delete_document(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    doc = storage.get_document(user_id, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    shutil.rmtree(storage.docs_root(user_id) / doc_id, ignore_errors=True)
    storage.remove_document(user_id, doc_id)
    return {"success": True, "ok": True, "document_id": doc_id}


@router.get("/{doc_id}/download")
async def download_document(doc_id: str, user_id: str = Depends(get_user_id)):
    await run_due_cleanups(user_id, module_ids=["documents"])
    doc = storage.get_document(user_id, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    path = storage.resolve_stored_path(str(doc["path"]))
    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(path, media_type=storage.mime_type(str(doc.get("filename") or path.name)), filename=path.name)


@router.get("/{doc_id}/raw")
async def raw_document(doc_id: str, user_id: str = Depends(get_user_id)):
    await run_due_cleanups(user_id, module_ids=["documents"])
    doc = storage.get_document(user_id, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    path = storage.resolve_stored_path(str(doc["path"]))
    if not path.exists():
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(
        path,
        media_type=storage.mime_type(str(doc.get("filename") or path.name)),
        filename=path.name,
        content_disposition_type="inline",
    )


@router.get("/{doc_id}/content")
async def document_content(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    await run_due_cleanups(context.user_id, module_ids=["documents"])
    return service.read_document_content(context, doc_id)


@router.get("/{doc_id}/history")
async def document_history(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    await run_due_cleanups(context.user_id, module_ids=["documents"])
    return service.document_history(context, doc_id)


@router.get("/{doc_id}/preview")
async def document_preview(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    await run_due_cleanups(context.user_id, module_ids=["documents"])
    return service.preview_document(context, doc_id)


@router.post("/ai")
async def run_ai(body: AIRequest, user_id: str = Depends(get_user_id)) -> dict:
    return await service.run_ai_operation(module_context(user_id, "documents"), body)


@router.post("/ai/propose")
async def propose_ai(body: AIRequest, user_id: str = Depends(get_user_id)) -> dict:
    return await service.create_ai_proposal(module_context(user_id, "documents"), body)


@router.get("/ai/runs")
async def list_ai_runs(
    document_id: str | None = None,
    active_only: bool = Query(False),
    user_id: str = Depends(get_user_id),
) -> dict:
    return runs.list_runs(module_context(user_id, "documents"), document_id=document_id, active_only=active_only)


@router.post("/ai/runs")
async def create_ai_run(body: AIRunCreateRequest, user_id: str = Depends(get_user_id)) -> dict:
    kind = "proposal" if body.kind == "proposal" else "operation"
    context = module_context(user_id, "documents")
    run = runs.create_run(context, AIRequest(**body.model_dump(exclude={"kind"})), kind)
    await runs.ensure_started(context, str(run["id"]))
    return run


@router.get("/ai/runs/{run_id}")
async def get_ai_run(run_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return runs.get_run(module_context(user_id, "documents"), run_id)


@router.get("/ai/runs/{run_id}/events")
async def get_ai_run_events(run_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return runs.list_events(module_context(user_id, "documents"), run_id)


@router.get("/ai/runs/{run_id}/stream")
async def stream_ai_run(run_id: str, user_id: str = Depends(get_user_id)) -> StreamingResponse:
    return StreamingResponse(runs.stream_run(module_context(user_id, "documents"), run_id), media_type="text/event-stream")


@router.post("/{doc_id}/proposals/accept")
async def accept_proposal(doc_id: str, body: ProposalCommitRequest, user_id: str = Depends(get_user_id)) -> dict:
    return service.accept_ai_proposal(module_context(user_id, "documents"), doc_id, body.proposal_id, base_version_id=body.base_version_id)


@router.post("/{doc_id}/proposals/reject")
async def reject_proposal(doc_id: str, body: ProposalCommitRequest, user_id: str = Depends(get_user_id)) -> dict:
    return service.reject_ai_proposal(module_context(user_id, "documents"), doc_id, body.proposal_id)


@router.get("/{doc_id}/proposals/{proposal_id}/raw")
async def get_proposal_raw(doc_id: str, proposal_id: str, user_id: str = Depends(get_user_id)):
    path = service.proposal_raw_path(module_context(user_id, "documents"), doc_id, proposal_id)
    return FileResponse(path, media_type=storage.mime_type(path.name), filename=path.name)


@router.get("/{doc_id}/proposals/{proposal_id}/preview")
async def get_proposal_preview(doc_id: str, proposal_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return service.preview_proposal(module_context(user_id, "documents"), doc_id, proposal_id)


@router.post("/{doc_id}/versions/{version_id}/restore")
async def restore_version(doc_id: str, version_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return service.restore_version(module_context(user_id, "documents"), doc_id, version_id)


@router.get("/{doc_id}/versions/{version_id}/content")
async def get_version_content(doc_id: str, version_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return service.version_content(module_context(user_id, "documents"), doc_id, version_id)


@router.get("/{doc_id}/versions/{version_id}/raw")
async def get_version_raw(doc_id: str, version_id: str, user_id: str = Depends(get_user_id)):
    path = service.version_raw_path(module_context(user_id, "documents"), doc_id, version_id)
    return FileResponse(path, media_type=storage.mime_type(path.name), filename=path.name)


@router.get("/{doc_id}/versions/{version_id}/preview")
async def get_version_preview(doc_id: str, version_id: str, user_id: str = Depends(get_user_id)) -> dict:
    return service.preview_version(module_context(user_id, "documents"), doc_id, version_id)


@router.get("/{doc_id}/annotations")
async def list_annotations(doc_id: str, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    service.get_document_payload(context, doc_id)
    annotations = read_json(storage.annotations_path(user_id, doc_id), [])
    return {"annotations": annotations if isinstance(annotations, list) else []}


@router.post("/{doc_id}/annotations")
async def add_annotation(doc_id: str, body: AnnotationRequest, user_id: str = Depends(get_user_id)) -> dict:
    context = module_context(user_id, "documents")
    service.get_document_payload(context, doc_id)
    text = (body.text or body.content or "").strip()
    if not text:
        raise HTTPException(status_code=422, detail="Annotation text is required")
    path = storage.annotations_path(user_id, doc_id)
    annotations = read_json(path, [])
    annotations = annotations if isinstance(annotations, list) else []
    annotation = {
        "id": safe_id("ann"),
        "document_id": doc_id,
        "text": text,
        "content": text,
        "target_type": body.target_type or "document",
        "target_id": body.target_id,
        "page": body.page,
        "anchor": body.anchor,
        "metadata": body.metadata,
        "created_at": utc_now(),
        "author": user_id,
    }
    annotations.append(annotation)
    write_json(path, annotations)
    return annotation


@router.get("/{doc_id}/compare")
async def compare_versions(
    doc_id: str,
    from_version_id: str | None = None,
    to_version_id: str | None = None,
    left: str | None = None,
    right: str | None = None,
    user_id: str = Depends(get_user_id),
) -> dict:
    left_ref = None if left in {None, "original"} else left
    right_ref = None if right in {None, "latest", ""} else right
    return service.compare_versions(
        module_context(user_id, "documents"),
        doc_id,
        from_version_id or left_ref,
        to_version_id or right_ref,
    )
