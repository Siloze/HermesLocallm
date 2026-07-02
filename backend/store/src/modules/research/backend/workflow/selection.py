"""Phase 3 — Selection.

Pure-Python scoring/filtering of URL candidates. The backend owns this state:
relevance, source quality, freshness and per-domain diversity are combined into
a score, then a domain-capped greedy pick produces the extraction set.
"""

from __future__ import annotations

import math
import re
from collections import Counter

from .models import DepthConfig, UrlCandidate

# Source-quality heuristics by TLD / known patterns.
_PRIMARY_TLDS = (".gov", ".gouv.fr", ".edu", ".int", ".europa.eu")
_PRIMARY_HINTS = ("ac.uk", "who.int", "oecd.org", "worldbank.org", "un.org")
_LOW_QUALITY_HINTS = ("pinterest.", "quora.com", "reddit.com", "facebook.com", "medium.com")

_TOKEN_RE = re.compile(r"[a-zà-ÿ0-9]+", re.IGNORECASE)


def _tokens(text: str) -> list[str]:
    return [t.lower() for t in _TOKEN_RE.findall(text or "") if len(t) > 2]


def _relevance(cand: UrlCandidate, topic_tokens: set[str]) -> float:
    """Lightweight TF overlap between the topic and the title+snippet."""
    text_tokens = _tokens(f"{cand.title} {cand.snippet}")
    if not text_tokens:
        return 0.0
    counts = Counter(text_tokens)
    overlap = sum(counts[t] for t in topic_tokens if t in counts)
    return overlap / math.sqrt(len(text_tokens))


def _source_quality(cand: UrlCandidate) -> float:
    domain = cand.domain.lower()
    if any(domain.endswith(tld) for tld in _PRIMARY_TLDS) or any(h in domain for h in _PRIMARY_HINTS):
        return 1.0
    if any(h in domain for h in _LOW_QUALITY_HINTS):
        return 0.2
    # National press / well-structured domains: neutral-positive default.
    return 0.6


def is_primary_source(cand: UrlCandidate) -> bool:
    domain = cand.domain.lower()
    return any(domain.endswith(tld) for tld in _PRIMARY_TLDS) or any(h in domain for h in _PRIMARY_HINTS)


def score_candidates(
    candidates: list[UrlCandidate],
    topic: str,
    preferred_urls: list[str] | None = None,
) -> list[UrlCandidate]:
    """Assign a blended score to each candidate (in place) and return them.

    Candidates that are user-preferred (or share a preferred domain) get a boost
    so the workflow actually honours the preferences set in the UI.
    """
    topic_tokens = set(_tokens(topic))
    preferred_set = {str(u).strip() for u in (preferred_urls or []) if str(u).strip()}
    preferred_domains = {_domain_from_url(u) for u in preferred_set}
    for cand in candidates:
        relevance = _relevance(cand, topic_tokens)
        quality = _source_quality(cand)
        score = 0.6 * relevance + 0.4 * quality
        if cand.angle == "preferred" or cand.url in preferred_set:
            score += 1.0
        elif cand.domain and cand.domain in preferred_domains:
            score += 0.4
        cand.score = round(score, 4)
    return candidates


def _domain_from_url(url: str) -> str:
    from urllib.parse import urlparse
    try:
        netloc = urlparse(url).netloc.lower()
        return netloc[4:] if netloc.startswith("www.") else netloc
    except Exception:
        return ""


def select(
    candidates: list[UrlCandidate],
    config: DepthConfig,
    topic: str,
    preferred_urls: list[str] | None = None,
) -> list[UrlCandidate]:
    """Score, then greedily pick the top set with a per-domain cap.

    The domain cap enforces diversity (no single site dominating the pool).
    """
    if not candidates:
        return []

    scored = score_candidates(candidates, topic, preferred_urls)
    scored.sort(key=lambda c: c.score, reverse=True)

    per_domain: Counter[str] = Counter()
    selected: list[UrlCandidate] = []
    overflow: list[UrlCandidate] = []

    for cand in scored:
        if per_domain[cand.domain] < config.max_per_domain:
            selected.append(cand)
            per_domain[cand.domain] += 1
        else:
            overflow.append(cand)
        if len(selected) >= config.extract_count:
            break

    # If the domain cap left us short, backfill from overflow by score.
    if len(selected) < config.extract_count:
        for cand in overflow:
            selected.append(cand)
            if len(selected) >= config.extract_count:
                break

    return selected[: config.extract_count]


def coverage_matrix(selected: list[UrlCandidate], target_angles: list[str]) -> dict[str, int]:
    """How many selected URLs cover each angle — exposes empty angles."""
    counts: Counter[str] = Counter(c.angle for c in selected)
    return {angle: counts.get(angle, 0) for angle in target_angles}


def empty_angles(selected: list[UrlCandidate], target_angles: list[str]) -> list[str]:
    matrix = coverage_matrix(selected, target_angles)
    return [angle for angle, count in matrix.items() if count == 0]
