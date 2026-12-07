from __future__ import annotations

import ssl

from app.db.session import normalize_asyncpg_url


def test_normalize_neon_sslmode_and_channel_binding() -> None:
    raw = (
        "postgresql://user:pass@ep-cool-host.neon.tech/neondb"
        "?sslmode=require&channel_binding=require"
    )
    clean_url, connect_args = normalize_asyncpg_url(raw)
    assert clean_url == "postgresql+asyncpg://user:pass@ep-cool-host.neon.tech/neondb"
    assert connect_args == {"ssl": True}


def test_normalize_verify_full_creates_ssl_context() -> None:
    raw = "postgresql+asyncpg://user:pass@host/db?sslmode=verify-full"
    clean_url, connect_args = normalize_asyncpg_url(raw)
    assert clean_url == "postgresql+asyncpg://user:pass@host/db"
    assert isinstance(connect_args["ssl"], ssl.SSLContext)


def test_normalize_sslmode_disable() -> None:
    raw = "postgresql+asyncpg://user:pass@localhost:5432/aura?sslmode=disable"
    clean_url, connect_args = normalize_asyncpg_url(raw)
    assert clean_url == "postgresql+asyncpg://user:pass@localhost:5432/aura"
    assert connect_args == {"ssl": False}
