from __future__ import annotations

import os
from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient

os.environ.setdefault("OFFLINE_DEMO_MODE", "true")
os.environ.setdefault("APP_ENV", "test")

from app.core.config import Settings
from app.main import create_app


@pytest.fixture
def offline_settings() -> Settings:
    return Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        frontend_origins="http://localhost:3000,http://localhost:5173",
        rate_limit_ip_per_minute=10,
        rate_limit_user_per_minute=20,
    )


@pytest.fixture
async def async_client(offline_settings: Settings) -> AsyncIterator[AsyncClient]:
    app = create_app(settings=offline_settings)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield client
