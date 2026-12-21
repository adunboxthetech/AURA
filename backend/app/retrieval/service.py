from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID

from app.core.config import RESERVED_DEMO_OWNER_ID, Settings
from app.core.errors import AppError
from app.embeddings.protocol import EmbeddingProvider, EmbeddingProviderError, l2_normalize
from app.repositories.protocols import Phase1Store, WorkspaceRecord
from app.retrieval.rrf import FusedChunk, RetrievalTraceItem, fuse_reciprocal_rank


@dataclass(frozen=True)
class RetrievalResult:
    chunks: list[FusedChunk]
    retrieval_trace: list[RetrievalTraceItem]
    selected_source_ids: list[UUID]
    enriched: bool = False


def filter_trace_for_owner(
    chunks: Sequence[FusedChunk],
    workspace: WorkspaceRecord | None,
    owner_id: str | None,
    *,
    allow_demo: bool,
) -> list[RetrievalTraceItem]:
    if workspace is None:
        return []
    if workspace.is_demo:
        if not allow_demo or workspace.owner_id != RESERVED_DEMO_OWNER_ID:
            return []
    elif workspace.owner_id != owner_id or owner_id == RESERVED_DEMO_OWNER_ID:
        return []
    return [
        chunk.to_trace_item()
        for chunk in chunks
        if chunk.workspace_id == workspace.id and chunk.owner_id == workspace.owner_id
    ]


class HybridRetrievalService:
    def __init__(
        self, *, store: Phase1Store, embedding_provider: EmbeddingProvider, settings: Settings, enrichment=None
    ) -> None:
        self._store = store
        self._provider = embedding_provider
        self._settings = settings
        self._enrichment = enrichment

    async def retrieve(
        self,
        *,
        workspace_id: UUID,
        owner_id: str | None,
        query: str,
        selected_source_ids: Sequence[UUID] | None = None,
        allow_demo: bool = True,
        include_trace: bool = True,
        include_partial: bool = False,
    ) -> RetrievalResult:
        query = query.strip()
        if not query:
            raise AppError(status_code=422, code="EMPTY_QUERY", message="Query must not be empty.")

        source_ids = await self._store.resolve_ready_source_ids(
            workspace_id,
            owner_id,
            selected_source_ids,
            allow_demo=allow_demo,
            include_partial=include_partial,
        )
        if not source_ids:
            return RetrievalResult(chunks=[], retrieval_trace=[], selected_source_ids=[])

        query_embedding = None
        if self._enrichment and include_trace:
            query_embedding = await self._enrichment.query(workspace_id, owner_id, source_ids, query)
        enriched = query_embedding is not None
        if not enriched:
            vectors = await self._provider.embed_texts([query], task_type="query")
            if len(vectors) != 1:
                raise EmbeddingProviderError("Expected one query embedding.", retryable=False)
            query_embedding = l2_normalize(
                vectors[0], expected_dimensions=self._settings.embedding_dimensions
            )
        dense, lexical = await asyncio.gather(
            self._store.search_dense_chunks(
                workspace_id,
                owner_id,
                query_embedding,
                source_ids=source_ids,
                limit=self._settings.dense_candidate_limit,
                **({"enriched": True} if enriched else {}),
                allow_demo=allow_demo,
                include_partial=include_partial,
            ),
            self._store.search_lexical_chunks(
                workspace_id,
                owner_id,
                query,
                source_ids=source_ids,
                limit=self._settings.lexical_candidate_limit,
                allow_demo=allow_demo,
                include_partial=include_partial,
            ),
        )
        limit = self._settings.retrieval_top_k
        if include_trace and self._settings.evidence_mode in {"decision", "selective"}:
            limit = max(limit, 16)
        chunks = fuse_reciprocal_rank(
            dense, lexical, rrf_k=self._settings.rrf_k, top_k=limit
        )
        trace = []
        if include_trace and chunks:
            workspace = await self._store.get_workspace(
                workspace_id, owner_id, allow_demo=allow_demo
            )
            trace = filter_trace_for_owner(chunks, workspace, owner_id, allow_demo=allow_demo)
        return RetrievalResult(chunks=chunks, retrieval_trace=trace, selected_source_ids=source_ids, enriched=enriched)
