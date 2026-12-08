from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Literal, Protocol

EmbeddingTaskType = Literal["document", "query"]


class EmbeddingProviderError(Exception):
    def __init__(
        self,
        message: str,
        *,
        retryable: bool = True,
        status_code: int | None = None,
        retry_after_seconds: float | None = None,
    ) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


class EmbeddingDimensionMismatchError(EmbeddingProviderError):
    def __init__(self, *, expected: int, actual: int) -> None:
        super().__init__(
            f"Expected {expected} embedding dimensions, received {actual}.", retryable=False
        )


def l2_normalize(vector: Sequence[float], *, expected_dimensions: int) -> list[float]:
    if len(vector) != expected_dimensions:
        raise EmbeddingDimensionMismatchError(expected=expected_dimensions, actual=len(vector))
    try:
        finite = all(type(value) in (int, float) and math.isfinite(value) for value in vector)
    except OverflowError:
        finite = False
    if not finite:
        raise EmbeddingProviderError("Embedding values must be finite numbers.", retryable=False)

    # Scale before computing the norm to handle very large or very small components.
    scale = max(map(abs, vector), default=0)
    if scale == 0:
        raise EmbeddingProviderError("Embedding has zero norm.", retryable=False)
    scaled = [value / scale for value in vector]
    norm = math.hypot(*scaled)
    return [value / norm for value in scaled]


class EmbeddingProvider(Protocol):
    @property
    def dimensions(self) -> int: ...

    async def embed_texts(
        self,
        texts: Sequence[str],
        *,
        task_type: EmbeddingTaskType = "document",
    ) -> list[list[float]]: ...
