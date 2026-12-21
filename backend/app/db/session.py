from __future__ import annotations

import ssl
from time import monotonic
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import event
from sqlalchemy.exc import DisconnectionError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.config import Settings
from app.core.performance import observe_queries


def normalize_asyncpg_url(database_url: str) -> tuple[str, dict[str, Any]]:
    """
    Normalizes Neon/libpq Postgres URLs for asyncpg compatibility:
    - Rewrites postgresql:// or postgres:// to postgresql+asyncpg://
    - Translates sslmode=require/verify-ca/verify-full/disable into connect_args['ssl']
    - Strips unsupported libpq params such as channel_binding
    """
    url = database_url.strip()
    if url.startswith("postgresql://"):
        url = "postgresql+asyncpg://" + url[len("postgresql://") :]
    elif url.startswith("postgres://"):
        url = "postgresql+asyncpg://" + url[len("postgres://") :]

    parts = urlsplit(url)
    query_pairs = parse_qsl(parts.query, keep_blank_values=True)

    connect_args: dict[str, Any] = {}
    filtered_pairs: list[tuple[str, str]] = []

    for key, val in query_pairs:
        lower_key = key.lower()
        if lower_key == "sslmode":
            mode = val.lower()
            if mode == "disable":
                connect_args["ssl"] = False
            elif mode in {"require", "allow", "prefer"}:
                connect_args["ssl"] = True
            elif mode in {"verify-ca", "verify-full"}:
                connect_args["ssl"] = ssl.create_default_context()
        elif lower_key == "channel_binding":
            continue
        else:
            filtered_pairs.append((key, val))

    clean_url = urlunsplit(
        (
            parts.scheme,
            parts.netloc,
            parts.path,
            urlencode(filtered_pairs),
            parts.fragment,
        )
    )
    return clean_url, connect_args


def _check_idle_connection(dbapi, record, proxy) -> None:
    # asyncpg's ordinary transactional pre-ping adds BEGIN and ROLLBACK to SELECT 1.
    # Probe idle connections outside a transaction and never replay application writes.
    driver = record.driver_connection
    if driver.is_closed():
        raise DisconnectionError("Postgres connection closed")
    last_used = record.info.get("returned_at")
    if last_used is not None and monotonic() - last_used >= 5:
        try:
            dbapi.run_async(lambda connection: connection.execute("SELECT 1", timeout=5))
        except Exception as exc:
            raise DisconnectionError("Idle Postgres connection unavailable") from exc


def _mark_returned(dbapi, record) -> None:
    record.info["returned_at"] = monotonic()


def create_engine_and_sessionmaker(
    settings: Settings,
) -> tuple[AsyncEngine, async_sessionmaker[AsyncSession]]:
    if not settings.database_url_str:
        raise RuntimeError("DATABASE_URL must be configured to initialize the async DB engine.")
    clean_url, connect_args = normalize_asyncpg_url(settings.database_url_str)
    engine = create_async_engine(
        clean_url,
        connect_args=connect_args,
        pool_use_lifo=True,
        hide_parameters=True,
        pool_size=5,
        max_overflow=5,
    )
    event.listen(engine.sync_engine, "checkout", _check_idle_connection)
    event.listen(engine.sync_engine, "checkin", _mark_returned)
    observe_queries(engine)
    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        expire_on_commit=False,
        autoflush=False,
    )
    return engine, session_factory
