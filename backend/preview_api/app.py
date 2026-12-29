"""Isolated FastAPI entrypoint for the $0 Better Auth preview deployment.

Mounted at `/preview-api/*` (separate from Better Auth's `/api/auth/*`) on the
isolated Vercel Hobby project `aura-auth-picker-preview` and backed exclusively
by the isolated Singapore Postgres test database (`aura-auth-picker-test`).

Reuses AURA's real:
- `NeonAuthVerifier` & `HttpJWKSKeyProvider` (EdDSA JWKS, strict iss/aud/exp,
  rejects reserved `__demo__` subject)
- `PostgresPhase1Store` (owner-scoped workspaces, cross-owner 404 isolation)
- `normalize_asyncpg_url`, error envelope, `RequestIDMiddleware`, and rate limiter

Disabled preview capabilities (object storage, PDF upload/OCR, embeddings, LLM
Q&A, conversations, curriculum audit creation) fail honestly with HTTP 501
`PREVIEW_FEATURE_UNAVAILABLE` rather than returning fake successes.
"""

from __future__ import annotations

import logging
import os
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from ipaddress import ip_address
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit
from uuid import UUID

# Support Vercel serverless bundle layout where `app/` lives beside or inside `_aura_backend/`.
_HERE = Path(__file__).resolve().parent
for _candidate in (_HERE / "_aura_backend", _HERE.parent):
    if (_candidate / "app").is_dir() and str(_candidate) not in sys.path:
        sys.path.insert(0, str(_candidate))

from fastapi import APIRouter, Depends, FastAPI, Header, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, field_validator
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import APP_VERSION
from app.core.auth import AuthenticatedUser, HttpJWKSKeyProvider, NeonAuthVerifier
from app.core.config import DEMO_WORKSPACE_ID, Settings
from app.core.errors import (
    AppError,
    build_error_response,
    get_request_id,
    register_exception_handlers,
)
from app.core.middleware import RequestIDMiddleware
from app.core.rate_limit import InMemorySlidingWindowRateLimiter, RateLimiter
from app.db.session import normalize_asyncpg_url
from app.repositories.postgres import PostgresPhase1Store
from app.repositories.protocols import Phase1Store, WorkspaceRecord

logger = logging.getLogger("aura.preview_api")

PREVIEW_PREFIX = "/preview-api"
REWRITE_PATH_PARAM = "__aura_preview_path"
PREVIEW_DEMO_WORKSPACE_NAME = "CS701 · Auth & Spaces Preview (Read-only Demo)"
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "[::1]"})
_PLACEHOLDER_MARKERS = (
    "replace-me",
    "your-",
    "example.com",
    "placeholder",
    "changeme",
    "change-me",
)


def _is_missing_or_placeholder(raw: str | None) -> bool:
    if not raw:
        return True
    cleaned = raw.strip()
    if not cleaned:
        return True
    lower = cleaned.lower()
    return any(marker in lower for marker in _PLACEHOLDER_MARKERS)


def _parse_strict_origin(raw: str, *, allow_http_local: bool = True) -> str | None:
    cleaned = raw.strip()
    if not cleaned or "*" in cleaned or "\\" in cleaned:
        return None
    parts = urlsplit(cleaned)
    if parts.scheme not in {"https", "http"} or not parts.netloc:
        return None
    if parts.username or parts.password or parts.query or parts.fragment:
        return None
    if parts.path not in {"", "/"}:
        return None
    host = (parts.hostname or "").lower()
    is_local = host in _LOCAL_HOSTS
    if parts.scheme == "http" and not (allow_http_local and is_local):
        return None
    return f"{parts.scheme}://{parts.netloc}"


def _parse_postgres_url(raw: str | None) -> str | None:
    if _is_missing_or_placeholder(raw):
        return None
    assert raw is not None
    cleaned = raw.strip()
    parts = urlsplit(cleaned)
    if parts.scheme not in {"postgres", "postgresql", "postgresql+asyncpg"}:
        return None
    if not parts.hostname:
        return None
    return cleaned


@dataclass(frozen=True)
class PreviewConfig:
    database_url: str
    auth_origin: str
    jwt_issuer: str
    jwt_audience: str
    jwks_url: str
    allowed_origins: tuple[str, ...]
    demo_workspace_id: str = DEMO_WORKSPACE_ID
    demo_workspace_name: str = PREVIEW_DEMO_WORKSPACE_NAME
    rate_limit_user_per_minute: int = 30
    rate_limit_ip_per_minute: int = 20


def load_preview_config(env: Mapping[str, str] | None = None) -> PreviewConfig | None:
    """Loads strictly scoped preview env config without reading `.env` files.

    Never reads `DATABASE_URL` so a local developer `.env` cannot point the
    preview app at a non-preview database.
    """
    source = os.environ if env is None else env

    db_url = _parse_postgres_url(
        source.get("PREVIEW_DATABASE_URL") or source.get("AUTH_DATABASE_URL")
    )
    if not db_url:
        return None

    raw_origin = source.get("PREVIEW_AUTH_ORIGIN") or source.get("BETTER_AUTH_URL")
    if _is_missing_or_placeholder(raw_origin):
        return None
    assert raw_origin is not None
    auth_origin = _parse_strict_origin(raw_origin)
    if not auth_origin:
        return None

    raw_issuer = source.get("PREVIEW_AUTH_ISSUER") or source.get("AUTH_JWT_ISSUER")
    if raw_issuer and raw_issuer.strip():
        if _is_missing_or_placeholder(raw_issuer):
            return None
        issuer = _parse_strict_origin(raw_issuer)
        if not issuer:
            return None
    else:
        issuer = auth_origin

    raw_audience = source.get("PREVIEW_AUTH_AUDIENCE") or source.get("AUTH_JWT_AUDIENCE")
    if raw_audience and raw_audience.strip():
        if _is_missing_or_placeholder(raw_audience) or "*" in raw_audience:
            return None
        audience = raw_audience.strip()
    else:
        audience = auth_origin

    raw_jwks = source.get("PREVIEW_AUTH_JWKS_URL")
    if raw_jwks and raw_jwks.strip():
        if _is_missing_or_placeholder(raw_jwks):
            return None
        parts = urlsplit(raw_jwks.strip())
        host = (parts.hostname or "").lower()
        if parts.scheme not in {"https", "http"} or not parts.netloc:
            return None
        if parts.scheme == "http" and host not in _LOCAL_HOSTS:
            return None
        jwks_url = raw_jwks.strip()
    else:
        jwks_url = f"{auth_origin}/api/auth/jwks"

    origins: list[str] = [auth_origin]
    extra = source.get("AUTH_TRUSTED_ORIGINS", "")
    for item in extra.split(","):
        cleaned = item.strip()
        if not cleaned:
            continue
        parsed = _parse_strict_origin(cleaned)
        if not parsed:
            return None
        if parsed not in origins:
            origins.append(parsed)

    return PreviewConfig(
        database_url=db_url,
        auth_origin=auth_origin,
        jwt_issuer=issuer,
        jwt_audience=audience,
        jwks_url=jwks_url,
        allowed_origins=tuple(origins),
    )


def _create_serverless_engine_and_store(
    database_url: str,
) -> tuple[AsyncEngine, PostgresPhase1Store]:
    clean_url, connect_args = normalize_asyncpg_url(database_url)
    # PgBouncer transaction pooling + serverless event-loop safety.
    connect_args["statement_cache_size"] = 0
    engine = create_async_engine(
        clean_url,
        connect_args=connect_args,
        poolclass=NullPool,
        hide_parameters=True,
    )
    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        expire_on_commit=False,
        autoflush=False,
    )
    return engine, PostgresPhase1Store(session_factory)


class PreviewPathRewriteMiddleware:
    """Rewrites Vercel's `?__aura_preview_path=` parameter back to `/preview-api/*`."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        raw_query = scope.get("query_string", b"").decode("latin-1")
        pairs = parse_qsl(raw_query, keep_blank_values=True)
        has_param = any(k == REWRITE_PATH_PARAM for k, _ in pairs)
        if has_param:
            sub_path = next((v for k, v in pairs if k == REWRITE_PATH_PARAM), "")
            if ".." in sub_path or "\\" in sub_path:
                request = Request(scope, receive=receive)
                resp = build_error_response(
                    request=request,
                    status_code=400,
                    code="INVALID_REQUEST",
                    message="Invalid preview API path.",
                    retryable=False,
                )
                await resp(scope, receive, send)
                return
            remaining = [(k, v) for k, v in pairs if k != REWRITE_PATH_PARAM]
            clean_sub = sub_path.lstrip("/")
            new_path = f"{PREVIEW_PREFIX}/{clean_sub}" if clean_sub else PREVIEW_PREFIX
            updated_scope = dict(scope)
            updated_scope["path"] = new_path
            updated_scope["raw_path"] = new_path.encode("utf-8")
            updated_scope["query_string"] = urlencode(remaining).encode("latin-1")
            await self.app(updated_scope, receive, send)
            return

        await self.app(scope, receive, send)


class PreviewUnhandledExceptionMiddleware:
    """Returns the contract JSON error envelope without leaking internals."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        response_started = False

        async def send_wrapper(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception:
            if response_started:
                raise
            request = Request(scope, receive=receive)
            logger.exception("Unhandled preview API error request_id=%s", get_request_id(request))
            resp = build_error_response(
                request=request,
                status_code=500,
                code="INTERNAL_SERVER_ERROR",
                message="An unexpected error occurred.",
                retryable=True,
            )
            await resp(scope, receive, send)


class NoStoreHeaderMiddleware:
    """Prevents caching of preview API responses carrying user/session data."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                existing = {k.lower() for k, _ in headers}
                if b"cache-control" not in existing:
                    headers.append((b"cache-control", b"no-store"))
                if b"x-content-type-options" not in existing:
                    headers.append((b"x-content-type-options", b"nosniff"))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_wrapper)


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    version: str
    mode: Literal["auth_preview"] = "auth_preview"


class DemoWorkspaceRef(BaseModel):
    id: str
    name: str


class DemoSessionResponse(BaseModel):
    demo: Literal[True] = True
    workspace: DemoWorkspaceRef
    read_only: Literal[True] = True
    persistent_chat: Literal[False] = False


class AuthUserPayload(BaseModel):
    id: str
    email: str | None


class AuthSessionResponse(BaseModel):
    user: AuthUserPayload
    web_search_available: bool = False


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
        # Preview `/sources` always serves `[]`, so demo metadata mirrors that empty view without DB writes.
        return cls(
            id=str(rec.id),
            name=rec.name,
            is_demo=rec.is_demo,
            source_count=0 if rec.is_demo else rec.source_count,
            storage_used_bytes=0 if rec.is_demo else rec.storage_used_bytes,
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


def _extract_client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        candidate = forwarded.split(",")[0].strip()
        try:
            return str(ip_address(candidate))
        except ValueError:
            pass
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _extract_bearer_token(authorization: str) -> str:
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise AppError(
            status_code=401,
            code="INVALID_AUTH_HEADER",
            message="Authorization header must use Bearer scheme.",
        )
    return token.strip()


def _require_store(request: Request) -> Phase1Store:
    store: Phase1Store | None = request.app.state.store
    if store is None:
        raise AppError(
            status_code=503,
            code="PREVIEW_NOT_CONFIGURED",
            message="Preview API is not configured in this environment.",
            retryable=False,
        )
    return store


def _require_verifier(request: Request) -> NeonAuthVerifier:
    verifier: NeonAuthVerifier | None = request.app.state.auth_verifier
    if verifier is None:
        raise AppError(
            status_code=503,
            code="PREVIEW_NOT_CONFIGURED",
            message="Preview authentication verifier is not configured in this environment.",
            retryable=False,
        )
    return verifier


def _get_limiter(request: Request) -> RateLimiter:
    return request.app.state.rate_limiter


def _get_preview_config(request: Request) -> PreviewConfig:
    cfg: PreviewConfig | None = request.app.state.preview_config
    if cfg is None:
        raise AppError(
            status_code=503,
            code="PREVIEW_NOT_CONFIGURED",
            message="Preview API is not configured in this environment.",
            retryable=False,
        )
    return cfg


async def _enforce_ip_limit(
    request: Request,
    cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    limiter: Annotated[RateLimiter, Depends(_get_limiter)],
) -> None:
    ip = _extract_client_ip(request)
    res = await limiter.check(f"ip:{ip}", limit=cfg.rate_limit_ip_per_minute, window_seconds=60)
    if not res.allowed:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            message="Too many requests from this IP. Please retry later.",
            retryable=True,
            headers={"Retry-After": str(res.retry_after_seconds)},
        )


async def _get_current_user(
    verifier: Annotated[NeonAuthVerifier, Depends(_require_verifier)],
    authorization: Annotated[str | None, Header()] = None,
) -> AuthenticatedUser:
    if not authorization:
        raise AppError(
            status_code=401,
            code="AUTH_REQUIRED",
            message="Missing Authorization bearer token.",
        )
    return await verifier.verify_token(_extract_bearer_token(authorization))


async def _get_optional_user(
    verifier: Annotated[NeonAuthVerifier, Depends(_require_verifier)],
    authorization: Annotated[str | None, Header()] = None,
) -> AuthenticatedUser | None:
    if not authorization:
        return None
    return await verifier.verify_token(_extract_bearer_token(authorization))


async def _enforce_user_limit(
    user: Annotated[AuthenticatedUser, Depends(_get_current_user)],
    cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    limiter: Annotated[RateLimiter, Depends(_get_limiter)],
) -> AuthenticatedUser:
    res = await limiter.check(
        f"user:{user.owner_id}", limit=cfg.rate_limit_user_per_minute, window_seconds=60
    )
    if not res.allowed:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            message="Too many requests for this account. Please retry later.",
            retryable=True,
            headers={"Retry-After": str(res.retry_after_seconds)},
        )
    return user


async def _enforce_workspace_read_limit(
    request: Request,
    workspace_id: UUID,
    user: Annotated[AuthenticatedUser | None, Depends(_get_optional_user)],
    cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    limiter: Annotated[RateLimiter, Depends(_get_limiter)],
) -> AuthenticatedUser | None:
    if workspace_id == UUID(cfg.demo_workspace_id) or user is None:
        res = await limiter.check(
            f"ip:{_extract_client_ip(request)}",
            limit=cfg.rate_limit_ip_per_minute,
            window_seconds=60,
        )
        message = "Too many requests from this IP. Please retry later."
    else:
        res = await limiter.check(
            f"user:{user.owner_id}",
            limit=cfg.rate_limit_user_per_minute,
            window_seconds=60,
        )
        message = "Too many requests for this account. Please retry later."
    if not res.allowed:
        raise AppError(
            status_code=429,
            code="RATE_LIMITED",
            message=message,
            retryable=True,
            headers={"Retry-After": str(res.retry_after_seconds)},
        )
    return user


def _preview_unavailable(feature: str) -> AppError:
    return AppError(
        status_code=501,
        code="PREVIEW_FEATURE_UNAVAILABLE",
        message=f"{feature} is disabled in this isolated $0 auth preview.",
        retryable=False,
    )


def create_preview_app(
    *,
    config: PreviewConfig | None = None,
    store: Phase1Store | None = None,
    auth_verifier: NeonAuthVerifier | None = None,
    rate_limiter: RateLimiter | None = None,
    env: Mapping[str, str] | None = None,
) -> FastAPI:
    resolved_config = config if config is not None else load_preview_config(env)
    engine: AsyncEngine | None = None
    resolved_store: Phase1Store | None = store
    resolved_verifier: NeonAuthVerifier | None = auth_verifier

    if resolved_config is not None:
        if resolved_store is None:
            engine, resolved_store = _create_serverless_engine_and_store(resolved_config.database_url)
        if resolved_verifier is None:
            verifier_settings = Settings(
                _env_file=None,  # type: ignore[call-arg]
                offline_demo_mode=True,
                app_env="staging",
                frontend_origins=",".join(resolved_config.allowed_origins),
                neon_auth_issuer=resolved_config.jwt_issuer,
                neon_auth_audience=resolved_config.jwt_audience,
                neon_auth_jwks_url=resolved_config.jwks_url,
                demo_workspace_id=resolved_config.demo_workspace_id,
                demo_workspace_name=resolved_config.demo_workspace_name,
            )
            resolved_verifier = NeonAuthVerifier(
                verifier_settings,
                key_provider=HttpJWKSKeyProvider(resolved_config.jwks_url),
            )

    app = FastAPI(
        title="AURA Auth Preview API",
        version=f"{APP_VERSION}-auth-preview",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    app.state.preview_config = resolved_config
    app.state.db_engine = engine
    app.state.store = resolved_store
    app.state.auth_verifier = resolved_verifier
    app.state.rate_limiter = rate_limiter or InMemorySlidingWindowRateLimiter()

    register_exception_handlers(app)

    allowed_origins = list(resolved_config.allowed_origins) if resolved_config else []
    app.add_middleware(NoStoreHeaderMiddleware)
    app.add_middleware(PreviewUnhandledExceptionMiddleware)
    app.add_middleware(RequestIDMiddleware)
    app.add_middleware(PreviewPathRewriteMiddleware)
    if allowed_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
            expose_headers=["Retry-After"],
        )

    router = APIRouter(prefix=PREVIEW_PREFIX)

    @router.get("/health", response_model=HealthResponse)
    async def preview_health() -> HealthResponse:
        # Health reports runtime liveness only; never exposes env values or DB details.
        return HealthResponse(status="ok", version=f"{APP_VERSION}-auth-preview", mode="auth_preview")

    @router.get(
        "/demo/session",
        response_model=DemoSessionResponse,
        dependencies=[Depends(_enforce_ip_limit)],
    )
    async def preview_demo_session(
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> DemoSessionResponse:
        return DemoSessionResponse(
            demo=True,
            workspace=DemoWorkspaceRef(id=cfg.demo_workspace_id, name=cfg.demo_workspace_name),
            read_only=True,
            persistent_chat=False,
        )

    @router.get("/auth/session", response_model=AuthSessionResponse)
    async def preview_auth_session(
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
    ) -> AuthSessionResponse:
        return AuthSessionResponse(
            user=AuthUserPayload(id=user.owner_id, email=user.email),
            web_search_available=False,
        )

    @router.get("/workspaces", response_model=WorkspaceListResponse)
    async def preview_list_workspaces(
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
    ) -> WorkspaceListResponse:
        items = await active_store.list_owned_workspaces(user.owner_id)
        return WorkspaceListResponse(items=[WorkspaceResponse.from_record(ws) for ws in items])

    @router.post("/workspaces", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED)
    async def preview_create_workspace(
        payload: WorkspaceNamePayload,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
    ) -> WorkspaceResponse:
        ws = await active_store.create_workspace(user.owner_id, payload.name)
        return WorkspaceResponse.from_record(ws)

    @router.get("/workspaces/{workspace_id}", response_model=WorkspaceResponse)
    async def preview_get_workspace(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
    ) -> WorkspaceResponse:
        owner_id = user.owner_id if user is not None else None
        ws = await active_store.get_workspace(workspace_id, owner_id, allow_demo=True)
        if ws is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        return WorkspaceResponse.from_record(ws)

    @router.patch("/workspaces/{workspace_id}", response_model=WorkspaceResponse)
    async def preview_rename_workspace(
        workspace_id: UUID,
        payload: WorkspaceNamePayload,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
    ) -> WorkspaceResponse:
        existing = await active_store.get_workspace(workspace_id, user.owner_id, allow_demo=True)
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
        updated = await active_store.rename_workspace(workspace_id, user.owner_id, payload.name)
        if updated is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        return WorkspaceResponse.from_record(updated)

    @router.delete("/workspaces/{workspace_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def preview_delete_workspace(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
    ) -> Response:
        existing = await active_store.get_workspace(workspace_id, user.owner_id, allow_demo=True)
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
                message="Demo workspace is read-only and cannot be deleted.",
            )
        if existing.source_count > 0:
            raise _preview_unavailable("Deleting workspaces with stored objects")
        await active_store.delete_workspace(workspace_id, user.owner_id)
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    async def _authorize_workspace_read(
        workspace_id: UUID,
        user: AuthenticatedUser | None,
        active_store: Phase1Store,
        cfg: PreviewConfig,
    ) -> WorkspaceRecord:
        if user is None and str(workspace_id) != cfg.demo_workspace_id:
            raise AppError(
                status_code=401,
                code="AUTH_REQUIRED",
                message="Missing Authorization bearer token.",
            )
        owner_id = user.owner_id if user is not None else None
        ws = await active_store.get_workspace(workspace_id, owner_id, allow_demo=True)
        if ws is None:
            raise AppError(
                status_code=404,
                code="WORKSPACE_NOT_FOUND",
                message="Workspace was not found.",
            )
        return ws

    # Read-only empty collections for authorized workspaces (no fake sources/audits/chats).
    @router.get("/workspaces/{workspace_id}/sources")
    async def preview_list_sources(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> dict[str, list[object]]:
        await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        return {"items": []}

    @router.get("/workspaces/{workspace_id}/curriculum-audits")
    async def preview_list_audits(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> dict[str, list[object]]:
        await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        return {"items": []}

    @router.get("/workspaces/{workspace_id}/conversations")
    async def preview_list_conversations(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> dict[str, list[object]]:
        ws = await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        if ws.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace does not support persistent conversations.",
            )
        return {"items": []}

    # Explicitly fail closed on unconfigured preview capabilities (never fake success).
    @router.api_route("/workspaces/{workspace_id}/sources/{rest:path}", methods=["POST", "DELETE"])
    @router.post("/workspaces/{workspace_id}/sources")
    async def preview_sources_write_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        ws = await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        if ws.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace is read-only.",
            )
        raise _preview_unavailable("PDF upload, OCR, and storage")

    @router.get("/workspaces/{workspace_id}/sources/{rest:path}")
    async def preview_sources_read_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        raise _preview_unavailable("PDF upload, OCR, and storage")

    @router.post("/workspaces/{workspace_id}/questions")
    async def preview_questions_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        raise _preview_unavailable("Source-grounded Q&A and LLM generation")

    @router.post("/workspaces/{workspace_id}/conversations")
    @router.api_route("/workspaces/{workspace_id}/conversations/{rest:path}", methods=["GET", "DELETE"])
    async def preview_conversations_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        ws = await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        if ws.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace does not support persistent conversations.",
            )
        raise _preview_unavailable("Persistent conversations")

    @router.post("/workspaces/{workspace_id}/curriculum-audit")
    async def preview_audit_write_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser, Depends(_enforce_user_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        ws = await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        if ws.is_demo:
            raise AppError(
                status_code=403,
                code="DEMO_READ_ONLY",
                message="Demo workspace is read-only.",
            )
        raise _preview_unavailable("Curriculum audit")

    @router.get("/workspaces/{workspace_id}/curriculum-audit/{audit_id}")
    async def preview_audit_read_disabled(
        workspace_id: UUID,
        user: Annotated[AuthenticatedUser | None, Depends(_enforce_workspace_read_limit)],
        active_store: Annotated[Phase1Store, Depends(_require_store)],
        cfg: Annotated[PreviewConfig, Depends(_get_preview_config)],
    ) -> Response:
        await _authorize_workspace_read(workspace_id, user, active_store, cfg)
        raise _preview_unavailable("Curriculum audit")

    app.include_router(router)
    return app


app = create_preview_app()
