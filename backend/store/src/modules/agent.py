from __future__ import annotations

from datetime import datetime
from typing import Any, AsyncIterator
from zoneinfo import ZoneInfo

from srcs.runtime.modules.contract import module_contract
from srcs.core.rag import format_hits_for_humans, query_rag
from srcs.runtime.process.manager import get_process_manager
from srcs.config import settings
from srcs.runtime.hermes.profile_config import load_profile_config


RAG_AUGMENTED_MODULES = {"chat"}
DEFAULT_RUNTIME_TOOLSETS = (
    "web",
    "opencode",
    "skills",
    "todo",
    "memory",
    "session_search",
    "cronjob",
)
DEFAULT_TIMEZONE = "Europe/Paris"


def build_module_instructions(module_id: str) -> str:
    spec = module_contract(module_id)
    return "\n".join(
        item
        for item in [
            f"Module: {module_id}",
            str(spec.get("instructions") or "").strip(),
        ]
        if item
    )


def module_runtime_toolsets(module_id: str) -> list[str]:
    spec = module_contract(module_id)
    runtime = spec.get("runtime") if isinstance(spec, dict) else {}
    runtime = runtime if isinstance(runtime, dict) else {}
    toolsets = tuple(runtime.get("toolsets") or ())
    if not toolsets:
        return list(DEFAULT_RUNTIME_TOOLSETS)
    return [str(toolset) for toolset in toolsets if str(toolset).strip()]


def _profile_timezone(user_id: str) -> str:
    profile_name = f"user-{str(user_id).replace('@', '_at_')}"
    configured = load_profile_config(settings.profiles_path / profile_name).get("timezone")
    timezone_name = str(configured or getattr(settings, "default_timezone", DEFAULT_TIMEZONE) or DEFAULT_TIMEZONE).strip()
    try:
        ZoneInfo(timezone_name)
    except Exception:
        return DEFAULT_TIMEZONE
    return timezone_name


def _time_context(user_id: str) -> str:
    timezone_name = _profile_timezone(user_id)
    now = datetime.now(ZoneInfo(timezone_name))
    return (
        "Runtime time context:\n"
        f"- Current local datetime: {now.isoformat(timespec='seconds')}\n"
        f"- User timezone: {timezone_name}\n"
        "- Interpret relative dates and times in this timezone. "
        "When using shell date commands, preserve this timezone instead of assuming UTC."
    )


async def build_runtime_instructions(user_id: str, module_id: str, prompt: str) -> str:
    instructions = "\n\n".join([build_module_instructions(module_id), _time_context(user_id)])
    if module_id not in RAG_AUGMENTED_MODULES:
        return instructions

    hits = await query_rag(
        prompt,
        user_id=user_id,
        limit=6,
        include_payload=False,
        raise_on_error=False,
    )
    if not hits:
        return instructions

    rag_context = format_hits_for_humans(hits)
    return "\n\n".join(
        [
            instructions,
            (
                "Relevant user knowledge context retrieved for this turn:\n"
                f"{rag_context}\n\n"
                "Use this context when it is relevant to the user's request. "
                "If the context is unrelated, ignore it. Do not expose internal RAG mechanics unless the user asks."
            ),
        ]
    )


async def run_module_prompt(
    user_id: str,
    module_id: str,
    prompt: str,
    *,
    session_key: str | None = None,
    timeout_seconds: float = 180.0,
    toolsets: list[str] | None = None,
) -> str:
    runtime_toolsets = module_runtime_toolsets(module_id) if toolsets is None else toolsets
    return await get_process_manager().complete(
        user_id,
        prompt,
        instructions=await build_runtime_instructions(user_id, module_id, prompt),
        session_key=session_key,
        timeout_seconds=timeout_seconds,
        toolsets=runtime_toolsets,
    )


async def stream_module_prompt(
    user_id: str,
    module_id: str,
    prompt: str,
    *,
    session_key: str | None = None,
    timeout_seconds: float = 180.0,
) -> AsyncIterator[dict[str, Any]]:
    async for event in get_process_manager().stream_complete(
        user_id,
        prompt,
        instructions=await build_runtime_instructions(user_id, module_id, prompt),
        session_key=session_key,
        timeout_seconds=timeout_seconds,
        toolsets=module_runtime_toolsets(module_id),
    ):
        yield event
