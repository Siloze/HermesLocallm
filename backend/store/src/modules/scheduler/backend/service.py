from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from srcs.runtime.modules.contract import module_contract
from srcs.core.modules import UserModuleContext, module_context
from srcs.core.modules.shared.storage import module_root, read_json, utc_now, write_json
from srcs.runtime.hermes.cron_client import HermesCronClient
from srcs.runtime.process.manager import get_process_manager
from srcs.runtime.hermes.profile_config import patch_profile_config

_INTERVAL_RE = re.compile(r"^\s*(\d+)\s*([smhd])\s*$", re.IGNORECASE)
_CRON_RE = re.compile(r"^[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+$")
_CRON_HEADING_RE = re.compile(r"^##\s+([A-Za-z ]+)\s*$", re.MULTILINE)
_CRON_WAKE_THROTTLE_SECONDS = 5.0
_CRON_WAKE_TIMEOUT_SECONDS = 300

logger = logging.getLogger(__name__)
_cron_wake_tasks: dict[str, asyncio.Task[None]] = {}
_cron_wake_last_started_at: dict[str, float] = {}


def _ctx(context: UserModuleContext) -> UserModuleContext:
    return context


def _meta_path(user_id: str) -> Path:
    return module_root(user_id, "scheduler") / "metadata.json"


def _legacy_tasks_path(user_id: str) -> Path:
    return module_root(user_id, "scheduler") / "tasks.json"


def _load_meta(user_id: str) -> dict[str, Any]:
    payload = read_json(_meta_path(user_id), {})
    return payload if isinstance(payload, dict) else {}


def _save_meta(user_id: str, payload: dict[str, Any]) -> None:
    write_json(_meta_path(user_id), payload)


def _client(user_id: str) -> HermesCronClient:
    manager = get_process_manager()
    return HermesCronClient(manager.profile_dir(user_id))


async def _ensure_runtime(user_id: str) -> HermesCronClient:
    await get_process_manager().get_or_start(user_id)
    return _client(user_id)


def _parse_dt(value: str | None, tz_name: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except Exception:
        return None
    if parsed.tzinfo is not None:
        return parsed
    try:
        tz = ZoneInfo(str(tz_name or "UTC"))
    except Exception:
        tz = ZoneInfo("UTC")
    return parsed.replace(tzinfo=tz)


def _normalize_interval(interval: str | None) -> str:
    match = _INTERVAL_RE.match(str(interval or ""))
    if not match:
        raise ValueError("Invalid interval format. Use values like 5m, 2h or 1d.")
    amount = int(match.group(1))
    unit = match.group(2).lower()
    if amount <= 0:
        raise ValueError("Interval must be positive.")
    if unit == "s":
        if amount % 60:
            raise ValueError("Hermes cron supports minute precision; use at least 60s or a minute-based interval.")
        amount = amount // 60
        unit = "m"
    return f"every {amount}{unit}"


def _schedule_for_payload(payload: dict[str, Any]) -> str:
    schedule_type = str(payload.get("schedule_type") or "cron").strip().lower()
    if schedule_type == "interval":
        return _normalize_interval(payload.get("interval"))
    if schedule_type == "once":
        target = _parse_dt(str(payload.get("at") or ""), str(payload.get("timezone") or "UTC"))
        if target is None:
            raise ValueError("Invalid one-time schedule.")
        return target.isoformat()
    if schedule_type != "cron":
        raise ValueError("Unsupported schedule_type.")
    expression = str(payload.get("cron_expression") or "").strip()
    if not _CRON_RE.match(expression):
        raise ValueError("Invalid cron expression.")
    return expression


def _schedule_type_from_job(job: dict[str, Any], meta: dict[str, Any]) -> str:
    if meta.get("schedule_type"):
        return str(meta["schedule_type"])
    schedule = job.get("schedule")
    kind = schedule.get("kind") if isinstance(schedule, dict) else None
    if kind == "interval":
        return "interval"
    if kind == "once":
        return "once"
    return "cron"


def _message_for_job(job: dict[str, Any], meta: dict[str, Any]) -> str:
    return str(meta.get("message") or job.get("prompt") or "").strip()


def _build_prompt(message: str) -> str:
    instructions = str(module_contract("scheduler").get("instructions") or "").strip()
    return (
        "You are executing a scheduled task for the Locallm scheduler module.\n"
        f"{instructions}\n\n"
        "This task is already running inside Hermes cron. Do not say that you delegated, scheduled, or queued it.\n"
        "Execute the user request now and return only the useful final result.\n"
        "Never use [SILENT] for direct questions, facts, summaries, calculations, file work, or any request where the user expects an answer.\n"
        "Use [SILENT] only for monitoring/checkup jobs where the user explicitly asked to report only when something changed, and nothing changed.\n"
        "When the task creates or modifies files, include their absolute paths.\n"
        "If blocked, explain the blocker clearly instead of pretending success.\n\n"
        "Scheduled task:\n"
        f"{message.strip()}"
    ).strip()


def _format_job(job: dict[str, Any], meta: dict[str, Any]) -> dict[str, Any]:
    job_id = str(job.get("job_id") or job.get("id") or "").strip()
    raw_schedule = job.get("schedule")
    schedule = raw_schedule if isinstance(raw_schedule, dict) else {}
    schedule_type = _schedule_type_from_job(job, meta)
    message = _message_for_job(job, meta)
    interval = meta.get("interval")
    if schedule_type == "interval" and not interval and schedule.get("minutes"):
        interval = f"{schedule.get('minutes')}m"
    return {
        "id": job_id,
        "cron_job_id": job_id,
        "name": str(meta.get("name") or job.get("name") or "").strip(),
        "description": meta.get("description"),
        "schedule_type": schedule_type,
        "cron_expression": meta.get("cron_expression") or schedule.get("expr"),
        "interval": interval,
        "at": meta.get("at") or schedule.get("run_at"),
        "timezone": meta.get("timezone") or "UTC",
        "message": message,
        "session_id": meta.get("session_id") or f"scheduler-{job_id}",
        "enabled": bool(job.get("enabled", True)),
        "state": job.get("state") or ("scheduled" if job.get("enabled", True) else "paused"),
        "created_at": job.get("created_at") or meta.get("created_at"),
        "updated_at": meta.get("updated_at") or job.get("created_at"),
        "last_run": job.get("last_run_at"),
        "last_status": job.get("last_status"),
        "last_error": job.get("last_error") or job.get("last_delivery_error"),
        "next_run": job.get("next_run_at"),
        "next_run_at": job.get("next_run_at"),
        "schedule_display": job.get("schedule") if isinstance(job.get("schedule"), str) else job.get("schedule_display"),
        "runtime": "hermes-cron",
    }


def _raw_jobs_by_id(client: HermesCronClient) -> dict[str, dict[str, Any]]:
    return {str(job.get("id") or ""): job for job in client.read_jobs() if isinstance(job, dict)}


def _parse_utc(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except Exception:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _run_start_from_file(path: Path) -> str:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
    except OSError:
        return utc_now()


def _extract_markdown_section(content: str, heading: str) -> str:
    match = re.search(rf"^##\s+{re.escape(heading)}\s*$", content, re.MULTILINE | re.IGNORECASE)
    if not match:
        return ""
    next_heading = _CRON_HEADING_RE.search(content, match.end())
    end = next_heading.start() if next_heading else len(content)
    return content[match.end():end].strip()


def _clean_error_section(value: str) -> str:
    return value.strip().strip("`").strip()


def _status_from_cron_output(content: str, job: dict[str, Any] | None = None) -> str:
    last_status = str((job or {}).get("last_status") or "").strip().lower()
    if last_status in {"ok", "success", "done", "completed"}:
        return "done"
    if last_status in {"error", "failed", "blocked"}:
        return "failed"
    first_line = content.splitlines()[0] if content.splitlines() else ""
    if "(FAILED)" in first_line:
        return "failed"
    if _extract_markdown_section(content, "Error"):
        return "failed"
    return "done"


def _summary_from_cron_output(content: str, status: str) -> tuple[str, str | None]:
    if status in {"failed", "error"}:
        error = _clean_error_section(_extract_markdown_section(content, "Error"))
        return (error or "Execution failed.", error or None)
    response = _extract_markdown_section(content, "Response")
    if response.strip().upper() == "[SILENT]":
        return "Aucun nouveau résultat à afficher.", None
    if response and response != "(No response generated)":
        return response[:4000], None
    return content[:4000], None


def _pending_runs(meta: dict[str, Any], task_id: str) -> list[dict[str, Any]]:
    task_meta = meta.get(task_id) if isinstance(meta.get(task_id), dict) else {}
    runs = task_meta.get("pending_runs") if isinstance(task_meta, dict) else []
    if not isinstance(runs, list):
        return []
    return [run for run in runs if isinstance(run, dict)]


def _save_pending_run(user_id: str, task_id: str, run: dict[str, Any]) -> None:
    meta = _load_meta(user_id)
    task_meta = dict(meta.get(task_id) or {})
    pending = _pending_runs(meta, task_id)
    pending = [item for item in pending if item.get("jobId") != run.get("jobId")]
    pending.append(run)
    task_meta["pending_runs"] = pending[-5:]
    task_meta["updated_at"] = utc_now()
    meta[task_id] = task_meta
    _save_meta(user_id, meta)


def _synthetic_due_run(task: dict[str, Any], job: dict[str, Any] | None) -> dict[str, Any] | None:
    next_run = _parse_utc(str(task.get("next_run") or task.get("next_run_at") or ""))
    if next_run is None or next_run > datetime.now(timezone.utc):
        return None
    if not task.get("enabled", True):
        return None
    state = str((job or {}).get("state") or task.get("state") or "").lower()
    if state in {"completed", "paused"}:
        return None
    task_id = str(task.get("id") or "")
    return {
        "jobId": f"pending-{task_id}-{int(next_run.timestamp())}",
        "task_id": task_id,
        "session_id": task.get("session_id"),
        "status": "queued",
        "task_status": "queued",
        "startedAt": next_run.isoformat(),
        "finishedAt": None,
        "durationMs": 0,
        "summary": "Execution queued in Hermes cron.",
        "runtime": "hermes-cron",
        "cron_job_id": task_id,
    }


def _task_is_due(task: dict[str, Any]) -> bool:
    next_run = _parse_utc(str(task.get("next_run") or task.get("next_run_at") or ""))
    if next_run is None or next_run > datetime.now(timezone.utc):
        return False
    if not task.get("enabled", True):
        return False
    state = str(task.get("state") or "").strip().lower()
    return state not in {"completed", "paused"}


def _task_ids(tasks: list[dict[str, Any]]) -> list[str]:
    return [task_id for task_id in (str(task.get("id") or "").strip() for task in tasks) if task_id]


def _schedule_cron_wake(user_id: str, task_ids: list[str], *, reason: str) -> bool:
    if not task_ids:
        return False
    existing = _cron_wake_tasks.get(user_id)
    if existing is not None and not existing.done():
        return False
    now = time.monotonic()
    if now - _cron_wake_last_started_at.get(user_id, 0.0) < _CRON_WAKE_THROTTLE_SECONDS:
        return False
    _cron_wake_last_started_at[user_id] = now
    task = asyncio.create_task(_run_cron_wake(user_id, task_ids, reason=reason))
    _cron_wake_tasks[user_id] = task
    return True


def _schedule_due_cron_wake(user_id: str, tasks: list[dict[str, Any]], *, reason: str) -> bool:
    return _schedule_cron_wake(user_id, _task_ids([task for task in tasks if _task_is_due(task)]), reason=reason)


async def _run_cron_wake(user_id: str, task_ids: list[str], *, reason: str) -> None:
    try:
        logger.info("Waking Hermes cron for user %s tasks=%s reason=%s", user_id, task_ids, reason)
        result = await asyncio.to_thread(_client(user_id).tick, timeout=_CRON_WAKE_TIMEOUT_SECONDS)
        logger.info("Hermes cron wake completed for user %s reason=%s result=%s", user_id, reason, result)
    except Exception as exc:
        logger.warning("Hermes cron wake failed for user %s tasks=%s reason=%s: %s", user_id, task_ids, reason, exc)
    finally:
        current = asyncio.current_task()
        if current is not None and _cron_wake_tasks.get(user_id) is current:
            _cron_wake_tasks.pop(user_id, None)


async def _sync_profile_timezone(user_id: str, timezone_name: str | None) -> None:
    tz = str(timezone_name or "").strip()
    if not tz:
        return
    try:
        ZoneInfo(tz)
    except Exception:
        raise ValueError("Invalid timezone.")
    profile_dir = get_process_manager().profile_dir(user_id)
    patch_profile_config(profile_dir, {"timezone": tz}, replace_managed_keys=False)


async def _migrate_legacy_tasks(user_id: str) -> None:
    meta = _load_meta(user_id)
    if meta.get("_legacy_migrated"):
        return
    legacy = read_json(_legacy_tasks_path(user_id), {})
    if not isinstance(legacy, dict) or not legacy:
        meta["_legacy_migrated"] = True
        _save_meta(user_id, meta)
        return

    client = await _ensure_runtime(user_id)
    for legacy_id, task in legacy.items():
        if not isinstance(task, dict):
            continue
        if any(item.get("legacy_task_id") == legacy_id for item in meta.values() if isinstance(item, dict)):
            continue
        try:
            created = await create_task(user_id, task, migrate=True)
        except Exception:
            continue
        meta = _load_meta(user_id)
        meta.setdefault(created["id"], {})["legacy_task_id"] = legacy_id
        _save_meta(user_id, meta)
    meta = _load_meta(user_id)
    meta["_legacy_migrated"] = True
    _save_meta(user_id, meta)
    del client


async def status(context: UserModuleContext) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    await _migrate_legacy_tasks(user_id)
    tasks = await list_tasks(context)
    runtime = get_process_manager().status(user_id)
    return {
        "tasks": [
            {
                "task_id": "hermes.cron",
                "name": "Hermes native cron ticker",
                "module_name": "scheduler",
                "interval_seconds": 60,
                "per_user": True,
                "run_on_startup": True,
                "status": "idle" if runtime.get("alive") else "stopped",
                "last_error": None if runtime.get("alive") else "Hermes gateway is stopped; cron jobs will not tick.",
            }
        ],
        "system_tasks": [],
        "user_task_users": 1 if tasks else 0,
        "runtime": runtime,
    }


async def list_tasks(context: UserModuleContext, *, wake_due: bool = True) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    await _migrate_legacy_tasks(user_id)
    tasks = _list_tasks_no_migrate(user_id)
    if wake_due:
        _schedule_due_cron_wake(user_id, tasks, reason="list_tasks")
    return tasks


def _list_tasks_no_migrate(user_id: str) -> list[dict[str, Any]]:
    client = _client(user_id)
    response = client.call("list", include_disabled=True)
    jobs = response.get("jobs") if isinstance(response, dict) else []
    raw_jobs = _raw_jobs_by_id(client)
    meta = _load_meta(user_id)
    tasks = []
    for job in jobs if isinstance(jobs, list) else []:
        job_id = str(job.get("job_id") or job.get("id") or "").strip()
        merged_job = {**raw_jobs.get(job_id, {}), **job}
        tasks.append(_format_job(merged_job, meta.get(job_id, {}) if isinstance(meta.get(job_id), dict) else {}))
    tasks.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return tasks


async def get_task(context: UserModuleContext, task_id: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    for task in await list_tasks(context):
        if task["id"] == task_id:
            return task
    return None


def _get_task_no_migrate(user_id: str, task_id: str) -> dict[str, Any] | None:
    for task in _list_tasks_no_migrate(user_id):
        if task["id"] == task_id:
            return task
    return None


async def create_task(context: UserModuleContext, payload: dict[str, Any], *, migrate: bool = False) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    name = str(payload.get("name") or "").strip()
    message = str(payload.get("message") or "").strip()
    if not name:
        raise ValueError("Task name is required.")
    if not message:
        raise ValueError("Message is required.")
    schedule = _schedule_for_payload(payload)
    timezone_name = str(payload.get("timezone") or "UTC").strip() or "UTC"
    await _sync_profile_timezone(user_id, timezone_name)
    client = await _ensure_runtime(user_id)
    created = client.call(
        "create",
        name=name,
        prompt=_build_prompt(message),
        schedule=schedule,
        deliver="local",
        enabled_toolsets=["skills", "terminal", "file"],
    )
    if not created.get("success"):
        raise ValueError(str(created.get("error") or "Hermes cron task creation failed."))
    job_id = str(created.get("job_id") or "").strip()
    if str(payload.get("schedule_type") or "").strip().lower() == "once":
        client.call("update", job_id=job_id, repeat=0)
    if payload.get("enabled") is False:
        client.call("pause", job_id=job_id, reason="Created disabled from Locallm scheduler.")

    now = utc_now()
    meta = _load_meta(user_id)
    meta[job_id] = {
        "name": name,
        "description": payload.get("description"),
        "schedule_type": str(payload.get("schedule_type") or "cron").strip().lower(),
        "cron_expression": payload.get("cron_expression"),
        "interval": payload.get("interval"),
        "at": payload.get("at"),
        "timezone": timezone_name,
        "message": message,
        "session_id": payload.get("session_id") or f"scheduler-{job_id}",
        "created_at": now,
        "updated_at": now,
    }
    if migrate:
        meta[job_id]["migrated_at"] = now
    _save_meta(user_id, meta)
    task = _get_task_no_migrate(user_id, job_id)
    if task is None:
        raise RuntimeError("Created cron job could not be read back.")
    _schedule_due_cron_wake(user_id, [task], reason="create_task")
    return task


async def update_task(context: UserModuleContext, task_id: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    existing = await get_task(context, task_id)
    if existing is None:
        return None
    merged = {**existing, **{key: value for key, value in payload.items() if value is not None}}
    updates: dict[str, Any] = {}
    if any(key in payload for key in ("schedule_type", "cron_expression", "interval", "at", "timezone")):
        updates["schedule"] = _schedule_for_payload(merged)
        await _sync_profile_timezone(user_id, str(merged.get("timezone") or "UTC"))
    if "name" in payload:
        updates["name"] = str(merged.get("name") or "").strip()
    if "message" in payload:
        updates["prompt"] = _build_prompt(str(merged.get("message") or ""))
    client = await _ensure_runtime(user_id)
    if updates:
        response = client.call("update", job_id=task_id, **updates)
        if not response.get("success"):
            raise ValueError(str(response.get("error") or "Hermes cron task update failed."))
    if payload.get("enabled") is True:
        client.call("resume", job_id=task_id)
    elif payload.get("enabled") is False:
        client.call("pause", job_id=task_id, reason="Disabled from Locallm scheduler.")

    meta = _load_meta(user_id)
    task_meta = dict(meta.get(task_id) or {})
    for key in ("name", "description", "schedule_type", "cron_expression", "interval", "at", "timezone", "message", "session_id"):
        if key in merged:
            task_meta[key] = merged[key]
    task_meta["updated_at"] = utc_now()
    meta[task_id] = task_meta
    _save_meta(user_id, meta)
    return await get_task(context, task_id)


async def delete_task(context: UserModuleContext, task_id: str) -> bool:
    user_id = _ctx(context).user_id
    client = _client(user_id)
    response = client.call("remove", job_id=task_id)
    meta = _load_meta(user_id)
    meta.pop(task_id, None)
    _save_meta(user_id, meta)
    return bool(response.get("success"))


async def toggle_task(context: UserModuleContext, task_id: str, enabled: bool) -> dict[str, Any] | None:
    return await update_task(context, task_id, {"enabled": enabled})


async def trigger_task(context: UserModuleContext, task_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    task = await get_task(context, task_id)
    if task is None:
        raise KeyError(f"Task '{task_id}' not found")
    client = await _ensure_runtime(user_id)
    client.call(
        "update",
        job_id=task_id,
        prompt=_build_prompt(str(task.get("message") or "")),
        enabled_toolsets=["skills", "terminal", "file"],
    )
    response = client.call("run", job_id=task_id)
    if not response.get("success"):
        raise RuntimeError(str(response.get("error") or "Hermes cron trigger failed."))
    now = utc_now()
    run = {
        "jobId": f"pending-{task_id}-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S%f')}",
        "task_id": task_id,
        "session_id": task.get("session_id"),
        "status": "queued",
        "task_status": "queued",
        "startedAt": now,
        "finishedAt": None,
        "durationMs": 0,
        "summary": "Execution queued in Hermes cron. Hermes cron has been woken and will run it shortly.",
        "runtime": "hermes-cron",
        "cron_job_id": task_id,
    }
    _save_pending_run(user_id, task_id, run)
    _schedule_cron_wake(user_id, [task_id], reason="trigger_task")
    return run


def _run_output_files(user_id: str, task_id: str) -> list[Path]:
    root = _client(user_id).output_dir / task_id
    if not root.exists():
        return []
    return sorted((item for item in root.glob("*.md") if item.is_file()), reverse=True)


async def list_runs(context: UserModuleContext, task_id: str, limit: int = 50) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    client = _client(user_id)
    raw_job = _raw_jobs_by_id(client).get(task_id)
    runs = []
    for path in _run_output_files(user_id, task_id)[: max(1, int(limit or 50))]:
        try:
            stat = path.stat()
            content = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        status = _status_from_cron_output(content, raw_job)
        summary, error = _summary_from_cron_output(content, status)
        started_at = datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()
        runs.append({
            "jobId": path.stem,
            "task_id": task_id,
            "session_id": None,
            "status": status,
            "task_status": status,
            "startedAt": started_at,
            "finishedAt": started_at,
            "durationMs": 0,
            "summary": summary,
            "error": error,
            "outputs": [summary] if summary else [],
            "files_created": [],
            "files_modified": [],
            "files": [{"name": path.name, "path": str(path), "size": stat.st_size}],
            "runtime": "hermes-cron",
            "cron_job_id": task_id,
        })
    terminal_starts = [_parse_utc(str(run.get("startedAt") or "")) for run in runs]
    terminal_starts = [value for value in terminal_starts if value is not None]
    newest_terminal_start = max(terminal_starts) if terminal_starts else None

    meta = _load_meta(user_id)
    for pending in _pending_runs(meta, task_id):
        pending_start = _parse_utc(str(pending.get("startedAt") or ""))
        if newest_terminal_start is not None and pending_start is not None and newest_terminal_start >= pending_start:
            continue
        runs.append({
            **pending,
            "status": str(pending.get("status") or "queued"),
            "task_status": str(pending.get("task_status") or pending.get("status") or "queued"),
            "finishedAt": None,
            "runtime": "hermes-cron",
            "cron_job_id": task_id,
        })

    task = _get_task_no_migrate(user_id, task_id)
    if task is not None and not runs:
        _schedule_due_cron_wake(user_id, [task], reason="list_runs")
        due = _synthetic_due_run(task, raw_job)
        if due is not None:
            runs.append(due)

    runs.sort(key=lambda item: _parse_utc(str(item.get("startedAt") or item.get("finishedAt") or "")) or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    return runs[: max(1, int(limit or 50))]


def resolve_run_file_path(context: UserModuleContext, task_id: str, job_id: str, value: str | None = None) -> Path:
    user_id = _ctx(context).user_id
    files = _run_output_files(user_id, task_id)
    if not files:
        raise FileNotFoundError("Run file not found")
    wanted = str(value or "").strip()
    for path in files:
        if path.stem == job_id and (not wanted or wanted in {path.name, "output.md", str(path)}):
            return path
    raise FileNotFoundError("Run file not found")


def list_conversations(context: UserModuleContext) -> list[dict[str, Any]]:
    _ = _ctx(context)
    return [
        {
            "id": task["session_id"],
            "title": task["name"],
            "task_id": task["id"],
            "module": "scheduler",
        }
        for task in []
    ]


async def clear_user_scheduler(context: UserModuleContext) -> None:
    user_id = _ctx(context).user_id
    client = _client(user_id)
    for task in await list_tasks(context, wake_due=False):
        try:
            client.call("remove", job_id=task["id"])
        except Exception:
            pass
    if client.output_dir.exists():
        shutil.rmtree(client.output_dir, ignore_errors=True)
    module_dir = module_root(user_id, "scheduler")
    if module_dir.exists():
        shutil.rmtree(module_dir, ignore_errors=True)
