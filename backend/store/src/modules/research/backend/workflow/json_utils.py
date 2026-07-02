"""Robust JSON extraction from LLM output.

LLMs wrap JSON in prose, markdown fences, or emit trailing commas. This module
extracts the first valid JSON value from a noisy string.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

logger = logging.getLogger(__name__)

_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)```", re.DOTALL | re.IGNORECASE)


def extract_json(text: str, *, expect: str = "any") -> Any:
    """Extract the first valid JSON value from ``text``.

    ``expect`` is one of ``"object"``, ``"array"`` or ``"any"`` and biases the
    scan toward the matching opening delimiter. Returns ``None`` on failure.
    """
    if not text or not text.strip():
        return None

    # 1. Try fenced code blocks first (most reliable when present).
    for match in _FENCE_RE.finditer(text):
        candidate = _try_parse(match.group(1))
        if candidate is not None and _matches_expectation(candidate, expect):
            return candidate

    # 2. Try the whole string.
    candidate = _try_parse(text)
    if candidate is not None and _matches_expectation(candidate, expect):
        return candidate

    # 3. Scan for balanced JSON spans.
    for opener, closer, kind in (("{", "}", "object"), ("[", "]", "array")):
        if expect not in ("any", kind):
            continue
        span = _find_balanced_span(text, opener, closer)
        if span is not None:
            candidate = _try_parse(span)
            if candidate is not None:
                return candidate

    # 4. Last resort: scan the other delimiter too.
    for opener, closer in (("[", "]"), ("{", "}")):
        span = _find_balanced_span(text, opener, closer)
        if span is not None:
            candidate = _try_parse(span)
            if candidate is not None:
                return candidate

    logger.debug("extract_json failed on text of length %d", len(text))
    return None


def extract_json_array(text: str) -> list[Any]:
    """Extract a JSON array, returning ``[]`` on failure."""
    value = extract_json(text, expect="array")
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        # Sometimes the model wraps the array under a single key.
        for v in value.values():
            if isinstance(v, list):
                return v
    return []


def extract_json_object(text: str) -> dict[str, Any]:
    """Extract a JSON object, returning ``{}`` on failure."""
    value = extract_json(text, expect="object")
    return value if isinstance(value, dict) else {}


def _try_parse(raw: str) -> Any:
    raw = raw.strip()
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        pass
    # Retry after removing trailing commas, a common LLM mistake.
    repaired = re.sub(r",\s*([}\]])", r"\1", raw)
    try:
        return json.loads(repaired)
    except json.JSONDecodeError:
        return None


def _find_balanced_span(text: str, opener: str, closer: str) -> str | None:
    start = text.find(opener)
    if start < 0:
        return None
    depth = 0
    in_string = False
    escape = False
    for i in range(start, len(text)):
        ch = text[i]
        if escape:
            escape = False
            continue
        if ch == "\\":
            escape = True
            continue
        if ch == '"':
            in_string = not in_string
            continue
        if in_string:
            continue
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
            if depth == 0:
                return text[start:i + 1]
    return None


def _matches_expectation(value: Any, expect: str) -> bool:
    if expect == "object":
        return isinstance(value, dict)
    if expect == "array":
        return isinstance(value, list)
    return True
