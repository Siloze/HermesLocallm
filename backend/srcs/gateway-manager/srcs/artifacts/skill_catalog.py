from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any
import urllib.request

from artifacts.artifacts import materialize_skill
from core.config import settings
from runtime.skills import official_skill_source_dir, sync_profile_skills, valid_skill_dir


def _contract_download_url() -> str:
    explicit = settings.contract_url.strip()
    if explicit:
        return explicit
    internal_base = settings.artifact_internal_base_url.rstrip("/")
    if not internal_base:
        return ""
    bucket = settings.artifact_store_bucket.strip("/") or "hermes-artifacts"
    return f"{internal_base}/{bucket}/contracts/contract.json"


def _refresh_contract_cache(path: Path) -> None:
    url = _contract_download_url()
    if not url:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(url, timeout=30) as response:
            path.write_bytes(response.read())
    except OSError:
        if not path.exists():
            path.unlink(missing_ok=True)


@lru_cache(maxsize=1)
def load_contract() -> dict[str, Any]:
    path = settings.contract_path
    _refresh_contract_cache(path)
    if not path.exists():
        raise FileNotFoundError(f"Contract file not found at {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def skill_catalog() -> dict[str, dict[str, Any]]:
    raw = load_contract().get("skills", {})
    return raw if isinstance(raw, dict) else {}


def enabled_skill_ids() -> list[str]:
    return [skill_id for skill_id in skill_catalog().keys() if str(skill_id).strip()]


def skill_source_dir(skill_id: str) -> Path | None:
    spec = skill_catalog().get(skill_id)
    if not isinstance(spec, dict):
        return None
    bundle_path = str(spec.get("bundle_path") or "").strip()
    if not bundle_path:
        return None
    identifier = str(spec.get("identifier") or "").strip()
    artifact_source = materialize_skill(skill_id)
    if artifact_source is not None and valid_skill_dir(artifact_source):
        return artifact_source
    if identifier.startswith("official/"):
        official_source = official_skill_source_dir(identifier, bundle_path)
        if official_source is not None:
            return official_source
    return None


def skill_prompt_name(skill_id: str) -> str:
    source = skill_source_dir(skill_id)
    if source is None:
        return skill_id
    try:
        text = (source / "SKILL.md").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return skill_id
    in_frontmatter = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line == "---":
            if not in_frontmatter:
                in_frontmatter = True
                continue
            break
        if not in_frontmatter:
            continue
        key, sep, value = line.partition(":")
        if sep and key.strip() == "name":
            return value.strip().strip("\"'") or skill_id
    return skill_id


def sync_enabled_skills_to_profile(profile_dir: Path) -> dict[str, Any]:
    return sync_profile_skills(
        profile_dir,
        enabled_skill_ids=enabled_skill_ids(),
        skill_prompt_name=skill_prompt_name,
        skill_source_dir=skill_source_dir,
    )
