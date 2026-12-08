from __future__ import annotations

from uuid import UUID

from app.core.config import Settings
from app.db.models import SourceStatus
from app.embeddings.protocol import EmbeddingProvider, EmbeddingProviderError, l2_normalize
from app.repositories.protocols import Phase1Store, SourceAbortedError


class EmbeddingChunkIndexer:
    def __init__(
        self, *, store: Phase1Store, embedding_provider: EmbeddingProvider, settings: Settings
    ) -> None:
        self._store = store
        self._provider = embedding_provider
        self._dimensions = settings.embedding_dimensions
        self._batch_size = settings.embedding_batch_size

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
        for start in range(0, len(chunks), self._batch_size):
            batch = chunks[start : start + self._batch_size]
            vectors = await self._provider.embed_texts(
                [chunk.text for chunk in batch], task_type="document"
            )
            if len(vectors) != len(batch):
                raise EmbeddingProviderError(
                    "Embedding batch returned an unexpected number of vectors.", retryable=False
                )
            pairs = [
                (chunk.id, l2_normalize(vector, expected_dimensions=self._dimensions))
                for chunk, vector in zip(batch, vectors, strict=True)
            ]
            updated = await self._store.update_chunk_embeddings(
                *scope, pairs, expected_attempt=expected_attempt
            )
            if updated != len(pairs):
                raise EmbeddingProviderError("Embedding batch could not be stored.")
            await self._store.update_source_progress(
                source_id, expected_attempt=expected_attempt, expected_status=SourceStatus.INDEXING
            )

        if await self._store.count_unembedded_chunks(*scope):
            raise EmbeddingProviderError("Some chunks are missing valid embeddings.")
