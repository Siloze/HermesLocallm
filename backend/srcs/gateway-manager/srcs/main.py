from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import shutil
from contextlib import asynccontextmanager
from logging.handlers import RotatingFileHandler
from typing import Any, Awaitable, Callable, TypeVar

from fastapi import Depends, FastAPI, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from core.auth import normalize_user_id
from core.config import settings
from core.storage import make_directories_browsable
from spawner import HermesProcessManager


def configure_logging() -> None:
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    settings.logs_path.mkdir(parents=True, exist_ok=True)
    formatter = logging.Formatter("%(asctime)s  %(levelname)-8s  %(name)s  %(message)s")
    handlers: list[logging.Handler] = [
        logging.StreamHandler(),
        RotatingFileHandler(
            settings.logs_path / "gateway-manager.log",
            maxBytes=5 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
        ),
    ]
    for handler in handlers:
        handler.setFormatter(formatter)
    logging.basicConfig(level=level, handlers=handlers, force=True)


configure_logging()
logger = logging.getLogger(__name__)
_manager = HermesProcessManager()
T = TypeVar("T")


class GatewayCommandWorker:
    """Small internal worker pool for process-control operations.

    API handlers enqueue commands and wait for the result. This keeps process
    management behind a single service boundary and gives us one place to add
    metrics, retries or persistence later without touching the backend.
    """

    def __init__(self, workers: int) -> None:
        self._workers = max(1, workers)
        self._queue: asyncio.Queue[
            tuple[str, Callable[[], Awaitable[Any]], asyncio.Future[Any]]
        ] = asyncio.Queue()
        self._tasks: list[asyncio.Task[None]] = []

    async def start(self) -> None:
        if self._tasks:
            return
        for index in range(self._workers):
            self._tasks.append(asyncio.create_task(self._run(index), name=f"gateway-worker-{index}"))

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def submit(self, label: str, fn: Callable[[], Awaitable[T]]) -> T:
        loop = asyncio.get_running_loop()
        future: asyncio.Future[T] = loop.create_future()
        await self._queue.put((label, fn, future))
        return await future

    async def _run(self, index: int) -> None:
        while True:
            label, fn, future = await self._queue.get()
            try:
                logger.debug("Gateway worker %s handling %s", index, label)
                result = await fn()
            except Exception as exc:
                if not future.done():
                    future.set_exception(exc)
            else:
                if not future.done():
                    future.set_result(result)
            finally:
                self._queue.task_done()


_worker = GatewayCommandWorker(settings.gateway_manager_workers)


class StartRequest(BaseModel):
    port: int | None = Field(default=None, ge=1, le=65535)


class CompleteRequest(BaseModel):
    prompt: str
    instructions: str = ""
    session_key: str | None = None
    timeout_seconds: float = Field(default=180.0, ge=1.0, le=3600.0)
    toolsets: list[str] | None = None


def browser_runtime_health() -> dict[str, Any]:
    agent_browser = shutil.which("agent-browser")
    node = shutil.which("node")
    chromium = (
        os.environ.get("AGENT_BROWSER_EXECUTABLE_PATH")
        or shutil.which("chromium")
        or shutil.which("chromium-browser")
        or shutil.which("google-chrome")
        or shutil.which("chrome")
    )
    browser_tool_ready = False
    browser_tool_error = None
    try:
        from tools.browser_tool import check_browser_requirements

        browser_tool_ready = bool(check_browser_requirements())
    except Exception as exc:  # noqa: BLE001
        browser_tool_error = str(exc)
    return {
        "ready": bool(agent_browser and chromium and browser_tool_ready),
        "runtime": "hermes-agent-browser",
        "managed_by": "hermes-gateway-manager",
        "skill_installed": bool(agent_browser),
        "skill_path": agent_browser,
        "agent_browser": agent_browser,
        "node": node,
        "npx": shutil.which("npx"),
        "playwright_cli": None,
        "browser_executable": chromium,
        "browser_tool_ready": browser_tool_ready,
        "browser_tool_error": browser_tool_error,
        "missing_shared_libs": [],
    }


def _bearer_token(request: Request) -> str:
    auth = request.headers.get("authorization") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request.headers.get("x-hermes-gateway-manager-token", "").strip()


async def require_internal_auth(request: Request) -> None:
    expected = settings.gateway_manager_token.strip()
    if not expected:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Gateway manager token is not configured.",
        )
    provided = _bearer_token(request)
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid gateway manager token.",
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    del app
    logger.info("----- Starting Hermes gateway manager -----")
    settings.state_path.mkdir(parents=True, exist_ok=True)
    settings.hermes_home.mkdir(parents=True, exist_ok=True)
    settings.profiles_path.mkdir(parents=True, exist_ok=True)
    make_directories_browsable(settings.state_path)
    await _worker.start()
    yield
    await _worker.stop()
    await _manager.close()
    logger.info("----- Hermes gateway manager stopped -----")


def create_app() -> FastAPI:
    app = FastAPI(
        title="Hermes Gateway Manager",
        description="Internal process-control API for per-user Hermes gateways.",
        version="0.1.0",
        lifespan=lifespan,
    )

    protected = [Depends(require_internal_auth)]

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok", "service": "hermes-gateway-manager"}

    @app.get("/v1/users/{user_id}/gateway/status", dependencies=protected)
    async def gateway_status(user_id: str) -> dict[str, Any]:
        return _manager.status(normalize_user_id(user_id))

    @app.get("/v1/runtime/browser/status", dependencies=protected)
    async def runtime_browser_status() -> dict[str, Any]:
        return browser_runtime_health()

    @app.post("/v1/users/{user_id}/gateway/start", dependencies=protected)
    async def gateway_start(user_id: str, body: StartRequest | None = None) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        handle = await _worker.submit(
            f"gateway.start:{safe_user_id}",
            lambda: _manager.get_or_start(
                safe_user_id,
                preferred_port=(body.port if body else None),
            ),
        )
        return _manager.status(handle.user_id)

    @app.post("/v1/users/{user_id}/gateway/start-on-port", dependencies=protected)
    async def gateway_start_on_port(user_id: str, body: StartRequest) -> dict[str, Any]:
        if body.port is None:
            raise HTTPException(status_code=400, detail="port is required")
        safe_user_id = normalize_user_id(user_id)
        return await _worker.submit(
            f"gateway.start_on_port:{safe_user_id}",
            lambda: _manager.start_on_port(safe_user_id, body.port or 0),
        )

    @app.post("/v1/users/{user_id}/gateway/restart", dependencies=protected)
    async def gateway_restart(user_id: str) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        return await _worker.submit(
            f"gateway.restart:{safe_user_id}",
            lambda: _manager.restart(safe_user_id),
        )

    @app.post("/v1/users/{user_id}/gateway/stop", dependencies=protected)
    async def gateway_stop(user_id: str) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        return await _worker.submit(
            f"gateway.stop:{safe_user_id}",
            lambda: _manager.stop(safe_user_id),
        )

    @app.post("/v1/users/{user_id}/complete", dependencies=protected)
    async def complete(user_id: str, body: CompleteRequest) -> dict[str, str]:
        safe_user_id = normalize_user_id(user_id)
        text = await _worker.submit(
            f"complete:{safe_user_id}",
            lambda: _manager.complete(
                safe_user_id,
                body.prompt,
                instructions=body.instructions,
                session_key=body.session_key,
                timeout_seconds=body.timeout_seconds,
                toolsets=body.toolsets,
            ),
        )
        return {"text": text}

    @app.post("/v1/users/{user_id}/stream", dependencies=protected)
    async def stream_complete(user_id: str, body: CompleteRequest) -> StreamingResponse:
        safe_user_id = normalize_user_id(user_id)

        async def events():
            try:
                async for item in _manager.stream_complete(
                    safe_user_id,
                    body.prompt,
                    instructions=body.instructions,
                    session_key=body.session_key,
                    timeout_seconds=body.timeout_seconds,
                    toolsets=body.toolsets,
                ):
                    event_name = str(item.get("type") or "message")
                    payload = json.dumps(item, ensure_ascii=False)
                    yield f"event: {event_name}\ndata: {payload}\n\n"
            except Exception as exc:
                payload = json.dumps(
                    {"type": "error", "detail": str(exc)},
                    ensure_ascii=False,
                )
                yield f"event: error\ndata: {payload}\n\n"

        return StreamingResponse(
            events(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    return app


app = create_app()


def main() -> None:
    import uvicorn

    uvicorn.run(
        "main:app",
        host=settings.api_host,
        port=settings.api_port,
        log_level=settings.log_level.lower(),
    )


if __name__ == "__main__":
    main()
