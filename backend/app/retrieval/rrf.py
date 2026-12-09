from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel

from app.db.models import ChunkContentType, ExtractionMethod
from app.repositories.protocols import ChunkCandidate


class RetrievalTraceItem(BaseModel):
    chunk_id: str
    source_name: str
    page_start: int
    dense_rank: int | None
    lexical_rank: int | None
    rrf_score: float
    extraction_method: Literal["embedded", "ocr"]


@dataclass(frozen=True)
class FusedChunk:
    chunk_id: UUID
    source_id: UUID
    source_name: str
    workspace_id: UUID
    owner_id: str
    text: str
    section_heading: str | None
    content_type: ChunkContentType
    page_start: int
    page_end: int
    page_segments_json: list[dict[str, Any]]
    extraction_method: ExtractionMethod
    dense_rank: int | None
    lexical_rank: int | None
    rrf_score: float
    dense_similarity: float | None = None

    def to_trace_item(self) -> RetrievalTraceItem:
        return RetrievalTraceItem(
            chunk_id=str(self.chunk_id),
            source_name=self.source_name,
            page_start=self.page_start,
            dense_rank=self.dense_rank,
            lexical_rank=self.lexical_rank,
            rrf_score=self.rrf_score,
            extraction_method=self.extraction_method,
        )


def fuse_reciprocal_rank(
    dense_candidates: Sequence[ChunkCandidate],
    lexical_candidates: Sequence[ChunkCandidate],
    *,
    rrf_k: int = 60,
    top_k: int = 8,
) -> list[FusedChunk]:
    dense = {chunk.chunk_id: chunk for chunk in dense_candidates}
    lexical = {chunk.chunk_id: chunk for chunk in lexical_candidates}
    fused = []
    for chunk_id, chunk in (lexical | dense).items():
        dense_rank = dense[chunk_id].rank if chunk_id in dense else None
        lexical_rank = lexical[chunk_id].rank if chunk_id in lexical else None
        score = (1.0 / (rrf_k + dense_rank) if dense_rank is not None else 0.0) + (
            1.0 / (rrf_k + lexical_rank) if lexical_rank is not None else 0.0
        )
        fused.append(
            FusedChunk(
                chunk_id=chunk_id,
                source_id=chunk.source_id,
                source_name=chunk.source_name,
                workspace_id=chunk.workspace_id,
                owner_id=chunk.owner_id,
                text=chunk.text,
                section_heading=chunk.section_heading,
                content_type=chunk.content_type,
                page_start=chunk.page_start,
                page_end=chunk.page_end,
                page_segments_json=chunk.page_segments_json,
                extraction_method=chunk.extraction_method,
                dense_rank=dense_rank,
                lexical_rank=lexical_rank,
                rrf_score=score,
                dense_similarity=dense[chunk_id].raw_score if dense_rank is not None else None,
            )
        )
    fused.sort(
        key=lambda chunk: (
            -chunk.rrf_score,
            min(chunk.dense_rank or math.inf, chunk.lexical_rank or math.inf),
            str(chunk.chunk_id),
        )
    )
    return fused[:top_k]
