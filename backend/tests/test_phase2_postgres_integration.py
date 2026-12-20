from __future__ import annotations

import os

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.db.models import SourceStatus
from app.repositories.postgres import PostgresPhase1Store
from app.repositories.protocols import SourceAbortedError
from tests.test_phase2_hybrid_retrieval import QUERY_VECTOR, _add_source


@pytest.fixture
async def postgres_connection():
    url = os.environ.get("AURA_TEST_POSTGRES_URL")
    if not url:
        pytest.skip("Set AURA_TEST_POSTGRES_URL to a disposable database migrated to head.")

    engine = create_async_engine(url)
    try:
        async with engine.connect() as connection:
            transaction = await connection.begin()
            try:
                sessions = async_sessionmaker(
                    connection,
                    expire_on_commit=False,
                    autoflush=False,
                    join_transaction_mode="create_savepoint",
                )
                yield connection, sessions
            finally:
                await transaction.rollback()
    finally:
        await engine.dispose()


async def test_filtered_hnsw_returns_full_exact_ranking_for_distant_source(
    postgres_connection,
) -> None:
    connection, sessions = postgres_connection
    scan_sizes = []

    class TrackingStore(PostgresPhase1Store):
        async def _fetch_candidates(self, session, stmt):
            rows = await super()._fetch_candidates(session, stmt)
            scan_sizes.append(len(rows))
            return rows

    store = TrackingStore(sessions)
    workspace = await store.create_workspace("hnsw-fixture", "HNSW filtering")
    near_source = await _add_source(store, workspace, "Near.pdf")
    distant_source = await _add_source(store, workspace, "Distant.pdf")
    total = 2_300
    for source, nearest in ((near_source, True), (distant_source, False)):
        await connection.execute(
            text("""
            INSERT INTO chunks (
                workspace_id, source_id, owner_id, ordinal, text, page_start, page_end,
                page_segments_json, extraction_method, embedding, content_sha256
            )
            SELECT :workspace_id, :source_id, :owner_id, ordinal, 'course notes', 1, 1, '[]',
                   'embedded',
                   (ARRAY[similarity, sqrt(1.0 - similarity * similarity)]
                       || array_fill(0.0::float8, ARRAY[766]))::vector,
                   repeat('a', 64)
            FROM (
                SELECT ordinal,
                       CASE WHEN :nearest THEN 1.0 ELSE 0.5 - ordinal / 10000.0 END AS similarity
                FROM generate_series(0, :total - 1) AS ordinal
            ) AS vectors
            """),
            {
                "workspace_id": workspace.id,
                "source_id": source,
                "owner_id": workspace.owner_id,
                "nearest": nearest,
                "total": total,
            },
        )

    # Encourage HNSW for the indexable ordering and force a short candidate scan.
    await connection.execute(text("ANALYZE chunks"))
    await connection.execute(text("SET LOCAL enable_seqscan = off"))
    await connection.execute(text("SET LOCAL enable_sort = off"))
    await connection.execute(text("SET LOCAL hnsw.ef_search = 1"))
    await connection.execute(text("SET LOCAL hnsw.max_scan_tuples = 1"))

    ready = await store.get_source_by_id(distant_source)
    assert ready is not None and ready.status == SourceStatus.READY
    rows = await store.search_dense_chunks(
        workspace.id,
        workspace.owner_id,
        QUERY_VECTOR,
        source_ids=[distant_source],
        limit=30,
    )
    assert len(rows) == 30
    assert all(row.source_id == distant_source for row in rows)
    assert [row.ordinal for row in rows] == list(range(30))
    assert [row.raw_score for row in rows] == pytest.approx(
        [0.5 - offset / 10000.0 for offset in range(30)], abs=1e-6
    )
    if len(scan_sizes) == 2:
        assert scan_sizes[0] < 30
    print(f"Scoped PostgreSQL scan row counts: {scan_sizes}")


async def test_postgres_embedding_writes_are_scoped_and_fenced(postgres_connection) -> None:
    _, sessions = postgres_connection
    store = PostgresPhase1Store(sessions)
    workspace = await store.create_workspace("fence-fixture", "Fenced writes")
    source = await _add_source(
        store,
        workspace,
        "Notes.pdf",
        status=SourceStatus.INDEXING,
        texts=["scheduling", "deadlocks"],
        vectors=[None, None],
    )
    scope = (source, workspace.id, workspace.owner_id)
    first, second = await store.list_chunks_for_indexing(*scope)
    await store.update_source_progress(
        source, expected_attempt=1, status=SourceStatus.FAILED, retryable=True
    )
    retry = await store.reset_source_for_retry(workspace.id, source, workspace.owner_id)
    assert retry is not None and retry.ingestion_attempt == 2
    await store.update_source_progress(source, expected_attempt=2, status=SourceStatus.INDEXING)
    with pytest.raises(SourceAbortedError):
        await store.update_chunk_embeddings(*scope, [(first.id, QUERY_VECTOR)], expected_attempt=1)
    with pytest.raises(SourceAbortedError):
        await store.update_chunk_embeddings(
            source, workspace.id, "another-user", [(first.id, QUERY_VECTOR)], expected_attempt=2
        )
    assert await store.count_unembedded_chunks(*scope) == 2
    assert (
        await store.update_chunk_embeddings(
            *scope, [(first.id, QUERY_VECTOR), (second.id, QUERY_VECTOR)], expected_attempt=2
        )
        == 2
    )
    assert await store.count_unembedded_chunks(*scope) == 0


async def test_postgres_transfer_limit(postgres_connection):
    _, sessions = postgres_connection
    store = PostgresPhase1Store(sessions)
    assert not await store.reserve_pdf_transfer(202601, 11, 10)
    assert await store.reserve_pdf_transfer(202601, 6, 10)
    assert not await store.reserve_pdf_transfer(202601, 5, 10)
    assert await store.reserve_pdf_transfer(202601, 4, 10)


async def test_final_source_quota_rechecked_at_commit(postgres_connection):
    from app.core.errors import AppError

    _, sessions = postgres_connection
    store = PostgresPhase1Store(sessions, max_user_sources=1)
    first = await store.create_workspace("quota-fixture", "First")
    second = await store.create_workspace("quota-fixture", "Second")
    await _add_source(store, first, "First.pdf")
    with pytest.raises(AppError) as error:
        await _add_source(store, second, "Second.pdf")
    assert error.value.code == "USER_SOURCE_QUOTA_EXCEEDED"


async def test_source_reads_one_query_and_owner_scoped(postgres_connection):
    from sqlalchemy import event

    connection, sessions = postgres_connection
    store = PostgresPhase1Store(sessions)
    ws = await store.create_workspace("owner", "Sources")
    assert await store.list_accessible_sources(ws.id, "owner") == []
    source = await _add_source(store, ws, "test.pdf")
    assert await store.list_accessible_sources(ws.id, None) is None
    assert await store.list_accessible_sources(ws.id, "other") is None
    assert await store.get_source(ws.id, source, "other") is None
    assert await store.get_workspace(ws.id, "other") is None
    queries = []

    @event.listens_for(connection.sync_connection, "before_cursor_execute")
    def record(conn, cursor, statement, *args):
        if statement.startswith("SELECT"):
            queries.append(statement)

    assert (await store.get_workspace(ws.id, "owner")).storage_used_bytes == 100
    assert (await store.get_source(ws.id, source, "owner")).filename == "test.pdf"
    assert [s.id for s in await store.list_accessible_sources(ws.id, "owner")] == [source]
    assert len(queries) == 3


async def test_database_requires_matching_model(postgres_connection, offline_settings):
    from app.embeddings.factory import check_embedding_model
    from app.embeddings.hosted_static import MODEL_ID

    conn, _ = postgres_connection
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    @asynccontextmanager
    async def connect():
        yield conn

    engine = SimpleNamespace(connect=connect)
    static = offline_settings.model_copy(
        update={"embedding_provider": "hosted_static", "embedding_model": MODEL_ID}
    )
    await check_embedding_model(engine, offline_settings)
    with pytest.raises(RuntimeError):
        await check_embedding_model(engine, static)
    await conn.exec_driver_sql("CREATE SCHEMA aura_embedding")
    await conn.exec_driver_sql(f"COMMENT ON SCHEMA aura_embedding IS '{MODEL_ID}'")
    await check_embedding_model(engine, static)
    with pytest.raises(RuntimeError):
        await check_embedding_model(engine, offline_settings)


async def test_restart_and_direct_upload(postgres_connection, offline_settings):
    from contextlib import asynccontextmanager
    from hashlib import sha256
    from types import SimpleNamespace
    from uuid import uuid4

    from app.core.errors import AppError
    from app.embeddings.protocol import EmbeddingProviderError
    from app.services.enrichment import Enrichment
    from app.services.transfers import prepare, receive
    from app.storage.memory import InMemoryObjectStorage

    conn, sessions = postgres_connection

    class Engine:
        @asynccontextmanager
        async def begin(self):
            async with conn.begin_nested():
                yield conn

        connect = begin

    class Provider:
        fail = True

        async def embed_texts(self, texts, **kwargs):
            if self.fail:
                self.fail = False
                raise EmbeddingProviderError("Quota", retry_after_seconds=120)
            return [QUERY_VECTOR] * len(texts)

    store = PostgresPhase1Store(sessions, enrichment=True)
    ws = await store.create_workspace("one", "test")
    source = await _add_source(
        store, ws, "a.pdf", texts=["chunk"] * 17, vectors=[QUERY_VECTOR] * 17
    )
    provider = Provider()
    engine = Engine()
    job = Enrichment(engine, provider)
    assert await job.batch()
    assert await conn.scalar(text("SELECT failures FROM enrichment_jobs")) == 1
    assert not await job.batch()
    await conn.execute(text("UPDATE enrichment_jobs SET due=now()"))
    assert await job.batch()
    assert await job.query(ws.id, "one", [source], "q") is None
    assert await Enrichment(engine, provider).batch()
    assert await job.query(ws.id, "two", [source], "q") is None
    assert await job.query(ws.id, "one", [source, uuid4()], "q") is None
    assert await job.query(ws.id, "one", [source], "q") == QUERY_VECTOR
    assert await store.search_dense_chunks(
        ws.id, "one", QUERY_VECTOR, source_ids=[source], limit=1, enriched=True
    )
    provider.fail = True
    assert await job.query(ws.id, "one", [source], "q") is None

    class Storage(InMemoryObjectStorage):
        def sign_upload(self, key, size):
            return key

    state = SimpleNamespace(
        db_engine=engine,
        phase1_store=store,
        object_storage=Storage(),
        settings=offline_settings.model_copy(update={"direct_upload_enabled": True}),
    )
    data = b"test"
    for case in ["ok", "digest", "expired"]:
        plan = await prepare(state, ws.id, "one", 4, sha256(data).hexdigest())
        await state.object_storage.put_object(plan["url"], data if case != "digest" else b"fake")
        with pytest.raises(AppError):
            await receive(state, ws.id, "two", plan["ticket"], "a.pdf")
        if case == "expired":
            await conn.execute(text("UPDATE upload_tickets SET expires=now()"))
        if case == "ok":
            assert (
                await (await receive(state, ws.id, "one", plan["ticket"], "a.pdf")).read() == data
            )
        with pytest.raises(AppError):
            await receive(state, ws.id, "one", plan["ticket"], "a.pdf")

    class TimeoutProvider:
        async def embed_texts(self, texts, **kwargs):
            raise TimeoutError

    assert await Enrichment(engine, TimeoutProvider()).query(ws.id, "one", [source], "q") is None
    original = await conn.scalar(
        text(
            "SELECT sha256 FROM stored_objects WHERE id=(SELECT stored_object_id FROM source_documents WHERE id=:id)"
        ),
        {"id": source},
    )
    other = await store.create_workspace("two", "other")
    own = await prepare(state, ws.id, "one", 100, original)
    unrelated = await prepare(state, other.id, "two", 100, original)
    assert own["url"] is None
    assert unrelated["url"] is not None
    with pytest.raises(AppError):
        await receive(state, other.id, "one", own["ticket"], "a.pdf")
    await conn.execute(text("DELETE FROM source_documents WHERE id=:id"), {"id": source})
    assert (
        await conn.scalar(
            text("SELECT count(*) FROM enrichment_jobs WHERE source_id=:id"), {"id": source}
        )
        == 0
    )
    with pytest.raises(AppError):
        await receive(state, ws.id, "one", own["ticket"], "a.pdf")

    from asyncio import Semaphore

    from fastapi import BackgroundTasks

    from app.services.ingestion import IngestionService
    from app.services.transfers import sweep_once
    from tests.test_phase1_quotas_and_dedup import _valid_pdf

    content = _valid_pdf()
    digest = sha256(content).hexdigest()
    first = await prepare(state, ws.id, "one", len(content), digest)
    duplicate = await prepare(state, other.id, "two", len(content), digest)
    storage = state.object_storage
    service = IngestionService(
        store=store,
        object_storage=storage,
        settings=state.settings,
        ocr_engine=None,
        ocr_semaphore=Semaphore(),
        chunk_indexer=None,
    )
    for plan, space in [(first, ws), (duplicate, other)]:
        await storage.put_object(plan["url"], content)
        verified = await receive(state, space.id, space.owner_id, plan["ticket"], "file.pdf")
        record = await service.upload_source(
            workspace_id=space.id,
            owner_id=space.owner_id,
            upload_file=verified,
            doc_type="notes",
            background_tasks=BackgroundTasks(),
        )
        assert record.object_key == first["url"]
    assert storage.put_calls == 5
    await conn.execute(text("UPDATE upload_tickets SET expires=now()-interval '10 minutes'"))
    await sweep_once(engine, storage)
    assert await storage.head_object(first["url"])
    assert not await storage.head_object(duplicate["url"])
    assert await conn.scalar(text("SELECT count(*) FROM upload_tickets")) == 0
    with pytest.raises(AppError):
        await store.acquire_or_create_stored_object(
            sha256=digest, size_bytes=len(content), object_key=duplicate["url"]
        )

    import gzip

    from app.services.transfers import unpack

    raw = b"%PDF-" + b"z" * (2**20)
    zipped = gzip.compress(raw)
    with pytest.raises(AppError):
        unpack(zipped, len(raw) - 1)
    with pytest.raises(AppError):
        unpack(zipped + b"extra", len(raw))
    for payload, count in [(zipped, 1), (raw, 2)]:
        plan = await prepare(
            state, ws.id, "one", len(raw), sha256(raw).hexdigest(), len(payload), count
        )
        width = (len(payload) + count - 1) // count
        for i, path in enumerate(plan["urls"]):
            await storage.put_object(path, payload[i * width : (i + 1) * width])
        upload = await receive(state, ws.id, "one", plan["ticket"], "file.pdf")
        assert upload.data == raw and upload.direct_key is None
        await conn.execute(text("UPDATE upload_tickets SET expires=now()-interval '10 minutes'"))
        await sweep_once(engine, storage)
        for path in plan["urls"]:
            assert not await storage.head_object(path)
    await conn.execute(text("UPDATE pdf_transfer_usage SET reserved_bytes=99999999999"))
    assert await prepare(state, ws.id, "one", len(raw), sha256(raw).hexdigest()) is None
