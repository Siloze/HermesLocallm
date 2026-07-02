"""Phase 7 — Primary source verification (thorough depth only).

After the KB is consolidated, high-confidence claims without a primary source
trigger a targeted search. Claims confirmed by a primary source are flagged
``verified_primary``; the rest stay flagged as unverified in the report.
"""

from __future__ import annotations

import logging

from . import prompts, text_match
from .json_utils import extract_json_object
from .runner import AgentRunner
from .models import ClaimKB, DepthConfig

logger = logging.getLogger(__name__)

_MAX_CLAIMS_TO_VERIFY = 8


async def verify_primary_sources(
    runner: AgentRunner,
    topic: str,
    kb: ClaimKB,
    config: DepthConfig,
) -> ClaimKB:
    """Verify the highest-confidence claims against primary sources."""
    candidates = [
        c for c in sorted(kb.claims, key=lambda x: x.confidence, reverse=True)
        if not c.verified_primary
    ][:_MAX_CLAIMS_TO_VERIFY]
    if not candidates:
        return kb

    prompt = prompts.verification_prompt([c.text for c in candidates], topic)
    result = await runner.run(prompt, timeout_s=config.extraction_timeout_s, with_tools=True)
    if not result.ok:
        return kb

    payload = extract_json_object(result.text)
    verifications = payload.get("verifications", []) or []

    # Match by similarity: the model often reformulates the claim it verifies.
    claim_texts = [c.text for c in kb.claims]
    for item in verifications:
        if not isinstance(item, dict):
            continue
        claim_text = str(item.get("claim") or "").strip()
        if not claim_text:
            continue
        idx = text_match.best_match_index(claim_text, claim_texts)
        if idx is None:
            continue
        target = kb.claims[idx]
        if bool(item.get("verified_primary")):
            target.verified_primary = True
            primary_url = str(item.get("primary_source_url") or "").strip()
            if primary_url and primary_url not in target.sources:
                target.sources.append(primary_url)
    return kb
