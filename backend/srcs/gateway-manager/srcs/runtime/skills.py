from __future__ import annotations

import json
import shutil
import sysconfig
from pathlib import Path

LEGACY_MANAGED_SKILL_NAMES = {"office-documents"}

try:
    from hermes_constants import get_optional_skills_dir, get_skills_dir
except Exception:  # pragma: no cover
    get_optional_skills_dir = None
    get_skills_dir = None


def valid_skill_dir(path: Path) -> Path | None:
    if path.is_dir() and (path / "SKILL.md").is_file():
        return path
    return None


def official_skill_source_dir(identifier: str, bundle_path: str) -> Path | None:
    parts = [part for part in identifier.split("/") if part]
    if len(parts) == 3 and parts[0] == "official":
        relative = Path(parts[1]) / parts[2]
    elif bundle_path:
        relative = Path(bundle_path)
    else:
        return None
    candidates: list[Path] = []
    if get_optional_skills_dir is not None:
        candidates.append(get_optional_skills_dir() / relative)
    if get_skills_dir is not None:
        candidates.append(get_skills_dir() / relative)
    purelib = Path(sysconfig.get_paths().get("purelib", ""))
    if purelib:
        candidates.append(purelib / "skills" / relative)
    for candidate in candidates:
        source = valid_skill_dir(candidate)
        if source is not None:
            return source
    return None


def sync_profile_skills(profile_dir: Path, *, enabled_skill_ids: list[str], skill_prompt_name, skill_source_dir) -> dict:
    target_root = profile_dir / "skills"
    target_root.mkdir(parents=True, exist_ok=True)
    installed: list[dict[str, str | bool]] = []
    missing: list[str] = []
    removed: list[str] = []
    expected_names = {skill_prompt_name(skill_id) for skill_id in enabled_skill_ids}
    for child in target_root.iterdir():
        if not child.is_dir() or child.name in expected_names:
            continue
        if (child / ".locallm-managed").exists() or child.name in LEGACY_MANAGED_SKILL_NAMES:
            shutil.rmtree(child)
            removed.append(str(child))
    for skill_id in enabled_skill_ids:
        source = skill_source_dir(skill_id)
        if source is None:
            missing.append(skill_id)
            continue
        target = target_root / skill_prompt_name(skill_id)
        marker = target / ".locallm-managed"
        if target.exists() and not marker.exists():
            installed.append({"id": skill_id, "path": str(target), "preserved": True})
            continue
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(source, target)
        marker.write_text("managed by Locallm Hermes skill catalog\n", encoding="utf-8")
        installed.append({"id": skill_id, "path": str(target), "preserved": False})
    manifest = {"installed": installed, "missing": missing, "removed": removed, "ready": not missing}
    (target_root / ".locallm-skills-manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return manifest
