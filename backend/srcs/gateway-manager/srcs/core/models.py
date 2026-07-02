from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class HermesHandle:
    user_id: str
    profile: str
    port: int
    base_url: str
    profile_dir: Path
    pid: int | None = None
    ready: bool = False
    pending: bool = False
    detail: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

