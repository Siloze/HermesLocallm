from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from core.config import settings
from core.storage import read_json, write_json
from runtime.profile_config import load_profile_config, patch_profile_config


def runtime_config_path() -> Path:
    return settings.modules_path / "runtime" / "llm.json"


def _normalize_base_url(base_url: str, api_mode: str) -> str:
    normalized = (base_url or "").strip().rstrip("/")
    if not normalized:
        return ""
    suffixes = {
        "chat_completions": ["/chat/completions"],
        "responses": ["/responses", "/v1/responses"],
        "anthropic_messages": ["/messages", "/v1/messages"],
    }.get(api_mode, [])
    for suffix in suffixes:
        if normalized.endswith(suffix):
            normalized = normalized[: -len(suffix)].rstrip("/")
    return normalized


def _normalize_reasoning_effort(value: str | None) -> str:
    effort = (value or "").strip().lower()
    if effort in {"auto", "default"}:
        return ""
    allowed = {"", "none", "minimal", "low", "medium", "high", "xhigh"}
    return effort if effort in allowed else ""


def _runtime_endpoint(provider: str, base_url: str) -> tuple[str, str, str]:
    if provider == "openai":
        return "custom", base_url or "https://api.openai.com/v1", "OpenAI API"
    return provider, base_url, "Locallm Sandbox Runtime"


def _default_runtime_config() -> dict[str, Any]:
    provider = (settings.llm_provider or "custom").strip() or "custom"
    base_url = _normalize_base_url(settings.llm_base_url or "", "chat_completions")
    if base_url:
        provider = "custom"
    return {
        "version": 1,
        "provider": provider,
        "model_id": (settings.llm_model_id or "local-smoke").strip() or "local-smoke",
        "auth_mode": "api_key" if settings.llm_api_key else ("none" if provider == "custom" else "api_key"),
        "api_key": settings.llm_api_key or "",
        "base_url": base_url,
        "api_mode": "chat_completions",
        "reasoning_effort": "",
        "context_length": 128000,
        "extra_env": {},
    }


def get_runtime_config() -> dict[str, Any]:
    raw = read_json(runtime_config_path(), {})
    config = {**_default_runtime_config(), **(raw if isinstance(raw, dict) else {})}
    config["provider"] = str(config.get("provider") or "custom").strip()
    config["model_id"] = str(config.get("model_id") or "local-smoke").strip()
    config["api_mode"] = str(config.get("api_mode") or "chat_completions").strip()
    config["base_url"] = _normalize_base_url(str(config.get("base_url") or ""), config["api_mode"])
    config["reasoning_effort"] = _normalize_reasoning_effort(str(config.get("reasoning_effort") or ""))
    config["auth_mode"] = str(config.get("auth_mode") or "api_key").strip()
    config["context_length"] = int(config.get("context_length") or 128000)
    extra_env = config.get("extra_env")
    config["extra_env"] = extra_env if isinstance(extra_env, dict) else {}
    return config


def _env_line(key: str, value: str) -> str:
    safe_value = value.replace("\n", "\\n")
    return f"{key}={safe_value}"


def build_profile_runtime_patch(port: int, *, config: dict[str, Any] | None = None) -> dict[str, Any]:
    runtime = config or get_runtime_config()
    provider = str(runtime.get("provider") or "custom").strip() or "custom"
    model_id = str(runtime.get("model_id") or "local-smoke").strip() or "local-smoke"
    api_key = str(runtime.get("api_key") or "").strip()
    api_mode = str(runtime.get("api_mode") or "chat_completions").strip()
    base_url = _normalize_base_url(str(runtime.get("base_url") or ""), api_mode)
    hermes_provider, hermes_base_url, provider_label = _runtime_endpoint(provider, base_url)
    context_length = int(runtime.get("context_length") or 128000)
    model_config: dict[str, Any] = {"provider": hermes_provider, "default": model_id}
    agent_config: dict[str, Any] = {"max_turns": 90, "gateway_timeout": 180}
    reasoning_effort = _normalize_reasoning_effort(str(runtime.get("reasoning_effort") or ""))
    if reasoning_effort:
        agent_config["reasoning_effort"] = reasoning_effort
    patch: dict[str, Any] = {
        "timezone": settings.default_timezone,
        "model": model_config,
        "agent": agent_config,
        "web": {"search_backend": "searxng-local", "extract_backend": "searxng-local"},
        "platform_toolsets": {
            "api_server": [
                "web",
                "browser",
                "opencode",
                "vision",
                "image_gen",
                "skills",
                "todo",
                "memory",
                "session_search",
                "cronjob",
            ],
        },
        "platforms": {
            "api_server": {
                "enabled": True,
                "host": settings.api_bind,
                "port": port,
                "api_key": settings.api_key,
            },
        },
    }
    if hermes_provider == "custom" or hermes_base_url:
        model_config.update({"provider": "custom", "base_url": hermes_base_url, "api_key": api_key or "no-key-required", "api_mode": api_mode})
        patch["custom_providers"] = [{
            "name": provider_label,
            "base_url": hermes_base_url,
            "api_key": api_key or "no-key-required",
            "api_mode": api_mode,
            "model": model_id,
            "models": {model_id: {"context_length": context_length}},
        }]
    return patch


def build_profile_env_values(port: int, *, config: dict[str, Any] | None = None) -> dict[str, str]:
    runtime = config or get_runtime_config()
    provider = str(runtime.get("provider") or "custom").strip() or "custom"
    api_mode = str(runtime.get("api_mode") or "chat_completions").strip()
    base_url = _normalize_base_url(str(runtime.get("base_url") or ""), api_mode)
    hermes_provider, hermes_base_url, _provider_label = _runtime_endpoint(provider, base_url)
    api_key = str(runtime.get("api_key") or "").strip()
    values = {
        "API_SERVER_ENABLED": "true",
        "API_SERVER_HOST": settings.api_bind,
        "API_SERVER_PORT": str(port),
        "API_SERVER_KEY": settings.api_key,
        "GATEWAY_ALLOW_ALL_USERS": "true",
        "AI_PROVIDER": hermes_provider,
        "MODEL_ID": str(runtime.get("model_id") or "local-smoke"),
        "OPENAI_BASE_URL": hermes_base_url,
        "OPENAI_API_KEY": api_key,
    }
    provider_env = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "deepseek": "DEEPSEEK_API_KEY",
        "xai": "XAI_API_KEY",
        "lmstudio": "LM_API_KEY",
    }.get(provider)
    if provider_env:
        values[provider_env] = api_key
    searxng_url = os.getenv("SEARXNG_URL", "").strip()
    if searxng_url:
        values["SEARXNG_URL"] = searxng_url
    for key, value in (runtime.get("extra_env") or {}).items():
        values[str(key)] = str(value)
    return values


def write_profile_runtime(profile_dir: Path, port: int) -> dict[str, Any]:
    runtime = get_runtime_config()
    profile_dir.mkdir(parents=True, exist_ok=True)
    env_values = build_profile_env_values(port, config=runtime)
    env_values["MCP_CONFIG_PATH"] = str(profile_dir / "mcp.json")
    env_file = profile_dir / ".env"
    env_file.write_text("\n".join(_env_line(key, value) for key, value in env_values.items()) + "\n", encoding="utf-8")
    try:
        env_file.chmod(0o600)
    except OSError:
        pass
    mcp_config = profile_dir / "mcp.json"
    if not mcp_config.exists():
        write_json(mcp_config, {"mcpServers": {}})
    return patch_profile_config(profile_dir, build_profile_runtime_patch(port, config=runtime))


def profile_port(profile_dir: Path) -> int | None:
    config = load_profile_config(profile_dir)
    try:
        return int(config.get("platforms", {}).get("api_server", {}).get("port") or 0) or None
    except Exception:
        return None
