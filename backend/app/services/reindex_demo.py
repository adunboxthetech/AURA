"""Reindex legacy live demo chunks with the configured embedding model."""

from __future__ import annotations

import asyncio
from uuid import UUID

from app.core.config import RESERVED_DEMO_OWNER_ID, Settings, get_settings
from app.db.models import SourceStatus
from app.db.session import create_engine_and_sessionmaker
from app.embeddings.factory import check_embedding_model, live_provider
from app.embeddings.indexer import EmbeddingChunkIndexer
from app.embeddings.protocol import EmbeddingProvider, EmbeddingProviderError
from app.repositories.postgres import PostgresPhase1Store
from app.repositories.protocols import REINDEX_REQUIRED_CODE, Phase1Store, SourceAbortedError

_RECOVERABLE_ERRORS = {
    REINDEX_REQUIRED_CODE,
    "EMBEDDINGS_MISSING",
    "EMBEDDING_PROVIDER_FAILED",
    "INGESTION_INTERRUPTED",
    "INGESTION_STALE_TIMEOUT",
}


async def reindex_demo_sources(
    *, store: Phase1Store, embedding_provider: EmbeddingProvider, settings: Settings
) -> int:
    workspace_id = UUID(settings.demo_workspace_id)
    workspace = await store.get_workspace(workspace_id, None, allow_demo=True)
    if workspace is None or not workspace.is_demo or workspace.owner_id != RESERVED_DEMO_OWNER_ID:
        return 0

    indexer = EmbeddingChunkIndexer(
        store=store, embedding_provider=embedding_provider, settings=settings
    )
    completed = 0
    for source in await store.list_sources(workspace_id, None, allow_demo=True):
        if source.status != SourceStatus.READY and not (
            source.status == SourceStatus.FAILED and source.error_code in _RECOVERABLE_ERRORS
        ):
            continue
        scope = (source.id, workspace_id, RESERVED_DEMO_OWNER_ID)
        unembedded = await store.count_unembedded_chunks(*scope)
        if source.status == SourceStatus.READY and unembedded == 0:
            continue

        try:
            attempt = await store.update_source_progress(
                source.id,
                expected_attempt=source.ingestion_attempt,
                expected_status=source.status,
                status=SourceStatus.INDEXING,
                clear_error=True,
                retryable=False,
                start_new_attempt=True,
            )
            try:
                if unembedded > 0:
                    await indexer.index_source(source.id, expected_attempt=attempt.ingestion_attempt)
                if await store.count_unembedded_chunks(*scope):
                    raise EmbeddingProviderError("Some demo chunks are missing valid embeddings.")
            except EmbeddingProviderError:
                await store.update_source_progress(
                    source.id,
                    expected_attempt=attempt.ingestion_attempt,
                    expected_status=SourceStatus.INDEXING,
                    status=SourceStatus.FAILED,
                    error_code="EMBEDDING_PROVIDER_FAILED",
                    error_message="Demo reindexing failed while generating embeddings.",
                    retryable=False,
                    touch_heartbeat=False,
                )
                raise
            await store.update_source_progress(
                source.id,
                expected_attempt=attempt.ingestion_attempt,
                expected_status=SourceStatus.INDEXING,
                status=SourceStatus.READY,
                touch_heartbeat=False,
            )
        except SourceAbortedError:
            continue
        completed += 1

    return completed


async def _main() -> None:
    settings = get_settings()
    if settings.offline_demo_mode:
        raise SystemExit("Demo reindexing requires OFFLINE_DEMO_MODE=false.")
    provider = live_provider(settings)
    engine, session_factory = create_engine_and_sessionmaker(settings)
    try:
        await check_embedding_model(engine, settings)
        count = await reindex_demo_sources(
            store=PostgresPhase1Store(session_factory),
            embedding_provider=provider,
            settings=settings,
        )
    except EmbeddingProviderError as exc:
        raise SystemExit(str(exc)) from None
    finally:
        await engine.dispose()
    print(f"Reindexed {count} demo source(s).")


if __name__ == "__main__":
    asyncio.run(_main())
