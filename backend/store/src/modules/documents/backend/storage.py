from __future__ import annotations

import mimetypes
from pathlib import Path
from typing import Any

from srcs.config import settings
from srcs.core.modules import module_context
from srcs.core.modules.shared.storage import module_root, read_json, safe_id, utc_now, write_json


def index_path(user_id: str) -> Path:
    return module_context(user_id, "documents").root / "documents.json"


def docs_root(user_id: str) -> Path:
    path = module_context(user_id, "documents").root / "files"
    path.mkdir(parents=True, exist_ok=True)
    return path


def document_dir(user_id: str, doc_id: str) -> Path:
    path = docs_root(user_id) / doc_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def annotations_path(user_id: str, doc_id: str) -> Path:
    return document_dir(user_id, doc_id) / "annotations.json"


def runs_root(user_id: str) -> Path:
    path = module_context(user_id, "documents").root / "runs"
    path.mkdir(parents=True, exist_ok=True)
    return path


def runs_index_path(user_id: str) -> Path:
    return runs_root(user_id) / "runs.json"


def run_events_path(user_id: str, run_id: str) -> Path:
    return runs_root(user_id) / f"{run_id}.events.json"


def load_index(user_id: str) -> dict[str, Any]:
    raw = read_json(index_path(user_id), {})
    return raw if isinstance(raw, dict) else {}


def save_index(user_id: str, payload: dict[str, Any]) -> None:
    write_json(index_path(user_id), payload)


def get_document(user_id: str, doc_id: str) -> dict[str, Any] | None:
    return load_index(user_id).get(doc_id)


def save_document(user_id: str, doc: dict[str, Any]) -> None:
    index = load_index(user_id)
    index[str(doc["id"])] = doc
    save_index(user_id, index)


def remove_document(user_id: str, doc_id: str) -> None:
    index = load_index(user_id)
    index.pop(doc_id, None)
    save_index(user_id, index)


def original_dir(user_id: str, doc_id: str) -> Path:
    path = docs_root(user_id) / doc_id / "original"
    path.mkdir(parents=True, exist_ok=True)
    return path


def versions_dir(user_id: str, doc_id: str) -> Path:
    path = docs_root(user_id) / doc_id / "versions"
    path.mkdir(parents=True, exist_ok=True)
    return path


def proposals_dir(user_id: str, doc_id: str) -> Path:
    path = docs_root(user_id) / doc_id / "proposals"
    path.mkdir(parents=True, exist_ok=True)
    return path


def version_dir(user_id: str, doc_id: str, version_id: str) -> Path:
    path = versions_dir(user_id, doc_id) / version_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def proposal_dir(user_id: str, doc_id: str, proposal_id: str) -> Path:
    path = proposals_dir(user_id, doc_id) / proposal_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def next_version_id(user_id: str, doc_id: str) -> str:
    existing = sorted(
        child.name
        for child in versions_dir(user_id, doc_id).iterdir()
        if child.is_dir() and child.name.startswith("v-")
    )
    return safe_id("v") if not existing else safe_id("v")


def resolve_stored_path(path_value: str) -> Path:
    path = Path(path_value)
    if path.exists():
        return path
    marker = Path("/var/lib/hermes")
    try:
        relative = path.relative_to(marker)
    except ValueError:
        return path
    mapped = settings.state_path / relative
    return mapped if mapped.exists() else path


def mime_type(filename: str) -> str:
    return mimetypes.guess_type(filename)[0] or "application/octet-stream"


def make_document_record(path: Path, size: int) -> dict[str, Any]:
    now = utc_now()
    doc_id = safe_id("doc")
    return {
        "id": doc_id,
        "filename": path.name,
        "name": path.name,
        "type": path.suffix.lower().lstrip(".") or "file",
        "size": size,
        "created_at": now,
        "updated_at": now,
        "uploaded_at": now,
        "path": str(path),
        "versions": [],
    }
