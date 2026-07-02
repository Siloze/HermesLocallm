from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    log_level: str = Field("INFO", alias="LOG_LEVEL")
    state_path: Path = Field(Path("/var/lib/hermes"), alias="HERMES_STATE_PATH")
    hermes_home: Path = Field(Path("/var/lib/hermes/home"), alias="HERMES_HOME")
    api_bind: str = Field("127.0.0.1", alias="HERMES_API_BIND")
    profile_port_start: int = Field(18642, alias="HERMES_PROFILE_PORT_START")
    profile_port_end: int = Field(29999, alias="HERMES_PROFILE_PORT_END")
    api_key: str = Field("local-sandbox-hermes-token", alias="HERMES_API_KEY")
    startup_timeout_seconds: int = Field(90, alias="HERMES_STARTUP_TIMEOUT_SECONDS")
    default_timezone: str = Field("Europe/Paris", alias="HERMES_DEFAULT_TIMEZONE")

    gateway_manager_host: str = Field("0.0.0.0", alias="GATEWAY_MANAGER_HOST")
    gateway_manager_port: int = Field(7210, alias="GATEWAY_MANAGER_PORT")
    gateway_manager_token: str = Field(
        "local-sandbox-hermes-manager-token",
        alias="HERMES_GATEWAY_MANAGER_TOKEN",
    )
    gateway_manager_workers: int = Field(4, alias="HERMES_GATEWAY_MANAGER_WORKERS")

    llm_provider: str = Field("openai", alias="HERMES_LLM_PROVIDER")
    llm_model_id: str = Field("local-smoke", alias="HERMES_LLM_MODEL_ID")
    llm_base_url: str = Field("", alias="HERMES_LLM_BASE_URL")
    llm_api_key: str = Field("", alias="HERMES_LLM_API_KEY")

    artifact_lock_path: Path = Field(
        Path("/var/lib/hermes/gateway-manager-cache/locks/hermes-artifacts.lock.json"),
        alias="HERMES_ARTIFACT_LOCK_PATH",
    )
    artifact_lock_url: str = Field("", alias="HERMES_ARTIFACT_LOCK_URL")
    artifact_cache_path: Path = Field(Path("/var/lib/hermes/gateway-manager-cache"), alias="HERMES_ARTIFACT_CACHE_PATH")
    artifact_internal_base_url: str = Field("", alias="HERMES_ARTIFACT_INTERNAL_BASE_URL")
    artifact_public_base_url: str = Field("", alias="HERMES_ARTIFACT_PUBLIC_BASE_URL")
    artifact_store_bucket: str = Field("hermes-artifacts", alias="HERMES_ARTIFACT_STORE_BUCKET")
    contract_path: Path = Field(
        Path("/var/lib/hermes/gateway-manager-cache/contracts/contract.json"),
        alias="HERMES_CONTRACT_PATH",
    )
    contract_url: str = Field("", alias="HERMES_CONTRACT_URL")

    @property
    def modules_path(self) -> Path:
        return self.state_path / "modules"

    @property
    def logs_path(self) -> Path:
        return self.state_path / "logs"

    @property
    def profiles_path(self) -> Path:
        return self.hermes_home / "profiles"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
