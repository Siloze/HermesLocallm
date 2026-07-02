"""Phase 4 — Batch extraction.

Each batch sends a few URLs to the agent (web_extract) and parses a structured
block per URL. The KB context is passed in so the model can flag contradictions
against what's already known.
"""

from __future__ import annotations

import logging

from . import prompts
from .json_utils import extract_json_object
from .runner import AgentRunner
from .models import DepthConfig, ExtractedContent, UrlCandidate

logger = logging.getLogger(__name__)


def make_batches(selected: list[UrlCandidate], batch_size: int) -> list[list[UrlCandidate]]:
    return [selected[i:i + batch_size] for i in range(0, len(selected), batch_size)]


async def extract_batch(
    runner: AgentRunner,
    batch: list[UrlCandidate],
    topic: str,
    lang: str,
    kb_context: str,
    config: DepthConfig,
) -> list[ExtractedContent]:
    """Extract structured content from one batch of URLs."""
    urls = [c.url for c in batch]
    domain_by_url = {c.url: c.domain for c in batch}
    prompt = prompts.extraction_prompt(urls, topic, lang, kb_context)

    result = await runner.run(prompt, timeout_s=config.extraction_timeout_s, with_tools=True)
    if not result.ok:
        return [_failed(c) for c in batch]

    payload = extract_json_object(result.text)
    raw_items = payload.get("extractions", []) or []

    parsed: dict[str, ExtractedContent] = {}
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url:
            continue
        parsed[url] = ExtractedContent(
            url=url,
            domain=domain_by_url.get(url, ""),
            success=bool(item.get("success", True)),
            key_facts=_str_list(item.get("key_facts")),
            quotes=_str_list(item.get("quotes")),
            contradictions=_str_list(item.get("contradictions")),
            open_questions=_str_list(item.get("open_questions")),
            date=_opt_str(item.get("date")),
            source_type=str(item.get("source_type") or "other").strip().lower(),
            limitations=str(item.get("limitations") or "").strip(),
        )

    # Ensure every requested URL has an entry, even if the model skipped it.
    return [parsed.get(c.url, _failed(c)) for c in batch]


def _failed(cand: UrlCandidate) -> ExtractedContent:
    return ExtractedContent(url=cand.url, domain=cand.domain, success=False)


def _str_list(value) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(v).strip() for v in value if str(v).strip()]


def _opt_str(value) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None
