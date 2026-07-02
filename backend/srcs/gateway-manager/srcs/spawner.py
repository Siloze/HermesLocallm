from __future__ import annotations

import asyncio
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, AsyncIterator

import httpx

from artifacts.skill_catalog import sync_enabled_skills_to_profile
from core.auth import normalize_user_id
from core.config import settings
from core.models import HermesHandle
from core.storage import make_directories_browsable, read_json, utc_now, write_json
from opencode.profile import opencode_env_values, prepare_opencode_profile, sync_opencode_workspace_skill_guides
from runtime.client import HermesApiClient
from runtime.profile_config import load_profile_config
from runtime.runtime_settings import profile_port, write_profile_runtime


class HermesProcessManager:
    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}
        self._children: dict[str, subprocess.Popen[str]] = {}

    def profile_name(self, user_id: str) -> str:
        safe = normalize_user_id(user_id).replace("@", "_at_")
        return f"user-{safe}"

    def profile_dir(self, user_id: str) -> Path:
        return settings.profiles_path / self.profile_name(user_id)

    def status(self, user_id: str) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        profile_dir = self.profile_dir(safe_user_id)
        port = profile_port(profile_dir) or 0
        base_url = self._base_url_for_port(port) if port else ""
        state = self._gateway_state(profile_dir)
        pid = self._state_pid(state)
        alive = self._pid_alive(pid)
        ready = False
        phase = "missing"
        detail = ""

        if profile_dir.exists():
            phase = "stopped"
            detail = "Gateway profile exists but no running process was found."
        if alive:
            phase = "starting"
            detail = "Gateway process is running."
        if base_url:
            probe = self._probe_health(base_url)
            if probe.get("ready"):
                ready = True
                alive = True
                phase = "ready"
                detail = f"Gateway responding on {probe.get('path') or '/health'}."
            elif probe.get("error"):
                detail = str(probe["error"])
        if isinstance(state, dict):
            gateway_state = str(state.get("gateway_state") or "").strip()
            if gateway_state and phase != "ready":
                phase = gateway_state
            if not detail:
                detail = str(state.get("exit_reason") or state.get("error_message") or detail)

        return {
            "engine": "hermes-agent",
            "user_id": safe_user_id,
            "profile": self.profile_name(safe_user_id),
            "profile_dir": str(profile_dir),
            "port": port,
            "url": base_url,
            "base_url": base_url,
            "pid": pid,
            "alive": alive,
            "ready": ready,
            "pending": alive and not ready,
            "phase": phase,
            "detail": detail,
            "state": state,
            "updated_at": utc_now(),
        }

    async def get_or_start(self, user_id: str, preferred_port: int | None = None) -> HermesHandle:
        safe_user_id = normalize_user_id(user_id)
        async with self._user_lock(safe_user_id):
            current = self.status(safe_user_id)
            if current.get("ready"):
                return self._handle_from_status(current)
            port = await self._resolve_port(safe_user_id, preferred_port)
            await self._launch_gateway(safe_user_id, port)
            return self._handle_from_status(self.status(safe_user_id))

    async def start_on_port(self, user_id: str, port: int) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        async with self._user_lock(safe_user_id):
            await self._stop_gateway(safe_user_id, allow_missing=True)
            await self._launch_gateway(safe_user_id, port)
            return self.status(safe_user_id)

    async def restart(self, user_id: str) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        async with self._user_lock(safe_user_id):
            current = self.status(safe_user_id)
            port = int(current.get("port") or 0) or await self._resolve_port(safe_user_id, None)
            await self._stop_gateway(safe_user_id, allow_missing=True)
            await self._launch_gateway(safe_user_id, port)
            return self.status(safe_user_id)

    async def stop(self, user_id: str) -> dict[str, Any]:
        safe_user_id = normalize_user_id(user_id)
        async with self._user_lock(safe_user_id):
            await self._stop_gateway(safe_user_id, allow_missing=True)
            return self.status(safe_user_id)

    async def complete(
        self,
        user_id: str,
        prompt: str,
        *,
        instructions: str = "",
        session_key: str | None = None,
        timeout_seconds: float = 180.0,
        toolsets: list[str] | None = None,
    ) -> str:
        handle = await self.get_or_start(user_id)
        client = HermesApiClient(handle.base_url, settings.api_key)
        return await client.complete(
            prompt=prompt,
            instructions=instructions,
            conversation_id=session_key,
            timeout_seconds=timeout_seconds,
            toolsets=toolsets,
        )

    async def stream_complete(
        self,
        user_id: str,
        prompt: str,
        *,
        instructions: str = "",
        session_key: str | None = None,
        timeout_seconds: float = 180.0,
        toolsets: list[str] | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        handle = await self.get_or_start(user_id)
        client = HermesApiClient(handle.base_url, settings.api_key)
        async for item in client.stream_complete(
            prompt=prompt,
            instructions=instructions,
            conversation_id=session_key,
            timeout_seconds=timeout_seconds,
            toolsets=toolsets,
        ):
            yield item

    async def close(self) -> None:
        for user_id in list(self._children.keys()):
            try:
                await self._stop_gateway(user_id, allow_missing=True)
            except Exception:
                continue

    def _user_lock(self, user_id: str) -> asyncio.Lock:
        lock = self._locks.get(user_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[user_id] = lock
        return lock

    async def _resolve_port(self, user_id: str, preferred_port: int | None) -> int:
        profile_dir = self.profile_dir(user_id)
        existing = profile_port(profile_dir)
        for candidate in (preferred_port, existing):
            if candidate and self._port_available(candidate, reuse_running=True):
                return candidate
        for candidate in range(settings.profile_port_start, settings.profile_port_end + 1):
            if self._port_available(candidate, reuse_running=False):
                return candidate
        raise RuntimeError("No free Hermes gateway port is available in the configured range.")

    async def _launch_gateway(self, user_id: str, port: int) -> None:
        profile_dir = self.profile_dir(user_id)
        await asyncio.to_thread(self._prepare_profile_runtime, user_id, profile_dir, port)
        proc = await asyncio.to_thread(self._spawn_process, user_id, profile_dir)
        self._children[user_id] = proc
        await self._wait_ready(user_id, port, proc)

    def _prepare_profile_runtime(self, user_id: str, profile_dir: Path, port: int) -> None:
        profile_dir.mkdir(parents=True, exist_ok=True)
        (profile_dir / "logs").mkdir(parents=True, exist_ok=True)
        (profile_dir / "home").mkdir(parents=True, exist_ok=True)
        write_profile_runtime(profile_dir, port)
        prepare_opencode_profile(user_id, profile_dir)
        sync_enabled_skills_to_profile(profile_dir)
        sync_opencode_workspace_skill_guides(user_id, profile_dir)
        make_directories_browsable(settings.state_path)

    def _spawn_process(self, user_id: str, profile_dir: Path) -> subprocess.Popen[str]:
        log_path = profile_dir / "logs" / "gateway.log"
        err_path = profile_dir / "logs" / "errors.log"
        env = self._profile_env(user_id, profile_dir)
        config_path = profile_dir / "config.yaml"
        command = self._gateway_command(config_path)
        stdout_handle = open(log_path, "a", encoding="utf-8")
        stderr_handle = open(err_path, "a", encoding="utf-8")
        try:
            proc = subprocess.Popen(
                command,
                cwd=str(profile_dir),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=stdout_handle,
                stderr=stderr_handle,
                text=True,
                start_new_session=True,
            )
        finally:
            stdout_handle.close()
            stderr_handle.close()
        write_json(
            profile_dir / "processes.json",
            [
                {
                    "pid": proc.pid,
                    "kind": "hermes-gateway",
                    "argv": command,
                    "started_at": utc_now(),
                    "user_id": user_id,
                }
            ],
        )
        return proc

    async def _wait_ready(self, user_id: str, port: int, proc: subprocess.Popen[str]) -> None:
        client = HermesApiClient(self._base_url_for_port(port), settings.api_key)
        deadline = time.monotonic() + settings.startup_timeout_seconds
        last_error = "Gateway did not report readiness."
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                tail = self._tail_gateway_logs(self.profile_dir(user_id))
                raise RuntimeError(
                    f"Hermes gateway exited before becoming ready (code {proc.returncode}).\n{tail}"
                )
            health = await client.health(timeout=2.0)
            if health.get("ready"):
                return
            if health.get("error"):
                last_error = str(health["error"])
            await asyncio.sleep(1.0)
        raise RuntimeError(
            f"Hermes gateway startup timed out for {user_id} on port {port}: {last_error}\n"
            f"{self._tail_gateway_logs(self.profile_dir(user_id))}"
        )

    async def _stop_gateway(self, user_id: str, *, allow_missing: bool) -> None:
        profile_dir = self.profile_dir(user_id)
        proc = self._children.pop(user_id, None)
        state = self._gateway_state(profile_dir)
        pid = proc.pid if proc is not None and proc.poll() is None else self._state_pid(state)
        if not pid:
            if allow_missing:
                write_json(profile_dir / "processes.json", [])
                return
            raise RuntimeError(f"No running Hermes gateway process was found for {user_id}.")
        await asyncio.to_thread(self._terminate_pid, pid)
        write_json(profile_dir / "processes.json", [])

    def _terminate_pid(self, pid: int) -> None:
        if not self._pid_alive(pid):
            return
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                return
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if not self._pid_alive(pid):
                return
            time.sleep(0.25)
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                return

    def _profile_env(self, user_id: str, profile_dir: Path) -> dict[str, str]:
        env = dict(os.environ)
        env["HERMES_HOME"] = str(profile_dir)
        env["HOME"] = str(profile_dir / "home")
        env["PYTHONUNBUFFERED"] = "1"
        env["MCP_CONFIG_PATH"] = str(profile_dir / "mcp.json")
        env.update(self._read_env_file(profile_dir / ".env"))
        env.update(opencode_env_values(user_id, profile_dir))
        timezone_name = str(load_profile_config(profile_dir).get("timezone") or settings.default_timezone).strip()
        if timezone_name:
            env["TZ"] = timezone_name
        return env

    @staticmethod
    def _read_env_file(path: Path) -> dict[str, str]:
        values: dict[str, str] = {}
        if not path.exists():
            return values
        for raw_line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
        return values

    @staticmethod
    def _gateway_command(config_path: Path) -> list[str]:
        hermes_bin = "/usr/local/bin/hermes"
        if os.path.exists(hermes_bin):
            return [hermes_bin, "gateway", "run"]
        return [sys.executable, "-m", "gateway.run", "--config", str(config_path)]

    @staticmethod
    def _base_url_for_port(port: int) -> str:
        return f"http://127.0.0.1:{port}"

    @staticmethod
    def _pid_alive(pid: int | None) -> bool:
        if not pid:
            return False
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    @staticmethod
    def _state_pid(state: Any) -> int | None:
        if isinstance(state, dict):
            raw = state.get("pid")
            try:
                return int(raw) if raw else None
            except (TypeError, ValueError):
                return None
        return None

    @staticmethod
    def _gateway_state(profile_dir: Path) -> dict[str, Any]:
        return read_json(profile_dir / "gateway_state.json", {})

    @staticmethod
    def _probe_health(base_url: str) -> dict[str, Any]:
        try:
            with httpx.Client(timeout=2.0) as client:
                for path in ("/health", "/v1/models"):
                    response = client.get(f"{base_url}{path}")
                    if response.status_code < 500:
                        return {
                            "ready": response.status_code < 400,
                            "status_code": response.status_code,
                            "path": path,
                        }
        except Exception as exc:  # noqa: BLE001
            return {"ready": False, "error": str(exc)}
        return {"ready": False, "error": "unreachable"}

    def _port_available(self, port: int, *, reuse_running: bool) -> bool:
        if port < settings.profile_port_start or port > settings.profile_port_end:
            return False
        if reuse_running:
            probe = self._probe_health(self._base_url_for_port(port))
            if probe.get("ready"):
                return True
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((settings.api_bind, port))
            except OSError:
                return False
        return True

    def _handle_from_status(self, payload: dict[str, Any]) -> HermesHandle:
        return HermesHandle(
            user_id=str(payload.get("user_id") or ""),
            profile=str(payload.get("profile") or ""),
            port=int(payload.get("port") or 0),
            base_url=str(payload.get("url") or payload.get("base_url") or ""),
            profile_dir=Path(str(payload.get("profile_dir") or "")),
            pid=int(payload["pid"]) if payload.get("pid") else None,
            ready=bool(payload.get("ready")),
            pending=bool(payload.get("pending")),
            detail=str(payload.get("detail") or ""),
            metadata=dict(payload),
        )

    @staticmethod
    def _tail_gateway_logs(profile_dir: Path, *, lines: int = 80) -> str:
        chunks: list[str] = []
        for name in ("logs/gateway.log", "logs/errors.log", "logs/gateway-exit-diag.log"):
            path = profile_dir / name
            if not path.exists():
                continue
            try:
                content = path.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                continue
            if content:
                chunks.append(f"== {path.name} ==\n" + "\n".join(content[-lines:]))
        return "\n\n".join(chunks).strip()
