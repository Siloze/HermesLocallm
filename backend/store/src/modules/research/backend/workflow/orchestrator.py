"""Research workflow orchestrator.

Coordinates the seven phases and yields transport-agnostic progress events.
``service.py`` adapts these into SSE frames. The orchestrator owns all workflow
state; the model is only ever asked to do bounded, structured sub-tasks.

Event shape: ``{"kind": <str>, ...payload}``. Kinds:
  - phase    : a phase started   {phase, label, index, total}
  - metric   : counters updated   {urls_found, urls_selected, claims, batch, batches}
  - note     : human-readable log line {text}
  - result   : final parsed report {parsed}
  - error    : fatal failure       {detail}
  - done      : terminal           {ok}
"""

from __future__ import annotations

import logging
from typing import Any, AsyncIterator

from . import contradiction, discovery, extraction, selection, synthesis, verification
from .config import get_depth_config
from .report import normalize_report
from .runner import AgentRunner
from .models import ClaimKB

logger = logging.getLogger(__name__)

_PHASES = [
    ("discovery", "Découverte des sources"),
    ("diversification", "Diversification des angles"),
    ("selection", "Sélection et scoring"),
    ("extraction", "Extraction du contenu"),
    ("synthesis", "Synthèse progressive"),
    ("verification", "Vérification des sources"),
    ("final", "Rapport final"),
]


def _event(kind: str, **payload: Any) -> dict[str, Any]:
    return {"kind": kind, **payload}


async def run_workflow(
    user_id: str,
    topic: str,
    preferences: dict[str, Any],
) -> AsyncIterator[dict[str, Any]]:
    """Execute the full research pipeline, yielding progress events."""
    topic = topic.strip()
    if not topic:
        yield _event("error", detail="La requête de recherche est vide.")
        yield _event("done", ok=False)
        return

    depth = str(preferences.get("search_depth") or "standard")
    lang = str(preferences.get("language") or "fr")
    custom = str(preferences.get("custom_instructions") or "")
    preferred_urls = [str(u).strip() for u in (preferences.get("preferred_urls") or []) if str(u).strip()]
    config = get_depth_config(depth)
    # Keep gateway-manager capacity available for interactive modules (chat, etc.).
    runner = AgentRunner(user_id, max_concurrency=2)
    total_phases = len(_PHASES)

    try:
        # ── Phase 1 — Discovery ──────────────────────────────────────────────
        yield _event("phase", phase="discovery", label=_PHASES[0][1], index=1, total=total_phases)
        queries = await discovery.generate_queries(runner, topic, config, custom)
        yield _event("note", text=f"{len(queries)} requêtes générées sur {len(config.query_angles)} angles.")
        candidates = await discovery.run_searches(runner, queries, config)

        # Seed user-preferred URLs directly into the candidate pool.
        seeds = discovery.seed_candidates(preferred_urls)
        if seeds:
            candidates = discovery.dedupe_candidates(seeds + candidates)
            yield _event("note", text=f"{len(seeds)} source(s) préférée(s) injectée(s).")
        yield _event("metric", urls_found=len(candidates), urls_selected=0, claims=0, batch=0, batches=0)

        if not candidates:
            yield _event("error", detail="Aucune source trouvée pour cette recherche.")
            yield _event("done", ok=False)
            return

        # ── Phase 2 — Diversification ────────────────────────────────────────
        yield _event("phase", phase="diversification", label=_PHASES[1][1], index=2, total=total_phases)
        candidates = await discovery.diversify(runner, topic, candidates, config)
        yield _event("metric", urls_found=len(candidates), urls_selected=0, claims=0, batch=0, batches=0)

        # ── Phase 3 — Selection (with empty-angle correction) ────────────────
        yield _event("phase", phase="selection", label=_PHASES[2][1], index=3, total=total_phases)
        selected = selection.select(candidates, config, topic, preferred_urls)
        gaps = selection.empty_angles(selected, config.query_angles)

        # Empty angle → targeted re-search pass, then re-select (one attempt).
        if gaps and len(candidates) < config.max_urls:
            yield _event("note", text=f"Angles vides — relance ciblée : {', '.join(gaps)}.")
            candidates = await discovery.search_for_angles(runner, topic, gaps, candidates, config)
            selected = selection.select(candidates, config, topic, preferred_urls)
            gaps = selection.empty_angles(selected, config.query_angles)

        yield _event(
            "metric",
            urls_found=len(candidates), urls_selected=len(selected),
            claims=0, batch=0, batches=0,
        )
        if gaps:
            yield _event("note", text=f"Angles non couverts après relance : {', '.join(gaps)}.")

        # ── Phase 4 + 5 — Extraction with rolling synthesis ──────────────────
        yield _event("phase", phase="extraction", label=_PHASES[3][1], index=4, total=total_phases)
        kb = ClaimKB(covered_angles=discovery.covered_angles(selected))
        batches = extraction.make_batches(selected, config.batch_size)
        total_batches = len(batches)

        for i, batch in enumerate(batches, start=1):
            kb_context = kb.to_context_str() if config.do_rolling_synthesis else ""
            yield _event("note", text=f"Extraction du lot {i}/{total_batches} ({len(batch)} source(s)).")
            extracted = await extraction.extract_batch(
                runner, batch, topic, lang, kb_context, config,
            )
            novelty = kb.add_batch(extracted)
            yield _event(
                "metric",
                urls_found=len(candidates), urls_selected=len(selected),
                claims=len(kb.claims), batch=i, batches=total_batches,
            )
            yield _event("note", text=f"Batch {i}/{total_batches} : {len(kb.claims)} faits, nouveauté {novelty:.0%}.")

            # Rolling consolidation every N batches.
            if config.do_rolling_synthesis and i % config.synthesis_every_n_batches == 0 and i < total_batches:
                yield _event("phase", phase="synthesis", label=_PHASES[4][1], index=5, total=total_phases)
                kb = await synthesis.consolidate_kb(runner, topic, kb, config)
                yield _event("metric",
                             urls_found=len(candidates), urls_selected=len(selected),
                             claims=len(kb.claims), batch=i, batches=total_batches)

            # Saturation early-stop.
            if config.do_saturation_check and kb.is_saturated(
                config.saturation_threshold, config.saturation_min_batches,
            ):
                yield _event("note", text=f"Saturation atteinte au batch {i} — arrêt anticipé de l'extraction.")
                break

        if not kb.claims:
            yield _event("error", detail="Aucun fait exploitable n'a pu être extrait des sources.")
            yield _event("done", ok=False)
            return

        # ── Phase 5 (final consolidation) ────────────────────────────────────
        if config.do_rolling_synthesis:
            yield _event("phase", phase="synthesis", label=_PHASES[4][1], index=5, total=total_phases)
            kb = await synthesis.consolidate_kb(runner, topic, kb, config)
            yield _event("metric",
                         urls_found=len(candidates), urls_selected=len(selected),
                         claims=len(kb.claims), batch=total_batches, batches=total_batches)

        # ── Phase 7 — Verification & contradiction resolution ────────────────
        if config.do_primary_verification or config.do_contradiction_resolution:
            yield _event("phase", phase="verification", label=_PHASES[5][1], index=6, total=total_phases)
            if config.do_contradiction_resolution and kb.contradictions:
                kb = await contradiction.resolve_contradictions(runner, topic, kb, config)
                resolved = sum(1 for c in kb.contradictions if c.get("resolution"))
                yield _event("note", text=f"{resolved} contradiction(s) tranchée(s) par recherche ciblée.")
            if config.do_primary_verification:
                kb = await verification.verify_primary_sources(runner, topic, kb, config)
                verified = sum(1 for c in kb.claims if c.verified_primary)
                yield _event("note", text=f"{verified} faits confirmés par une source primaire.")

        # ── Phase 6 — Final synthesis ────────────────────────────────────────
        yield _event("phase", phase="final", label=_PHASES[6][1], index=7, total=total_phases)
        parsed = await synthesis.final_report(runner, topic, kb, lang, config)
        parsed = _enrich_report(parsed, kb)

        yield _event("result", parsed=parsed)
        yield _event("done", ok=True)

    except Exception as exc:  # noqa: BLE001
        logger.warning("Research workflow failed for %s: %s", user_id, exc, exc_info=True)
        yield _event("error", detail=f"Échec du workflow de recherche : {exc}")
        yield _event("done", ok=False)


def _enrich_report(parsed: dict[str, Any], kb: ClaimKB) -> dict[str, Any]:
    """Attach workflow telemetry, then normalize to the frontend contract."""
    if not isinstance(parsed, dict):
        parsed = {}
    # Workflow telemetry surfaced to the UI / debugging.
    parsed["workflow"] = {
        "total_claims": len(kb.claims),
        "contradictions": len(kb.contradictions),
        "open_questions": len(kb.open_questions),
        "verified_primary": sum(1 for c in kb.claims if c.verified_primary),
        "batch_novelty": [round(r, 3) for r in kb.batch_novelty_ratios],
    }
    return normalize_report(parsed)
