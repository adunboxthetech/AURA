from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthenticatedUser, NeonAuthVerifier
from app.core.config import Settings
from app.core.errors import AppError
from app.core.rate_limit import RateLimiter
from app.storage.protocol import ObjectStorage


def get_app_settings(request: Request) -> Settings:
    return request.app.state.settings


def get_rate_limiter(request: Request) -> RateLimiter:
    return request.app.state.rate_limiter


def get_auth_verifier(request: Request) -> NeonAuthVerifier:
    return request.app.state.auth_verifier


def get_object_storage(request: Request) -> ObjectStorage:
    return request.app.state.object_storage


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    session_factory = getattr(request.app.state, "session_factory", None)
    if session_factory is None:
        raise AppError(
            status_code=503,
            code="DATABASE_UNAVAILABLE",
            message="Database session is unavailable in OFFLINE_DEMO_MODE.",
            retryable=False,
        )
    async with session_factory() as session:
        yield session


def _extract_client_ip(request: Request) -> str:
    forwarded = request.headers.get("X-Forwarded-For")
    if forwarded:
        first = forwarded.split(",", 1)[0].strip()
        if first:
            return first
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


async def enforce_ip_rate_limit(
    request: Request,
    settings: Annotated[Settings, Depends(get_app_settings)],
    limiter: Annotated[RateLimiter, Depends(get_rate_limiter)],
) -> None:
    client_ip = _extract_client_ip(request)
    result = await limiter.check(
        f"ip:{client_ip}",
        limit=settings.rate_limit_ip_per_minute,
        window_seconds=60,
    )
    if not result.allowed:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            message="Too many requests from this IP. Please retry later.",
            retryable=True,
            headers={"Retry-After": str(result.retry_after_seconds)},
        )


async def get_current_user(
    verifier: Annotated[NeonAuthVerifier, Depends(get_auth_verifier)],
    authorization: Annotated[str | None, Header()] = None,
) -> AuthenticatedUser:
    if not authorization:
        raise AppError(
            status_code=401,
            code="AUTH_REQUIRED",
            message="Missing Authorization bearer token.",
        )
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise AppError(
            status_code=401,
            code="INVALID_AUTH_HEADER",
            message="Authorization header must use Bearer scheme.",
        )
    return await verifier.verify_token(token.strip())


async def enforce_user_rate_limit(
    user: Annotated[AuthenticatedUser, Depends(get_current_user)],
    settings: Annotated[Settings, Depends(get_app_settings)],
    limiter: Annotated[RateLimiter, Depends(get_rate_limiter)],
) -> AuthenticatedUser:
    result = await limiter.check(
        f"user:{user.owner_id}",
        limit=settings.rate_limit_user_per_minute,
        window_seconds=60,
    )
    if not result.allowed:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            message="Too many requests for this account. Please retry later.",
            retryable=True,
            headers={"Retry-After": str(result.retry_after_seconds)},
        )
    return user
