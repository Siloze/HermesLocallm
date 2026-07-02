from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class AIRequest(BaseModel):
    document_id: str
    operation: str
    prompt: str | None = None
    save_mode: str = "new_version"
    replace_version_id: str | None = None
    base_version_id: str | None = None
    persist_result: bool = True
    selection_context: dict[str, Any] | None = None


class AIRunCreateRequest(AIRequest):
    kind: str = "operation"


class ProposalCommitRequest(BaseModel):
    proposal_id: str
    base_version_id: str | None = None


class AnnotationRequest(BaseModel):
    text: str | None = None
    content: str | None = None
    target_type: str | None = None
    target_id: str | None = None
    page: int | None = None
    anchor: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)
