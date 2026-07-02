from __future__ import annotations

import hashlib
import json
import shutil
import tarfile
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from core.config import settings


def artifact_lock() -> dict[str, Any]:
    path = settings.artifact_lock_path
    if _artifact_lock_download_url():
        _download_artifact_lock(path)
    elif not path.exists():
        _download_artifact_lock(path)
    if not path.exists():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _download_artifact_lock(path: Path) -> None:
    url = _artifact_lock_download_url()
    if not url:
        return
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(url, timeout=30) as response:
            tmp_path.write_bytes(response.read())
        tmp_path.replace(path)
    except OSError:
        tmp_path.unlink(missing_ok=True)
        path.unlink(missing_ok=True)


def _artifact_lock_download_url() -> str:
    explicit = settings.artifact_lock_url.strip()
    if explicit:
        return explicit
    internal_base = settings.artifact_internal_base_url.rstrip("/")
    if not internal_base:
        return ""
    bucket = settings.artifact_store_bucket.strip("/") or "hermes-artifacts"
    return f"{internal_base}/{bucket}/artifacts/locks/hermes-artifacts.lock.json"


def skill_artifact(skill_id: str) -> dict[str, Any] | None:
    skill = artifact_lock().get("skills", {}).get(skill_id)
    if not isinstance(skill, dict):
        return None
    artifact = skill.get("artifact")
    return artifact if isinstance(artifact, dict) else None


def materialize_skill(skill_id: str) -> Path | None:
    artifact = skill_artifact(skill_id)
    if artifact is None:
        return None
    target = _materialize_artifact(artifact, settings.artifact_cache_path / "skills" / skill_id)
    if (target / "SKILL.md").exists():
        return target
    children = [path for path in target.iterdir() if path.is_dir() and (path / "SKILL.md").exists()]
    return children[0] if children else None


def _materialize_artifact(artifact: dict[str, Any], target_root: Path) -> Path:
    digest = str(artifact.get("sha256") or "").strip()
    if not digest:
        raise RuntimeError("Artifact is missing sha256.")
    target = target_root / digest
    marker = target / ".artifact-ready"
    if marker.exists():
        return target
    archive_path = settings.artifact_cache_path / "downloads" / f"{digest}.tar.gz"
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    if not archive_path.exists() or _sha256_file(archive_path) != digest:
        _download_artifact(artifact, archive_path)
    if _sha256_file(archive_path) != digest:
        archive_path.unlink(missing_ok=True)
        raise RuntimeError(f"Artifact hash mismatch for {digest}.")
    target_root.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="artifact-", dir=str(target_root.parent)) as tmp:
        tmp_path = Path(tmp)
        with tarfile.open(archive_path, "r:gz") as archive:
            _safe_extract(archive, tmp_path)
        if target.exists():
            shutil.rmtree(target)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(tmp_path), str(target))
    marker.write_text("ready\n", encoding="utf-8")
    return target


def _download_artifact(artifact: dict[str, Any], target: Path) -> None:
    source = _artifact_download_url(artifact)
    if not source:
        raise RuntimeError("Artifact has no downloadable URL.")
    with urllib.request.urlopen(source, timeout=90) as response:
        target.write_bytes(response.read())


def _artifact_download_url(artifact: dict[str, Any]) -> str:
    internal_base = settings.artifact_internal_base_url.rstrip("/")
    key = str(artifact.get("key") or "").strip().lstrip("/")
    if internal_base and key:
        bucket = str(artifact_lock().get("bucket") or settings.artifact_store_bucket or "hermes-artifacts").strip("/")
        return f"{internal_base}/{bucket}/{urllib.parse.quote(key, safe='/')}"
    url = str(artifact.get("url") or "").strip()
    if url:
        return url
    public_base = settings.artifact_public_base_url.rstrip("/")
    if public_base and key:
        bucket = str(artifact_lock().get("bucket") or settings.artifact_store_bucket or "hermes-artifacts").strip("/")
        return f"{public_base}/{bucket}/{key}"
    return ""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _safe_extract(archive: tarfile.TarFile, target_dir: Path) -> None:
    target_root = target_dir.resolve()
    for member in archive.getmembers():
        member_path = (target_dir / member.name).resolve()
        try:
            member_path.relative_to(target_root)
        except ValueError as exc:
            raise RuntimeError(f"Unsafe artifact member path: {member.name}") from exc
        if member.name.startswith("/") or ".." in Path(member.name).parts:
            raise RuntimeError(f"Unsafe artifact member path: {member.name}")
        if member.issym() or member.islnk():
            raise RuntimeError(f"Artifact links are not supported: {member.name}")
    archive.extractall(target_dir)
