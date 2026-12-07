from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.router import api_router
from app.core.auth import NeonAuthVerifier
from app.core.config import Settings, get_settings
from app.core.errors import register_exception_handlers
from app.core.logging import configure_logging
from app.core.middleware import RequestIDMiddleware
from app.core.rate_limit import InMemorySlidingWindowRateLimiter, RateLimiter
from app.db.session import create_engine_and_sessionmaker
from app.storage.offline import OfflineNoopStorageAdapter
from app.storage.protocol import ObjectStorage
from app.storage.s3_adapter import S3CompatibleStorageAdapter


def create_app(
    settings: Settings | None = None,
    *,
    rate_limiter: RateLimiter | None = None,
    auth_verifier: NeonAuthVerifier | None = None,
    object_storage: ObjectStorage | None = None,
) -> FastAPI:
    resolved_settings = settings or get_settings()
    configure_logging(resolved_settings.log_level)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = None
        if not resolved_settings.offline_demo_mode and resolved_settings.database_url_str:
            engine, session_factory = create_engine_and_sessionmaker(resolved_settings)
            app.state.db_engine = engine
            app.state.session_factory = session_factory
        else:
            app.state.db_engine = None
            app.state.session_factory = None
        try:
            yield
        finally:
            if engine is not None:
                await engine.dispose()

    app = FastAPI(
        title="AURA API",
        version=resolved_settings.app_version,
        docs_url="/api/docs" if resolved_settings.app_env != "production" else None,
        redoc_url=None,
        lifespan=lifespan,
    )

    app.state.settings = resolved_settings
    app.state.rate_limiter = rate_limiter or InMemorySlidingWindowRateLimiter()
    app.state.auth_verifier = auth_verifier or NeonAuthVerifier(resolved_settings)
    if object_storage is not None:
        app.state.object_storage = object_storage
    elif resolved_settings.offline_demo_mode:
        app.state.object_storage = OfflineNoopStorageAdapter()
    else:
        app.state.object_storage = S3CompatibleStorageAdapter.from_settings(
            resolved_settings
        )

    register_exception_handlers(app)

    # RequestIDMiddleware runs inside CORSMiddleware so CORS headers wrap errors too
    app.add_middleware(RequestIDMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=resolved_settings.frontend_origins_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Range", "If-None-Match", "X-Request-ID"],
        expose_headers=resolved_settings.cors_expose_headers_list,
    )

    app.include_router(api_router)
    return app


app = create_app()
