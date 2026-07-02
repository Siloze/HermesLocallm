from __future__ import annotations

from pydantic import BaseModel, Field


class FeedRequest(BaseModel):
    name: str
    url: str
    category: str | None = None
    description: str | None = None
    triage_prompt: str | None = None
    alert_prompt: str | None = None
    schedule_type: str = "interval"
    interval: str | None = "30m"
    cron_expression: str | None = None
    timezone: str | None = "UTC"
    include_summary: bool = True
    max_items: int = Field(default=8, ge=1, le=50)
    enabled: bool = True


class FeedUpdate(BaseModel):
    name: str | None = None
    url: str | None = None
    category: str | None = None
    description: str | None = None
    triage_prompt: str | None = None
    alert_prompt: str | None = None
    schedule_type: str | None = None
    interval: str | None = None
    cron_expression: str | None = None
    timezone: str | None = None
    include_summary: bool | None = None
    max_items: int | None = Field(default=None, ge=1, le=50)
    enabled: bool | None = None


class BriefingRequest(BaseModel):
    mode: str = "digest"
    feed_id: str | None = None
    category: str | None = None
    query: str | None = None


class ArticleActionRequest(BaseModel):
    action: str


class ArticleChatRequest(BaseModel):
    prompt: str


class AlertStateRequest(BaseModel):
    state: str = Field(pattern="^(seen|opened|archived)$")
