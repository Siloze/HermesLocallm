"""Normalize the final report to the frontend ``ResearchResult`` contract.

The model returns mostly-correct JSON; this guarantees the exact shape the
Angular UI consumes so the frontend never has to guess.
"""

from __future__ import annotations

from typing import Any

_VALID_CONFIDENCE = {"high", "medium", "low"}


def _str_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(v).strip() for v in value if str(v).strip()]


def _normalize_findings(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    findings: list[dict[str, Any]] = []
    for item in value:
        if isinstance(item, str) and item.strip():
            findings.append({"text": item.strip(), "sources": [], "confidence": "medium", "verified_primary": False})
        elif isinstance(item, dict):
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            findings.append({
                "text": text,
                "sources": _str_list(item.get("sources")),
                "confidence": _confidence(item.get("confidence")),
                "verified_primary": bool(item.get("verified_primary", False)),
            })
    return findings


def _normalize_sources(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list):
        return []
    sources: list[dict[str, str]] = []
    for i, item in enumerate(value, start=1):
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        title = str(item.get("title") or "").strip() or url or "Source"
        sources.append({
            "id": str(item.get("id") or f"S{i}").strip(),
            "title": title,
            "domain": str(item.get("domain") or "").strip(),
            "date": str(item.get("date") or "").strip(),
            "url": url,
        })
    return sources


def _confidence(value: Any) -> str:
    text = str(value or "").strip().lower()
    return text if text in _VALID_CONFIDENCE else "medium"


def normalize_report(parsed: dict[str, Any]) -> dict[str, Any]:
    """Coerce a raw report dict into the strict frontend contract."""
    if not isinstance(parsed, dict):
        parsed = {}

    executive_summary = _str_list(parsed.get("executive_summary")) or _str_list(parsed.get("summary"))
    workflow = parsed.get("workflow") if isinstance(parsed.get("workflow"), dict) else {}
    body_markdown = str(parsed.get("body_markdown") or parsed.get("report_markdown") or "").strip()

    return {
        "has_contract": True,
        "task_status": str(parsed.get("task_status") or "done").strip(),
        "success": bool(parsed.get("success", True)),
        "summary": executive_summary,
        "executive_summary": executive_summary,
        "body_markdown": body_markdown,
        "key_findings": _normalize_findings(parsed.get("key_findings")),
        "sources": _normalize_sources(parsed.get("sources")),
        "conflicts_or_gaps": _str_list(parsed.get("conflicts_or_gaps")),
        "missing_info": _str_list(parsed.get("missing_info")),
        "blockers": _str_list(parsed.get("blockers")),
        "outputs": _str_list(parsed.get("outputs")),
        "evidence": _str_list(parsed.get("evidence")),
        "confidence_why": _str_list(parsed.get("confidence_why")),
        "research_scope": str(parsed.get("research_scope") or "").strip(),
        "research_status": str(parsed.get("research_status") or parsed.get("task_status") or "done").strip(),
        "confidence": _confidence(parsed.get("confidence")),
        "workflow": workflow,
    }
