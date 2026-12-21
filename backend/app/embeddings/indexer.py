from __future__ import annotations

import asyncio
from uuid import UUID

from app.core.config import Settings
from app.db.models import SourceStatus
from app.embeddings.hosted_static import HostedStaticProvider
from app.embeddings.protocol import EmbeddingProvider, EmbeddingProviderError, l2_normalize
from app.repositories.protocols import ChunkRecord, Phase1Store, SourceAbortedError, SourceRecord


class EmbeddingChunkIndexer:
    def __init__(
        self, *, store: Phase1Store, embedding_provider: EmbeddingProvider, settings: Settings
    ) -> None:
        self._limit = settings.embedding_concurrency
        self._slots = asyncio.Semaphore(self._limit)
        self._heartbeat_interval = settings.ingestion_stale_timeout_seconds / 3
        self._store = store
        self._provider = embedding_provider
        self._dimensions = settings.embedding_dimensions
        self._batch_size = settings.embedding_batch_size

    def can_inline(self, count: int) -> bool:
        # One fenced insert avoids rewriting all rows and maintaining HNSW twice.
        # Large or remote jobs retain bounded batches and heartbeats.
        return isinstance(self._provider, HostedStaticProvider) and 0 < count <= 512

    async def local_vectors(self, texts: list[str]) -> list[list[float]]:
        if not self.can_inline(len(texts)):
            raise ValueError("Inline indexing requires a bounded local batch.")
        unique = list(dict.fromkeys(texts))
        vectors = await self._provider.embed_texts(unique, task_type="document")
        if len(vectors) != len(unique):
            raise EmbeddingProviderError("Incomplete local embeddings.", retryable=False)
        lookup = dict(zip(unique, vectors, strict=True))
        return [lookup[t] for t in texts]

    async def index_source(self, source_id: UUID, *, expected_attempt: int) -> None:
        source = await self._store.get_source_by_id(source_id)
        if (
            source is None
            or source.ingestion_attempt != expected_attempt
            or source.status != SourceStatus.INDEXING
        ):
            raise SourceAbortedError()

        scope = (source_id, source.workspace_id, source.owner_id)
        chunks = await self._store.list_chunks_for_indexing(*scope)
        await self.index_chunks(source, chunks)

    async def _heartbeat(
        self, source: SourceRecord, expected_status: SourceStatus = SourceStatus.INDEXING
    ) -> None:
        await self._store.update_source_progress(
            source.id, expected_attempt=source.ingestion_attempt,
            expected_status=expected_status,
        )

    async def _embed(
        self,
        source: SourceRecord,
        batch: list[ChunkRecord],
        expected_status: SourceStatus = SourceStatus.INDEXING,
    ) -> list[list[float]]:
        # Keep a single place in the FIFO queue. Stop refreshing on dispatch so
        # the watchdog can still reap genuinely stuck provider requests.
        acquire = asyncio.create_task(self._slots.acquire())
        try:
            while not acquire.done():
                done, _ = await asyncio.wait({acquire}, timeout=self._heartbeat_interval)
                if not done:
                    await self._heartbeat(source, expected_status)
            await acquire
            # Recheck the attempt after waiting and before sending any text.
            await self._heartbeat(source, expected_status)
            return await self._provider.embed_texts(
                [chunk.text for chunk in batch], task_type="document"
            )
        finally:
            if not acquire.done():
                acquire.cancel()
                await asyncio.gather(acquire, return_exceptions=True)
            if not acquire.cancelled() and acquire.result():
                self._slots.release()

    async def index_chunks(
        self,
        source: SourceRecord,
        chunks: list[ChunkRecord],
        *,
        expected_status: SourceStatus = SourceStatus.INDEXING,
    ) -> None:
        # At most one batch ahead. Persist in order and cancel pending work on
        # provider failure, cancellation or a rejected ingestion attempt.
        source_id, expected_attempt = source.id, source.ingestion_attempt
        scope = (source_id, source.workspace_id, source.owner_id)
        for start in range(0, len(chunks), self._batch_size * self._limit):
            stop = min(len(chunks), start + self._batch_size * self._limit)
            batches = [
                chunks[i : i + self._batch_size] for i in range(start, stop, self._batch_size)
            ]
            tasks = [
                asyncio.create_task(self._embed(source, batch, expected_status))
                for batch in batches
            ]
            try:
                for batch, task in zip(batches, tasks, strict=True):
                    vectors = await task
                    if len(vectors) != len(batch):
                        raise EmbeddingProviderError(
                            "Embedding batch returned an unexpected number of vectors.",
                            retryable=False,
                        )
                    pairs = [
                        (chunk.id, l2_normalize(vector, expected_dimensions=self._dimensions))
                        for chunk, vector in zip(batch, vectors, strict=True)
                    ]
                    updated = await self._store.update_chunk_embeddings(
                        *scope,
                        pairs,
                        expected_attempt=expected_attempt,
                        expected_status=expected_status,
                    )
                    if updated != len(pairs):
                        raise EmbeddingProviderError("Embedding batch could not be stored.")
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
