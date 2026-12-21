from __future__ import annotations

import asyncio
import json
import math
from datetime import datetime, timedelta
from io import BytesIO
from unittest.mock import AsyncMock
from uuid import UUID

import httpx
import pymupdf
import pytest
from fastapi import BackgroundTasks, UploadFile
from pydantic import ValidationError

from app.core.config import RESERVED_DEMO_OWNER_ID, SCHEMA_EMBEDDING_DIMENSIONS, Settings
from app.db.models import DocType, SourceStatus
from app.embeddings import google_provider
from app.embeddings.google_provider import GoogleEmbeddingProvider
from app.embeddings.offline_provider import DeterministicOfflineEmbeddingProvider
from app.embeddings.protocol import EmbeddingDimensionMismatchError, EmbeddingProviderError
from app.main import create_app
from app.services.reindex_demo import reindex_demo_sources
from app.services.watchdog import run_watchdog_once

DIMENSIONS = SCHEMA_EMBEDDING_DIMENSIONS


async def test_google_batches_ordered_vectors_with_header_auth_and_normalization() -> None:
    batches = []

    def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == (
            "https://generativelanguage.googleapis.com/v1beta/models/"
            "gemini-embedding-001:batchEmbedContents"
        )
        assert request.headers["x-goog-api-key"] == "mock-key"
        batch = json.loads(request.content)["requests"]
        batches.append(batch)
        return httpx.Response(
            200,
            json={
                "embeddings": [
                    {
                        "values": [float(item["content"]["parts"][0]["text"]), 2.0]
                        + [0.0] * (DIMENSIONS - 2)
                    }
                    for item in batch
                ]
            },
        )

    provider = GoogleEmbeddingProvider(
        "mock-key", "models/gemini-embedding-001", transport=httpx.MockTransport(respond)
    )
    vectors = await provider.embed_texts([str(i) for i in range(130)])
    assert [len(batch) for batch in batches] == [64, 64, 2]
    assert [item for batch in batches for item in batch] == [
        {
            "model": "models/gemini-embedding-001",
            "content": {"parts": [{"text": str(i)}]},
            "outputDimensionality": DIMENSIONS,
            "taskType": "RETRIEVAL_DOCUMENT",
        }
        for i in range(130)
    ]
    assert len(vectors) == 130
    for i, vector in enumerate(vectors):
        assert len(vector) == DIMENSIONS
        assert math.hypot(*vector) == pytest.approx(1.0, abs=1e-6)
        assert vector[0] / vector[1] == pytest.approx(i / 2)


@pytest.mark.parametrize(
    ("model", "task_type", "text", "task_field"),
    [
        ("gemini-embedding-001", "query", "Round Robin?", "RETRIEVAL_QUERY"),
        ("gemini-embedding-2", "query", "task: search result | query: Round Robin?", None),
        ("gemini-embedding-2", "document", "title: none | text: Round Robin?", None),
    ],
)
async def test_google_model_specific_retrieval_format(model, task_type, text, task_field) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith(f"/{model}:batchEmbedContents")
        item = {
            "model": f"models/{model}",
            "content": {"parts": [{"text": text}]},
            "outputDimensionality": DIMENSIONS,
        }
        if task_field is not None:
            item["taskType"] = task_field
        assert json.loads(request.content) == {"requests": [item]}
        return httpx.Response(200, json={"embeddings": [{"values": [3.0] * DIMENSIONS}]})

    provider = GoogleEmbeddingProvider("mock-key", model, transport=httpx.MockTransport(respond))
    (vector,) = await provider.embed_texts(["Round Robin?"], task_type=task_type)
    assert math.hypot(*vector) == pytest.approx(1.0)


@pytest.mark.parametrize(
    ("values", "error_type"),
    [
        ([1.0, 2.0], EmbeddingDimensionMismatchError),
        ([0.0] * DIMENSIONS, EmbeddingProviderError),
        (["invalid"] * DIMENSIONS, EmbeddingProviderError),
    ],
)
async def test_google_rejects_invalid_vectors(values, error_type) -> None:
    sleep = AsyncMock()
    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        transport=httpx.MockTransport(
            lambda _: httpx.Response(200, json={"embeddings": [{"values": values}]})
        ),
        sleep_fn=sleep,
    )
    with pytest.raises(error_type) as exc:
        await provider.embed_texts(["scheduling"])
    assert not exc.value.retryable
    sleep.assert_not_awaited()


@pytest.mark.parametrize(
    ("status_code", "retry_after", "expected_delay"),
    [
        (429, "15", 15.0),
        (503, "1", 1.0),
        (429, "0", 0.0),
        (429, "1.5", None),
        (429, "-4", None),
        (503, None, None),
        (400, None, None),
        (401, None, None),
    ],
)
async def test_google_retries_only_transient_errors(
    status_code, retry_after, expected_delay, offline_settings
) -> None:
    calls = 0
    sleep = AsyncMock()

    def respond(_: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        headers = {"Retry-After": retry_after} if retry_after is not None else {}
        return httpx.Response(status_code, headers=headers, text="sensitive upstream error")

    retries = offline_settings.embedding_max_retries
    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        max_retries=retries,
        transport=httpx.MockTransport(respond),
        sleep_fn=sleep,
    )
    with pytest.raises(EmbeddingProviderError) as exc:
        await provider.embed_texts(["scheduling"])

    retryable = status_code in (429, 503)
    assert exc.value.retryable == retryable
    assert exc.value.status_code == status_code
    assert exc.value.retry_after_seconds == expected_delay
    assert "sensitive" not in str(exc.value)
    assert calls == (retries + 1 if retryable else 1)
    assert sleep.await_count == (retries if retryable else 0)
    for attempt, call in enumerate(sleep.await_args_list):
        (delay,) = call.args
        if expected_delay is None:
            assert 2**attempt <= delay <= 2**attempt + 0.25
        else:
            assert delay == expected_delay


async def test_google_recovers_after_timeout_and_connection_failure() -> None:
    calls = 0
    sleep = AsyncMock()

    def respond(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ReadTimeout("timeout", request=request)
        if calls == 2:
            raise httpx.ConnectError("connection dropped", request=request)
        return httpx.Response(200, json={"embeddings": [{"values": [3.0] * DIMENSIONS}]})

    provider = GoogleEmbeddingProvider(
        "mock-key", "gemini-embedding-001", transport=httpx.MockTransport(respond), sleep_fn=sleep
    )
    assert len(await provider.embed_texts(["scheduling"])) == 1
    assert calls == 3
    assert sleep.await_count == 2


def test_settings_reject_dimensions_that_do_not_match_the_schema() -> None:
    with pytest.raises(ValidationError, match="reviewed database migration and re-embedding"):
        Settings(_env_file=None, offline_demo_mode=True, embedding_dimensions=1024)


def test_provider_rejects_placeholder_key_or_model(offline_settings: Settings) -> None:
    with pytest.raises(ValueError, match="GEMINI_API_KEY"):
        GoogleEmbeddingProvider.from_settings(offline_settings)
    with pytest.raises(ValueError, match="EMBEDDING_MODEL"):
        GoogleEmbeddingProvider("mock-key", "configure-current-supported-model")


async def test_offline_embeddings_are_reproducible_and_rank_related_coursework_higher() -> None:
    texts = [
        "CPU scheduling and process management",
        "Scheduling processes on the CPU",
        "Coral reefs",
    ]
    provider = DeterministicOfflineEmbeddingProvider()
    vectors = await provider.embed_texts(texts)
    assert await DeterministicOfflineEmbeddingProvider().embed_texts(texts) == vectors
    assert math.hypot(*vectors[0]) == pytest.approx(1.0)
    assert sum(a * b for a, b in zip(vectors[0], vectors[1], strict=True)) > 0.4
    assert abs(sum(a * b for a, b in zip(vectors[0], vectors[2], strict=True))) < 0.1


async def _stage_ingestion(app):
    with pymupdf.open() as pdf:
        for _ in range(4):
            page = pdf.new_page()
            page.insert_text(
                (50, 70),
                "\n".join(["CPU scheduling and process management. " * 2] * 16),
                fontsize=10,
            )
        data = pdf.tobytes()
    workspace = await app.state.phase1_store.create_workspace("owner", "Coursework")
    return await app.state.ingestion_service.upload_source(
        workspace_id=workspace.id,
        owner_id="owner",
        upload_file=UploadFile(BytesIO(data), filename="notes.pdf"),
        doc_type=DocType.NOTES,
        background_tasks=BackgroundTasks(),
    )


@pytest.mark.parametrize("fail", [False, True])
async def test_ingestion_persists_batches_and_reports_provider_failure(
    offline_settings: Settings, fail: bool
) -> None:
    settings = offline_settings.model_copy(update={"embedding_batch_size": 2, "embedding_concurrency": 1})
    observed = []
    sleep = AsyncMock()

    async def respond(request: httpx.Request) -> httpx.Response:
        current = await store.get_source_by_id(source.id)
        snapshots = await store.list_chunks_for_indexing(
            source.id, source.workspace_id, source.owner_id
        )
        batch_size = len(json.loads(request.content)["requests"])
        observed.append((current.status, current.heartbeat_at, snapshots, batch_size))
        if fail and len(observed) > 1:
            return httpx.Response(503, text="secret provider details")
        return httpx.Response(
            200, json={"embeddings": [{"values": [2.0] * DIMENSIONS}] * batch_size}
        )

    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        batch_size=settings.embedding_batch_size,
        max_retries=settings.embedding_max_retries,
        transport=httpx.MockTransport(respond),
        sleep_fn=sleep,
    )
    app = create_app(settings=settings, embedding_provider=provider)
    store = app.state.phase1_store
    source = await _stage_ingestion(app)
    await app.state.ingestion_service.process_source_ingestion(
        source.id, expected_attempt=source.ingestion_attempt
    )
    final = await store.get_source_by_id(source.id)
    assert len(observed) > 1
    assert all(status == SourceStatus.INDEXING for status, *_ in observed)
    assert not any(chunk.embedding is not None for chunk in observed[0][2])
    assert sum(chunk.embedding is not None for chunk in observed[1][2]) == 2
    assert source.heartbeat_at < observed[0][1] < observed[1][1]

    if fail:
        assert final.heartbeat_at == observed[1][1]
        assert sleep.await_count == settings.embedding_max_retries
        assert final.status == SourceStatus.FAILED
        assert final.retryable
        assert final.error_code == "EMBEDDING_PROVIDER_FAILED"
        assert final.error_message == "Document indexing failed while generating embeddings."
        assert (
            await store.count_unembedded_chunks(source.id, source.workspace_id, source.owner_id) > 0
        )
    else:
        assert final.heartbeat_at > observed[1][1]
        assert final.status == SourceStatus.READY
        assert (
            await store.count_unembedded_chunks(source.id, source.workspace_id, source.owner_id)
            == 0
        )


async def test_deletion_during_embedding_does_not_restore_source(
    offline_settings: Settings,
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()

    class SlowProvider(DeterministicOfflineEmbeddingProvider):
        async def embed_texts(self, texts, *, task_type="document"):
            entered.set()
            await release.wait()
            return await super().embed_texts(texts, task_type=task_type)

    app = create_app(settings=offline_settings, embedding_provider=SlowProvider())
    source = await _stage_ingestion(app)
    store = app.state.phase1_store
    task = asyncio.create_task(
        app.state.ingestion_service.process_source_ingestion(
            source.id, expected_attempt=source.ingestion_attempt
        )
    )
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        await store.mark_source_deleting(source.workspace_id, source.id, "owner")
    finally:
        release.set()
        await task

    assert (await store.get_source_by_id(source.id)).status == SourceStatus.DELETING
    assert all(
        chunk.embedding is None
        for chunk in await store.list_chunks_for_indexing(
            source.id, source.workspace_id, source.owner_id
        )
    )


async def test_google_remote_protocol_error_is_retryable_on_exhaustion() -> None:
    calls = 0
    sleep = AsyncMock()

    def respond(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        raise httpx.RemoteProtocolError("server closed the HTTP stream", request=request)

    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        max_retries=2,
        transport=httpx.MockTransport(respond),
        sleep_fn=sleep,
    )
    with pytest.raises(EmbeddingProviderError) as exc:
        await provider.embed_texts(["scheduling"])
    assert exc.value.retryable
    assert calls == 3
    assert sleep.await_count == 2


async def test_google_retry_after_http_date(monkeypatch) -> None:
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 12, 8, 16, 19, 40, tzinfo=tz)

    monkeypatch.setattr(google_provider, "datetime", FixedClock)
    sleep = AsyncMock()
    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        max_retries=1,
        sleep_fn=sleep,
        transport=httpx.MockTransport(
            lambda _: httpx.Response(429, headers={"Retry-After": "Tue, 08 Dec 2026 16:20:00 GMT"})
        ),
    )
    with pytest.raises(EmbeddingProviderError) as exc:
        await provider.embed_texts(["scheduling"])
    assert exc.value.retry_after_seconds == 20.0
    sleep.assert_awaited_once_with(20.0)


async def test_google_long_retry_after_is_returned_without_an_early_request() -> None:
    calls = 0
    sleep = AsyncMock()

    def respond(_: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(503, headers={"Retry-After": "120"})

    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        transport=httpx.MockTransport(respond),
        sleep_fn=sleep,
    )
    with pytest.raises(EmbeddingProviderError) as exc:
        await provider.embed_texts(["scheduling"])
    assert exc.value.retryable
    assert exc.value.status_code == 503
    assert exc.value.retry_after_seconds == 120
    assert calls == 1
    sleep.assert_not_awaited()


async def test_google_wall_clock_timeout_cancels_blocked_transport() -> None:
    cancelled = asyncio.Event()

    async def respond(_: httpx.Request) -> httpx.Response:
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    provider = GoogleEmbeddingProvider(
        "mock-key",
        "gemini-embedding-001",
        max_retries=0,
        timeout_seconds=0.02,
        transport=httpx.MockTransport(respond),
    )
    async with asyncio.timeout(2):
        with pytest.raises(EmbeddingProviderError) as exc:
            await provider.embed_texts(["scheduling"])
    assert exc.value.retryable
    assert cancelled.is_set()


@pytest.mark.parametrize("late_error", [False, True])
async def test_retry_fences_stalled_embedding_worker(offline_settings, late_error) -> None:
    started = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    calls = 0
    vectors = [[1.0, 0.0], [0.0, 1.0]]

    class StalledProvider(DeterministicOfflineEmbeddingProvider):
        async def embed_texts(self, texts, *, task_type="document"):
            nonlocal calls
            assert task_type == "document"
            call = calls
            calls += 1
            started[call].set()
            await release[call].wait()
            if call == 0 and late_error:
                raise EmbeddingProviderError("Old provider attempt failed.")
            return [vectors[call] + [0.0] * (DIMENSIONS - 2) for _ in texts]

    app = create_app(settings=offline_settings, embedding_provider=StalledProvider())
    source = await _stage_ingestion(app)
    store = app.state.phase1_store
    ingestion = app.state.ingestion_service
    scope = (source.id, source.workspace_id, source.owner_id)
    old_worker = asyncio.create_task(
        ingestion.process_source_ingestion(source.id, expected_attempt=source.ingestion_attempt)
    )
    new_worker = None
    try:
        async with asyncio.timeout(3):
            await started[0].wait()
            before = await store.get_source_by_id(source.id)
            assert before.ingestion_attempt == 1
            assert before.status == SourceStatus.INDEXING
            await asyncio.sleep(0.02)
            assert (await store.get_source_by_id(source.id)).heartbeat_at == before.heartbeat_at
            stale_at = before.heartbeat_at + timedelta(
                seconds=offline_settings.ingestion_stale_timeout_seconds + 1
            )
            assert await run_watchdog_once(
                store, offline_settings, app.state.object_storage, now=stale_at
            ) == (1, 0)
            stale = await store.get_source_by_id(source.id)
            assert stale.status == SourceStatus.FAILED
            assert stale.error_code == "INGESTION_STALE_TIMEOUT"
            assert stale.heartbeat_at == before.heartbeat_at

            tasks = BackgroundTasks()
            retry = await ingestion.retry_source(
                workspace_id=source.workspace_id,
                source_id=source.id,
                owner_id=source.owner_id,
                background_tasks=tasks,
            )
            assert retry.ingestion_attempt == 2
            new_worker = asyncio.create_task(tasks())
            await started[1].wait()
            current = await store.get_source_by_id(source.id)
            assert current.status == SourceStatus.INDEXING
            chunks = await store.list_chunks_for_indexing(*scope)
            assert chunks and all(chunk.embedding is None for chunk in chunks)

            release[0].set()
            await old_worker
            assert await store.get_source_by_id(source.id) == current
            assert await store.list_chunks_for_indexing(*scope) == chunks

            release[1].set()
            await new_worker
            final = await store.get_source_by_id(source.id)
            assert final.status == SourceStatus.READY
            assert final.ingestion_attempt == 2
            assert final.error_code is None
            assert final.heartbeat_at > current.heartbeat_at
            assert all(
                chunk.embedding[:2] == vectors[1]
                for chunk in await store.list_chunks_for_indexing(*scope)
            )
    finally:
        for event in release:
            event.set()
        if new_worker is not None:
            await asyncio.gather(old_worker, new_worker, return_exceptions=True)
        else:
            await asyncio.gather(old_worker, return_exceptions=True)


async def test_reindex_demo_restores_failed_source_with_all_embeddings_stored(
    offline_settings: Settings,
) -> None:
    calls = 0

    class FailingTrackingProvider(DeterministicOfflineEmbeddingProvider):
        async def embed_texts(self, texts, *, task_type="document"):
            nonlocal calls
            calls += 1
            raise AssertionError("embed_texts should not be called when all chunks are embedded")

    app = create_app(settings=offline_settings)
    store = app.state.phase1_store
    workspace_id = UUID(offline_settings.demo_workspace_id)
    async with app.router.lifespan_context(app):
        demo_source = (await store.list_sources(workspace_id, None))[0]
        scope = (demo_source.id, workspace_id, RESERVED_DEMO_OWNER_ID)
        chunks = await store.list_chunks_for_indexing(*scope)
        assert chunks
        assert all(
            chunk.embedding is not None and len(chunk.embedding) == DIMENSIONS for chunk in chunks
        )
        assert await store.count_unembedded_chunks(*scope) == 0

        await store.update_source_progress(
            demo_source.id,
            expected_attempt=demo_source.ingestion_attempt,
            status=SourceStatus.FAILED,
            error_code="INGESTION_INTERRUPTED",
            error_message="Backend restarted before ingestion finished.",
        )

        provider = FailingTrackingProvider()
        assert (
            await reindex_demo_sources(
                store=store,
                embedding_provider=provider,
                settings=offline_settings,
            )
            == 1
        )
        assert calls == 0
        restored = await store.get_source_by_id(demo_source.id)
        assert restored is not None
        assert restored.status == SourceStatus.READY
        assert restored.error_code is None
        assert restored.error_message is None
        assert restored.ingestion_attempt == demo_source.ingestion_attempt + 1
