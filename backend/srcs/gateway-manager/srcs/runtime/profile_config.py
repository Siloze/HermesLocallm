from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

try:
    import yaml
except Exception:  # pragma: no cover
    yaml = None  # type: ignore[assignment]


LOCALLM_MANAGED_KEYS = {
    "agent",
    "custom_providers",
    "model",
    "platforms",
    "platform_toolsets",
    "web",
}


def _deep_merge(existing: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    merged = dict(existing)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def load_profile_config(profile_dir: Path) -> dict[str, Any]:
    path = profile_dir / "config.yaml"
    if not path.exists():
        return {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    if not text.strip():
        return {}
    if yaml is not None:
        try:
            loaded = yaml.safe_load(text)
            return loaded if isinstance(loaded, dict) else {}
        except Exception:
            pass
    try:
        loaded = json.loads(text)
    except Exception:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def write_profile_config(profile_dir: Path, config: dict[str, Any]) -> Path:
    profile_dir.mkdir(parents=True, exist_ok=True)
    path = profile_dir / "config.yaml"
    payload = yaml.safe_dump(config, sort_keys=False, allow_unicode=True) if yaml is not None else json.dumps(config, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".config.", suffix=".tmp", dir=str(profile_dir))
    tmp_path = Path(tmp_name)
    try:
        with open(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
        tmp_path.replace(path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    return path


def patch_profile_config(profile_dir: Path, managed_patch: dict[str, Any]) -> dict[str, Any]:
    existing = load_profile_config(profile_dir)
    base = dict(existing)
    for key in LOCALLM_MANAGED_KEYS:
        if key in managed_patch:
            base.pop(key, None)
    merged = _deep_merge(base, managed_patch)
    write_profile_config(profile_dir, merged)
    return merged

