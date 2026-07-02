from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from core.config import settings
from core.storage import write_json
from runtime.runtime_settings import get_runtime_config


OPENCODE_PROVIDER_ID = "openai"
OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json"
DEFAULT_OPENCODE_MODEL_ID = "gpt-5.4-mini"
DEFAULT_OPENCODE_BASE_URL = "https://api.openai.com/v1"
FALLBACK_OPENCODE_MODEL_IDS: tuple[str, ...] = ()
OPENCODE_DOCUMENT_SKILLS = ("docx", "pdf", "xlsx", "powerpoint", "ocr-documents")


def workspace_dir(user_id: str) -> Path:
    return settings.state_path / "users" / user_id / "opencode" / "workspace"


def config_dir(profile_dir: Path) -> Path:
    return profile_dir / "opencode"


def config_path(profile_dir: Path) -> Path:
    return config_dir(profile_dir) / "opencode.json"


def prepare_opencode_profile(user_id: str, profile_dir: Path) -> dict[str, str]:
    runtime = get_runtime_config()
    workspace = workspace_dir(user_id)
    workspace.mkdir(parents=True, exist_ok=True)
    _ensure_workspace_files(workspace)

    config_root = config_dir(profile_dir)
    data_root = profile_dir / "home" / ".local" / "share" / "opencode"
    cache_root = profile_dir / "home" / ".cache" / "opencode"
    config_root.mkdir(parents=True, exist_ok=True)
    (profile_dir / "home" / ".config").mkdir(parents=True, exist_ok=True)
    data_root.mkdir(parents=True, exist_ok=True)
    cache_root.mkdir(parents=True, exist_ok=True)

    provider_id = _opencode_provider(runtime)
    model_id = _opencode_model_id(runtime)
    base_url = _opencode_base_url(runtime)
    reasoning_effort = _opencode_reasoning_effort(runtime)
    context_length = int(runtime.get("context_length") or 128000)
    output_length = int(runtime.get("output_length") or runtime.get("max_output_tokens") or 8192)
    model_ids = tuple(dict.fromkeys((model_id, *FALLBACK_OPENCODE_MODEL_IDS)))
    payload = {
        "$schema": OPENCODE_CONFIG_SCHEMA,
        "autoupdate": False,
        "model": f"{provider_id}/{model_id}",
        "provider": {
            provider_id: {
                "npm": "@ai-sdk/openai-compatible",
                "name": "OpenAI",
                "options": {
                    "baseURL": "{env:OPENCODE_LLM_BASE_URL}",
                    "apiKey": "{env:OPENCODE_LLM_API_KEY}",
                    **({"reasoningEffort": reasoning_effort} if reasoning_effort else {}),
                },
                "models": {
                    available_model_id: {
                        "name": available_model_id,
                        "limit": {"context": context_length, "output": output_length},
                    }
                    for available_model_id in model_ids
                },
            }
        },
        "permission": {
            "*": "allow",
            "external_directory": {"*": "deny"},
        },
    }
    (config_root / "opencode.json").write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    write_json(
        profile_dir / "opencode-runtime.json",
        {
            "workspace": str(workspace),
            "config": str(config_path(profile_dir)),
            "config_dir": str(config_root),
            "data_dir": str(data_root),
            "cache_dir": str(cache_root),
            "provider": provider_id,
            "model": model_id,
            "orchestrator_model": str(runtime.get("model_id") or "local-smoke"),
            "reasoning_effort": reasoning_effort,
            "base_url": base_url,
            "output_length": output_length,
        },
    )
    return opencode_env_values(user_id, profile_dir, runtime=runtime)


def sync_opencode_workspace_skill_guides(user_id: str, profile_dir: Path) -> None:
    workspace = workspace_dir(user_id)
    source_root = profile_dir / "skills"
    target_root = workspace / ".hermes-document-skills"
    target_root.mkdir(parents=True, exist_ok=True)
    expected = set(OPENCODE_DOCUMENT_SKILLS)
    for child in target_root.iterdir():
        if child.is_dir() and child.name not in expected:
            shutil.rmtree(child)
    for skill_name in OPENCODE_DOCUMENT_SKILLS:
        source = source_root / skill_name
        if not (source / "SKILL.md").is_file():
            continue
        target = target_root / skill_name
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__", ".locallm-managed"))
    _ensure_workspace_files(workspace)


def opencode_env_values(user_id: str, profile_dir: Path, *, runtime: dict[str, Any] | None = None) -> dict[str, str]:
    runtime_config = runtime or get_runtime_config()
    existing_env = _load_env_values(profile_dir / ".env")
    api_key = str(runtime_config.get("api_key") or existing_env.get("OPENAI_API_KEY") or "").strip()
    base_url = _opencode_base_url(runtime_config) or str(existing_env.get("OPENAI_BASE_URL") or "").strip().rstrip("/")
    model_id = _opencode_model_id(runtime_config)
    profile_home = profile_dir / "home"
    return {
        "OPENCODE": "/usr/local/bin/opencode",
        "OPENCODE_CONFIG": str(config_path(profile_dir)),
        "OPENCODE_CONFIG_DIR": str(config_dir(profile_dir)),
        "OPENCODE_WORKSPACE": str(workspace_dir(user_id)),
        "OPENCODE_MODEL": f"{_opencode_provider(runtime_config)}/{model_id}",
        "OPENCODE_LLM_BASE_URL": base_url,
        "OPENCODE_LLM_API_KEY": api_key,
        "XDG_CONFIG_HOME": str(profile_home / ".config"),
        "XDG_DATA_HOME": str(profile_home / ".local" / "share"),
        "XDG_CACHE_HOME": str(profile_home / ".cache"),
    }


def _opencode_model_id(runtime: dict[str, Any]) -> str:
    explicit = (
        os.getenv("HERMES_OPENCODE_MODEL_ID")
        or runtime.get("opencode_model_id")
        or DEFAULT_OPENCODE_MODEL_ID
    )
    return str(explicit).strip() or DEFAULT_OPENCODE_MODEL_ID


def _opencode_provider(runtime: dict[str, Any]) -> str:
    explicit = os.getenv("HERMES_OPENCODE_PROVIDER") or runtime.get("opencode_provider") or OPENCODE_PROVIDER_ID
    provider = str(explicit).strip().lower()
    return provider or OPENCODE_PROVIDER_ID


def _opencode_base_url(runtime: dict[str, Any]) -> str:
    explicit = os.getenv("HERMES_OPENCODE_BASE_URL") or runtime.get("opencode_base_url") or runtime.get("base_url")
    base_url = str(explicit or "").strip().rstrip("/")
    if base_url:
        return base_url
    if _opencode_provider(runtime) == "openai":
        return DEFAULT_OPENCODE_BASE_URL
    return ""


def _opencode_reasoning_effort(runtime: dict[str, Any]) -> str:
    explicit = os.getenv("HERMES_OPENCODE_REASONING_EFFORT") or runtime.get("opencode_reasoning_effort") or runtime.get("reasoning_effort")
    effort = str(explicit or "").strip().lower()
    return effort if effort in {"none", "minimal", "low", "medium", "high", "xhigh"} else ""


def opencode_binary_available() -> bool:
    try:
        result = subprocess.run(
            ["/usr/local/bin/opencode", "--version"],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def _ensure_workspace_files(workspace: Path) -> None:
    readme = workspace / "README.md"
    if not readme.exists():
        readme.write_text(
            "# Hermes user workspace\n\n"
            "This workspace is reserved for technical file and code tasks delegated from Hermes to OpenCode.\n",
            encoding="utf-8",
        )
    gitignore = workspace / ".gitignore"
    if not gitignore.exists():
        gitignore.write_text(".opencode/\nnode_modules/\n.env\n.env.*\n", encoding="utf-8")
    agents = workspace / "AGENTS.md"
    agents.write_text(
        "# Hermes OpenCode Workspace\n\n"
        "Use this workspace only for the current user's delegated file, code, and document tasks.\n\n"
        "## Boundary with Hermes\n\n"
        "OpenCode is the local file/code/document worker. Do not perform web research, web browsing, RSS, email, "
        "calendar, account, or product-orchestration work here. If a delegated task mentions external facts, prices, "
        "news, websites, or online comparison, use only the data explicitly provided by Hermes in the task prompt. "
        "Never fetch URLs or invent missing external data; ask Hermes to provide the researched context instead.\n\n"
        "## Office and document files\n\n"
        "Hermes delegates local document execution to OpenCode. Detailed document skill guides are installed "
        "inside this workspace under `.hermes-document-skills/`. For structural edits, creation, layout, "
        "format preservation, comments, tracked changes, tables, workbook edits, PDF manipulation, or complex "
        "file transformations, read the matching local guide first:\n\n"
        "- DOCX/Word: `.hermes-document-skills/docx/SKILL.md`\n"
        "- PDF: `.hermes-document-skills/pdf/SKILL.md`\n"
        "- XLSX/XLSM/spreadsheets: `.hermes-document-skills/xlsx/SKILL.md`\n"
        "- PPTX/presentations: `.hermes-document-skills/powerpoint/SKILL.md`\n"
        "- OCR/extraction: `.hermes-document-skills/ocr-documents/SKILL.md`\n\n"
        "`hermes-office` is a deterministic helper, not the default document-editing strategy. Use it for "
        "inspection, validation, conversion, exact cell/table writes, and simple exact replacements. For "
        "open-ended edits such as adding sections, inserting headings, preserving rich document structure, "
        "rewriting a document, or translating a full document, use the matching skill guide and appropriate "
        "format library/workflow instead of reducing the task to `replace-text`.\n\n"
        "Useful `hermes-office` commands:\n\n"
        "- `hermes-office inspect <file>`\n"
        "- `hermes-office validate <file>`\n"
        "- `hermes-office set-cells <workbook.xlsx> --cells-json '{\"B2\":\"value\"}' --in-place`\n"
        "- `hermes-office write-table <workbook.xlsx> --start A1 --rows-json '[[\"A\",\"B\"],[1,2]]' --in-place`\n"
        "- `hermes-office replace-text <file> <old> <new> --in-place`\n"
        "- `hermes-office pdf-replace-visible-text <file.pdf> <old> <new> --in-place`\n"
        "- `hermes-office convert <file> --to pdf --output <exact-output-file>`\n\n"
        "Format-specific tooling available in this runtime:\n\n"
        "- PDF extraction/search/split/merge: use PyMuPDF (`import fitz` or `import pymupdf`) first. "
        "Use `pdfplumber` for text/table extraction when useful. Scanned/OCR-only PDFs need OCR tooling; do not claim "
        "full OCR success unless you actually ran an OCR-capable tool.\n"
        "- DOCX: use `python-docx` for structured text, paragraphs, tables, and visible edits. Avoid raw ZIP/XML edits "
        "unless you are preserving very specific low-level formatting.\n"
        "- XLSX/XLSM: use `openpyxl` for existing workbooks, formulas, styles, comments, and exact cell writes. "
        "Never put tab-separated rows into one cell when the user expects columns.\n"
        "- PPTX: use `python-pptx` for reading/editing slides and notes; use LibreOffice plus Poppler for visual QA "
        "when layout matters.\n"
        "- Generic extraction: `python -m markitdown <file>` is available for many office formats.\n\n"
        "Keep all temporary files inside `.tmp/`.\n",
        encoding="utf-8",
    )
    if (workspace / ".git").exists():
        return
    try:
        subprocess.run(
            ["git", "init"],
            cwd=str(workspace),
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            env={**os.environ, "GIT_CONFIG_GLOBAL": os.devnull},
        )
    except (OSError, subprocess.SubprocessError):
        return


def _load_env_values(env_path: Path) -> dict[str, str]:
    if not env_path.exists():
        return {}
    values: dict[str, str] = {}
    try:
        for line in env_path.read_text(encoding="utf-8").splitlines():
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            values[key.strip()] = value
    except OSError:
        return {}
    return values
