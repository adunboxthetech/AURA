from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from app.api.dependencies import enforce_user_rate_limit, ensure_demo_seeded, get_phase1_store
from app.core.auth import AuthenticatedUser
from app.db.models import MessageRole
from app.repositories.protocols import (
    Phase1Store,
    conversation_not_found,
    require_conversation_workspace,
)

router = APIRouter(
    prefix="/workspaces/{workspace_id}/conversations",
    tags=["conversations"],
    dependencies=[Depends(ensure_demo_seeded)],
)


class ConversationPayload(BaseModel):
    title: str | None = None


class ConversationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    workspace_id: UUID
    title: str
    created_at: datetime
    updated_at: datetime


class ConversationListResponse(BaseModel):
    items: list[ConversationResponse]


class MessageResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    conversation_id: UUID
    role: MessageRole
    content: str
    citations_json: list[dict[str, Any]]
    retrieval_trace_json: list[dict[str, Any]]
    abstained: bool
    grounding_mode: Literal[
        "sources", "abstained", "web_fallback", "web", "mixed", "general"
    ] = "sources"
    web_citations_json: list[dict[str, Any]] = Field(default_factory=list)
    original_question: str | None
    rewritten_question: str | None
    created_at: datetime


class MessagePageResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    items: list[MessageResponse]
    next_before: str | None


@dataclass(frozen=True)
class ConversationWorkspace:
    id: UUID
    owner_id: str
    store: Phase1Store


async def _owned_workspace(
    workspace_id: UUID,
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
    store: Annotated[Phase1Store, Depends(get_phase1_store)],
) -> ConversationWorkspace:
    workspace = await store.get_workspace(workspace_id, user.owner_id, allow_demo=True)
    require_conversation_workspace(
        exists=workspace is not None,
        is_demo=workspace is not None and workspace.is_demo,
    )
    return ConversationWorkspace(workspace_id, user.owner_id, store)


OwnedWorkspace = Annotated[ConversationWorkspace, Depends(_owned_workspace)]


@router.get("")
async def list_conversations(workspace: OwnedWorkspace) -> ConversationListResponse:
    rows = await workspace.store.list_conversations(workspace.id, workspace.owner_id)
    return ConversationListResponse(
        items=[ConversationResponse.model_validate(row) for row in rows]
    )


@router.post("", status_code=201)
async def create_conversation(
    workspace: OwnedWorkspace,
    payload: ConversationPayload,
) -> ConversationResponse:
    row = await workspace.store.create_conversation(workspace.id, workspace.owner_id, payload.title)
    return ConversationResponse.model_validate(row)


@router.get("/{conversation_id}")
async def get_conversation(
    workspace: OwnedWorkspace, conversation_id: UUID
) -> ConversationResponse:
    row = await workspace.store.get_conversation(workspace.id, conversation_id, workspace.owner_id)
    if row is None:
        raise conversation_not_found()
    return ConversationResponse.model_validate(row)


@router.delete("/{conversation_id}", status_code=204)
async def delete_conversation(workspace: OwnedWorkspace, conversation_id: UUID) -> Response:
    if not await workspace.store.delete_conversation(
        workspace.id, conversation_id, workspace.owner_id
    ):
        raise conversation_not_found()
    return Response(status_code=204)


@router.get("/{conversation_id}/messages")
async def list_messages(
    workspace: OwnedWorkspace,
    conversation_id: UUID,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    before: Annotated[str | None, Query()] = None,
) -> MessagePageResponse:
    page = await workspace.store.list_messages(
        workspace.id,
        conversation_id,
        workspace.owner_id,
        limit=limit,
        before=before,
    )
    return MessagePageResponse.model_validate(page)


@router.delete("/{conversation_id}/messages/{message_id}", status_code=204)
async def delete_message(
    workspace: OwnedWorkspace,
    conversation_id: UUID,
    message_id: UUID,
) -> Response:
    await workspace.store.delete_user_message(
        workspace.id, conversation_id, message_id, workspace.owner_id
    )
    return Response(status_code=204)
