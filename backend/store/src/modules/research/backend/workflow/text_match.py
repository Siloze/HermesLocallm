"""Fuzzy text matching for claim dedup, saturation and verification.

Exact lowercase equality treats paraphrases ("X rose 40% in 2024" vs "in 2024,
X increased by 40 percent") as distinct claims, which inflates the KB and breaks
saturation/verification. This module compares claims by content-token overlap so
semantically equivalent statements collapse to one.
"""

from __future__ import annotations

import re
import unicodedata

# Common French + English function words that carry no claim identity.
_STOPWORDS = {
    "le", "la", "les", "un", "une", "des", "du", "de", "et", "ou", "à", "au",
    "aux", "en", "dans", "sur", "pour", "par", "avec", "sans", "que", "qui",
    "se", "sa", "son", "ses", "ce", "cette", "ces", "est", "sont", "été",
    "a", "ont", "plus", "moins", "the", "a", "an", "of", "and", "or", "to",
    "in", "on", "for", "by", "with", "is", "are", "was", "were", "be", "as",
    "that", "this", "it", "its", "from", "at",
}

_TOKEN_RE = re.compile(r"[a-z0-9]+")

# Thresholds tuned for sentence-length claims.
_DEFAULT_THRESHOLD = 0.62


def _fold_accents(text: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFKD", text)
        if not unicodedata.combining(c)
    )


def normalize(text: str) -> str:
    """Lowercase, strip accents and collapse whitespace."""
    return re.sub(r"\s+", " ", _fold_accents(str(text or "")).lower()).strip()


def content_tokens(text: str) -> set[str]:
    """Content-bearing tokens (accent-folded, stopwords/short words removed).

    Digits are always kept regardless of length — numbers (``40``, ``2024``,
    ``7``) are usually the most discriminating tokens in a factual claim.
    """
    return {
        t for t in _TOKEN_RE.findall(normalize(text))
        if t not in _STOPWORDS and (len(t) > 2 or t.isdigit())
    }


def similarity(a: str, b: str) -> float:
    """Overlap coefficient on content tokens (0–1).

    Overlap (intersection / min size) is used rather than Jaccard so that a
    paraphrase which adds qualifying words still matches its shorter form.
    """
    ta, tb = content_tokens(a), content_tokens(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / min(len(ta), len(tb))


def is_similar(a: str, b: str, threshold: float = _DEFAULT_THRESHOLD) -> bool:
    return similarity(a, b) >= threshold


def best_match_index(
    text: str,
    candidates: list[str],
    threshold: float = _DEFAULT_THRESHOLD,
) -> int | None:
    """Index of the most similar candidate above ``threshold``, else ``None``."""
    best_idx: int | None = None
    best_score = threshold
    for i, candidate in enumerate(candidates):
        score = similarity(text, candidate)
        if score >= best_score:
            best_score = score
            best_idx = i
    return best_idx
