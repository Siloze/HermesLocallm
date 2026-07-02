"""Core data types for the research workflow."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from . import text_match


@dataclass
class DepthConfig:
    """Parameters controlling the research depth."""

    name: str
    # Phase 1 – Discovery
    query_count: int          # Number of search queries to generate
    max_urls: int             # Max URL candidates to collect
    query_angles: list[str]   # Angles to cover in query generation
    # Phase 3 – Selection
    extract_count: int        # URLs to extract after selection
    max_per_domain: int       # Max URLs retained per root domain
    # Phase 4 – Extraction
    batch_size: int           # URLs per extraction batch
    # Phase 5 – Rolling synthesis
    do_rolling_synthesis: bool
    synthesis_every_n_batches: int   # Update KB every N batches
    # Phase 5 – Saturation
    do_saturation_check: bool
    saturation_threshold: float      # Min novelty ratio to continue
    saturation_min_batches: int      # Minimum batches before checking
    # Phase 7 – Expert passes
    do_primary_verification: bool    # Verify high-confidence claims vs primary sources
    do_contradiction_resolution: bool  # Run targeted micro-searches on contradictions
    # Timeouts
    discovery_timeout_s: float       # Per run_module_prompt call
    extraction_timeout_s: float
    synthesis_timeout_s: float
    final_timeout_s: float


@dataclass
class UrlCandidate:
    """A URL collected during Discovery."""

    url: str
    title: str
    snippet: str
    domain: str
    query: str    # Which search query surfaced this URL
    angle: str    # Angle it covers
    score: float = 0.0


@dataclass
class ExtractedContent:
    """Structured content extracted from one URL."""

    url: str
    domain: str
    success: bool
    key_facts: list[str] = field(default_factory=list)
    quotes: list[str] = field(default_factory=list)
    contradictions: list[str] = field(default_factory=list)
    open_questions: list[str] = field(default_factory=list)
    date: str | None = None
    source_type: str = "other"   # news / academic / government / blog / other
    limitations: str = ""


@dataclass
class ClaimEntry:
    """A single claim in the Knowledge Base."""

    text: str
    sources: list[str] = field(default_factory=list)    # URL list
    confidence: float = 0.8
    contested_by: list[str] = field(default_factory=list)  # Contradicting URLs
    verified_primary: bool = False


@dataclass
class ClaimKB:
    """Structured Knowledge Base accumulated across extraction batches."""

    claims: list[ClaimEntry] = field(default_factory=list)
    contradictions: list[dict[str, Any]] = field(default_factory=list)
    open_questions: list[str] = field(default_factory=list)
    covered_angles: list[str] = field(default_factory=list)
    batch_novelty_ratios: list[float] = field(default_factory=list)

    def is_saturated(self, threshold: float, min_batches: int) -> bool:
        """True when recent batches add little new information."""
        if len(self.batch_novelty_ratios) < min_batches:
            return False
        recent = self.batch_novelty_ratios[-2:]
        return all(r < threshold for r in recent)

    def to_context_str(self, max_claims: int = 60) -> str:
        """Compact KB summary for inclusion in prompts."""
        lines: list[str] = []
        for i, claim in enumerate(self.claims[:max_claims]):
            contested = f" [CONTESTÉ: {', '.join(claim.contested_by[:2])}]" if claim.contested_by else ""
            sources_tag = f" (Sources: {', '.join(claim.sources[:3])})" if claim.sources else ""
            lines.append(f"- {claim.text}{sources_tag}{contested}")
        if self.contradictions:
            lines.append("\nCONTRADICTIONS:")
            for c in self.contradictions[:10]:
                desc = c.get("description", str(c))
                resolution = c.get("resolution")
                if resolution:
                    lines.append(f"  • {desc} → RÉSOLU : {resolution}")
                else:
                    lines.append(f"  • {desc}")
        if self.open_questions:
            lines.append("\nQUESTIONS OUVERTES:")
            for q in self.open_questions[:8]:
                lines.append(f"  ? {q}")
        return "\n".join(lines)

    def add_batch(self, extracted: list[ExtractedContent]) -> float:
        """Merge a batch into the KB. Returns novelty ratio (0–1).

        Facts are matched against existing claims by *similarity*, not exact
        text, so paraphrases attach their source to the existing claim instead
        of inflating the KB (which would also mask saturation).
        """
        new_claim_count = 0
        for content in extracted:
            if not content.success:
                continue
            for fact in content.key_facts:
                existing = self._find_similar_claim(fact)
                if existing is None:
                    self.claims.append(ClaimEntry(text=fact, sources=[content.url]))
                    new_claim_count += 1
                elif content.url not in existing.sources:
                    existing.sources.append(content.url)
            for contradiction in content.contradictions:
                self.contradictions.append({
                    "description": contradiction,
                    "source": content.url,
                })
            for question in content.open_questions:
                if not self._question_exists(question):
                    self.open_questions.append(question)

        total_before = max(1, len(self.claims) - new_claim_count)
        novelty = min(1.0, new_claim_count / total_before)
        self.batch_novelty_ratios.append(novelty)
        return novelty

    def _find_similar_claim(self, text: str) -> ClaimEntry | None:
        idx = text_match.best_match_index(text, [c.text for c in self.claims])
        return self.claims[idx] if idx is not None else None

    def _question_exists(self, text: str) -> bool:
        return text_match.best_match_index(text, self.open_questions) is not None
