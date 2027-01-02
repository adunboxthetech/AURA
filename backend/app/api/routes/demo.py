from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from app.api.dependencies import enforce_ip_rate_limit, get_app_settings
from app.core.config import Settings

router = APIRouter(prefix="/demo", tags=["demo"])


class DemoWorkspaceRef(BaseModel):
    id: str
    name: str


class DemoSessionResponse(BaseModel):
    demo: Literal[True] = True
    workspace: DemoWorkspaceRef
    read_only: Literal[True] = True
    web_search_available: bool
    persistent_chat: Literal[False] = False


@router.get(
    "/session",
    response_model=DemoSessionResponse,
    dependencies=[Depends(enforce_ip_rate_limit)],
)
async def get_demo_session(
    request: Request,
    settings: Annotated[Settings, Depends(get_app_settings)],
) -> DemoSessionResponse:
    """Read-only demo metadata (safe in both live and OFFLINE_DEMO_MODE)."""
    return DemoSessionResponse(
        demo=True,
        web_search_available=request.app.state.web_search_provider is not None,
        workspace=DemoWorkspaceRef(
            id=settings.demo_workspace_id,
            name=settings.demo_workspace_name,
        ),
        read_only=True,
        persistent_chat=False,
    )
