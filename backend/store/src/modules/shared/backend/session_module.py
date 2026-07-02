from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import AsyncIterator

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from srcs.config import settings
from srcs.core.auth import get_user_id
from srcs.core.modules import UserModuleContext, module_context
from srcs.core.modules.shared.storage import read_json, safe_id, utc_now, write_json
from modules.agent import run_module_prompt, stream_module_prompt


class RunRequest(BaseModel):
    prompt: str | None = None
    query: str | None = None
    instruction: str | None = None
    start_url: str | None = None
    session_id: str | None = None
    session_key: str | None = None

    model_config = {"extra": "allow"}

    def resolved_prompt(self) -> str:
        return (self.prompt or self.query or self.instruction or "").strip()


class SessionRequest(BaseModel):
    title: str | None = None
    query: str | None = None
    start_url: str | None = None

    model_config = {"extra": "allow"}


class PreferencesRequest(BaseModel):
    preferences: dict = Field(default_factory=dict)

    model_config = {"extra": "allow"}


def build_session_router(module_id: str) -> APIRouter:
    router = APIRouter(prefix=f"/m/{module_id}", tags=[module_id])

    def index_path(context: UserModuleContext):
        return context.path("sessions.json")

    def session_path(context: UserModuleContext, session_id: str):
        return context.path("sessions", f"{session_id}.json")

    def artifacts_root(context: UserModuleContext, session_id: str) -> Path:
        path = context.root / "artifacts" / session_id
        path.mkdir(parents=True, exist_ok=True)
        return path

    def preferences_path(context: UserModuleContext):
        return context.path("preferences.json")

    def load_index(context: UserModuleContext) -> dict:
        return read_json(index_path(context), {})

    def save_index(context: UserModuleContext, payload: dict) -> None:
        write_json(index_path(context), payload)

    def browser_runtime_health() -> dict:
        return {
            "ready": True,
            "runtime": "hermes-agent-browser",
            "managed_by": "hermes-gateway-manager",
            "detail": "Browser execution is handled by the per-user Hermes gateway runtime.",
            "skill_installed": None,
            "skill_path": None,
            "agent_browser": None,
            "node": None,
            "npx": None,
            "playwright_cli": None,
            "browser_executable": None,
            "browser_tool_ready": None,
            "browser_tool_error": None,
            "missing_shared_libs": [],
        }

    def browser_artifacts_from_reply(user_id: str, session_id: str, reply: str) -> list[dict]:
        if module_id != "browser" or not reply:
            return []
        candidates: list[str] = []
        patterns = [
            r"MEDIA:\s*([^\s`\"']+\.(?:png|jpe?g|webp|gif))",
            r'"screenshot_path"\s*:\s*"([^"]+\.(?:png|jpe?g|webp|gif))"',
            r"'screenshot_path'\s*:\s*'([^']+\.(?:png|jpe?g|webp|gif))'",
            r"(/(?:tmp|var/lib/hermes|srv/hermes)[^\s`\"']+\.(?:png|jpe?g|webp|gif))",
        ]
        for pattern in patterns:
            candidates.extend(re.findall(pattern, reply, flags=re.IGNORECASE))

        root = artifacts_root(user_id, session_id)
        artifacts: list[dict] = []
        seen: set[Path] = set()
        for raw in candidates:
            source = Path(os.path.expanduser(str(raw).strip())).resolve()
            if source in seen or not source.exists() or not source.is_file():
                continue
            if is_blank_visual_file(source):
                continue
            seen.add(source)
            name = f"{len(artifacts) + 1:02d}-{source.name}"
            target = root / name
            try:
                shutil.copyfile(source, target)
            except OSError:
                continue
            artifacts.append({
                "name": target.name,
                "size": target.stat().st_size,
                "url": f"/platform/backend/m/{module_id}/sessions/{session_id}/artifacts/{target.name}",
            })
        return artifacts

    def merge_artifacts(existing: list[dict], additions: list[dict]) -> list[dict]:
        merged = list(existing)
        seen = {str(item.get("url") or item.get("name") or "") for item in merged if isinstance(item, dict)}
        for item in additions:
            key = str(item.get("url") or item.get("name") or "")
            if not key or key in seen:
                continue
            seen.add(key)
            merged.append(item)
        return merged

    def parse_browser_tool_output(output) -> dict:
        if isinstance(output, dict):
            return output
        if not isinstance(output, str):
            return {}
        try:
            payload = json.loads(output)
        except json.JSONDecodeError:
            return {}
        return payload if isinstance(payload, dict) else {}

    def browser_page_state_from_output(
        output,
        artifacts: list[dict],
        *,
        current_url: str | None = None,
        page_title: str | None = None,
    ) -> dict | None:
        payload = parse_browser_tool_output(output)
        if not payload:
            return None
        next_url = payload.get("url")
        next_title = payload.get("title") or payload.get("page_title")
        resolved_url = next_url if isinstance(next_url, str) else current_url
        resolved_title = next_title if isinstance(next_title, str) else page_title
        if not resolved_url and not resolved_title and not artifacts:
            return None
        return {
            "current_url": resolved_url,
            "page_title": resolved_title,
            "artifacts": artifacts,
        }

    def build_browser_prompt(prompt: str, start_url: str | None) -> str:
        if module_id != "browser":
            return prompt
        parts = [
            "Browser task.",
            f"Start URL: {start_url.strip()}" if start_url and start_url.strip() else "",
            f"User instruction: {prompt}",
            (
                "Execution rules:\n"
                "- If a Start URL is provided, navigate to it first before applying the user instruction.\n"
                "- Do not ask the user to repeat the URL when Start URL is present.\n"
                "- Use browser tools until the requested inspection/action is actually complete.\n"
                "- Use structured browser snapshots and browser navigation/click tools to inspect pages and follow relevant links.\n"
                "- Use browser_vision only when visual reasoning is required and the snapshot does not contain the information; screenshots are captured separately for the UI.\n"
                "- The visible final answer must summarize what was actually done, not a plan for what you will do next.\n"
                "- If your final answer would say that a browser action should happen next, do not answer yet: perform that browser action first.\n"
                "- If the requested information is not present after inspecting the relevant page(s), say clearly that it is not published/available on the inspected page(s), instead of saying you will keep looking.\n"
                "- End the final answer with exactly one status line and no text after it:\n"
                "  BROWSER_RESULT_STATUS: complete|blocked|failed\n"
                "- Use complete only when the user's browser instruction has been answered and browser evidence was captured.\n"
                "- Use blocked when the browser reached a real blocker such as missing credentials, captcha, access denied, or missing user input.\n"
                "- Use failed when tools/runtime failed before a useful browser result was produced."
            ),
        ]
        return "\n\n".join(part for part in parts if part)

    def parse_browser_result_status(result: str) -> str | None:
        if module_id != "browser" or not result:
            return None
        match = re.search(
            r"(?im)^\s*BROWSER_RESULT_STATUS\s*:\s*(complete|blocked|failed)\s*$",
            result,
        )
        return match.group(1).lower() if match else None

    def strip_browser_result_contract(result: str) -> str:
        if module_id != "browser" or not result:
            return result
        cleaned = re.sub(
            r"(?im)^\s*BROWSER_RESULT_STATUS\s*:\s*(?:complete|blocked|failed)\s*$",
            "",
            result,
        )
        cleaned = re.sub(
            r"(?i)\s*MEDIA:\s*[^\s`\"']+\.(?:png|jpe?g|webp|gif)",
            "",
            cleaned,
        )
        return cleaned.strip()

    def browser_visual_artifact_count(artifacts: list[dict]) -> int:
        return len([
            item
            for item in artifacts
            if isinstance(item, dict) and re.search(r"\.(?:png|jpe?g|webp|gif)$", str(item.get("name") or ""), re.IGNORECASE)
        ])

    def is_blank_visual_file(path: Path) -> bool:
        if not re.search(r"\.(?:png|jpe?g|webp|gif)$", path.name, re.IGNORECASE):
            return False
        try:
            from PIL import Image, ImageStat

            with Image.open(path) as image:
                stat = ImageStat.Stat(image.convert("RGB"))
                extrema = image.convert("RGB").getextrema()
            if all(channel[0] == channel[1] for channel in extrema):
                return True
            return all(value >= 254.5 for value in stat.mean) and path.stat().st_size < 8192
        except Exception:
            return False

    def _profile_name(user_id: str) -> str:
        return f"user-{str(user_id).replace('@', '_at_')}"

    def _safe_observability_key(value: str) -> str:
        return re.sub(r"[^A-Za-z0-9_.:-]+", "_", value.strip() or "default")

    def browser_observability_artifacts(user_id: str, session_id: str, task_id: str) -> list[dict]:
        if module_id != "browser":
            return []
        records_path = (
            settings.profiles_path
            / _profile_name(user_id)
            / "cache"
            / "browser-observability"
            / f"{_safe_observability_key(task_id)}.jsonl"
        )
        if not records_path.exists():
            return []
        root = artifacts_root(user_id, session_id)
        artifacts: list[dict] = []
        seen_names = {item.name for item in root.iterdir() if item.is_file()}
        seen_sources: set[str] = set()
        try:
            lines = records_path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            return []
        for line in lines:
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(record, dict) or not record.get("success"):
                continue
            raw_path = record.get("path")
            if not isinstance(raw_path, str) or not raw_path:
                continue
            source = Path(raw_path).resolve()
            if str(source) in seen_sources or not source.exists() or not source.is_file():
                continue
            seen_sources.add(str(source))
            if is_blank_visual_file(source):
                continue
            name = source.name
            target = root / name
            if name not in seen_names:
                try:
                    shutil.copyfile(source, target)
                except OSError:
                    continue
                seen_names.add(name)
            artifacts.append({
                "name": target.name,
                "size": target.stat().st_size,
                "url": f"/platform/backend/m/{module_id}/sessions/{session_id}/artifacts/{target.name}",
            })
        return artifacts

    def browser_incomplete_reason(result: str, artifacts: list[dict]) -> str | None:
        if module_id != "browser":
            return None
        visible_result = strip_browser_result_contract(result or "")
        compact = " ".join(visible_result.split()).lower()
        if not compact:
            return "Hermes n'a pas produit de réponse finale."
        result_status = parse_browser_result_status(result or "")
        if not result_status:
            return "Contrat final browser manquant: BROWSER_RESULT_STATUS."
        if result_status != "complete":
            return f"Run browser terminé avec status {result_status}."
        if browser_visual_artifact_count(artifacts) == 0:
            return "Aucune capture browser n'a été produite pour ce run."
        return None

    def session_status(status: str) -> str:
        if module_id == "browser" and status == "done":
            return "completed"
        return status

    def upsert_session(
        context: UserModuleContext,
        session_id: str,
        title: str | None = None,
        status: str = "idle",
        **updates,
    ) -> dict:
        index = load_index(context)
        now = utc_now()
        existing = index.get(session_id) if isinstance(index.get(session_id), dict) else {}
        next_title = existing.get("title") or title or updates.get("query") or updates.get("instruction") or "Nouvelle session"
        session = {
            "id": session_id,
            "title": next_title,
            "status": session_status(status),
            "created_at": existing.get("created_at") or now,
            "updated_at": now,
            "query": updates.get("query", existing.get("query", "")),
            "last_reply": updates.get("last_reply", existing.get("last_reply")),
            "parsed_result": updates.get("parsed_result", existing.get("parsed_result")),
            "last_error": updates.get("last_error", existing.get("last_error")),
            "last_run_at": updates.get("last_run_at", existing.get("last_run_at")),
            "source_count": updates.get("source_count", existing.get("source_count", 0)),
            "confidence": updates.get("confidence", existing.get("confidence")),
            "start_url": updates.get("start_url", existing.get("start_url")),
            "gateway_session_key": updates.get("gateway_session_key", existing.get("gateway_session_key")),
            "current_url": updates.get("current_url", existing.get("current_url")),
            "page_title": updates.get("page_title", existing.get("page_title")),
            "last_instruction": updates.get("last_instruction", existing.get("last_instruction")),
            "event_count": updates.get("event_count", existing.get("event_count", 0)),
            "artifact_count": updates.get("artifact_count", existing.get("artifact_count", 0)),
            "artifacts": updates.get("artifacts", existing.get("artifacts", [])),
        }
        index[session_id] = session
        save_index(context, index)
        return session

    @router.get("/status")
    async def status(user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        sessions = load_index(context)
        running = [item for item in sessions.values() if isinstance(item, dict) and item.get("status") == "running"]
        return {
            "ready": True,
            "module": module_id,
            "runtime": browser_runtime_health() if module_id == "browser" else "hermes-agent",
            "total_sessions": len([item for item in sessions.values() if isinstance(item, dict)]),
            "active_sessions": len(running),
            "running": bool(running),
            "running_sessions": running,
        }

    @router.get("/preferences")
    async def get_preferences(user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        preferences = read_json(preferences_path(context), {})
        return {"preferences": preferences} if module_id == "browser" else preferences

    @router.put("/preferences")
    async def put_preferences(body: PreferencesRequest, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        extras = dict(body.model_extra or {})
        payload = {**read_json(preferences_path(context), {}), **body.preferences, **extras, "updated_at": utc_now()}
        write_json(preferences_path(context), payload)
        return {"preferences": payload} if module_id == "browser" else payload

    @router.post("/prepare")
    async def prepare(user_id: str = Depends(get_user_id)) -> dict:
        status_payload = await status(user_id)
        runtime = browser_runtime_health() if module_id == "browser" else "hermes-agent"
        return {"ok": True, "ready": status_payload.get("ready", False), "runtime": runtime}

    @router.get("/sessions")
    async def list_sessions(user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        items = [item for item in load_index(context).values() if isinstance(item, dict)]
        items.sort(key=lambda item: item.get("updated_at") or "", reverse=True)
        return {"sessions": items}

    @router.post("/sessions")
    async def create_session(body: SessionRequest, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        return upsert_session(
            context,
            safe_id(module_id),
            body.title or body.query,
            "idle",
            query=body.query or "",
            start_url=body.start_url,
            current_url=body.start_url,
        )

    @router.get("/sessions/{session_id}")
    async def get_session(session_id: str, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        index = load_index(context)
        session = index.get(session_id)
        if not session:
            raise HTTPException(status_code=404, detail="Session not found")
        return session

    @router.delete("/sessions/{session_id}")
    async def delete_session(session_id: str, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        index = load_index(context)
        index.pop(session_id, None)
        save_index(context, index)
        session_path(context, session_id).unlink(missing_ok=True)
        return {"ok": True}

    @router.get("/sessions/{session_id}/events")
    async def get_session_events(session_id: str, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        return {"events": read_json(session_path(context, session_id), [])}

    @router.get("/sessions/{session_id}/artifacts/{artifact_name:path}")
    async def get_artifact(session_id: str, artifact_name: str, user_id: str = Depends(get_user_id)):
        context = module_context(user_id, module_id)
        root = artifacts_root(context, session_id).resolve()
        path = (root / artifact_name).resolve()
        if not str(path).startswith(str(root)) or not path.exists() or not path.is_file():
            raise HTTPException(status_code=404, detail="Artifact not found")
        return FileResponse(path, filename=path.name)

    @router.post("/sessions/{session_id}/run")
    async def stream_run(
        session_id: str,
        body: RunRequest,
        user_id: str = Depends(get_user_id),
    ) -> StreamingResponse:
        context = module_context(user_id, module_id)
        async def events() -> AsyncIterator[str]:
            prompt = body.resolved_prompt()
            if not prompt:
                yield "event: error\n"
                yield f"data: {json.dumps({'detail': 'Prompt is required.'}, ensure_ascii=False)}\n\n"
                yield "event: done\ndata: {\"ok\": false}\n\n"
                return
            session = upsert_session(
                context,
                session_id,
                status="running",
                query=body.query or prompt,
                start_url=body.start_url,
                current_url=body.start_url,
                last_instruction=body.instruction,
                gateway_session_key=body.session_key or session_id,
                last_run_at=utc_now(),
            )
            yield "event: session\n"
            yield f"data: {json.dumps({'session': session}, ensure_ascii=False)}\n\n"
            yield "event: status\ndata: {\"status\": \"running\", \"label\": \"Hermes travaille...\"}\n\n"
            try:
                result = ""
                raw_result = ""
                live_artifacts: list[dict] = []
                live_current_url = body.start_url
                live_page_title: str | None = None
                effective_prompt = build_browser_prompt(prompt, body.start_url)
                history = read_json(session_path(context, session_id), [])
                if module_id == "browser":
                    seen_tool_outputs: set[str] = set()
                    tool_names: dict[str, str] = {}
                    async for item in stream_module_prompt(
                        user_id,
                        module_id,
                        effective_prompt,
                        session_key=body.session_key or session_id,
                        timeout_seconds=300.0,
                    ):
                        event_type = str(item.get("type") or "")
                        if event_type == "delta":
                            delta = str(item.get("delta") or "")
                            if not delta:
                                continue
                            raw_result += delta
                            result += delta
                            yield "event: assistant_delta\n"
                            yield f"data: {json.dumps({'delta': delta, 'reply': result}, ensure_ascii=False)}\n\n"
                            continue
                        if event_type == "text_done":
                            text = str(item.get("text") or "")
                            if text:
                                raw_result = text.strip()
                                result = strip_browser_result_contract(raw_result)
                                yield "event: assistant_replace\n"
                                yield f"data: {json.dumps({'reply': result}, ensure_ascii=False)}\n\n"
                            continue
                        if event_type == "completed":
                            text = str(item.get("text") or "")
                            if text:
                                raw_result = text.strip()
                                result = strip_browser_result_contract(raw_result)
                            continue
                        if event_type == "tool_call":
                            tool_id = str(item.get("id") or safe_id("tool"))
                            tool_name = str(item.get("name") or "Tool")
                            tool_names[tool_id] = tool_name
                            event = {
                                "id": tool_id,
                                "kind": "tool_call",
                                "created_at": utc_now(),
                                "name": tool_name,
                                "status": str(item.get("phase") or "running"),
                                "input": item.get("input"),
                            }
                            history.append(event)
                            yield "event: tool_call\n"
                            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                            continue
                        if event_type == "tool_output":
                            output = item.get("output")
                            output_key = f"{item.get('id')}:{json.dumps(output, sort_keys=True, ensure_ascii=False) if not isinstance(output, str) else output}"
                            if output_key in seen_tool_outputs:
                                continue
                            seen_tool_outputs.add(output_key)
                            new_artifacts = browser_artifacts_from_reply(user_id, session_id, str(output or ""))
                            live_artifacts = merge_artifacts(live_artifacts, new_artifacts)
                            tool_id = str(item.get("id") or safe_id("tool-output"))
                            tool_name = str(item.get("name") or tool_names.get(tool_id) or "Tool")
                            payload = parse_browser_tool_output(output)
                            next_url = payload.get("url")
                            next_title = payload.get("title") or payload.get("page_title")
                            if isinstance(next_url, str) and next_url:
                                live_current_url = next_url
                            if isinstance(next_title, str) and next_title:
                                live_page_title = next_title
                            if tool_name.startswith("browser_"):
                                live_artifacts = merge_artifacts(
                                    live_artifacts,
                                    browser_observability_artifacts(user_id, session_id, body.session_key or session_id),
                                )
                            event = {
                                "id": tool_id,
                                "kind": "tool_call_update",
                                "created_at": utc_now(),
                                "name": tool_name,
                                "status": "completed",
                                "output": output,
                            }
                            history.append(event)
                            yield "event: tool_call_update\n"
                            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                            page_state = browser_page_state_from_output(
                                output,
                                live_artifacts,
                                current_url=live_current_url,
                                page_title=live_page_title,
                            )
                            if page_state:
                                yield "event: page_state\n"
                                yield f"data: {json.dumps(page_state, ensure_ascii=False)}\n\n"
                            continue
                        if event_type == "error":
                            detail = str(item.get("detail") or "Browser run failed.")
                            raise RuntimeError(detail)
                else:
                    result = await run_module_prompt(
                        user_id,
                        module_id,
                        prompt,
                        session_key=body.session_key or session_id,
                        timeout_seconds=300.0,
                    )
                    history = read_json(session_path(context, session_id), [])
                final_raw_result = raw_result or result
                result = strip_browser_result_contract(final_raw_result)
                history.append({
                    "id": safe_id("event"),
                    "kind": "assistant_final",
                    "type": "result",
                    "prompt": prompt,
                    "reply": result,
                    "content": result,
                    "timestamp": utc_now(),
                    "created_at": utc_now(),
                })
                artifact_path = artifacts_root(context, session_id) / "last-result.md"
                artifact_path.write_text(result, encoding="utf-8")
                write_json(session_path(context, session_id), history)
                artifact = {"name": artifact_path.name, "size": artifact_path.stat().st_size, "url": f"/platform/backend/m/{module_id}/sessions/{session_id}/artifacts/{artifact_path.name}"}
                artifacts = merge_artifacts(
                    [artifact],
                    merge_artifacts(
                        merge_artifacts(live_artifacts, browser_observability_artifacts(user_id, session_id, body.session_key or session_id)),
                        browser_artifacts_from_reply(user_id, session_id, final_raw_result),
                    ),
                )
                incomplete_reason = browser_incomplete_reason(final_raw_result, artifacts)
                session = upsert_session(
                    context,
                    session_id,
                    status="error" if incomplete_reason else "done",
                    last_reply=result,
                    last_error=incomplete_reason,
                    event_count=len(history),
                    artifact_count=len(artifacts),
                    artifacts=artifacts,
                    current_url=live_current_url,
                    page_title=live_page_title,
                )
                yield "event: assistant\n"
                yield f"data: {json.dumps({'reply': result, 'created_at': utc_now()}, ensure_ascii=False)}\n\n"
                yield "event: result\n"
                yield f"data: {json.dumps({'content': result, 'reply': result, 'artifacts': artifacts}, ensure_ascii=False)}\n\n"
                yield "event: session\n"
                yield f"data: {json.dumps({'session': session}, ensure_ascii=False)}\n\n"
                yield f"event: done\ndata: {json.dumps({'ok': not bool(incomplete_reason), 'error': incomplete_reason}, ensure_ascii=False)}\n\n"
            except Exception as exc:
                session = upsert_session(context, session_id, status="failed" if module_id != "browser" else "error", last_error=str(exc))
                yield "event: error\n"
                yield f"data: {json.dumps({'detail': str(exc)}, ensure_ascii=False)}\n\n"
                yield "event: session\n"
                yield f"data: {json.dumps({'session': session}, ensure_ascii=False)}\n\n"
                yield "event: done\ndata: {\"ok\": false}\n\n"

        return StreamingResponse(events(), media_type="text/event-stream")

    @router.post("/run")
    async def run(body: RunRequest, user_id: str = Depends(get_user_id)) -> dict:
        context = module_context(user_id, module_id)
        session_id = body.session_id or body.session_key or safe_id(module_id)
        prompt = body.resolved_prompt()
        if not prompt:
            raise HTTPException(status_code=422, detail="Prompt is required.")
        upsert_session(context, session_id, status="running", query=body.query or prompt, last_instruction=body.instruction)
        try:
            raw_result = await run_module_prompt(
                user_id,
                module_id,
                build_browser_prompt(prompt, body.start_url),
                session_key=session_id,
                timeout_seconds=300.0,
            )
            result = strip_browser_result_contract(raw_result)
        except Exception as exc:
            upsert_session(context, session_id, status="failed" if module_id != "browser" else "error")
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        artifact_path = artifacts_root(context, session_id) / "last-result.md"
        artifact_path.write_text(result, encoding="utf-8")
        history = read_json(session_path(context, session_id), [])
        history.append({
            "id": safe_id("event"),
            "type": "result",
            "prompt": prompt,
            "reply": result,
            "content": result,
            "timestamp": utc_now(),
            "created_at": utc_now(),
        })
        write_json(session_path(context, session_id), history)
        artifact = {"name": artifact_path.name, "size": artifact_path.stat().st_size, "url": f"/platform/backend/m/{module_id}/sessions/{session_id}/artifacts/{artifact_path.name}"}
        artifacts = [
            artifact,
            *browser_observability_artifacts(user_id, session_id, session_id),
            *browser_artifacts_from_reply(user_id, session_id, raw_result),
        ]
        incomplete_reason = browser_incomplete_reason(raw_result, artifacts)
        session = upsert_session(
            context,
            session_id,
            status="error" if incomplete_reason else "done",
            last_reply=result,
            last_error=incomplete_reason,
            event_count=len(history),
            artifact_count=len(artifacts),
            artifacts=artifacts,
        )
        return {"session_id": session_id, "content": result, "reply": result, "artifacts": artifacts, "session": session}

    return router
