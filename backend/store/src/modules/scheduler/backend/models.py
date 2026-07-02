from __future__ import annotations

from pydantic import BaseModel


class TaskRequest(BaseModel):
    name: str
    description: str | None = None
    schedule_type: str
    cron_expression: str | None = None
    interval: str | None = None
    at: str | None = None
    timezone: str | None = "UTC"
    message: str
    session_id: str | None = None
    enabled: bool = True


class TaskUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    schedule_type: str | None = None
    cron_expression: str | None = None
    interval: str | None = None
    at: str | None = None
    timezone: str | None = None
    message: str | None = None
    session_id: str | None = None
    enabled: bool | None = None
