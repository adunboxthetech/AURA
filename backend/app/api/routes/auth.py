from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from app.api.dependencies import enforce_user_rate_limit
from app.core.auth import AuthenticatedUser

router = APIRouter(prefix="/auth", tags=["auth"])


class AuthUserPayload(BaseModel):
    id: str
    email: str | None


class AuthSessionResponse(BaseModel):
    user: AuthUserPayload
    web_search_available: bool


@router.get("/session", response_model=AuthSessionResponse)
async def get_auth_session(
    request: Request,
    user: Annotated[AuthenticatedUser, Depends(enforce_user_rate_limit)],
) -> AuthSessionResponse:
    """Validates Neon Auth bearer token and returns owner_id + email."""
    return AuthSessionResponse(
        user=AuthUserPayload(id=user.owner_id, email=user.email),
        web_search_available=request.app.state.web_search_provider is not None,
    )
