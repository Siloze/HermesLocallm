from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel

from srcs.config import settings
from srcs.core.auth import get_user_id
from srcs.core.modules.shared.storage import module_root, safe_id, utc_now, write_json
from modules.agent import run_module_prompt

router = APIRouter(prefix="/m/meetings", tags=["meetings"])


class TranscribeRequest(BaseModel):
    audio_path: str
    language: str | None = None


class PromptRequest(BaseModel):
    transcript: str
    prompt: str


@router.get("/health")
async def health() -> dict[str, Any]:
    if not settings.whisperx_url:
        return {"ready": False, "detail": "HERMES_WHISPERX_URL is not configured"}
    try:
        async with httpx.AsyncClient(timeout=10, verify=not settings.whisperx_allow_self_signed) as client:
            response = await client.get(f"{settings.whisperx_url.rstrip('/')}/health")
        return {"ready": response.status_code < 500, "status_code": response.status_code, "upstream": response.text[:500]}
    except Exception as exc:
        return {"ready": False, "detail": str(exc)}


async def _post_transcription(files: dict[str, Any] | None = None, json_payload: dict[str, Any] | None = None) -> dict[str, Any]:
    if not settings.whisperx_url:
        raise HTTPException(status_code=424, detail="HERMES_WHISPERX_URL is not configured")
    async with httpx.AsyncClient(timeout=300, verify=not settings.whisperx_allow_self_signed) as client:
        response = await client.post(
            f"{settings.whisperx_url.rstrip('/')}/transcribe/file" if files else f"{settings.whisperx_url.rstrip('/')}/transcribe",
            files=files,
            json=json_payload,
        )
    if response.status_code >= 400:
        raise HTTPException(status_code=502, detail=response.text)
    return response.json()


@router.post("/transcribe/file")
async def transcribe_file(
    file: UploadFile = File(...),
    language: str | None = None,
    user_id: str = Depends(get_user_id),
) -> dict[str, Any]:
    content = await file.read()
    meeting_id = safe_id("meeting")
    target = module_root(user_id, "meetings") / "uploads" / meeting_id / Path(file.filename or "audio").name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    files = {"file": (target.name, content, file.content_type or "application/octet-stream")}
    result = await _post_transcription(files=files)
    result["source_path"] = str(target)
    result["created_at"] = utc_now()
    write_json(module_root(user_id, "meetings") / "transcripts" / f"{meeting_id}.json", result)
    return result


@router.post("/transcribe")
async def transcribe(body: TranscribeRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    source = Path(body.audio_path)
    if not source.exists():
        raise HTTPException(status_code=404, detail="Audio file not found")
    payload = {"audio_path": str(source), "language": body.language}
    result = await _post_transcription(json_payload=payload)
    meeting_id = safe_id("meeting")
    result["source_path"] = str(source)
    result["created_at"] = utc_now()
    write_json(module_root(user_id, "meetings") / "transcripts" / f"{meeting_id}.json", result)
    return result


@router.post("/prompt")
async def prompt_transcript(body: PromptRequest, user_id: str = Depends(get_user_id)) -> dict[str, Any]:
    prompt = f"Transcript de réunion:\n{body.transcript}\n\nDemande:\n{body.prompt}"
    result = await run_module_prompt(user_id, "meetings", prompt, session_key="meetings", timeout_seconds=300)
    return {"content": result}
