from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any
from uuid import UUID

from app.retrieval.rrf import FusedChunk

_MARKERS = re.compile(r"\[\s*([0-9]+(?:\s*,\s*[0-9]+)*)\s*\]")


def extract_citation_indices(answer_text: str, item_count: int) -> list[int]:
    """Return unique 1-based cited indices in order of appearance within 1..item_count."""
    if item_count <= 0:
        return []
    indices: list[int] = []
    seen: set[int] = set()
    max_digits = len(str(item_count))
    for match in _MARKERS.finditer(answer_text):
        for value in match[1].split(","):
            digits = value.strip().lstrip("0")
            if not digits or len(digits) > max_digits:
                continue
            index = int(digits)
            if index > item_count or index in seen:
                continue
            seen.add(index)
            indices.append(index)
    return indices


def extract_and_validate_citations(
    answer_text: str,
    included_chunks: Sequence[FusedChunk],
) -> list[dict[str, Any]]:
    items = []
    seen: set[UUID] = set()
    for index in extract_citation_indices(answer_text, len(included_chunks)):
        chunk = included_chunks[index - 1]
        if chunk.chunk_id in seen:
            continue
        seen.add(chunk.chunk_id)
        items.append(chunk_citation(chunk))
    return items


def chunk_citation(chunk: FusedChunk) -> dict[str, Any]:
    return {
        "chunk_id": str(chunk.chunk_id),
        "source_id": str(chunk.source_id),
        "source_name": chunk.source_name,
        "page_start": chunk.page_start,
        "page_end": chunk.page_end,
        "excerpt": " ".join(chunk.text.split())[:320].rstrip(),
        "extraction_method": chunk.extraction_method.value,
    }
