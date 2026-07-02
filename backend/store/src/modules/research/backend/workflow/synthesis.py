"""Phase 5 & 6 — Rolling synthesis and Final synthesis.

Rolling synthesis periodically asks the model to deduplicate/merge the raw KB
claims (keeping sources and contradictions). Final synthesis derives the report
from the consolidated KB — it never overwrites prior text, it derives from state.
"""

from __future__ import annotations

import logging

from . import prompts, text_match
from .json_utils import extract_json_object
from .runner import AgentRunner
from .models import ClaimEntry, ClaimKB, DepthConfig

logger = logging.getLogger(__name__)


async def consolidate_kb(
    runner: AgentRunner,
    topic: str,
    kb: ClaimKB,
    config: DepthConfig,
) -> ClaimKB:
    """Phase 5 — merge/dedupe claims via the model, keeping sources intact.

    On any failure the original KB is returned unchanged so a bad consolidation
    can never destroy accumulated state.
    """
    if not kb.claims:
        return kb

    prompt = prompts.rolling_synthesis_prompt(topic, kb)
    result = await runner.run(prompt, timeout_s=config.synthesis_timeout_s, with_tools=False)
    if not result.ok:
        return kb

    payload = extract_json_object(result.text)
    raw_claims = payload.get("claims")
    if not isinstance(raw_claims, list) or not raw_claims:
        return kb

    merged: list[ClaimEntry] = []
    for item in raw_claims:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        merged.append(ClaimEntry(
            text=text,
            sources=[str(s).strip() for s in (item.get("sources") or []) if str(s).strip()],
            confidence=_clamp_float(item.get("confidence"), 0.8),
            contested_by=[str(s).strip() for s in (item.get("contested_by") or []) if str(s).strip()],
        ))

    if not merged:
        return kb

    # Safety net: the LLM merge must never silently drop a claim or a source.
    # Reconcile the merged set against the originals before replacing.
    kb.claims = _reconcile(kb.claims, merged)
    extra_questions = [str(q).strip() for q in (payload.get("open_questions") or []) if str(q).strip()]
    for q in extra_questions:
        if text_match.best_match_index(q, kb.open_questions) is None:
            kb.open_questions.append(q)
    return kb


def _reconcile(originals: list[ClaimEntry], merged: list[ClaimEntry]) -> list[ClaimEntry]:
    """Guarantee no original claim/source is lost by the consolidation.

    For each original claim we find its similar counterpart in the merged set
    and union the sources in. Originals with no counterpart are preserved as-is,
    so a bad merge can never delete information — only reorganize it.
    """
    merged_texts = [c.text for c in merged]
    for original in originals:
        idx = text_match.best_match_index(original.text, merged_texts)
        if idx is None:
            # The merge dropped this claim entirely — keep the original.
            merged.append(original)
            merged_texts.append(original.text)
            continue
        target = merged[idx]
        for url in original.sources:
            if url not in target.sources:
                target.sources.append(url)
        for url in original.contested_by:
            if url not in target.contested_by:
                target.contested_by.append(url)
        target.verified_primary = target.verified_primary or original.verified_primary
    return merged


async def final_report(
    runner: AgentRunner,
    topic: str,
    kb: ClaimKB,
    lang: str,
    config: DepthConfig,
) -> dict:
    """Phase 6 — produce the final structured report from the consolidated KB."""
    prompt = prompts.final_synthesis_prompt(topic, kb, lang, config.name)
    result = await runner.run(prompt, timeout_s=config.final_timeout_s, with_tools=False)
    if not result.ok:
        return _degraded_report(kb, reason=result.error or "synthesis_failed")

    payload = extract_json_object(result.text)
    if not payload:
        return _degraded_report(kb, reason="unparseable_synthesis")
    return payload


def _degraded_report(kb: ClaimKB, *, reason: str) -> dict:
    """Build a best-effort report directly from the KB if the model fails.

    This guarantees the user always gets the collected facts even when the final
    synthesis call breaks.
    """
    sources_map: dict[str, dict] = {}
    for claim in kb.claims:
        for url in claim.sources:
            if url not in sources_map:
                sid = f"S{len(sources_map) + 1}"
                sources_map[url] = {"id": sid, "title": url, "domain": "", "date": "", "url": url}

    return {
        "task_status": "partial",
        "confidence": "low",
        "confidence_why": [f"Synthèse finale dégradée ({reason}); rapport reconstruit depuis la base de connaissances."],
        "executive_summary": [c.text for c in kb.claims[:5]],
        "body_markdown": _degraded_body(kb),
        "key_findings": [
            {"text": c.text, "sources": c.sources, "confidence": "medium", "verified_primary": c.verified_primary}
            for c in kb.claims[:15]
        ],
        "sources": list(sources_map.values()),
        "conflicts_or_gaps": [c.get("description", "") for c in kb.contradictions[:10]],
        "missing_info": kb.open_questions[:10],
        "research_scope": "",
    }


def _degraded_body(kb: ClaimKB) -> str:
    claims = kb.claims[:12]
    if not claims:
        return ""
    paragraphs = [
        "## Rapport reconstruit",
        (
            "La synthèse finale complète n'a pas pu être produite automatiquement, "
            "mais le workflow a extrait les éléments exploitables suivants depuis les sources consultées."
        ),
    ]
    for claim in claims:
        source_suffix = f" Sources: {', '.join(claim.sources[:3])}." if claim.sources else ""
        paragraphs.append(f"- {claim.text}{source_suffix}")
    if kb.open_questions:
        paragraphs.extend(["## Points à clarifier", *[f"- {q}" for q in kb.open_questions[:8]]])
    return "\n\n".join(paragraphs)


def _clamp_float(value, default: float) -> float:
    try:
        f = float(value)
        return max(0.0, min(1.0, f))
    except (TypeError, ValueError):
        return default
