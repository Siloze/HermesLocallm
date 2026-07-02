"""Phase 1 & 2 — Discovery and Diversification.

Discovery: generate angle-diverse queries, run web searches, collect URL
candidates. Diversification: detect under-covered angles and run a targeted
second pass to fill the gaps.
"""

from __future__ import annotations

import logging
from urllib.parse import urlparse

from . import prompts
from .json_utils import extract_json_array, extract_json_object
from .runner import AgentRunner
from .models import DepthConfig, UrlCandidate

logger = logging.getLogger(__name__)


def _domain_of(url: str) -> str:
    try:
        netloc = urlparse(url).netloc.lower()
        return netloc[4:] if netloc.startswith("www.") else netloc
    except Exception:
        return ""


def _normalize_url(url: str) -> str:
    """Strip fragments/trailing slashes so the same page dedupes cleanly."""
    try:
        parsed = urlparse(url.strip())
        path = parsed.path.rstrip("/") or "/"
        normalized = f"{parsed.scheme}://{parsed.netloc.lower()}{path}"
        if parsed.query:
            normalized += f"?{parsed.query}"
        return normalized
    except Exception:
        return url.strip()


async def generate_queries(
    runner: AgentRunner,
    topic: str,
    config: DepthConfig,
    custom_instructions: str,
) -> list[dict]:
    """Phase 1 — produce angle-tagged search queries."""
    prompt = prompts.query_generation_prompt(
        topic, config.query_angles, config.query_count, custom_instructions,
    )
    result = await runner.run(prompt, timeout_s=config.synthesis_timeout_s, with_tools=False)
    if not result.ok:
        return _fallback_queries(topic, config)

    raw = extract_json_array(result.text)
    queries: list[dict] = []
    for item in raw:
        if isinstance(item, dict) and str(item.get("query") or "").strip():
            queries.append({
                "query": str(item["query"]).strip(),
                "angle": str(item.get("angle") or "factual").strip(),
            })
    return queries[: config.query_count] or _fallback_queries(topic, config)


def _fallback_queries(topic: str, config: DepthConfig) -> list[dict]:
    """If the model fails to emit JSON, fall back to the raw topic."""
    base = [{"query": topic, "angle": "factual"}]
    if "recent" in config.query_angles:
        base.append({"query": f"{topic} 2024 2025", "angle": "recent"})
    if "critical" in config.query_angles:
        base.append({"query": f"{topic} limites critiques", "angle": "critical"})
    return base[: config.query_count]


async def run_searches(
    runner: AgentRunner,
    search_queries: list[dict],
    config: DepthConfig,
) -> list[UrlCandidate]:
    """Run web searches in parallel batches and collect URL candidates.

    Queries are chunked so each agent turn handles a few searches; the chunks
    run concurrently (bounded by the runner's semaphore).
    """
    if not search_queries:
        return []

    chunk_size = 3
    chunks = [search_queries[i:i + chunk_size] for i in range(0, len(search_queries), chunk_size)]
    prompts_list = [prompts.search_execution_prompt(chunk) for chunk in chunks]

    results = await runner.run_many(
        prompts_list, timeout_s=config.discovery_timeout_s, with_tools=True,
    )

    candidates: list[UrlCandidate] = []
    for result in results:
        if not result.ok:
            continue
        payload = extract_json_object(result.text)
        for item in payload.get("results", []) or []:
            if not isinstance(item, dict):
                continue
            url = str(item.get("url") or "").strip()
            if not url.startswith("http"):
                continue
            candidates.append(UrlCandidate(
                url=_normalize_url(url),
                title=str(item.get("title") or "").strip(),
                snippet=str(item.get("snippet") or "").strip(),
                domain=str(item.get("domain") or _domain_of(url)).strip().lower(),
                query=str(item.get("query") or "").strip(),
                angle=str(item.get("angle") or "factual").strip(),
            ))
    return dedupe_candidates(candidates)


def dedupe_candidates(candidates: list[UrlCandidate]) -> list[UrlCandidate]:
    """Drop duplicate URLs, keeping the first (richest) occurrence."""
    seen: set[str] = set()
    unique: list[UrlCandidate] = []
    for cand in candidates:
        if cand.url in seen:
            continue
        seen.add(cand.url)
        unique.append(cand)
    return unique


def seed_candidates(preferred_urls: list[str]) -> list[UrlCandidate]:
    """Turn user-preferred URLs into first-class candidates (tagged ``preferred``).

    They enter the pool directly so they are extracted, and selection gives them
    a score boost — honouring the preference instead of leaving it to chance.
    """
    seeds: list[UrlCandidate] = []
    for url in preferred_urls or []:
        url = str(url or "").strip()
        if not url.startswith("http"):
            continue
        seeds.append(UrlCandidate(
            url=_normalize_url(url),
            title=url,
            snippet="",
            domain=_domain_of(url),
            query="(source préférée)",
            angle="preferred",
        ))
    return dedupe_candidates(seeds)


async def search_for_angles(
    runner: AgentRunner,
    topic: str,
    angles: list[str],
    existing: list[UrlCandidate],
    config: DepthConfig,
) -> list[UrlCandidate]:
    """Phase 1b — targeted re-search to fill specific empty angles.

    Unlike diversification (which broadens generally), this drives one query per
    *named* empty angle so a 'deep' report never lacks an official or critical
    source when one exists.
    """
    if not angles:
        return existing

    prompt = prompts.diversification_prompt(
        topic, existing, covered_angles(existing), angles, len(angles),
    )
    result = await runner.run(prompt, timeout_s=config.synthesis_timeout_s, with_tools=False)
    if not result.ok:
        return existing

    new_queries: list[dict] = []
    for item in extract_json_array(result.text):
        if isinstance(item, dict) and str(item.get("query") or "").strip():
            new_queries.append({
                "query": str(item["query"]).strip(),
                "angle": str(item.get("angle") or angles[0]).strip(),
            })
    if not new_queries:
        return existing

    new_candidates = await run_searches(runner, new_queries, config)
    return dedupe_candidates(existing + new_candidates)


def covered_angles(candidates: list[UrlCandidate]) -> list[str]:
    return sorted({c.angle for c in candidates if c.angle})


def missing_angles(candidates: list[UrlCandidate], target_angles: list[str]) -> list[str]:
    covered = set(covered_angles(candidates))
    return [a for a in target_angles if a not in covered]


async def diversify(
    runner: AgentRunner,
    topic: str,
    candidates: list[UrlCandidate],
    config: DepthConfig,
) -> list[UrlCandidate]:
    """Phase 2 — fill under-covered angles with a second search pass."""
    gaps = missing_angles(candidates, config.query_angles)
    if not gaps or len(candidates) >= config.max_urls:
        return candidates

    extra_count = min(len(gaps) + 1, config.query_count)
    prompt = prompts.diversification_prompt(
        topic, candidates, covered_angles(candidates), gaps, extra_count,
    )
    result = await runner.run(prompt, timeout_s=config.synthesis_timeout_s, with_tools=False)
    if not result.ok:
        return candidates

    new_queries: list[dict] = []
    for item in extract_json_array(result.text):
        if isinstance(item, dict) and str(item.get("query") or "").strip():
            new_queries.append({
                "query": str(item["query"]).strip(),
                "angle": str(item.get("angle") or "factual").strip(),
            })

    if not new_queries:
        return candidates

    new_candidates = await run_searches(runner, new_queries, config)
    combined = dedupe_candidates(candidates + new_candidates)
    return combined[: config.max_urls]
