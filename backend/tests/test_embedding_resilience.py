import logging
import os
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

from app.embeddings.google_provider import GoogleEmbeddingProvider
from app.embeddings.hosted_static import MODEL_ID, HostedStaticProvider
from app.embeddings.protocol import EmbeddingProviderError


async def test_daily_limit_stops_sibling_batches_without_logging_contents(caplog):
    calls = []
    sleep = AsyncMock()

    def respond(request):
        calls.append(request)
        return httpx.Response(429, json={"error": {"message": "private", "details": [
            {"violations": [{"quotaId": "EmbedContentRequestsPerDayPerProjectPerModel"}]},
            {"retryDelay": "61322s"},
        ]}})

    provider = GoogleEmbeddingProvider(
        "mock-key", "gemini-embedding-001", transport=httpx.MockTransport(respond), sleep_fn=sleep
    )
    with caplog.at_level(logging.WARNING):
        for _ in range(2):
            with pytest.raises(EmbeddingProviderError) as exc:
                await provider.embed_texts(["private"])
            assert exc.value.status_code == 429 and exc.value.retry_after_seconds > 61000
    assert len(calls) == 1
    sleep.assert_not_awaited()
    assert "daily=True" in caplog.text and "private" not in caplog.text


async def test_minute_quota_obeys_longer_rpc_hint():
    sleep = AsyncMock()
    replies = iter([
        httpx.Response(429, headers={"Retry-After": "1"}, json={
            "error": {"details": [{"retryDelay": "27.4s"}]}
        }),
        httpx.Response(200, json={"embeddings": [{"values": [3, 4]}]}),
    ])
    provider = GoogleEmbeddingProvider(
        "mock-key", "gemini-embedding-001", dimensions=2, sleep_fn=sleep,
        transport=httpx.MockTransport(lambda _: next(replies)),
    )
    assert await provider.embed_texts(["OS"]) == [[0.6, 0.8]]
    sleep.assert_awaited_once_with(27.4)


async def test_pinned_model_semantic_ranking_and_dimensions():
    if not os.getenv("AURA_TEST_STATIC_MODEL"):
        pytest.skip("Requires the pinned static model assets")
    provider = HostedStaticProvider(MODEL_ID, Path(os.environ["AURA_TEST_STATIC_MODEL"]))
    docs = [
        "Deadlock occurs when processes hold locks while waiting for resources.",
        "The least recently used page is evicted to free memory.",
        "Dijkstra finds shortest paths in a graph with nonnegative weights.",
    ]
    queries = ["circular wait and lock contention", "page replacement", "shortest graph path"]
    vectors = await provider.embed_texts(docs)
    for i, query in enumerate(await provider.embed_texts(queries, task_type="query")):
        assert len(query) == 768 and sum(x*x for x in query) == pytest.approx(1)
        scores = [sum(a*b for a,b in zip(query, v, strict=True)) for v in vectors]
        assert scores.index(max(scores)) == i
