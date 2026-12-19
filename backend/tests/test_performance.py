from unittest.mock import patch

from app.core.performance import current_stats


async def test_timing_logs_route_template_without_private_data(async_client):
    with patch("app.core.middleware.logging.getLogger") as logger:
        response = await async_client.get("/api/demo/session?private=secret")
    assert response.status_code == 200
    records = [c.args for c in logger.return_value.info.call_args_list if "headers_ms" in c.args[0]]
    assert len(records) == 1
    assert records[0][1].endswith("/demo/session")
    assert "secret" not in str(records)
    assert current_stats.get() is None


async def test_pool_reuses_socket_until_shutdown():
    import asyncio

    import httpx

    from app.providers.http import ProviderPool

    connections = []
    received = []

    async def serve(reader, writer):
        connections.append(writer)
        try:
            while not reader.at_eof():
                received.append(await reader.readuntil(b"\r\n\r\n"))
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nSet-Cookie: x=y\r\n\r\n")
                await writer.drain()
        except asyncio.IncompleteReadError:
            pass
        finally:
            writer.close()

    pool = ProviderPool()
    async with await asyncio.start_server(serve, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        try:
            for _ in range(2):
                async with httpx.AsyncClient(transport=pool) as client:
                    await client.get(f"http://127.0.0.1:{port}")
            assert len(connections) == 1
            assert len(received) == 2 and b"Cookie:" not in received[1]
        finally:
            await pool.shutdown()


def test_pool_probes_idle_connections_and_discards_dead_ones():
    from unittest.mock import Mock

    import pytest
    from sqlalchemy.exc import DisconnectionError

    from app.db.session import _check_idle_connection

    dbapi, record = Mock(), Mock()
    record.info = {"returned_at": 12}
    record.driver_connection.is_closed.return_value = False
    with patch("app.db.session.monotonic", return_value=14):
        _check_idle_connection(dbapi, record, None)
        dbapi.run_async.assert_not_called()
    with patch("app.db.session.monotonic", return_value=20):
        _check_idle_connection(dbapi, record, None)
        dbapi.run_async.assert_called_once()
        dbapi.run_async.side_effect = TimeoutError()
        with pytest.raises(DisconnectionError):
            _check_idle_connection(dbapi, record, None)
    record.driver_connection.is_closed.return_value = True
    with pytest.raises(DisconnectionError):
        _check_idle_connection(dbapi, record, None)


async def test_upload_handoff_fallback_and_batched_progress(offline_settings):
    from io import BytesIO
    from unittest.mock import AsyncMock

    from fastapi import BackgroundTasks, UploadFile

    from app.db.models import DocType, SourceStatus
    from app.main import create_app
    from benchmarks.upload import document

    app = create_app(settings=offline_settings)
    store = app.state.phase1_store
    storage = app.state.object_storage
    service = app.state.ingestion_service
    ws = await store.create_workspace("owner", "Lecture notes")
    storage.get_object_range = AsyncMock(wraps=storage.get_object_range)
    store.reserve_pdf_transfer = AsyncMock(wraps=store.reserve_pdf_transfer)
    store.update_source_progress = AsyncMock(wraps=store.update_source_progress)
    store.list_chunks_for_indexing = AsyncMock(wraps=store.list_chunks_for_indexing)

    async def stage(pages):
        tasks = BackgroundTasks()
        source = await service.upload_source(
            workspace_id=ws.id,
            owner_id=ws.owner_id,
            upload_file=UploadFile(BytesIO(document(pages)), filename="course.pdf"),
            doc_type=DocType.NOTES,
            background_tasks=tasks,
        )
        return source.id, tasks

    first, initial = await stage(120)
    second, overflow = await stage(2)
    await initial()
    storage.get_object_range.assert_not_awaited()
    store.reserve_pdf_transfer.assert_not_awaited()
    store.list_chunks_for_indexing.assert_not_awaited()
    pages = [
        c.kwargs["processed_pages"]
        for c in store.update_source_progress.await_args_list
        if "processed_pages" in c.kwargs and "status" not in c.kwargs
    ]
    assert pages[0] == 1 and pages[-1] == 120 and len(pages) <= 5
    assert (await store.get_source_by_id(first)).status == SourceStatus.READY
    await overflow()
    assert (await store.get_source_by_id(second)).status == SourceStatus.READY
    storage.get_object_range.assert_awaited_once()
    store.reserve_pdf_transfer.assert_awaited_once()
    third, later = await stage(3)
    await later()
    assert (await store.get_source_by_id(third)).status == SourceStatus.READY
    storage.get_object_range.assert_awaited_once()


async def test_embedding_concurrency_and_cancellation(offline_settings):
    import asyncio

    from app.db.models import SourceStatus
    from app.embeddings.protocol import EmbeddingProviderError
    from app.main import create_app
    from tests.test_phase2_embeddings import _stage_ingestion

    started = asyncio.Event()
    cancelled = asyncio.Event()

    class Provider:
        calls = 0

        async def embed_texts(self, texts, *, task_type):
            self.calls += 1
            if self.calls == 1:
                await started.wait()
                raise EmbeddingProviderError("failed first batch")
            started.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

    provider = Provider()
    settings = offline_settings.model_copy(update={"embedding_batch_size": 1})
    app = create_app(settings=settings, embedding_provider=provider)
    source = await _stage_ingestion(app)
    async with asyncio.timeout(3):
        await app.state.ingestion_service.process_source_ingestion(
            source.id, expected_attempt=source.ingestion_attempt
        )
    assert provider.calls == 2 and cancelled.is_set()
    assert (await app.state.phase1_store.get_source_by_id(source.id)).status == SourceStatus.FAILED


async def test_embedding_results_keep_chunk_order_when_second_batch_finishes_first(offline_settings):
    import asyncio

    from app.db.models import SourceStatus
    from app.main import create_app
    from tests.test_phase2_embeddings import _stage_ingestion

    second = asyncio.Event()
    completed = []

    class Provider:
        calls = 0

        async def embed_texts(self, texts, *, task_type):
            index = self.calls
            self.calls += 1
            if index == 0:
                await second.wait()
            elif index == 1:
                second.set()
            completed.append(index)
            vec = [0.0] * offline_settings.embedding_dimensions
            vec[index] = 1.0
            return [vec for _ in texts]

    app = create_app(
        settings=offline_settings.model_copy(update={"embedding_batch_size": 1}),
        embedding_provider=Provider(),
    )
    source = await _stage_ingestion(app)
    async with asyncio.timeout(3):
        await app.state.ingestion_service.process_source_ingestion(
            source.id, expected_attempt=source.ingestion_attempt
        )
    store = app.state.phase1_store
    assert (await store.get_source_by_id(source.id)).status == SourceStatus.READY
    assert completed[:2] == [1, 0]
    chunks = await store.list_chunks_for_indexing(source.id, source.workspace_id, source.owner_id)
    assert len(chunks) == len(completed)
    assert all(c.embedding[i] == 1 for i, c in enumerate(chunks))


async def test_provider_capacity_is_separate_per_origin():
    import httpx

    from app.providers.http import ProviderPool

    pool = ProviderPool()
    with patch("app.providers.http.httpx.AsyncHTTPTransport", autospec=True) as transport:
        for host in ("primary", "fallback", "primary", "search"):
            await pool.handle_async_request(httpx.Request("GET", f"https://{host}.example/"))
        assert transport.call_count == 3
        await pool.shutdown()


async def test_embedding_client_reused_without_leaking_api_key():
    import httpx

    from app.embeddings.google_provider import GoogleEmbeddingProvider

    def respond(request):
        assert request.headers["x-goog-api-key"] == "mock-key"
        return httpx.Response(200, json={"embeddings": [{"values": [1.0, 0.0]}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        provider = GoogleEmbeddingProvider("mock-key", "gemini-embedding-001",
                                           dimensions=2, client=client)
        for _ in range(2):
            assert await provider.embed_texts(["test"]) == [[1.0, 0.0]]
            assert not client.is_closed
            assert "x-goog-api-key" not in client.headers


async def test_queued_embedding_heartbeats_and_rechecks_deletion(offline_settings):
    import asyncio
    from unittest.mock import AsyncMock

    from app.db.models import SourceStatus
    from app.main import create_app
    from tests.test_phase2_embeddings import _stage_ingestion

    provider = AsyncMock()
    app = create_app(
        settings=offline_settings.model_copy(update={"embedding_concurrency": 1}),
        embedding_provider=provider,
    )
    store = app.state.phase1_store
    service = app.state.ingestion_service
    source = await _stage_ingestion(app)
    indexer = service._chunk_indexer
    indexer._heartbeat_interval = 0.01
    async with asyncio.timeout(3):
        async with indexer._slots:
            worker = asyncio.create_task(service.process_source_ingestion(
                source.id, expected_attempt=source.ingestion_attempt
            ))
            while (before := await store.get_source_by_id(source.id)).status != SourceStatus.INDEXING:
                await asyncio.sleep(0)
            while (await store.get_source_by_id(source.id)).heartbeat_at == before.heartbeat_at:
                await asyncio.sleep(0.001)
            await store.mark_source_deleting(source.workspace_id, source.id, "owner")
        await worker
    provider.embed_texts.assert_not_called()
    assert not indexer._slots.locked()
    assert (await store.get_source_by_id(source.id)).status == SourceStatus.DELETING


async def test_capacity_checked_after_pdf_validation(offline_settings, monkeypatch):
    import pytest

    from app.core.errors import AppError
    from app.main import create_app
    from app.services import ingestion
    from tests.test_phase2_embeddings import _stage_ingestion

    app = create_app(settings=offline_settings)
    store = app.state.phase1_store
    run = ingestion.run_in_pymupdf_thread

    async def validate(*args, **kwargs):
        result = await run(*args, **kwargs)
        store.simulated_db_usage_bytes = offline_settings.max_global_db_usage_mb * 1024**2
        return result

    monkeypatch.setattr(ingestion, "run_in_pymupdf_thread", validate)
    with pytest.raises(AppError) as error:
        await _stage_ingestion(app)
    assert error.value.code == "GLOBAL_DB_LIMIT_REACHED"
    assert (await store.get_user_quota_usage("owner")).active_sources == 0


async def test_memory_admission_rechecks_quota_for_new_and_shared_objects():
    import asyncio

    import pytest

    from app.core.errors import AppError
    from app.db.models import DocType
    from app.repositories.memory import InMemoryPhase1Store

    store = InMemoryPhase1Store(max_user_sources=1)
    owner = "owner"
    workspace = await store.create_workspace(owner, "test")
    args = {"workspace_id": workspace.id, "owner_id": owner, "filename": "f.pdf", "doc_type": DocType.NOTES}
    objects = [
        (await store.acquire_or_create_stored_object(
            sha256=k * 64, size_bytes=100, object_key=k
        )).stored_object for k in ("a", "b")
    ]
    results = await asyncio.gather(*(
        store.mark_stored_object_ready_and_create_source(stored_object_id=obj.id, **args)
        for obj in objects
    ), return_exceptions=True)
    errors = [r for r in results if isinstance(r, AppError)]
    assert [e.code for e in errors] == ["USER_SOURCE_QUOTA_EXCEEDED"]
    winner = next(r for r in results if not isinstance(r, BaseException))
    with pytest.raises(AppError) as error:
        await store.create_source_for_existing_object(stored_object_id=winner.stored_object_id, **args)
    assert error.value.code == "USER_SOURCE_QUOTA_EXCEEDED"
    assert (await store.get_user_quota_usage(owner)).active_sources == 1
