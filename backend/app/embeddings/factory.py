from __future__ import annotations

import httpx
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from app.core.config import Settings
from app.embeddings.google_provider import GoogleEmbeddingProvider
from app.embeddings.hosted_static import HostedStaticProvider
from app.embeddings.protocol import EmbeddingProvider


def live_provider(settings: Settings, *, client: httpx.AsyncClient | None = None) -> EmbeddingProvider:
    if settings.embedding_provider == "hosted_static":
        return HostedStaticProvider(settings.embedding_model)
    return GoogleEmbeddingProvider.from_settings(settings, client=client)


async def check_embedding_model(engine: AsyncEngine, settings: Settings) -> None:
    """Legacy databases are Google only. Never mix spaces of equal dimension."""
    async with engine.connect() as conn:
        pinned = await conn.scalar(text(
            "SELECT obj_description(to_regnamespace('aura_embedding'), 'pg_namespace')"
        ))
    if not pinned and settings.embedding_provider == "google":
        return
    if not pinned or pinned != settings.embedding_model:
        raise RuntimeError("Embedding model mismatch. Use a dedicated, correctly pinned database.")
