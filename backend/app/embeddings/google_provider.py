from __future__ import annotations

import asyncio
import logging
import math
import random
import re
import time
from collections.abc import Awaitable, Callable, Sequence
from contextlib import nullcontext
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

import httpx

from app.core.config import SCHEMA_EMBEDDING_DIMENSIONS, Settings, is_missing_or_placeholder
from app.embeddings.protocol import EmbeddingProviderError, EmbeddingTaskType, l2_normalize

logger = logging.getLogger(__name__)
_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models"
_MAX_REQUESTS_PER_BATCH = 100
_MAX_RETRY_DELAY_SECONDS = 60.0


class GoogleEmbeddingProvider:
    def __init__(
        self,
        api_key: str,
        model: str,
        dimensions: int = SCHEMA_EMBEDDING_DIMENSIONS,
        batch_size: int = 64,
        max_retries: int = 5,
        backoff_base_seconds: float = 1.0,
        timeout_seconds: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] = asyncio.sleep,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        model = model.strip().removeprefix("models/")
        if is_missing_or_placeholder(api_key):
            raise ValueError("GEMINI_API_KEY must be configured for Google embeddings.")
        if is_missing_or_placeholder(model) or not re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9_-]*", model
        ):
            raise ValueError("EMBEDDING_MODEL must be a supported Google embedding model ID.")
        if dimensions < 1 or batch_size < 1 or max_retries < 0:
            raise ValueError(
                "Embedding dimensions and batch size must be positive, retries nonnegative."
            )
        if not all(
            math.isfinite(seconds) and seconds > 0
            for seconds in (backoff_base_seconds, timeout_seconds)
        ):
            raise ValueError("Embedding timeout and backoff must be positive and finite.")

        self._api_key = api_key.strip()
        self._model = model
        self._dimensions = dimensions
        self._batch_size = min(batch_size, _MAX_REQUESTS_PER_BATCH)
        self._max_retries = max_retries
        self._backoff_base_seconds = backoff_base_seconds
        self._timeout_seconds = timeout_seconds
        self._transport = transport
        self._client = client
        self._sleep = sleep_fn
        self._limited_until = 0.0

    @classmethod
    def from_settings(
        cls, settings: Settings, *, client: httpx.AsyncClient | None = None
    ) -> GoogleEmbeddingProvider:
        if settings.embedding_provider != "google":
            raise ValueError("EMBEDDING_PROVIDER must be google in live mode.")
        key = settings.gemini_api_key
        return cls(
            api_key=key.get_secret_value() if key else "",
            model=settings.embedding_model,
            client=client,
            dimensions=settings.embedding_dimensions,
            batch_size=settings.embedding_batch_size,
            max_retries=settings.embedding_max_retries,
            backoff_base_seconds=settings.embedding_backoff_base_seconds,
        )

    @property
    def dimensions(self) -> int:
        return self._dimensions

    def _request_item(self, text: str, task_type: EmbeddingTaskType) -> dict[str, object]:
        supports_task_type = not self._model.startswith("gemini-embedding-2")
        if not supports_task_type:
            # Embedding 2 takes retrieval instructions in the text instead of taskType.
            prefix = (
                "task: search result | query: " if task_type == "query" else "title: none | text: "
            )
            text = prefix + text
        item = {
            "model": f"models/{self._model}",
            "content": {"parts": [{"text": text}]},
            "outputDimensionality": self._dimensions,
        }
        if supports_task_type:
            item["taskType"] = "RETRIEVAL_QUERY" if task_type == "query" else "RETRIEVAL_DOCUMENT"
        return item

    async def embed_texts(
        self, texts: Sequence[str], *, task_type: EmbeddingTaskType = "document"
    ) -> list[list[float]]:
        if not texts:
            return []

        vectors: list[list[float]] = []
        # Let HTTPX discover environment proxies, exclusions and CA roots.
        context = (
            nullcontext(self._client) if self._client is not None
            else httpx.AsyncClient(transport=self._transport)
        )
        async with context as client:
            for start in range(0, len(texts), self._batch_size):
                batch = texts[start : start + self._batch_size]
                requests = [self._request_item(text, task_type) for text in batch]
                response = await self._post_batch(client, requests)
                vectors.extend(self._parse_embeddings(response, len(batch)))
        return vectors

    async def _post_batch(
        self, client: httpx.AsyncClient, requests: list[dict[str, object]]
    ) -> httpx.Response:
        for attempt in range(self._max_retries + 1):
            # A quota is shared by query and ingestion requests on this provider.
            remaining = self._limited_until - time.monotonic()
            if remaining > 0:
                raise EmbeddingProviderError(
                    "Google embedding quota temporarily exhausted.",
                    status_code=429, retry_after_seconds=math.ceil(remaining),
                )
            try:
                async with asyncio.timeout(self._timeout_seconds):
                    response = await client.post(
                        f"{_MODELS_URL}/{self._model}:batchEmbedContents",
                        headers={"x-goog-api-key": self._api_key},
                        timeout=self._timeout_seconds,
                        json={"requests": requests},
                    )
            except (TimeoutError, httpx.TransportError):
                error = EmbeddingProviderError("Google embedding transport failed.")
            except httpx.RequestError:
                raise EmbeddingProviderError(
                    "Google embedding request failed.", retryable=False
                ) from None
            else:
                if response.is_success:
                    return response
                status = response.status_code
                retryable = status == 429 or 500 <= status < 600
                delay_hint = _retry_after_seconds(response) if retryable else None
                if status == 429:
                    daily, hint = _quota_details(response)
                    if hint is not None:
                        delay_hint = max(delay_hint or 0, hint)
                    if daily or (delay_hint or 0) > _MAX_RETRY_DELAY_SECONDS:
                        # Do not retry a daily limit six times per batch. With no
                        # reset hint, permit a probe after a short cooldown.
                        delay_hint = delay_hint or _MAX_RETRY_DELAY_SECONDS
                        self._limited_until = max(
                            self._limited_until, time.monotonic() + delay_hint
                        )
                    logger.warning(
                        "embedding_limit status=429 daily=%s delay_s=%s", daily, delay_hint
                    )
                    if daily:
                        raise EmbeddingProviderError(
                            "Daily embedding quota exhausted.",
                            status_code=429, retry_after_seconds=delay_hint,
                        )
                error = EmbeddingProviderError(
                    "Google embedding request was rejected.",
                    retryable=retryable,
                    status_code=status,
                    retry_after_seconds=delay_hint,
                )
            if not error.retryable or attempt == self._max_retries:
                raise error

            delay = error.retry_after_seconds
            if delay is not None and delay > _MAX_RETRY_DELAY_SECONDS:
                raise error
            if delay is None:
                delay = min(
                    _MAX_RETRY_DELAY_SECONDS,
                    self._backoff_base_seconds * 2**attempt
                    + random.uniform(0, self._backoff_base_seconds * 0.25),
                )
            await self._sleep(delay)
        raise AssertionError("Embedding retry loop exhausted without a result.")

    def _parse_embeddings(self, response: httpx.Response, count: int) -> list[list[float]]:
        try:
            payload = response.json()
            embeddings = payload["embeddings"]
            if not isinstance(embeddings, list) or len(embeddings) != count:
                raise ValueError
            values = [item["values"] for item in embeddings]
            if not all(isinstance(vector, list) for vector in values):
                raise ValueError
        except (KeyError, TypeError, ValueError):
            raise EmbeddingProviderError(
                "Google embedding response contained unexpected data.", retryable=False
            ) from None
        return [l2_normalize(vector, expected_dimensions=self._dimensions) for vector in values]


def _quota_details(response: httpx.Response) -> tuple[bool, float | None]:
    """Read Google RPC RetryInfo and QuotaFailure without logging response bodies."""
    try:
        body = response.json()
    except ValueError:
        return False, None
    error = body.get("error") if isinstance(body, dict) else None
    details = error.get("details") if isinstance(error, dict) else None
    daily = False
    delay = None
    for detail in details if isinstance(details, list) else ():
        if not isinstance(detail, dict):
            continue
        violations = detail.get("violations")
        if isinstance(violations, list):
            daily |= any(
                isinstance(item, dict) and "PerDay" in str(item.get("quotaId", ""))
                for item in violations
            )
        raw = detail.get("retryDelay")
        if isinstance(raw, str) and re.fullmatch(r"[0-9]{1,9}(?:[.][0-9]{1,9})?s", raw):
            delay = max(delay or 0, float(raw[:-1]))
    return daily, delay


def _retry_after_seconds(response: httpx.Response) -> float | None:
    header = response.headers.get("Retry-After", "").strip()
    if re.fullmatch(r"[0-9]+", header):
        return float(header)
    try:
        retry_at = parsedate_to_datetime(header)
    except (ValueError, OverflowError):
        return None
    # The obsolete asctime HTTP-date format omits the explicit GMT suffix.
    if retry_at.tzinfo is None:
        retry_at = retry_at.replace(tzinfo=UTC)
    return max(0.0, (retry_at - datetime.now(UTC)).total_seconds())
