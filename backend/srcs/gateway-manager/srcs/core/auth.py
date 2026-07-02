from __future__ import annotations

import re

_SAFE_USER_RE = re.compile(r"[^a-zA-Z0-9_.@-]+")


def normalize_user_id(raw: str | None) -> str:
    value = (raw or "1").strip() or "1"
    return _SAFE_USER_RE.sub("_", value)[:128] or "1"

