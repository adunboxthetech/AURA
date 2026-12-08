from __future__ import annotations

import hashlib
import re
import unicodedata
from collections.abc import Sequence

from app.core.config import SCHEMA_EMBEDDING_DIMENSIONS
from app.embeddings.protocol import EmbeddingTaskType, l2_normalize

_WORD = re.compile(r"[^\W_]+")


class DeterministicOfflineEmbeddingProvider:
    """Feature hashing for deterministic similarity between overlapping coursework terms."""

    def __init__(self, dimensions: int = SCHEMA_EMBEDDING_DIMENSIONS) -> None:
        if dimensions < 1:
            raise ValueError("Embedding dimensions must be positive.")
        self._dimensions = dimensions

    @property
    def dimensions(self) -> int:
        return self._dimensions

    async def embed_texts(
        self, texts: Sequence[str], *, task_type: EmbeddingTaskType = "document"
    ) -> list[list[float]]:
        return [self._embed(text) for text in texts]

    def _embed(self, text: str) -> list[float]:
        normalized = unicodedata.normalize("NFKC", text).casefold()
        words = _WORD.findall(normalized)
        vector = [0.0] * self._dimensions
        for word in words:
            self._add_feature(vector, f"word:{word}", 1.0)
            if len(word) >= 3:
                self._add_feature(vector, f"prefix:{word[:3]}", 0.5)

        # Symbol-only terms still need a unit vector (for example, a formula chunk).
        if not any(vector):
            self._add_feature(vector, f"literal:{normalized.strip()}", 1.0)
        return l2_normalize(vector, expected_dimensions=self._dimensions)

    def _add_feature(self, vector: list[float], feature: str, weight: float) -> None:
        digest = hashlib.sha256(feature.encode()).digest()
        bucket = int.from_bytes(digest[:8], "big") % self._dimensions
        vector[bucket] += weight if digest[8] & 1 else -weight
