"""Phase 7b — Contradiction resolution (expert depth only).

Detected contradictions are adjudicated with targeted micro-searches. Each
resolution is attached back onto the contradiction record so the final report
can present a verdict instead of just flagging the conflict.
"""

from __future__ import annotations

import logging

from . import prompts, text_match
from .json_utils import extract_json_object
from .runner import AgentRunner
from .models import ClaimKB, DepthConfig

logger = logging.getLogger(__name__)

_MAX_CONTRADICTIONS = 6


async def resolve_contradictions(
    runner: AgentRunner,
    topic: str,
    kb: ClaimKB,
    config: DepthConfig,
) -> ClaimKB:
    """Run targeted searches to adjudicate the top unresolved contradictions."""
    pending = [c for c in kb.contradictions if not c.get("resolution")][:_MAX_CONTRADICTIONS]
    if not pending:
        return kb

    descriptions = [str(c.get("description") or "").strip() for c in pending if c.get("description")]
    if not descriptions:
        return kb

    prompt = prompts.contradiction_resolution_prompt(descriptions, topic)
    result = await runner.run(prompt, timeout_s=config.extraction_timeout_s, with_tools=True)
    if not result.ok:
        return kb

    payload = extract_json_object(result.text)
    resolutions = payload.get("resolutions", []) or []
    if not resolutions:
        return kb

    desc_list = [str(c.get("description") or "") for c in pending]
    for item in resolutions:
        if not isinstance(item, dict):
            continue
        target_desc = str(item.get("contradiction") or "").strip()
        verdict = str(item.get("verdict") or "").strip()
        if not target_desc or not verdict:
            continue
        idx = text_match.best_match_index(target_desc, desc_list)
        if idx is None:
            continue
        pending[idx]["resolution"] = verdict
        pending[idx]["resolution_source"] = str(item.get("winning_source_url") or "").strip()
        pending[idx]["resolution_confidence"] = str(item.get("confidence") or "medium").strip()
    return kb
