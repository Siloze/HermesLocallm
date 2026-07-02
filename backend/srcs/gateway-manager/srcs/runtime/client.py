from __future__ import annotations

import json
from typing import Any, AsyncIterator

import httpx


class HermesApiClient:
    def __init__(self, base_url: str, api_key: str = "") -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {"content-type": "application/json"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        return headers

    async def health(self, timeout: float = 3.0) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=timeout) as client:
            for path in ("/health", "/v1/models"):
                try:
                    response = await client.get(f"{self.base_url}{path}", headers=self._headers())
                    if response.status_code < 500:
                        return {"ready": response.status_code < 400, "status_code": response.status_code, "path": path}
                except Exception as exc:
                    last_error = str(exc)
            return {"ready": False, "error": locals().get("last_error", "unreachable")}

    async def complete(
        self,
        *,
        prompt: str,
        instructions: str = "",
        conversation_id: str | None = None,
        timeout_seconds: float = 180.0,
        toolsets: list[str] | None = None,
    ) -> str:
        payload: dict[str, Any] = {"input": prompt, "store": True}
        if instructions:
            payload["instructions"] = instructions
        if conversation_id:
            payload["conversation"] = conversation_id
        if toolsets is not None:
            payload["toolsets"] = toolsets
        async with httpx.AsyncClient(timeout=timeout_seconds) as client:
            response = await client.post(f"{self.base_url}/v1/responses", json=payload, headers=self._headers())
            response.raise_for_status()
            data = response.json()
        return extract_response_text(data)

    async def stream_complete(
        self,
        *,
        prompt: str,
        instructions: str = "",
        conversation_id: str | None = None,
        timeout_seconds: float = 180.0,
        toolsets: list[str] | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        payload: dict[str, Any] = {"input": prompt, "store": True, "stream": True}
        if instructions:
            payload["instructions"] = instructions
        if conversation_id:
            payload["conversation"] = conversation_id
        if toolsets is not None:
            payload["toolsets"] = toolsets
        headers = {**self._headers(), "accept": "text/event-stream"}
        timeout = httpx.Timeout(timeout_seconds + 15.0, read=None)
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream("POST", f"{self.base_url}/v1/responses", json=payload, headers=headers) as response:
                response.raise_for_status()
                async for event_name, data in _iter_sse_events(response):
                    normalized = _normalize_response_stream_event(event_name, data)
                    if normalized is not None:
                        yield normalized


def extract_response_text(data: Any) -> str:
    if isinstance(data, str):
        return data
    if not isinstance(data, dict):
        return str(data)
    direct = data.get("output_text") or data.get("text") or data.get("content")
    if isinstance(direct, str):
        return direct
    output = data.get("output")
    if isinstance(output, list):
        parts: list[str] = []
        for item in output:
            if not isinstance(item, dict):
                continue
            content = item.get("content")
            if isinstance(content, list):
                for chunk in content:
                    if isinstance(chunk, dict):
                        text = chunk.get("text") or chunk.get("value")
                        if isinstance(text, str):
                            parts.append(text)
                    elif isinstance(chunk, str):
                        parts.append(chunk)
            elif isinstance(content, str):
                parts.append(content)
        if parts:
            return "\n".join(parts).strip()
    return ""


async def _iter_sse_events(response: httpx.Response) -> AsyncIterator[tuple[str, Any]]:
    event_name = "message"
    data_lines: list[str] = []
    async for line in response.aiter_lines():
        if line == "":
            if data_lines:
                yield event_name, _parse_sse_data("\n".join(data_lines))
            event_name = "message"
            data_lines = []
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            event_name = line[len("event:"):].strip() or "message"
            continue
        if line.startswith("data:"):
            data_lines.append(line[len("data:"):].lstrip())
    if data_lines:
        yield event_name, _parse_sse_data("\n".join(data_lines))


def _parse_sse_data(raw_data: str) -> Any:
    if raw_data.strip() == "[DONE]":
        return {"type": "done"}
    try:
        return json.loads(raw_data)
    except json.JSONDecodeError:
        return raw_data


def _normalize_response_stream_event(event_name: str, data: Any) -> dict[str, Any] | None:
    if data == {"type": "done"}:
        return {"type": "done"}
    if not isinstance(data, dict):
        return None
    data_type = str(data.get("type") or event_name)
    if data_type == "response.output_text.delta":
        delta = data.get("delta")
        if isinstance(delta, str) and delta:
            return {"type": "delta", "delta": delta, "raw": data}
    if data_type in {"response.completed", "done"}:
        return {"type": "done", "raw": data}
    return {"type": "raw", "raw": data}
