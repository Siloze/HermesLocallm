from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import hashlib
from html import unescape
from io import BytesIO
import urllib.error
import urllib.request
from urllib.parse import urlparse, unquote
from email.utils import parsedate_to_datetime
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET
from zoneinfo import ZoneInfo

from srcs.config import settings
from srcs.core.modules import UserModuleContext, module_context, run_due_cleanups
from srcs.runtime.modules.skill_catalog import sync_enabled_skills_to_profile
from srcs.core.modules.shared.storage import read_json, remove_tree, safe_id, utc_now, write_json
from modules.agent import run_module_prompt
from srcs.runtime.process.manager import get_process_manager
from srcs.runtime.hermes.profile_config import patch_profile_config
from srcs.runtime.hermes.cron_client import HermesCronClient

_INTERVAL_RE = re.compile(r"^\s*(\d+)\s*([smhd])\s*$", re.IGNORECASE)
_CRON_RE = re.compile(r"^[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+\s+[\d*/,\-]+$")
_HTTP_URL_RE = re.compile(r"^https?://", re.IGNORECASE)
_EMPTY_CONTENT_FALLBACK = (
    "Aucun résumé détaillé n’est présent dans le flux. "
    "Utilise la source d’origine pour lire l’article complet."
)
_HTML_CONTENT_FORMAT_VERSION = 2
_ARTICLE_ACTION_CONTENT_LIMIT = 6000
_ARTICLE_CHAT_CONTENT_LIMIT = 7000


def _ctx(context: UserModuleContext) -> UserModuleContext:
    return context
_BOOTSTRAP_PREVIEW_LIMIT = 50


def _module_dir(user_id: str) -> Path:
    return module_context(user_id, "rss").root


def _meta_path(user_id: str) -> Path:
    return _module_dir(user_id) / "feeds.json"


def _feed_dir(user_id: str, feed_id: str) -> Path:
    path = _module_dir(user_id) / "feeds" / feed_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def _runs_path(user_id: str, feed_id: str) -> Path:
    return _feed_dir(user_id, feed_id) / "runs.json"


def _articles_path(user_id: str, feed_id: str) -> Path:
    return _feed_dir(user_id, feed_id) / "articles.json"


def _ingestion_path(user_id: str, feed_id: str) -> Path:
    return _feed_dir(user_id, feed_id) / "ingestion.json"


def _briefings_cache_path(user_id: str) -> Path:
    return _module_dir(user_id) / "briefings.json"


def _alerts_path(user_id: str) -> Path:
    return _module_dir(user_id) / "alerts.json"


def _load_meta(user_id: str) -> dict[str, Any]:
    payload = read_json(_meta_path(user_id), {})
    return payload if isinstance(payload, dict) else {}


def _save_meta(user_id: str, payload: dict[str, Any]) -> None:
    write_json(_meta_path(user_id), payload)


def _load_runs(user_id: str, feed_id: str) -> list[dict[str, Any]]:
    payload = read_json(_runs_path(user_id, feed_id), [])
    return payload if isinstance(payload, list) else []


def _save_runs(user_id: str, feed_id: str, runs: list[dict[str, Any]]) -> None:
    write_json(_runs_path(user_id, feed_id), runs)


def _load_articles(user_id: str, feed_id: str) -> list[dict[str, Any]]:
    payload = read_json(_articles_path(user_id, feed_id), [])
    return payload if isinstance(payload, list) else []


def _save_articles(user_id: str, feed_id: str, articles: list[dict[str, Any]]) -> None:
    write_json(_articles_path(user_id, feed_id), articles)


def _load_ingestion(user_id: str, feed_id: str) -> dict[str, Any]:
    payload = read_json(_ingestion_path(user_id, feed_id), {})
    if not isinstance(payload, dict):
        return {}
    processed_runs = payload.get("processed_runs")
    processed_keys = payload.get("processed_article_keys")
    return {
        "processed_runs": processed_runs if isinstance(processed_runs, list) else [],
        "processed_article_keys": processed_keys if isinstance(processed_keys, list) else [],
        "updated_at": payload.get("updated_at"),
    }


def _save_ingestion(user_id: str, feed_id: str, payload: dict[str, Any]) -> None:
    write_json(_ingestion_path(user_id, feed_id), payload)


def _load_briefings_cache(user_id: str) -> dict[str, Any]:
    payload = read_json(_briefings_cache_path(user_id), {})
    return payload if isinstance(payload, dict) else {}


def _save_briefings_cache(user_id: str, payload: dict[str, Any]) -> None:
    write_json(_briefings_cache_path(user_id), payload)


def _load_alerts(user_id: str) -> list[dict[str, Any]]:
    payload = read_json(_alerts_path(user_id), [])
    return payload if isinstance(payload, list) else []


def _save_alerts(user_id: str, alerts: list[dict[str, Any]]) -> None:
    write_json(_alerts_path(user_id), alerts)


def _client(user_id: str) -> HermesCronClient:
    return HermesCronClient(get_process_manager().profile_dir(user_id))


async def _ensure_runtime(user_id: str) -> Path:
    await get_process_manager().get_or_start(user_id)
    profile_dir = get_process_manager().profile_dir(user_id)
    sync_enabled_skills_to_profile(profile_dir)
    return profile_dir


async def _sync_profile_timezone(user_id: str, timezone_name: str | None) -> None:
    tz = str(timezone_name or "").strip()
    if not tz:
        return
    try:
        ZoneInfo(tz)
    except Exception as exc:
        raise ValueError("Invalid timezone.") from exc
    profile_dir = get_process_manager().profile_dir(user_id)
    patch_profile_config(profile_dir, {"timezone": tz}, replace_managed_keys=False)


def _normalize_interval(interval: str | None) -> str:
    match = _INTERVAL_RE.match(str(interval or ""))
    if not match:
        raise ValueError("Invalid interval format. Use values like 15m, 2h or 1d.")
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
    schedule_type = str(payload.get("schedule_type") or "interval").strip().lower()
    if schedule_type == "interval":
        return _normalize_interval(payload.get("interval"))
    if schedule_type == "cron":
        expression = str(payload.get("cron_expression") or "").strip()
        if not _CRON_RE.match(expression):
            raise ValueError("Invalid cron expression.")
        return expression
    raise ValueError("Unsupported schedule_type for RSS feed.")


def _watcher_name(feed_id: str) -> str:
    short = feed_id.split("-")[-1]
    return f"rss_{short}"


def _script_path(profile_dir: Path) -> str:
    return str((profile_dir / "skills" / "watchers" / "scripts" / "watch_rss.py").resolve())


def _watcher_args(feed_id: str, payload: dict[str, Any]) -> list[str]:
    watcher_name = str(payload.get("watcher_name") or _watcher_name(feed_id))
    args = [
        "--name", watcher_name,
        "--url", str(payload["url"]),
        "--max", str(int(payload.get("max_items") or 8)),
    ]
    if payload.get("include_summary", True):
        args.append("--with-summary")
    return args


def _wrapper_path(profile_dir: Path, feed_id: str) -> Path:
    scripts_dir = profile_dir / "scripts"
    scripts_dir.mkdir(parents=True, exist_ok=True)
    return scripts_dir / f"rss_{feed_id}.py"


def _cron_script_ref(feed_id: str) -> str:
    return f"rss_{feed_id}.py"


def _write_wrapper_script(profile_dir: Path, feed_id: str, payload: dict[str, Any]) -> Path:
    watcher_script = _script_path(profile_dir)
    wrapper = _wrapper_path(profile_dir, feed_id)
    argv = [watcher_script, *_watcher_args(feed_id, payload)]
    wrapper.write_text(
        "\n".join(
            [
                "from __future__ import annotations",
                "",
                "import runpy",
                "import sys",
                "",
                f"sys.argv = {argv!r}",
                f"runpy.run_path({watcher_script!r}, run_name='__main__')",
                "",
            ]
        ),
        encoding="utf-8",
    )
    return wrapper


def _job_uses_invalid_script_path(job: dict[str, Any] | None) -> bool:
    if not isinstance(job, dict):
        return False
    raw = str(job.get("script") or "").strip()
    if not raw:
        return False
    return raw.startswith(("/", "~")) or (len(raw) >= 2 and raw[1] == ":")


def _repair_job_script_if_needed(user_id: str, feed_id: str, profile_dir: Path, job: dict[str, Any] | None) -> None:
    if not _job_uses_invalid_script_path(job):
        return
    response = _client(user_id).call(
        "update",
        job_id=feed_id,
        script=_cron_script_ref(feed_id),
        workdir=str(profile_dir),
        profile=str(profile_dir.name),
    )
    if not response.get("success"):
        raise RuntimeError(str(response.get("error") or f"Failed to repair RSS cron script for feed '{feed_id}'"))


def _read_jobs_by_id(user_id: str) -> dict[str, dict[str, Any]]:
    jobs = _client(user_id).read_jobs()
    return {str(job.get("id") or ""): job for job in jobs if isinstance(job, dict)}


def _format_relative_datetime(value: str | None) -> str | None:
    if not value:
        return None
    return value


def _feed_summary(
    feed_id: str,
    meta: dict[str, Any],
    job: dict[str, Any] | None,
    runs: list[dict[str, Any]],
    articles: list[dict[str, Any]],
    *,
    active_alert_count: int = 0,
) -> dict[str, Any]:
    latest_run = runs[0] if runs else None
    latest_articles = [article for article in articles if article.get("run_id") == latest_run.get("id")] if latest_run else []
    status = str((latest_run or {}).get("status") or ("scheduled" if job and job.get("enabled", True) else "idle")).lower()
    return {
        "id": feed_id,
        "name": meta.get("name") or (job or {}).get("name") or "Flux RSS",
        "url": meta.get("url"),
        "category": meta.get("category") or "Veille",
        "description": meta.get("description") or "",
        "triage_prompt": meta.get("triage_prompt") or "",
        "alert_prompt": meta.get("alert_prompt") or "",
        "has_alert_rule": bool(str(meta.get("alert_prompt") or "").strip()),
        "schedule_type": meta.get("schedule_type") or "interval",
        "interval": meta.get("interval"),
        "cron_expression": meta.get("cron_expression"),
        "timezone": meta.get("timezone") or "UTC",
        "include_summary": bool(meta.get("include_summary", True)),
        "max_items": int(meta.get("max_items") or 8),
        "enabled": bool(job.get("enabled", True)) if job else bool(meta.get("enabled", True)),
        "state": (job or {}).get("state") or ("scheduled" if meta.get("enabled", True) else "paused"),
        "next_run_at": (job or {}).get("next_run_at"),
        "last_run_at": latest_run.get("finished_at") if latest_run else (job or {}).get("last_run_at"),
        "last_status": status,
        "last_summary": latest_run.get("summary") if latest_run else None,
        "article_count": len(articles),
        "latest_article_count": len(latest_articles),
        "latest_headline": latest_articles[0]["title"] if latest_articles else None,
        "active_alert_count": active_alert_count,
        "created_at": meta.get("created_at"),
        "updated_at": meta.get("updated_at"),
    }


def _run_output_files(user_id: str, feed_id: str) -> list[Path]:
    root = _client(user_id).output_dir / feed_id
    if not root.exists():
        return []
    return sorted((item for item in root.glob("*.md") if item.is_file()), reverse=True)


def _split_markdown_articles(body: str) -> list[dict[str, Any]]:
    articles: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    summary_lines: list[str] = []
    for raw_line in body.splitlines():
        line = raw_line.rstrip()
        if line.startswith("## "):
            if current is not None:
                current["summary"] = "\n".join(summary_lines).strip() or None
                articles.append(current)
            current = {
                "title": line[3:].strip(),
                "url": None,
            }
            summary_lines = []
            continue
        if current is None:
            continue
        stripped = line.strip()
        if not stripped:
            if summary_lines and summary_lines[-1] != "":
                summary_lines.append("")
            continue
        if current.get("url") is None and _HTTP_URL_RE.match(stripped):
            current["url"] = stripped
            continue
        summary_lines.append(stripped)
    if current is not None:
        current["summary"] = "\n".join(summary_lines).strip() or None
        articles.append(current)
    return articles


def _parse_run_document(feed_id: str, run_id: str, content: str, captured_at: str, *, source: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    lowered = content.lower()
    if "**status:** script failed" in lowered:
        status = "failed"
    elif "**status:** silent" in lowered:
        status = "silent"
    else:
        status = "completed"

    body = ""
    if "\n---\n" in content:
        body = content.split("\n---\n", 1)[1].strip()

    articles_raw = _split_markdown_articles(body) if status == "completed" and body else []
    summary = (
        "Aucune nouveauté publiée pendant ce passage."
        if status == "silent"
        else (f"{len(articles_raw)} nouvelle publication repérée." if len(articles_raw) == 1 else f"{len(articles_raw)} nouvelles publications repérées." if articles_raw else "Le flux a été vérifié.")
    )
    if status == "failed":
        summary = "Le watcher RSS a échoué."

    run = {
        "id": run_id,
        "feed_id": feed_id,
        "source": source,
        "status": status,
        "summary": summary,
        "raw_output": body if body else content.strip(),
        "article_count": len(articles_raw),
        "started_at": captured_at,
        "finished_at": captured_at,
        "error": content.strip() if status == "failed" else None,
    }
    articles = [
        {
            "id": safe_id("article"),
            "feed_id": feed_id,
            "run_id": run_id,
            "title": item.get("title") or "Untitled",
            "url": item.get("url"),
            "summary": item.get("summary"),
            "captured_at": captured_at,
            "source": source,
        }
        for item in articles_raw
    ]
    return run, articles


def _upsert_articles(existing: list[dict[str, Any]], additions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    combined = list(existing)
    seen = {
        (str(item.get("run_id") or ""), str(item.get("url") or ""), str(item.get("title") or ""))
        for item in combined
        if isinstance(item, dict)
    }
    for item in additions:
        key = (str(item.get("run_id") or ""), str(item.get("url") or ""), str(item.get("title") or ""))
        if key in seen:
            continue
        seen.add(key)
        combined.append(item)
    combined.sort(key=lambda item: str(item.get("captured_at") or ""), reverse=True)
    return combined[:500]


def _upsert_runs(existing: list[dict[str, Any]], additions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id = {str(item.get("id") or ""): item for item in existing if isinstance(item, dict)}
    for item in additions:
        by_id[str(item.get("id") or "")] = item
    runs = [item for item in by_id.values() if isinstance(item, dict)]
    runs.sort(key=lambda item: str(item.get("finished_at") or item.get("started_at") or ""), reverse=True)
    return runs[:200]


def _article_identity(item: dict[str, Any]) -> str:
    parts = [
        str(item.get("feed_id") or ""),
        str(item.get("run_id") or ""),
        str(item.get("url") or ""),
        str(item.get("title") or ""),
    ]
    return "|".join(parts)


def _article_stable_key(item: dict[str, Any]) -> str:
    parts = [
        str(item.get("feed_id") or ""),
        str(item.get("url") or ""),
        str(item.get("title") or ""),
    ]
    return hashlib.sha1("|".join(parts).encode("utf-8", errors="ignore")).hexdigest()


def _ingestion_payload(processed_runs: set[str], processed_article_keys: set[str]) -> dict[str, Any]:
    return {
        "processed_runs": sorted(run_id for run_id in processed_runs if run_id),
        "processed_article_keys": sorted(key for key in processed_article_keys if key),
        "updated_at": utc_now(),
    }


def _active_alert_states() -> set[str]:
    return {"new", "seen"}


def _active_alerts(alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        alert for alert in alerts
        if isinstance(alert, dict) and str(alert.get("state") or "new") in _active_alert_states()
    ]


def _active_alerts_for_feed(alerts: list[dict[str, Any]], feed_id: str) -> list[dict[str, Any]]:
    return [
        alert for alert in _active_alerts(alerts)
        if str(alert.get("feed_id") or "") == str(feed_id)
    ]


def _sort_alerts(alerts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    ranked = [alert for alert in alerts if isinstance(alert, dict)]
    ranked.sort(
        key=lambda item: (
            str(item.get("state") or ""),
            -int(item.get("score") or 0),
            str(item.get("created_at") or ""),
        ),
        reverse=False,
    )
    ranked.sort(
        key=lambda item: (
            0 if str(item.get("state") or "new") == "new" else 1 if str(item.get("state") or "") == "seen" else 2,
            -int(item.get("score") or 0),
            str(item.get("created_at") or ""),
        )
    )
    return ranked


def _parse_datetime(value: str | None) -> datetime | None:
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


def _policy_days(policy: dict[str, Any], key: str, default: int) -> int:
    try:
        value = int(policy.get(key) or default)
    except (TypeError, ValueError):
        return default
    return max(1, value)


def _cutoff_for_days(days: int) -> datetime:
    return datetime.now(timezone.utc) - timedelta(days=max(1, days))


def _upsert_alerts(existing: list[dict[str, Any]], additions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id = {
        str(alert.get("id") or ""): dict(alert)
        for alert in existing
        if isinstance(alert, dict) and str(alert.get("id") or "")
    }
    by_article_key = {
        str(alert.get("article_key") or ""): str(alert.get("id") or "")
        for alert in existing
        if isinstance(alert, dict)
    }
    for alert in additions:
        if not isinstance(alert, dict):
            continue
        alert_id = str(alert.get("id") or "")
        article_key = str(alert.get("article_key") or "")
        existing_id = by_article_key.get(article_key)
        if existing_id and existing_id in by_id:
            current = dict(by_id[existing_id])
            current.update({
                "reason": alert.get("reason") or current.get("reason"),
                "score": int(alert.get("score") or current.get("score") or 0),
                "severity": alert.get("severity") or current.get("severity") or "medium",
                "updated_at": utc_now(),
            })
            by_id[existing_id] = current
            continue
        if alert_id:
            by_id[alert_id] = dict(alert)
            if article_key:
                by_article_key[article_key] = alert_id
    return _sort_alerts(list(by_id.values()))


async def run_retention_cleanup(context: UserModuleContext, policy: dict[str, Any]) -> dict[str, Any]:
    user_id = context.user_id
    meta = _load_meta(user_id)
    article_days = _policy_days(policy, "articles_retention_days", 90)
    alert_days = _policy_days(policy, "archive_opened_alerts_after_days", 14)
    run_days = _policy_days(policy, "run_retention_days", 30)
    article_cutoff = _cutoff_for_days(article_days)
    alert_cutoff = _cutoff_for_days(alert_days)
    run_cutoff = _cutoff_for_days(run_days)

    alerts = _load_alerts(user_id)
    protected_article_ids = {
        str(alert.get("article_id") or "")
        for alert in alerts
        if isinstance(alert, dict) and str(alert.get("state") or "new") in {"new", "seen", "opened"}
    }
    protected_article_keys = {
        str(alert.get("article_key") or "")
        for alert in alerts
        if isinstance(alert, dict) and str(alert.get("state") or "new") in {"new", "seen", "opened"}
    }

    alerts_archived = 0
    updated_alerts: list[dict[str, Any]] = []
    for alert in alerts:
        if not isinstance(alert, dict):
            continue
        current = dict(alert)
        state = str(current.get("state") or "new")
        opened_at = _parse_datetime(str(current.get("opened_at") or current.get("updated_at") or current.get("created_at") or ""))
        if state == "opened" and opened_at is not None and opened_at < alert_cutoff:
            current["state"] = "archived"
            current["archived_at"] = utc_now()
            current["updated_at"] = current["archived_at"]
            alerts_archived += 1
        updated_alerts.append(current)
    if alerts_archived:
        _save_alerts(user_id, _sort_alerts(updated_alerts))
    else:
        updated_alerts = alerts

    feeds_touched = 0
    articles_removed = 0
    runs_removed = 0
    output_files_removed = 0

    for feed_id, raw_meta in meta.items():
        if not isinstance(raw_meta, dict) or str(feed_id).startswith("_"):
            continue
        feeds_touched += 1
        articles = _load_articles(user_id, str(feed_id))
        runs = _load_runs(user_id, str(feed_id))
        ingestion = _load_ingestion(user_id, str(feed_id))

        kept_articles: list[dict[str, Any]] = []
        for article in articles:
            if not isinstance(article, dict):
                continue
            stable_key = _article_stable_key(article)
            if str(article.get("id") or "") in protected_article_ids or stable_key in protected_article_keys:
                kept_articles.append(article)
                continue
            captured_at = _parse_datetime(str(article.get("captured_at") or ""))
            if captured_at is None or captured_at >= article_cutoff:
                kept_articles.append(article)
        if len(kept_articles) != len(articles):
            articles_removed += len(articles) - len(kept_articles)
            _save_articles(user_id, str(feed_id), kept_articles)

        kept_runs: list[dict[str, Any]] = []
        kept_run_ids: set[str] = set()
        for run in runs:
            if not isinstance(run, dict):
                continue
            finished_at = _parse_datetime(str(run.get("finished_at") or run.get("started_at") or ""))
            if finished_at is not None and finished_at < run_cutoff:
                continue
            kept_runs.append(run)
            kept_run_ids.add(str(run.get("id") or ""))
        if len(kept_runs) != len(runs):
            runs_removed += len(runs) - len(kept_runs)
            _save_runs(user_id, str(feed_id), kept_runs)

        kept_article_keys = sorted(
            {
                _article_stable_key(article)
                for article in kept_articles
                if isinstance(article, dict)
            }
        )
        ingested_run_ids = sorted(
            {
                run_id
                for run_id in (str(run.get("id") or "") for run in kept_runs if isinstance(run, dict))
                if run_id
            }
        )
        if ingested_run_ids != ingestion.get("processed_runs") or kept_article_keys != ingestion.get("processed_article_keys"):
            _save_ingestion(
                user_id,
                str(feed_id),
                {
                    "processed_runs": ingested_run_ids,
                    "processed_article_keys": kept_article_keys,
                    "updated_at": utc_now(),
                },
            )

        for output_file in _run_output_files(user_id, str(feed_id)):
            run_id = output_file.stem
            file_time = _parse_datetime(datetime.fromtimestamp(output_file.stat().st_mtime, timezone.utc).isoformat())
            if run_id in kept_run_ids:
                continue
            if file_time is None or file_time >= run_cutoff:
                continue
            try:
                output_file.unlink()
                output_files_removed += 1
            except OSError:
                continue

    return {
        "feeds_touched": feeds_touched,
        "articles_retention_days": article_days,
        "archive_opened_alerts_after_days": alert_days,
        "run_retention_days": run_days,
        "articles_removed": articles_removed,
        "runs_removed": runs_removed,
        "alerts_archived": alerts_archived,
        "output_files_removed": output_files_removed,
    }


async def _apply_alert_matching(
    user_id: str,
    feed_id: str,
    meta: dict[str, Any],
    run_id: str,
    articles: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not articles:
        return []
    instruction = str(meta.get("alert_prompt") or "").strip()
    if not instruction:
        return []

    lines: list[str] = []
    for index, article in enumerate(articles, start=1):
        lines.append(
            f"{index}. titre={article.get('title') or 'Sans titre'} | "
            f"url={article.get('url') or 'n/a'} | "
            f"résumé={_short_text(str(article.get('summary') or article.get('content') or ''), limit=500)}"
        )
    fallback = {"alerts": []}
    prompt = (
        "Tu es le système d'alerte d'un module RSS Hermes. "
        "Tu reçois uniquement les nouveaux articles déjà retenus pour ce flux.\n\n"
        f"Flux: {meta.get('name') or 'Flux RSS'}\n"
        f"Catégorie: {meta.get('category') or 'Veille'}\n"
        f"Règle de briefing journalier: {_editorial_description(meta) or 'aucune'}\n"
        f"Consigne de tri: {_triage_prompt(meta) or 'aucune'}\n"
        f"Alerter quand: {instruction}\n\n"
        "Retourne uniquement du JSON sous la forme:\n"
        "{\"alerts\": [{\"index\": number, \"score\": number, \"severity\": \"low|medium|high\", \"reason\": string}]}\n\n"
        "Règles:\n"
        "- n'alerte que lorsqu'un humain devrait voir rapidement cet article\n"
        "- un article au plus une fois\n"
        "- score entre 0 et 100\n"
        "- si aucun article n'est à alerter, retourne {\"alerts\": []}\n\n"
        "Articles:\n" + "\n".join(lines)
    )
    result = await _rss_ai_json(
        user_id,
        prompt=prompt,
        session_key=f"rss-alerts-{feed_id}-{run_id}",
        fallback=fallback,
    )
    entries = result.get("alerts")
    if not isinstance(entries, list):
        return []

    created_at = utc_now()
    alerts: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        try:
            index = int(entry.get("index"))
        except Exception:
            continue
        if index < 1 or index > len(articles):
            continue
        article = articles[index - 1]
        try:
            score = int(float(entry.get("score")))
        except Exception:
            score = 70
        severity = str(entry.get("severity") or "medium").strip().lower()
        if severity not in {"low", "medium", "high"}:
            severity = "medium"
        alerts.append({
            "id": safe_id("rss-alert"),
            "feed_id": feed_id,
            "article_id": str(article.get("id") or ""),
            "article_key": _article_stable_key(article),
            "article_title": str(article.get("title") or "Sans titre"),
            "article_url": str(article.get("url") or ""),
            "reason": _short_text(str(entry.get("reason") or "Article signalé par la règle d'alerte."), limit=280),
            "score": max(0, min(100, score)),
            "severity": severity,
            "created_at": created_at,
            "updated_at": created_at,
            "state": "new",
        })
    return alerts


async def _sync_feed_runs(user_id: str, feed_id: str) -> None:
    meta = _load_meta(user_id).get(feed_id)
    if not isinstance(meta, dict):
        return
    runs = _load_runs(user_id, feed_id)
    articles = _load_articles(user_id, feed_id)
    alerts = _load_alerts(user_id)
    ingestion = _load_ingestion(user_id, feed_id)
    processed_runs = {str(item) for item in ingestion.get("processed_runs") or [] if str(item)}
    processed_article_keys = {str(item) for item in ingestion.get("processed_article_keys") or [] if str(item)}
    new_runs: list[dict[str, Any]] = []
    new_articles: list[dict[str, Any]] = []
    new_alerts: list[dict[str, Any]] = []
    for path in _run_output_files(user_id, feed_id):
        run_id = path.stem
        if run_id in processed_runs:
            continue
        try:
            captured_at = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
            content = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        run, parsed_articles = _parse_run_document(feed_id, run_id, content, captured_at, source="schedule")
        if parsed_articles:
            unique_articles: list[dict[str, Any]] = []
            for article in parsed_articles:
                article_key = _article_stable_key(article)
                if article_key in processed_article_keys:
                    continue
                unique_articles.append(article)
            parsed_articles = unique_articles
        if parsed_articles:
            parsed_articles, dropped_count = await _apply_editorial_triage(user_id, feed_id, meta, run_id, parsed_articles)
            kept_count = len(parsed_articles)
            run["article_count"] = kept_count
            if dropped_count:
                run["summary"] = f"{kept_count} article(s) retenu(s) sur {kept_count + dropped_count} après tri IA."
            if parsed_articles:
                new_alerts.extend(await _apply_alert_matching(user_id, feed_id, meta, run_id, parsed_articles))
        new_runs.append(run)
        new_articles.extend(parsed_articles)
        processed_runs.add(run_id)
        for article in parsed_articles:
            processed_article_keys.add(_article_stable_key(article))
    if not new_runs:
        return
    saved_runs = _upsert_runs(runs, new_runs)
    saved_articles = _upsert_articles(articles, new_articles)
    saved_keys = {_article_stable_key(article): str(article.get("id") or "") for article in saved_articles if isinstance(article, dict)}
    for alert in new_alerts:
        article_key = str(alert.get("article_key") or "")
        if article_key in saved_keys:
            alert["article_id"] = saved_keys[article_key]
    _save_runs(user_id, feed_id, saved_runs)
    _save_articles(user_id, feed_id, saved_articles)
    _save_ingestion(user_id, feed_id, _ingestion_payload(processed_runs, processed_article_keys))
    if new_alerts:
        _save_alerts(user_id, _upsert_alerts(alerts, new_alerts))


async def _sync_all_feeds(user_id: str) -> None:
    for feed_id in _load_meta(user_id).keys():
        if not str(feed_id).startswith("_"):
            await _sync_feed_runs(user_id, str(feed_id))
    await run_due_cleanups(user_id, module_ids=["rss"])


def _validate_feed_url(url: str) -> str:
    value = str(url or "").strip()
    if not _HTTP_URL_RE.match(value):
        raise ValueError("Feed URL must start with http:// or https://")
    return value


def _short_text(value: str | None, limit: int = 240) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"


def _truncate_preserving_blocks(value: str, limit: int) -> str:
    text = str(value or "").strip()
    if len(text) <= limit:
        return text
    truncated = text[:limit].rstrip()
    split_at = max(
        truncated.rfind("\n\n"),
        truncated.rfind(". "),
        truncated.rfind("! "),
        truncated.rfind("? "),
    )
    if split_at >= int(limit * 0.6):
        truncated = truncated[:split_at].rstrip()
    return truncated.rstrip(". ") + "…"


def _article_content_context(article: dict[str, Any], *, limit: int) -> str:
    content = str(article.get("content") or article.get("summary") or "").strip()
    content_source = str(article.get("content_source") or "feed").strip() or "feed"
    return (
        f"Titre: {article.get('title') or 'Sans titre'}\n"
        f"Source: {article.get('feed_name') or 'Source inconnue'}\n"
        f"Catégorie: {article.get('feed_category') or 'Veille'}\n"
        f"Type de contenu: {content_source}\n"
        "Contenu déjà récupéré par le backend RSS:\n"
        f"{_truncate_preserving_blocks(content, limit=limit) if content else _EMPTY_CONTENT_FALLBACK}"
    )


def _strip_ns(tag: str) -> str:
    return tag.split("}", 1)[1] if "}" in tag else tag


def _normalize_feed_datetime(raw: str | None) -> str | None:
    value = str(raw or "").strip()
    if not value:
        return None
    try:
        parsed = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        parsed = None
    if parsed is None:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat()


def _feed_item_timestamp(item: dict[str, Any], fallback: str) -> str:
    normalized = _normalize_feed_datetime(item.get("published_at"))
    return normalized or fallback


def _bootstrap_preview_limit(meta: dict[str, Any]) -> int:
    try:
        configured = int(meta.get("max_items") or 0)
    except (TypeError, ValueError):
        configured = 0
    return max(configured, _BOOTSTRAP_PREVIEW_LIMIT)


def _preview_feed(url: str, limit: int = 6) -> list[dict[str, Any]]:
    req = urllib.request.Request(url, headers={"User-Agent": "Locallm-RSS/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20.0) as response:
            xml_bytes = response.read()
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ValueError(f"Unable to fetch feed preview: {exc}") from exc
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        raise ValueError("Feed does not contain valid XML.") from exc

    items: list[dict[str, Any]] = []
    for item in root.iter():
        tag = _strip_ns(item.tag)
        if tag not in {"item", "entry"}:
            continue
        children = {_strip_ns(child.tag): child for child in item}
        title_el = children.get("title")
        title = (title_el.text or "").strip() if title_el is not None else "Untitled"
        link_el = children.get("link")
        href = ""
        if link_el is not None:
            href = link_el.attrib.get("href") or (link_el.text or "").strip()
        summary_el = children.get("description") or children.get("summary")
        summary = (summary_el.text or "").strip() if summary_el is not None else ""
        published_at = None
        for key in ("pubDate", "published", "updated", "date"):
            candidate = children.get(key)
            if candidate is None:
                continue
            published_at = _normalize_feed_datetime(candidate.text)
            if published_at:
                break
        if not href and not title:
            continue
        items.append({
            "title": title,
            "url": href or None,
            "summary": summary or None,
            "published_at": published_at,
        })
        if len(items) >= limit:
            break
    return items


def _enrich_article(meta: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
    article = dict(item)
    article["feed_name"] = meta.get("name")
    article["feed_category"] = meta.get("category")
    article["content"] = (
        str(article.get("summary") or "").strip()
        or _EMPTY_CONTENT_FALLBACK
    )
    article["keywords"] = [token for token in [meta.get("category"), meta.get("name")] if token]
    article["reading_time_minutes"] = max(1, round(len(article["content"].split()) / 180)) if article["content"] else 1
    return article


def _article_has_meaningful_content(article: dict[str, Any]) -> bool:
    summary = str(article.get("summary") or "").strip()
    if summary:
        return True
    content = str(article.get("content") or "").strip()
    return bool(content and content != _EMPTY_CONTENT_FALLBACK)


def _article_has_full_content(article: dict[str, Any]) -> bool:
    content = str(article.get("content") or "").strip()
    return bool(content and content != _EMPTY_CONTENT_FALLBACK)


def _article_html_content_outdated(article: dict[str, Any]) -> bool:
    if str(article.get("content_source") or "").strip().lower() != "html":
        return False
    try:
        version = int(article.get("content_format_version") or 0)
    except (TypeError, ValueError):
        version = 0
    return version < _HTML_CONTENT_FORMAT_VERSION


def _looks_like_pdf(url: str, content_type: str | None = None) -> bool:
    lowered_url = str(url or "").strip().lower()
    lowered_type = str(content_type or "").strip().lower()
    return lowered_url.endswith(".pdf") or "application/pdf" in lowered_type


def _format_pdf_text_block(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    normalized = re.sub(r"[ \t]+", " ", normalized)
    normalized = re.sub(r"\n{3,}", "\n\n", normalized)
    lines = [line.strip() for line in normalized.split("\n")]
    compact_lines: list[str] = []
    for line in lines:
        if not line:
            if compact_lines and compact_lines[-1] != "":
                compact_lines.append("")
            continue
        compact_lines.append(line)
    return "\n".join(compact_lines).strip()


def _html_to_text(payload: bytes, *, max_chars: int = 12000) -> str:
    decoded = payload.decode("utf-8", errors="ignore")
    if not decoded.strip():
        return ""

    lowered = decoded.lower()
    if "<html" not in lowered and "<body" not in lowered:
        return ""

    meta_matches = re.findall(
        r'<meta[^>]+(?:name|property)=["\'](?:description|og:description|twitter:description)["\'][^>]+content=["\'](.*?)["\']',
        decoded,
        flags=re.IGNORECASE | re.DOTALL,
    )
    lead_text = [
        _short_text(_format_pdf_text_block(unescape(re.sub(r"<[^>]+>", " ", candidate))), limit=600)
        for candidate in meta_matches
    ]
    lead_text = [candidate for candidate in lead_text if candidate]

    try:
        from lxml import html as lxml_html

        parser = lxml_html.HTMLParser(encoding="utf-8")
        document = lxml_html.fromstring(payload, parser=parser)

        article_candidates = [
            *document.xpath('//main//article'),
            *document.xpath('//article'),
            *document.xpath('//*[contains(@class, "article__body")]'),
            *document.xpath('//*[contains(@class, "entry-content")]'),
            *document.xpath('//*[contains(@class, "post-content")]'),
            *document.xpath('//*[contains(@class, "article-content")]'),
            *document.xpath('//*[contains(@class, "content__article")]'),
            *document.xpath('//main'),
            document,
        ]

        content_root = None
        content_container = None
        for candidate in article_candidates:
            try:
                nested = candidate.xpath('.//*[contains(@class, "texte")]')
                if nested:
                    content_root = candidate
                    content_container = nested[0]
                    break
                paragraphs = candidate.xpath('.//p')
                if len(paragraphs) >= 3:
                    content_root = candidate
                    content_container = candidate
                    break
            except Exception:
                continue
        if content_root is None:
            content_root = document
        if content_container is None:
            content_container = content_root

        working_root = lxml_html.fromstring(lxml_html.tostring(content_root, encoding="unicode"), parser=parser)
        nested = working_root.xpath('.//*[contains(@class, "texte")]')
        if nested:
            content_container = nested[0]
        else:
            content_container = working_root

        removable_xpath = (
            './/*[self::script or self::style or self::noscript or self::svg or self::form or self::button '
            'or self::nav or self::footer or self::aside]'
        )
        for node in content_container.xpath(removable_xpath):
            parent = node.getparent()
            if parent is not None:
                parent.remove(node)

        class_noise_tokens = (
            "share",
            "social",
            "newsletter",
            "related",
            "tag",
            "comment",
            "promo",
            "boite_",
            "noprint",
            "encart",
            "footer",
            "header",
            "toolbar",
            "menu",
            "sidebar",
            "colonne",
        )
        for node in content_container.xpath('.//*[@class]'):
            class_name = str(node.get("class") or "").lower()
            if any(token in class_name for token in class_noise_tokens):
                parent = node.getparent()
                if parent is not None:
                    parent.remove(node)

        title_nodes = content_root.xpath('.//h1[1]') or content_container.xpath('.//h1[1]')
        blocks: list[str] = []
        seen_block_keys: set[str] = set()

        def push_block(value: str, *, prefix: str = "") -> None:
            normalized = _format_pdf_text_block(unescape(value))
            if not normalized:
                return
            lowered = normalized.lower()
            stop_prefixes = (
                "abonnez-vous",
                "à propos de",
                "reporterre est un média indépendant",
                "sur le même thème",
                "après cet article",
                "on ne va pas vous le cacher",
            )
            skip_prefixes = (
                "durée de lecture",
                "lire aussi :",
                "legende",
            )
            if any(lowered.startswith(token) for token in stop_prefixes):
                raise StopIteration
            if any(lowered.startswith(token) for token in skip_prefixes):
                return
            block = f"{prefix}{normalized}".strip()
            dedupe_key = re.sub(r"\s+", " ", block).strip().lower()
            if dedupe_key in seen_block_keys:
                return
            seen_block_keys.add(dedupe_key)
            blocks.append(block)

        try:
            if title_nodes:
                push_block(" ".join(title_nodes[0].itertext()))

            content_nodes = content_container.xpath('.//*[self::h2 or self::h3 or self::h4 or self::p or self::blockquote or self::li]')
            for node in content_nodes:
                text = " ".join(node.itertext())
                if node.tag in {"h2", "h3", "h4"}:
                    push_block(text)
                elif node.tag == "li":
                    push_block(text, prefix="- ")
                else:
                    push_block(text)
                if len("\n\n".join(blocks)) >= max_chars:
                    break
            if len(blocks) <= 1:
                for candidate in lead_text:
                    push_block(candidate)
        except StopIteration:
            pass

        structured = "\n\n".join(blocks).strip()
        if structured:
            return _truncate_preserving_blocks(structured, max_chars).strip()
    except Exception:
        pass

    body = re.sub(r"(?is)<script[^>]*>.*?</script>", " ", decoded)
    body = re.sub(r"(?is)<style[^>]*>.*?</style>", " ", body)
    body = re.sub(r"(?is)<noscript[^>]*>.*?</noscript>", " ", body)
    body = re.sub(r"(?is)<!--.*?-->", " ", body)
    body = re.sub(r"(?i)</(p|div|article|section|li|h1|h2|h3|h4|h5|h6|blockquote)>", "\\n", body)
    body = re.sub(r"(?i)<br\\s*/?>", "\\n", body)
    body = re.sub(r"(?is)<[^>]+>", " ", body)
    body = unescape(body)
    body = _format_pdf_text_block(body)
    if not body:
        return ""

    segments: list[str] = []
    seen: set[str] = set()
    for candidate in [*lead_text, *body.split("\n\n")]:
        normalized = _format_pdf_text_block(candidate)
        if not normalized:
            continue
        if len(normalized.split()) < 6:
            continue
        dedupe_key = normalized.lower()
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        segments.append(normalized)
        if len("\n\n".join(segments)) >= max_chars:
            break

    return _truncate_preserving_blocks("\n\n".join(segments), max_chars).strip()


def _extract_pdf_text_from_bytes(payload: bytes, *, max_pages: int = 8, max_chars: int = 12000) -> str:
    chunks: list[str] = []
    current_size = 0

    try:
        import pdfplumber

        with pdfplumber.open(BytesIO(payload)) as pdf:
            for page in pdf.pages[:max_pages]:
                text = _format_pdf_text_block(str(page.extract_text() or ""))
                if not text:
                    continue
                remaining = max_chars - current_size
                if remaining <= 0:
                    break
                if len(text) > remaining:
                    text = text[:remaining].rstrip()
                chunks.append(text)
                current_size += len(text)
                if current_size >= max_chars:
                    break
        if chunks:
            return "\n\n".join(chunks).strip()
    except Exception:
        chunks = []
        current_size = 0

    from pypdf import PdfReader

    reader = PdfReader(BytesIO(payload))
    for page in reader.pages[:max_pages]:
        text = _format_pdf_text_block(str(page.extract_text() or ""))
        if not text:
            continue
        remaining = max_chars - current_size
        if remaining <= 0:
            break
        if len(text) > remaining:
            text = text[:remaining].rstrip()
        chunks.append(text)
        current_size += len(text)
        if current_size >= max_chars:
            break
    return "\n\n".join(chunks).strip()


def _fetch_remote_article_text(url: str) -> tuple[str | None, str | None]:
    if not _HTTP_URL_RE.match(str(url or "").strip()):
        return None, None
    request = urllib.request.Request(str(url), headers={"User-Agent": "Locallm-RSS/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=25.0) as response:
            content_type = str(response.headers.get("Content-Type") or "")
            payload = response.read(20 * 1024 * 1024 + 1)
            if len(payload) > 20 * 1024 * 1024:
                return None, None
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError):
        return None, None
    if _looks_like_pdf(str(url), content_type):
        try:
            return _extract_pdf_text_from_bytes(payload), "pdf"
        except Exception:
            return None, None
    if "html" in content_type.lower() or "<html" in payload[:512].decode("utf-8", errors="ignore").lower():
        try:
            html_text = _html_to_text(payload)
        except Exception:
            html_text = ""
        if html_text:
            return html_text, "html"
    return None, None


def _fetch_remote_article_asset(url: str, *, max_bytes: int = 20 * 1024 * 1024) -> tuple[bytes, str | None, str | None] | None:
    if not _HTTP_URL_RE.match(str(url or "").strip()):
        return None
    request = urllib.request.Request(str(url), headers={"User-Agent": "Locallm-RSS/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=25.0) as response:
            content_type = str(response.headers.get("Content-Type") or "").strip() or None
            payload = response.read(max_bytes + 1)
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError):
        return None
    if len(payload) > max_bytes:
        return None
    lowered_type = str(content_type or "").lower()
    if "html" in lowered_type:
        try:
            decoded = payload.decode("utf-8", errors="ignore")
            if "<html" in decoded.lower():
                safe_url = str(url).replace('"', "&quot;")
                base_tag = f'<base href="{safe_url}">'
                if "<head" in decoded.lower():
                    decoded = re.sub(r"(?is)<head([^>]*)>", rf"<head\1>{base_tag}", decoded, count=1)
                else:
                    decoded = f"<head>{base_tag}</head>{decoded}"
                payload = decoded.encode("utf-8")
                content_type = "text/html; charset=utf-8"
        except Exception:
            pass
    parsed = urlparse(str(url))
    filename = unquote(Path(parsed.path).name or "article")
    return payload, content_type, filename


def _persist_article_update(user_id: str, article: dict[str, Any]) -> None:
    feed_id = str(article.get("feed_id") or "").strip()
    article_id = str(article.get("id") or "").strip()
    if not feed_id or not article_id or article_id.startswith("preview-"):
        return
    items = _load_articles(user_id, feed_id)
    changed = False
    updated_items: list[dict[str, Any]] = []
    for current in items:
        if not isinstance(current, dict):
            updated_items.append(current)
            continue
        if str(current.get("id") or "") != article_id:
            updated_items.append(current)
            continue
        merged = dict(current)
        for key in ("summary", "content", "content_source", "content_fetched_at", "reading_time_minutes"):
            if key in article:
                merged[key] = article.get(key)
        updated_items.append(merged)
        changed = True
    if changed:
        _save_articles(user_id, feed_id, updated_items)


async def _hydrate_article_content(user_id: str, article: dict[str, Any]) -> dict[str, Any]:
    if _article_has_full_content(article) and not _article_html_content_outdated(article):
        return article
    url = str(article.get("url") or "").strip()
    if not url:
        return article
    extracted_text, source = _fetch_remote_article_text(url)
    extracted_text = _truncate_preserving_blocks(extracted_text, limit=12000) if extracted_text else ""
    if not extracted_text:
        return article
    enriched = dict(article)
    enriched["content"] = extracted_text
    if not str(enriched.get("summary") or "").strip():
        enriched["summary"] = _short_text(extracted_text, limit=420)
    enriched["content_source"] = source or "remote"
    if str(source or "").strip().lower() == "html":
        enriched["content_format_version"] = _HTML_CONTENT_FORMAT_VERSION
    enriched["content_fetched_at"] = utc_now()
    enriched["reading_time_minutes"] = max(1, round(len(extracted_text.split()) / 180))
    _persist_article_update(user_id, enriched)
    return enriched


async def _hydrate_articles_for_briefing(user_id: str, articles: list[dict[str, Any]], *, max_remote_fetches: int = 4) -> list[dict[str, Any]]:
    hydrated: list[dict[str, Any]] = []
    remote_fetches = 0
    for article in articles:
        current = article
        if not _article_has_meaningful_content(article) and remote_fetches < max_remote_fetches:
            current = await _hydrate_article_content(user_id, article)
            if _article_has_meaningful_content(current):
                remote_fetches += 1
        hydrated.append(current)
    return hydrated


def _preview_item_id(feed_id: str, item: dict[str, Any]) -> str:
    raw = f"{feed_id}|{item.get('url') or ''}|{item.get('title') or ''}"
    digest = hashlib.sha1(raw.encode("utf-8", errors="ignore")).hexdigest()[:12]
    return f"preview-{digest}"


def _preview_items_to_virtual_articles(feed_id: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    fallback_captured_at = utc_now()
    articles: list[dict[str, Any]] = []
    for item in items:
        title = str(item.get("title") or "").strip()
        url = str(item.get("url") or "").strip() or None
        summary = str(item.get("summary") or "").strip() or None
        if not title and not url:
            continue
        articles.append({
            "id": _preview_item_id(feed_id, item),
            "feed_id": feed_id,
            "run_id": "preview",
            "title": title or "Untitled",
            "url": url,
            "summary": summary,
            "captured_at": _feed_item_timestamp(item, fallback_captured_at),
            "source": "manual",
        })
    return articles


def _editorial_description(meta: dict[str, Any] | None) -> str:
    return str((meta or {}).get("description") or "").strip()


def _triage_prompt(meta: dict[str, Any] | None) -> str:
    return str((meta or {}).get("triage_prompt") or "").strip()


def _briefing_article_captured_at(article: dict[str, Any]) -> str:
    if str(article.get("run_id") or "").strip().lower() == "preview":
        return ""
    return str(article.get("captured_at") or "")


def _briefing_cache_key(mode: str, feed_id: str | None, category: str | None, query: str | None) -> str:
    payload = {
        "mode": str(mode or "digest").strip().lower(),
        "feed_id": str(feed_id or "").strip() or None,
        "category": str(category or "").strip() or None,
        "query": str(query or "").strip() or None,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha1(raw.encode("utf-8", errors="ignore")).hexdigest()


def _briefing_cache_fingerprint(
    articles: list[dict[str, Any]],
    meta: dict[str, Any],
    *,
    feed_id: str | None,
    category: str | None,
    query: str | None,
) -> str:
    feed_ids = sorted(
        {
            str(article.get("feed_id") or "")
            for article in articles
            if str(article.get("feed_id") or "").strip()
        }
    )
    relevant_feeds = {
        current_feed_id: {
            "updated_at": str((meta.get(current_feed_id) or {}).get("updated_at") or ""),
            "description": _editorial_description(meta.get(current_feed_id) if isinstance(meta.get(current_feed_id), dict) else None),
            "triage_prompt": _triage_prompt(meta.get(current_feed_id) if isinstance(meta.get(current_feed_id), dict) else None),
        }
        for current_feed_id in feed_ids
        if isinstance(meta.get(current_feed_id), dict)
    }
    payload = {
        "feed_id": str(feed_id or "").strip() or None,
        "category": str(category or "").strip() or None,
        "query": str(query or "").strip() or None,
        "articles": [
            {
                "id": str(article.get("id") or ""),
                "feed_id": str(article.get("feed_id") or ""),
                "run_id": str(article.get("run_id") or ""),
                "captured_at": _briefing_article_captured_at(article),
                "title": str(article.get("title") or ""),
                "url": str(article.get("url") or ""),
                "summary": str(article.get("summary") or ""),
                "content": str(article.get("content") or ""),
            }
            for article in articles
        ],
        "feeds": relevant_feeds,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha1(raw.encode("utf-8", errors="ignore")).hexdigest()


def _all_articles(user_id: str) -> list[dict[str, Any]]:
    meta = _load_meta(user_id)
    articles: list[dict[str, Any]] = []
    for feed_id, feed_meta in meta.items():
        if str(feed_id).startswith("_") or not isinstance(feed_meta, dict):
            continue
        stored_items = _load_articles(user_id, str(feed_id))
        if stored_items:
            source_items = stored_items
        else:
            try:
                source_items = _preview_items_to_virtual_articles(str(feed_id), _preview_feed(str(feed_meta.get("url") or ""), limit=int(feed_meta.get("max_items") or 8)))
            except ValueError:
                source_items = []
        for item in source_items:
            if isinstance(item, dict):
                articles.append(_enrich_article(feed_meta, item))
    articles.sort(key=lambda item: str(item.get("captured_at") or ""), reverse=True)
    return articles


def _find_article(user_id: str, article_id: str) -> dict[str, Any] | None:
    for article in _all_articles(user_id):
        if str(article.get("id") or "") == article_id:
            return article
    return None


def _filter_articles(
    articles: list[dict[str, Any]],
    *,
    feed_id: str | None = None,
    category: str | None = None,
    query: str | None = None,
) -> list[dict[str, Any]]:
    lowered_query = str(query or "").strip().lower()
    lowered_category = str(category or "").strip().lower()
    filtered: list[dict[str, Any]] = []
    for article in articles:
        if feed_id and str(article.get("feed_id") or "") != feed_id:
            continue
        if lowered_category and lowered_category not in {"tout", "all"}:
            if str(article.get("feed_category") or "").strip().lower() != lowered_category:
                continue
        if lowered_query:
            haystack = " ".join(
                str(article.get(key) or "")
                for key in ("title", "summary", "feed_name", "feed_category", "content")
            ).lower()
            if lowered_query not in haystack:
                continue
        filtered.append(article)
    return filtered


def _extract_json_block(raw: str) -> dict[str, Any] | None:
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


def _looks_like_upstream_error_text(raw: str | None) -> bool:
    text = str(raw or "").strip()
    if not text:
        return False
    lowered = text.lower()
    return (
        lowered.startswith("error code:")
        or lowered.startswith("{\"detail\":")
        or "unauthorized" in lowered
        or "rate limit exceeded" in lowered
        or "authenticationerror" in lowered
    )


def _parsed_payload_looks_like_upstream_error(payload: dict[str, Any]) -> bool:
    for key in ("text", "summary", "content", "message", "detail", "error"):
        if _looks_like_upstream_error_text(payload.get(key)):
            return True
    return False


async def _rss_ai_json(
    user_id: str,
    *,
    prompt: str,
    session_key: str,
    fallback: dict[str, Any],
    timeout_seconds: float = 120.0,
) -> dict[str, Any]:
    try:
        raw = await run_module_prompt(
            user_id,
            "rss",
            prompt,
            session_key=session_key,
            timeout_seconds=timeout_seconds,
        )
    except Exception:
        return fallback
    if _looks_like_upstream_error_text(raw):
        return fallback
    parsed = _extract_json_block(raw)
    if isinstance(parsed, dict):
        if _parsed_payload_looks_like_upstream_error(parsed):
            return fallback
        return parsed
    if _looks_like_upstream_error_text(raw):
        return fallback
    return fallback | {"text": raw.strip() or fallback.get("text") or ""}


def _manual_run_command(wrapper_path: Path) -> list[str]:
    return [sys.executable, str(wrapper_path)]


def _preview_items_to_articles(feed_id: str, run_id: str, items: list[dict[str, Any]], captured_at: str) -> list[dict[str, Any]]:
    articles: list[dict[str, Any]] = []
    for item in items:
        title = str(item.get("title") or "").strip()
        url = str(item.get("url") or "").strip() or None
        summary = str(item.get("summary") or "").strip() or None
        if not title and not url:
            continue
        articles.append({
            "id": safe_id("article"),
            "feed_id": feed_id,
            "run_id": run_id,
            "title": title or "Untitled",
            "url": url,
            "summary": summary,
            "captured_at": _feed_item_timestamp(item, captured_at),
            "source": "manual",
        })
    return articles


def _align_existing_articles_with_preview(
    existing_articles: list[dict[str, Any]],
    preview_items: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], bool]:
    preview_timestamps = {
        (str(item.get("url") or ""), str(item.get("title") or "")): _normalize_feed_datetime(item.get("published_at"))
        for item in preview_items
    }
    changed = False
    aligned: list[dict[str, Any]] = []
    for article in existing_articles:
        current = dict(article)
        key = (str(current.get("url") or ""), str(current.get("title") or ""))
        published_at = preview_timestamps.get(key)
        if published_at and str(current.get("captured_at") or "") != published_at:
            current["captured_at"] = published_at
            changed = True
        aligned.append(current)
    if changed:
        aligned.sort(key=lambda item: str(item.get("captured_at") or ""), reverse=True)
    return aligned, changed


async def _apply_editorial_triage(
    user_id: str,
    feed_id: str,
    meta: dict[str, Any],
    run_id: str,
    articles: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], int]:
    if not articles:
        return [], 0

    instruction = _triage_prompt(meta)
    if not instruction:
        kept: list[dict[str, Any]] = []
        for article in articles:
            enriched = dict(article)
            enriched["editorial_score"] = int(enriched.get("editorial_score") or 100)
            enriched["editorial_reason"] = str(enriched.get("editorial_reason") or "Conservé sans filtre IA.")
            kept.append(enriched)
        return kept, 0

    lines: list[str] = []
    for index, article in enumerate(articles, start=1):
        lines.append(
            f"{index}. titre={article.get('title') or 'Sans titre'} | "
            f"url={article.get('url') or 'n/a'} | "
            f"résumé={_short_text(str(article.get('summary') or article.get('content') or ''), limit=500)}"
        )

    fallback = {
        "keep": [
            {
                "index": index + 1,
                "score": max(0, 100 - index * 5),
                "reason": "Conservé faute de tri IA exploitable.",
            }
            for index in range(len(articles))
        ],
    }
    prompt = (
        "Tu es le filtre éditorial d'un module RSS Hermes. "
        "Décide quels nouveaux articles doivent être conservés dans la base du flux.\n\n"
        f"Nom du flux: {meta.get('name') or 'Flux RSS'}\n"
        f"Catégorie: {meta.get('category') or 'Veille'}\n"
        f"Ligne éditoriale: {_editorial_description(meta) or 'aucune'}\n"
        f"Consigne de tri: {instruction}\n\n"
        "Retourne uniquement du JSON avec cette forme:\n"
        "{\"keep\": [{\"index\": number, \"score\": number, \"reason\": string}]}\n\n"
        "Règles:\n"
        "- garde uniquement les articles vraiment pertinents selon la consigne\n"
        "- score entre 0 et 100\n"
        "- si aucun article ne mérite d'être conservé, retourne {\"keep\": []}\n"
        "- ne fabrique rien en dehors des articles fournis\n\n"
        "Articles à trier:\n" + "\n".join(lines)
    )
    result = await _rss_ai_json(
        user_id,
        prompt=prompt,
        session_key=f"rss-triage-{feed_id}-{run_id}",
        fallback=fallback,
    )
    keep_specs = result.get("keep")
    if not isinstance(keep_specs, list):
        keep_specs = fallback["keep"]

    by_index: dict[int, dict[str, Any]] = {}
    for entry in keep_specs:
        if not isinstance(entry, dict):
            continue
        try:
            index = int(entry.get("index"))
        except Exception:
            continue
        if index < 1 or index > len(articles):
            continue
        try:
            score = int(float(entry.get("score")))
        except Exception:
            score = 50
        by_index[index] = {
            "score": max(0, min(100, score)),
            "reason": _short_text(str(entry.get("reason") or "Conservé par le tri IA."), limit=220),
        }

    kept: list[dict[str, Any]] = []
    for index, article in enumerate(articles, start=1):
        choice = by_index.get(index)
        if not choice:
            continue
        enriched = dict(article)
        enriched["editorial_score"] = choice["score"]
        enriched["editorial_reason"] = choice["reason"]
        kept.append(enriched)
    kept.sort(
        key=lambda article: (
            -int(article.get("editorial_score") or 0),
            str(article.get("captured_at") or ""),
            str(article.get("title") or ""),
        )
    )
    return kept, max(0, len(articles) - len(kept))


async def _record_manual_run(user_id: str, feed_id: str, stdout: str, *, success: bool, stderr: str | None = None) -> dict[str, Any]:
    run_id = safe_id("manual")
    captured_at = utc_now()
    content = stdout if success else (stderr or stdout or "RSS watcher failed.")
    run, articles = _parse_run_document(feed_id, run_id, content, captured_at, source="manual")
    if not success:
        run["status"] = "failed"
        run["summary"] = "Le watcher RSS manuel a échoué."
        run["error"] = (stderr or stdout or "RSS watcher failed.").strip()
        articles = []
    meta = _load_meta(user_id).get(feed_id)
    existing_articles = _load_articles(user_id, feed_id)
    if isinstance(meta, dict) and success and not articles and not str(stdout or "").strip():
        preview_items = _preview_feed(str(meta.get("url") or ""), limit=_bootstrap_preview_limit(meta))
        aligned_articles, timestamps_changed = _align_existing_articles_with_preview(existing_articles, preview_items)
        if timestamps_changed:
            existing_articles = aligned_articles
            _save_articles(user_id, feed_id, existing_articles)
        preview_articles = _preview_items_to_articles(feed_id, run_id, preview_items, captured_at)
        existing_keys = {
            (str(item.get("url") or ""), str(item.get("title") or ""))
            for item in existing_articles
            if isinstance(item, dict)
        }
        missing_articles = [
            article
            for article in preview_articles
            if (str(article.get("url") or ""), str(article.get("title") or "")) not in existing_keys
        ]
        if missing_articles:
            articles = missing_articles
            run["status"] = "completed"
            if existing_articles:
                run["raw_output"] = "Backfilled current feed snapshot from preview after silent watcher run."
                run["summary"] = (
                    f"{len(articles)} article(s) supplémentaire(s) importé(s) depuis le snapshot courant du flux."
                )
            else:
                run["raw_output"] = "Imported current feed snapshot from preview on first manual fetch."
                run["summary"] = (
                    f"{len(articles)} article(s) importé(s) depuis le flux lors du premier rafraîchissement manuel."
                )
            run["article_count"] = len(articles)
    if isinstance(meta, dict) and articles:
        articles, dropped_count = await _apply_editorial_triage(user_id, feed_id, meta, run_id, articles)
        kept_count = len(articles)
        run["article_count"] = kept_count
        if dropped_count:
            run["summary"] = f"{kept_count} article(s) retenu(s) sur {kept_count + dropped_count} après tri IA."
    runs = _upsert_runs(_load_runs(user_id, feed_id), [run])
    _save_runs(user_id, feed_id, runs)
    existing_articles = _load_articles(user_id, feed_id)
    saved_articles = _upsert_articles(existing_articles, articles)
    _save_articles(user_id, feed_id, saved_articles)
    ingestion = _load_ingestion(user_id, feed_id)
    processed_runs = {str(item) for item in ingestion.get("processed_runs") or [] if str(item)}
    processed_keys = {str(item) for item in ingestion.get("processed_article_keys") or [] if str(item)}
    processed_runs.add(run_id)
    for article in articles:
        processed_keys.add(_article_stable_key(article))
    _save_ingestion(user_id, feed_id, _ingestion_payload(processed_runs, processed_keys))
    if isinstance(meta, dict) and articles:
        new_alerts = await _apply_alert_matching(user_id, feed_id, meta, run_id, articles)
        if new_alerts:
            saved_keys = {_article_stable_key(article): str(article.get("id") or "") for article in saved_articles if isinstance(article, dict)}
            for alert in new_alerts:
                article_key = str(alert.get("article_key") or "")
                if article_key in saved_keys:
                    alert["article_id"] = saved_keys[article_key]
            _save_alerts(user_id, _upsert_alerts(_load_alerts(user_id), new_alerts))
    return run


async def status(context: UserModuleContext) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    feeds = await list_feeds(context)
    active = [feed for feed in feeds if feed.get("enabled")]
    article_count = sum(int(feed.get("article_count") or 0) for feed in feeds)
    active_alert_count = len(_active_alerts(_load_alerts(user_id)))
    return {
        "ready": True,
        "module": "rss",
        "runtime": "hermes-cron-watchers",
        "feed_count": len(feeds),
        "active_feed_count": len(active),
        "article_count": article_count,
        "active_alert_count": active_alert_count,
    }


async def list_feeds(context: UserModuleContext) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    profile_dir = get_process_manager().profile_dir(user_id)
    jobs = _read_jobs_by_id(user_id)
    meta = _load_meta(user_id)
    alerts = _load_alerts(user_id)
    feeds: list[dict[str, Any]] = []
    for feed_id, item in meta.items():
        if not isinstance(item, dict) or str(feed_id).startswith("_"):
            continue
        _repair_job_script_if_needed(user_id, feed_id, profile_dir, jobs.get(feed_id))
        runs = _load_runs(user_id, feed_id)
        articles = _load_articles(user_id, feed_id)
        feeds.append(
            _feed_summary(
                feed_id,
                item,
                jobs.get(feed_id),
                runs,
                articles,
                active_alert_count=len(_active_alerts_for_feed(alerts, feed_id)),
            )
        )
    feeds.sort(key=lambda item: str(item.get("updated_at") or item.get("created_at") or ""), reverse=True)
    return feeds


async def get_feed(context: UserModuleContext, feed_id: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    await _sync_feed_runs(user_id, feed_id)
    meta = _load_meta(user_id).get(feed_id)
    if not isinstance(meta, dict):
        return None
    profile_dir = get_process_manager().profile_dir(user_id)
    jobs = _read_jobs_by_id(user_id)
    _repair_job_script_if_needed(user_id, feed_id, profile_dir, jobs.get(feed_id))
    jobs = _read_jobs_by_id(user_id)
    runs = _load_runs(user_id, feed_id)
    articles = _load_articles(user_id, feed_id)
    alerts = _load_alerts(user_id)
    preview_items: list[dict[str, Any]] = []
    if not articles:
        try:
            preview_items = _preview_feed(str(meta.get("url") or ""), limit=6)
        except ValueError:
            preview_items = []
    feed = _feed_summary(
        feed_id,
        meta,
        jobs.get(feed_id),
        runs,
        articles,
        active_alert_count=len(_active_alerts_for_feed(alerts, feed_id)),
    )
    feed["runs"] = runs[:12]
    feed["alerts"] = [alert for alert in _sort_alerts(alerts) if str(alert.get("feed_id") or "") == feed_id][:20]
    if articles:
        feed["articles"] = articles[:40]
        feed["preview"] = []
    else:
        feed["articles"] = _preview_items_to_virtual_articles(feed_id, preview_items)[:40]
        feed["preview"] = preview_items
    return feed


async def create_feed(context: UserModuleContext, payload: dict[str, Any]) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("Feed name is required.")
    url = _validate_feed_url(payload.get("url"))
    schedule = _schedule_for_payload(payload)
    timezone_name = str(payload.get("timezone") or "UTC").strip() or "UTC"
    await _sync_profile_timezone(user_id, timezone_name)
    profile_dir = await _ensure_runtime(user_id)

    draft_feed_id = safe_id("rss")
    watcher_name = _watcher_name(safe_id("watcher"))
    script_path = Path(_script_path(profile_dir))
    if not script_path.exists():
        raise RuntimeError("Watchers skill is not available in the Hermes profile.")
    wrapper_path = _write_wrapper_script(
        profile_dir,
        draft_feed_id,
        {**payload, "url": url, "watcher_name": watcher_name},
    )

    client = _client(user_id)
    created = client.call(
        "create",
        name=name,
        schedule=schedule,
        deliver="local",
        script=wrapper_path.name,
        no_agent=True,
        workdir=str(profile_dir),
        profile=str(profile_dir.name),
    )
    if not created.get("success"):
        raise ValueError(str(created.get("error") or "RSS feed creation failed."))

    job_id = str(created.get("job_id") or "").strip()
    meta = _load_meta(user_id)
    now = utc_now()
    meta[job_id] = {
        "name": name,
        "url": url,
        "category": str(payload.get("category") or "Veille").strip() or "Veille",
        "description": str(payload.get("description") or "").strip(),
        "triage_prompt": str(payload.get("triage_prompt") or "").strip(),
        "alert_prompt": str(payload.get("alert_prompt") or "").strip(),
        "schedule_type": str(payload.get("schedule_type") or "interval").strip().lower(),
        "interval": payload.get("interval"),
        "cron_expression": payload.get("cron_expression"),
        "timezone": timezone_name,
        "include_summary": bool(payload.get("include_summary", True)),
        "max_items": int(payload.get("max_items") or 8),
        "enabled": bool(payload.get("enabled", True)),
        "watcher_name": watcher_name,
        "created_at": now,
        "updated_at": now,
    }
    canonical_wrapper = _write_wrapper_script(profile_dir, job_id, meta[job_id])
    client.call(
        "update",
        job_id=job_id,
        script=canonical_wrapper.name,
        workdir=str(profile_dir),
        profile=str(profile_dir.name),
    )
    wrapper_path.unlink(missing_ok=True)
    _save_meta(user_id, meta)
    if payload.get("enabled") is False:
        client.call("pause", job_id=job_id, reason="Created disabled from Locallm RSS.")
    return (await get_feed(context, job_id)) or {}


async def update_feed(context: UserModuleContext, feed_id: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    meta = _load_meta(user_id)
    existing = meta.get(feed_id)
    if not isinstance(existing, dict):
        return None
    merged = {**existing, **{key: value for key, value in payload.items() if value is not None}}
    merged["url"] = _validate_feed_url(merged.get("url"))
    await _sync_profile_timezone(user_id, str(merged.get("timezone") or "UTC"))
    profile_dir = await _ensure_runtime(user_id)
    wrapper_path = _write_wrapper_script(profile_dir, feed_id, merged)
    _repair_job_script_if_needed(user_id, feed_id, profile_dir, _read_jobs_by_id(user_id).get(feed_id))
    updates: dict[str, Any] = {
        "name": str(merged.get("name") or "").strip(),
        "script": wrapper_path.name,
        "workdir": str(profile_dir),
        "profile": str(profile_dir.name),
    }
    if any(key in payload for key in ("schedule_type", "interval", "cron_expression")):
        updates["schedule"] = _schedule_for_payload(merged)
    client = _client(user_id)
    response = client.call("update", job_id=feed_id, no_agent=True, **updates)
    if not response.get("success"):
        raise ValueError(str(response.get("error") or "RSS feed update failed."))
    if payload.get("enabled") is True:
        client.call("resume", job_id=feed_id)
    elif payload.get("enabled") is False:
        client.call("pause", job_id=feed_id, reason="Disabled from Locallm RSS.")
    merged["updated_at"] = utc_now()
    meta[feed_id] = merged
    _save_meta(user_id, meta)
    return await get_feed(context, feed_id)


async def delete_feed(context: UserModuleContext, feed_id: str) -> bool:
    user_id = _ctx(context).user_id
    client = _client(user_id)
    response = client.call("remove", job_id=feed_id)
    profile_dir = get_process_manager().profile_dir(user_id)
    _wrapper_path(profile_dir, feed_id).unlink(missing_ok=True)
    meta = _load_meta(user_id)
    meta.pop(feed_id, None)
    _save_meta(user_id, meta)
    alerts = [
        alert for alert in _load_alerts(user_id)
        if not isinstance(alert, dict) or str(alert.get("feed_id") or "") != str(feed_id)
    ]
    _save_alerts(user_id, _sort_alerts(alerts))
    remove_tree(_feed_dir(user_id, feed_id))
    return bool(response.get("success"))


async def trigger_feed(context: UserModuleContext, feed_id: str) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    meta = _load_meta(user_id)
    feed = meta.get(feed_id)
    if not isinstance(feed, dict):
        raise KeyError(f"Feed '{feed_id}' not found")
    profile_dir = await _ensure_runtime(user_id)
    wrapper_path = _write_wrapper_script(profile_dir, feed_id, feed)
    command = _manual_run_command(wrapper_path)
    result = subprocess.run(
        command,
        cwd=str(profile_dir),
        env={
            **os.environ,
            "HOME": str(settings.hermes_home),
            "HERMES_HOME": str(profile_dir),
        },
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    run = await _record_manual_run(
        user_id,
        feed_id,
        result.stdout or "",
        success=result.returncode == 0,
        stderr=result.stderr or None,
    )
    feed["updated_at"] = utc_now()
    meta[feed_id] = feed
    _save_meta(user_id, meta)
    return run


async def list_runs(context: UserModuleContext, feed_id: str, limit: int = 50) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    await _sync_feed_runs(user_id, feed_id)
    return _load_runs(user_id, feed_id)[: max(1, int(limit or 50))]


async def list_articles(context: UserModuleContext, feed_id: str | None = None, limit: int = 80) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    if feed_id:
        meta = _load_meta(user_id).get(feed_id)
        if isinstance(meta, dict):
            stored_items = _load_articles(user_id, feed_id)
            if stored_items:
                items = stored_items
            else:
                try:
                    items = _preview_items_to_virtual_articles(feed_id, _preview_feed(str(meta.get("url") or ""), limit=max(1, int(limit or 80))))
                except ValueError:
                    items = []
            return [_enrich_article(meta, item) for item in items[: max(1, int(limit or 80))]]
        return _load_articles(user_id, feed_id)[: max(1, int(limit or 80))]
    return _all_articles(user_id)[: max(1, int(limit or 80))]


async def get_article(context: UserModuleContext, article_id: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    article = _find_article(user_id, article_id)
    if article is None:
        return None
    return await _hydrate_article_content(user_id, article)


async def list_alerts(context: UserModuleContext, feed_id: str | None = None, state: str | None = None) -> list[dict[str, Any]]:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    selected_feed_id = str(feed_id or "").strip()
    selected_state = str(state or "").strip().lower()
    alerts = _sort_alerts(_load_alerts(user_id))
    filtered: list[dict[str, Any]] = []
    for alert in alerts:
        if selected_feed_id and str(alert.get("feed_id") or "") != selected_feed_id:
            continue
        if selected_state and str(alert.get("state") or "").lower() != selected_state:
            continue
        filtered.append(alert)
    return filtered


async def update_alert_state(context: UserModuleContext, alert_id: str, state: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    target_state = str(state or "").strip().lower()
    if target_state not in {"seen", "opened", "archived"}:
        raise ValueError("Unsupported alert state.")
    alerts = _load_alerts(user_id)
    updated_alert: dict[str, Any] | None = None
    timestamp = utc_now()
    for index, alert in enumerate(alerts):
        if not isinstance(alert, dict) or str(alert.get("id") or "") != alert_id:
            continue
        current = dict(alert)
        current["state"] = target_state
        current["updated_at"] = timestamp
        current[f"{target_state}_at"] = timestamp
        alerts[index] = current
        updated_alert = current
        break
    if updated_alert is not None:
        _save_alerts(user_id, _sort_alerts(alerts))
    return updated_alert


async def mark_alerts_opened_for_article(context: UserModuleContext, article_id: str) -> None:
    user_id = _ctx(context).user_id
    alerts = _load_alerts(user_id)
    changed = False
    timestamp = utc_now()
    for index, alert in enumerate(alerts):
        if not isinstance(alert, dict):
            continue
        if str(alert.get("article_id") or "") != article_id:
            continue
        if str(alert.get("state") or "") == "opened":
            continue
        current = dict(alert)
        current["state"] = "opened"
        current["updated_at"] = timestamp
        current["opened_at"] = timestamp
        alerts[index] = current
        changed = True
    if changed:
        _save_alerts(user_id, _sort_alerts(alerts))


async def get_article_source(context: UserModuleContext, article_id: str) -> tuple[bytes, str | None, str | None] | None:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    article = _find_article(user_id, article_id)
    if article is None:
        return None
    url = str(article.get("url") or "").strip()
    if not url:
        return None
    return _fetch_remote_article_asset(url)


async def generate_briefing(context: UserModuleContext, payload: dict[str, Any]) -> dict[str, Any]:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    mode = str(payload.get("mode") or "digest").strip().lower()
    feed_id = str(payload.get("feed_id") or "").strip() or None
    category = str(payload.get("category") or "").strip() or None
    query = str(payload.get("query") or "").strip() or None
    meta = _load_meta(user_id)
    articles = _filter_articles(_all_articles(user_id), feed_id=feed_id, category=category, query=query)[:12]
    articles = await _hydrate_articles_for_briefing(user_id, articles)
    cache_key = _briefing_cache_key(mode, feed_id, category, query)
    fingerprint = _briefing_cache_fingerprint(articles, meta, feed_id=feed_id, category=category, query=query)
    cache = _load_briefings_cache(user_id)
    cached_entry = cache.get(cache_key)
    if isinstance(cached_entry, dict) and str(cached_entry.get("fingerprint") or "") == fingerprint:
        cached_payload = cached_entry.get("payload")
        if isinstance(cached_payload, dict):
            return cached_payload
    editorial_notes: list[str] = []
    if feed_id:
        selected_meta = meta.get(feed_id)
        if isinstance(selected_meta, dict) and _editorial_description(selected_meta):
            editorial_notes.append(f"- {selected_meta.get('name') or 'Flux'}: {_editorial_description(selected_meta)}")
    else:
        seen_feed_ids: set[str] = set()
        for article in articles:
            current_feed_id = str(article.get("feed_id") or "")
            if not current_feed_id or current_feed_id in seen_feed_ids:
                continue
            seen_feed_ids.add(current_feed_id)
            selected_meta = meta.get(current_feed_id)
            if isinstance(selected_meta, dict) and _editorial_description(selected_meta):
                editorial_notes.append(f"- {selected_meta.get('name') or 'Flux'}: {_editorial_description(selected_meta)}")
    if not articles:
        empty_payload = {
            "mode": mode,
            "text": "Aucune coupure ne correspond encore à cette vue. Ajoute un flux ou lance un passage pour remplir le journal.",
            "trends": [],
            "focus": [],
        }
        cache[cache_key] = {
            "fingerprint": fingerprint,
            "payload": empty_payload,
            "cached_at": utc_now(),
        }
        _save_briefings_cache(user_id, cache)
        return empty_payload
    context_lines = []
    for index, article in enumerate(articles, start=1):
        context_lines.append(
            f"{index}. [{article.get('feed_name')}] {article.get('title')} | catégorie={article.get('feed_category')} | "
            f"résumé={_short_text(str(article.get('summary') or article.get('content') or ''))}"
        )
    editorial_context = ""
    if editorial_notes:
        editorial_context = "Contexte éditorial à respecter:\n" + "\n".join(editorial_notes) + "\n\n"
    prompt = (
        "Tu es le rédacteur de salle d'un module RSS Hermes. "
        + "À partir des coupures ci-dessous, prépare une réponse JSON stricte pour l'interface.\n"
        + f"Mode demandé: {mode}\n"
        + f"Filtre source: {feed_id or 'toutes'}\n"
        + f"Filtre catégorie: {category or 'toutes'}\n"
        + f"Recherche: {query or 'aucune'}\n\n"
        + editorial_context
        + "Retourne uniquement du JSON avec les clés:\n"
        + "{"
        + "\"text\": string, "
        + "\"trends\": string[], "
        + "\"focus\": string[]"
        + "}\n\n"
        + "Règles:\n"
        + "- text doit être concis, lisible en 2 à 4 phrases.\n"
        + "- trends contient 0 à 4 tendances courtes.\n"
        + "- focus contient 0 à 4 angles éditoriaux concrets.\n"
        + "- ne fabrique aucun fait absent des coupures.\n\n"
        + "Coupures:\n"
        + "\n".join(context_lines)
    )
    fallback = {
        "text": (
            f"{len(articles)} coupure(s) dans cette vue. "
            f"Le journal met surtout en avant {', '.join(list(dict.fromkeys(str(article.get('feed_category') or 'Veille') for article in articles))[:3])}."
        ),
        "trends": list(dict.fromkeys(str(article.get("feed_category") or "Veille") for article in articles))[:4],
        "focus": [str(article.get("title") or "") for article in articles[:3] if article.get("title")],
    }
    result = await _rss_ai_json(
        user_id,
        prompt=prompt,
        session_key=f"rss-briefing-{mode}-{feed_id or 'all'}-{category or 'all'}",
        fallback=fallback,
    )
    response = {
        "mode": mode,
        "text": str(result.get("text") or fallback["text"]),
        "trends": [str(item) for item in result.get("trends") or fallback["trends"]],
        "focus": [str(item) for item in result.get("focus") or fallback["focus"]],
    }
    cache[cache_key] = {
        "fingerprint": fingerprint,
        "payload": response,
        "cached_at": utc_now(),
    }
    _save_briefings_cache(user_id, cache)
    return response

async def article_action(context: UserModuleContext, article_id: str, action: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    article = _find_article(user_id, article_id)
    if article is None:
        return None
    article = await _hydrate_article_content(user_id, article)
    action_id = str(action or "").strip().lower()
    action_specs: dict[str, tuple[str, dict[str, Any]]] = {
        "summary": (
            "Résume cet article pour un panneau latéral de lecture.",
            {
                "type": "summary",
                "text": str(article.get("summary") or article.get("content") or ""),
                "keywords": [str(item) for item in article.get("keywords") or []][:5],
            },
        ),
        "citations": (
            "Extrais 2 à 4 citations ou passages clés, reformulés fidèlement si nécessaire.",
            {"type": "quotes", "quotes": [str(article.get("summary") or article.get("title") or "")]},
        ),
        "thread": (
            "Rédige un thread court en 4 à 6 posts pour LinkedIn ou X.",
            {"type": "thread", "posts": [str(article.get("title") or ""), str(article.get("summary") or "")]},
        ),
        "translate": (
            "Traduis en anglais un résumé court et naturel de cet article.",
            {"type": "translation", "text": str(article.get("summary") or article.get("content") or "")},
        ),
        "impact": (
            "Explique l'impact métier concret de cet article pour un lecteur de bureau.",
            {"type": "impact", "text": str(article.get("summary") or article.get("content") or "")},
        ),
    }
    if action_id not in action_specs:
        raise ValueError("Unsupported RSS article action.")
    task_text, fallback = action_specs[action_id]
    prompt = (
        "Tu es l'assistant éditorial du module RSS Hermes. "
        "Travaille uniquement à partir du contenu fourni par le backend RSS et retourne uniquement du JSON.\n"
        f"Action: {action_id}\n"
        "Article:\n"
        f"{_article_content_context(article, limit=_ARTICLE_ACTION_CONTENT_LIMIT)}\n\n"
        f"Tâche: {task_text}\n\n"
        "Formats attendus selon l'action:\n"
        "- summary => {\"type\":\"summary\",\"text\":string,\"keywords\":string[]}\n"
        "- citations => {\"type\":\"quotes\",\"quotes\":string[]}\n"
        "- thread => {\"type\":\"thread\",\"posts\":string[]}\n"
        "- translate => {\"type\":\"translation\",\"text\":string}\n"
        "- impact => {\"type\":\"impact\",\"text\":string}\n"
    )
    result = await _rss_ai_json(
        user_id,
        prompt=prompt,
        session_key=f"rss-article-{article_id}-{action_id}",
        fallback=fallback,
    )
    merged = dict(fallback)
    merged.update(result)
    merged["type"] = str(merged.get("type") or fallback.get("type") or action_id)
    return merged


async def article_chat(context: UserModuleContext, article_id: str, prompt: str) -> dict[str, Any] | None:
    user_id = _ctx(context).user_id
    await _sync_all_feeds(user_id)
    article = _find_article(user_id, article_id)
    if article is None:
        return None
    article = await _hydrate_article_content(user_id, article)
    question = str(prompt or "").strip()
    if not question:
        raise ValueError("Prompt is required.")
    final_prompt = (
        "Tu es l'assistant éditorial du module RSS Hermes. "
        "Réponds de façon claire, brève et concrète, uniquement à partir du contenu fourni par le backend RSS.\n"
        "\n"
        f"{_article_content_context(article, limit=_ARTICLE_CHAT_CONTENT_LIMIT)}\n\n"
        f"Question utilisateur: {question}"
    )
    try:
        reply = await run_module_prompt(
            user_id,
            "rss",
            final_prompt,
            session_key=f"rss-chat-{article_id}",
            timeout_seconds=120.0,
        )
    except Exception:
        reply = str(article.get("summary") or article.get("content") or article.get("title") or "").strip()
    return {"reply": reply.strip()}
