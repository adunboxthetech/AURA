from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from app.api.dependencies import (
    enforce_workspace_read_rate_limit,
    ensure_demo_seeded,
    get_app_settings,
)
from app.core.auth import AuthenticatedUser
from app.core.config import Settings
from app.core.errors import AppError, get_request_id
from app.providers.protocol import ProviderPreference
from app.services.qa_service import QAService, SearchMode

router = APIRouter(prefix="/workspaces", tags=["questions"])


class QuestionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    question: str
    conversation_id: UUID | None = None
    selected_source_ids: list[UUID] = Field(default_factory=list)
    search_mode: SearchMode | None = None
    allow_web_search: StrictBool = True
    preferred_provider: ProviderPreference = "default"


@router.post(
    "/{workspace_id}/questions",
    response_class=StreamingResponse,
    responses={200: {"content": {"text/event-stream": {}}}},
    dependencies=[Depends(ensure_demo_seeded)],
)
async def ask_question(
    workspace_id: UUID,
    payload: QuestionPayload,
    request: Request,
    user: Annotated[AuthenticatedUser | None, Depends(enforce_workspace_read_rate_limit)],
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> StreamingResponse:
    if user is None and workspace_id != UUID(settings.demo_workspace_id):
        raise AppError(
            status_code=401,
            code="AUTH_REQUIRED",
            message="Authentication bearer token is required.",
        )
    service: QAService = request.app.state.qa_service
    prepared = await service.prepare_question(
        workspace_id=workspace_id,
        owner_id=user.owner_id if user else None,
        question=payload.question,
        conversation_id=payload.conversation_id,
        selected_source_ids=payload.selected_source_ids,
        search_mode=payload.search_mode or ("auto" if payload.allow_web_search else "local"),
        preferred_provider=payload.preferred_provider,
    )
    return StreamingResponse(
        service.stream_answer(
            prepared,
            request_id=get_request_id(request),
            is_disconnected=request.is_disconnected,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
