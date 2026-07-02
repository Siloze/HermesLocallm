"""Thin wrapper around the Hermes agent for workflow steps.

Centralises: concurrency limiting, timeouts, error capture and JSON parsing so
each phase stays focused on its own logic.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass
from typing import Any

from modules.agent import run_module_prompt

logger = logging.getLogger(__name__)

_MODULE_ID = "research"


@dataclass
class AgentResult:
    ok: bool
    text: str
    error: str | None = None


class AgentRunner:
    """Runs research sub-prompts with a shared concurrency budget."""

    def __init__(self, user_id: str, *, max_concurrency: int = 4) -> None:
        self.user_id = user_id
        self._sem = asyncio.Semaphore(max_concurrency)

    async def run(
        self,
        prompt: str,
        *,
        timeout_s: float,
        with_tools: bool = True,
        session_key: str | None = None,
    ) -> AgentResult:
        """Run one agent turn.

        ``with_tools=False`` runs a pure-LLM turn (query/synthesis generation)
        with no web toolset, which is faster and cheaper. ``with_tools=True``
        exposes the default research toolsets (web search/fetch).
        """
        toolsets = None if with_tools else []
        key = session_key or f"research-step-{uuid.uuid4().hex[:8]}"
        async with self._sem:
            try:
                text = await asyncio.wait_for(
                    run_module_prompt(
                        self.user_id,
                        _MODULE_ID,
                        prompt,
                        session_key=key,
                        timeout_seconds=timeout_s,
                        toolsets=toolsets,
                    ),
                    timeout=timeout_s + 15,
                )
                return AgentResult(ok=True, text=str(text or ""))
            except asyncio.TimeoutError:
                logger.warning("Research agent step timed out (%.0fs)", timeout_s)
                return AgentResult(ok=False, text="", error="timeout")
            except Exception as exc:  # noqa: BLE001 - surface as soft failure
                logger.warning("Research agent step failed: %s", exc, exc_info=True)
                return AgentResult(ok=False, text="", error=str(exc))

    async def run_many(
        self,
        prompts: list[str],
        *,
        timeout_s: float,
        with_tools: bool = True,
    ) -> list[AgentResult]:
        """Run several agent turns in parallel (bounded by the semaphore)."""
        tasks = [
            self.run(p, timeout_s=timeout_s, with_tools=with_tools)
            for p in prompts
        ]
        return await asyncio.gather(*tasks)
