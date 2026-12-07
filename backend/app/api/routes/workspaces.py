from __future__ import annotations

from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from pydantic import BaseModel, field_validator

from app.api.dependencies import (
    enforce_user_rate_limit,
    enforce_workspace_read_rate_limit,
    ensure_demo_seeded,
    get_ingestion_service,
    get_phase1_store,
)
from app.core.auth import AuthenticatedUser
from app.core.errors import AppError
from app.repositories.protocols import Phase1Store, WorkspaceRecord
from app.services.ingestion import IngestionService

router = APIRouter(prefix="/workspaces", tags=["workspaces"])


class WorkspaceResponse(BaseModel):
    id: str
    name: str
    is_demo: bool
    source_count: int
    storage_used_bytes: int
    created_at: datetime
    updated_at: datetime

    @classmethod
    def from_record(cls, rec: WorkspaceRecord) -> WorkspaceResponse:
        return cls(
            id=str(rec.id),
            name=rec.name,
            is_demo=rec.is_demo,
            source_count=rec.source_count,
            storage_used_bytes=rec.storage_used_bytes,
            created_at=rec.created_at,
            updated_at=rec.updated_at,
        )


class WorkspaceListResponse(BaseModel):
    items: list[WorkspaceResponse]


class WorkspaceNamePayload(BaseModel):
    name: str

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        trimmed = value.strip()
        if not (1 <= len(trimmed) <= 120):
            raise ValueError("Workspace name must be between 1 and 120 characters.")
        return trimmed


@router.get("", response_model=WorkspaceListResponse)
async def list_workspaces(
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
    store: Annotated[Phase1Store, Depends(get_phase1_store)],
) -> WorkspaceListResponse:
    items = await store.list_owned_workspaces(user.owner_id)
    return WorkspaceListResponse(
        items=[WorkspaceResponse.from_record(ws) for ws in items]
    )


@router.post("", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED)
async def create_workspace(
    payload: WorkspaceNamePayload,
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
    store: Annotated[Phase1Store, Depends(get_phase1_store)],
) -> WorkspaceResponse:
    ws = await store.create_workspace(user.owner_id, payload.name)
    return WorkspaceResponse.from_record(ws)


@router.get(
    "/{workspace_id}",
    response_model=WorkspaceResponse,
    dependencies=[Depends(ensure_demo_seeded)],
)
async def get_workspace(
    workspace_id: UUID,
    user: Annotated[AuthenticatedUser | None, Depends(enforce_workspace_read_rate_limit)],
    store: Annotated[Phase1Store, Depends(get_phase1_store)],
) -> WorkspaceResponse:
    owner_id = user.owner_id if user is not None else None
    ws = await store.get_workspace(workspace_id, owner_id, allow_demo=True)
    if ws is None:
        raise AppError(
            status_code=404,
            code="WORKSPACE_NOT_FOUND",
            message="Workspace was not found.",
        )
    return WorkspaceResponse.from_record(ws)


@router.patch(
    "/{workspace_id}",
    response_model=WorkspaceResponse,
    dependencies=[Depends(ensure_demo_seeded)],
)
async def rename_workspace(
    workspace_id: UUID,
    payload: WorkspaceNamePayload,
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
    store: Annotated[Phase1Store, Depends(get_phase1_store)],
) -> WorkspaceResponse:
    existing = await store.get_workspace(workspace_id, user.owner_id, allow_demo=True)
    if existing is None:
        raise AppError(
            status_code=404,
            code="WORKSPACE_NOT_FOUND",
            message="Workspace was not found.",
        )
    if existing.is_demo:
        raise AppError(
            status_code=403,
            code="DEMO_READ_ONLY",
            message="Demo workspace is read-only and cannot be renamed.",
        )
    updated = await store.rename_workspace(workspace_id, user.owner_id, payload.name)
    if updated is None:
        raise AppError(
            status_code=404,
            code="WORKSPACE_NOT_FOUND",
            message="Workspace was not found.",
        )
    return WorkspaceResponse.from_record(updated)


@router.delete(
    "/{workspace_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(ensure_demo_seeded)],
)
async def delete_workspace(
    workspace_id: UUID,
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
    ingestion_service: Annotated[IngestionService, Depends(get_ingestion_service)],
) -> Response:
    await ingestion_service.delete_workspace(
        workspace_id=workspace_id, owner_id=user.owner_id
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
