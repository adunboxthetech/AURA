from __future__ import annotations

import json
from array import array
from contextlib import asynccontextmanager
from dataclasses import replace
from hashlib import sha256
from uuid import UUID, uuid4

import pytest
from sqlalchemy.dialects.postgresql.asyncpg import dialect
from sqlalchemy.exc import DBAPIError

from app.core.config import RESERVED_DEMO_OWNER_ID, SCHEMA_EMBEDDING_DIMENSIONS
from app.core.errors import AppError
from app.db.models import ChunkContentType, DocType, ExtractionMethod, Message, SourceStatus
from app.embeddings.offline_provider import DeterministicOfflineEmbeddingProvider
from app.main import create_app
from app.repositories.memory import InMemoryPhase1Store
from app.repositories.postgres import PostgresPhase1Store, _compound_topics
from app.repositories.protocols import ChunkCreate
from app.retrieval.rrf import RetrievalTraceItem, fuse_reciprocal_rank
from app.retrieval.service import HybridRetrievalService, filter_trace_for_owner
from app.services.reindex_demo import reindex_demo_sources

DIMENSIONS = SCHEMA_EMBEDDING_DIMENSIONS
QUERY_VECTOR = [1.0, 0.0] + [0.0] * (DIMENSIONS - 2)
TRACE_FIELDS = {
    "chunk_id",
    "source_name",
    "page_start",
    "dense_rank",
    "lexical_rank",
    "rrf_score",
    "extraction_method",
}


class QueryProvider:
    dimensions = DIMENSIONS

    def __init__(self):
        self.queries = []

    async def embed_texts(self, texts, *, task_type="document"):
        assert task_type == "query"
        self.queries.extend(texts)
        return [QUERY_VECTOR] * len(texts)


async def _add_source(
    store, workspace, name, *, status=SourceStatus.READY, doc_type=DocType.NOTES, texts=(), vectors=(),
):
    digest = sha256(uuid4().bytes).hexdigest()
    acquired = await store.acquire_or_create_stored_object(
        sha256=digest, object_key=f"objects/{digest}.pdf", size_bytes=100
    )
    source = await store.mark_stored_object_ready_and_create_source(
        stored_object_id=acquired.stored_object.id,
        workspace_id=workspace.id,
        owner_id=workspace.owner_id,
        filename=name,
        doc_type=doc_type,
    )
    chunks = []
    for i, (text, embedding) in enumerate(zip(texts, vectors, strict=True)):
        method = ExtractionMethod.EMBEDDED if i != 1 else ExtractionMethod.OCR
        chunks.append(
            ChunkCreate(
                ordinal=i,
                text=text,
                section_heading=None,
                content_type=ChunkContentType.TEXT,
                page_start=i + 1,
                page_end=i + 1,
                page_segments_json=[
                    {"page_number": i + 1, "text": text, "extraction_method": method}
                ],
                extraction_method=method,
                content_sha256=sha256(text.encode()).hexdigest(),
                embedding=embedding,
            )
        )
    await store.replace_source_chunks(
        source.id,
        workspace.id,
        workspace.owner_id,
        chunks,
        expected_attempt=source.ingestion_attempt,
    )
    await store.update_source_progress(
        source.id, expected_attempt=source.ingestion_attempt, status=status
    )
    return source.id


@pytest.fixture
async def corpus(offline_settings):
    store = InMemoryPhase1Store()
    workspace = await store.create_workspace("alice", "Operating Systems")
    provider = QueryProvider()
    retrieval = HybridRetrievalService(
        store=store,
        embedding_provider=provider,
        settings=offline_settings.model_copy(update={"dense_candidate_limit": 2}),
    )
    first = await _add_source(
        store,
        workspace,
        "Lecture notes.pdf",
        texts=["context switching", "scheduling", "scheduling scheduling scheduling"],
        vectors=[
            QUERY_VECTOR,
            [0.8, 0.6] + [0.0] * (DIMENSIONS - 2),
            [0.0, 1.0] + [0.0] * (DIMENSIONS - 2),
        ],
    )
    return store, workspace, provider, retrieval, first


async def test_exact_rrf_trace_and_storage_footprint(corpus) -> None:
    store, workspace, provider, retrieval, source = corpus
    result = await retrieval.retrieve(
        workspace_id=workspace.id, owner_id="alice", query=" scheduling "
    )
    assert provider.queries == ["scheduling"]
    assert result.selected_source_ids == [source]
    chunks = await store.list_chunks_for_indexing(source, workspace.id, workspace.owner_id)
    singles = sorted((chunks[0], chunks[2]), key=lambda chunk: str(chunk.id))
    assert [item.chunk_id for item in result.chunks] == [
        chunks[1].id,
        *(chunk.id for chunk in singles),
    ]
    by_text = {item.text: item for item in result.chunks}
    overlap = by_text["scheduling"]
    dense_only = by_text["context switching"]
    lexical_only = by_text["scheduling scheduling scheduling"]
    assert (overlap.dense_rank, overlap.lexical_rank, overlap.rrf_score) == (2, 2, 2 / 62)
    assert (dense_only.dense_rank, dense_only.lexical_rank, dense_only.rrf_score) == (
        1,
        None,
        1 / 61,
    )
    assert (lexical_only.dense_rank, lexical_only.lexical_rank, lexical_only.rrf_score) == (
        None,
        1,
        1 / 61,
    )
    assert result.chunks[0].page_segments_json[0]["page_number"] == 2
    assert result.chunks[0].source_id == source
    assert result.chunks[0].source_name == "Lecture notes.pdf"

    trace = [item.model_dump() for item in result.retrieval_trace]
    assert all(item.keys() == TRACE_FIELDS for item in trace)
    assert [item["extraction_method"] for item in trace] == ["ocr", "embedded", "embedded"]
    assert len(json.dumps(trace, separators=(",", ":")).encode()) < 256 * len(trace)
    assert filter_trace_for_owner(result.chunks, workspace, "bob", allow_demo=True) == []
    no_trace = await retrieval.retrieve(
        workspace_id=workspace.id, owner_id="alice", query="scheduling", include_trace=False
    )
    assert no_trace.chunks == result.chunks
    assert no_trace.retrieval_trace == []

    payload = array("f", chunks[0].embedding)
    assert payload.itemsize == 4
    assert len(payload.tobytes()) == DIMENSIONS * 4 == 3072


async def test_rrf_ties_use_best_rank_then_chunk_id(corpus) -> None:
    store, workspace, _, _, source = corpus
    dense = await store.search_dense_chunks(
        workspace.id, "alice", QUERY_VECTOR, source_ids=[source], limit=2
    )
    lexical = await store.search_lexical_chunks(
        workspace.id, "alice", "scheduling", source_ids=[source], limit=1
    )
    results = fuse_reciprocal_rank(dense[:1], lexical, top_k=1)
    assert [c.chunk_id for c in results] == [min(dense[0].chunk_id, lexical[0].chunk_id, key=str)]
    assert fuse_reciprocal_rank(dense, lexical, top_k=0) == []


async def test_ownership_readiness_and_source_selection(corpus) -> None:
    store, workspace, provider, retrieval, source = corpus
    second = await _add_source(
        store, workspace, "Tutorial.pdf", texts=["scheduling"], vectors=[QUERY_VECTOR]
    )
    blocked = [
        await _add_source(
            store,
            workspace,
            f"{status.value}.pdf",
            status=status,
            texts=["scheduling scheduling"],
            vectors=[QUERY_VECTOR],
        )
        for status in (
            SourceStatus.PENDING,
            SourceStatus.PARSING,
            SourceStatus.INDEXING,
            SourceStatus.FAILED,
            SourceStatus.DELETING,
        )
    ]
    foreign_workspace = await store.create_workspace("bob", "Other owner")
    other_workspace = await store.create_workspace("alice", "Other workspace")
    foreign = await _add_source(store, foreign_workspace, "Private.pdf")
    elsewhere = await _add_source(store, other_workspace, "Other.pdf")
    with pytest.raises(AppError) as exc:
        await retrieval.retrieve(workspace_id=workspace.id, owner_id="bob", query="scheduling")
    assert (exc.value.status_code, exc.value.code) == (404, "WORKSPACE_NOT_FOUND")
    assert provider.queries == []

    for selection in (None, []):
        result = await retrieval.retrieve(
            workspace_id=workspace.id,
            owner_id="alice",
            query="scheduling",
            selected_source_ids=selection,
        )
        assert set(result.selected_source_ids) == {source, second}
        assert {chunk.source_id for chunk in result.chunks} == {source, second}

    subset = await retrieval.retrieve(
        workspace_id=workspace.id,
        owner_id="alice",
        query="scheduling",
        selected_source_ids=[second, second],
    )
    assert subset.selected_source_ids == [second]
    assert [c.source_id for c in subset.chunks] == [second]

    for nonready_source in blocked:
        mixed = await retrieval.retrieve(
            workspace_id=workspace.id,
            owner_id="alice",
            query="scheduling",
            selected_source_ids=[source, nonready_source],
        )
        assert mixed.selected_source_ids == [source]
        assert {chunk.source_id for chunk in mixed.chunks} == {source}

    only_indexing = await retrieval.retrieve(
        workspace_id=workspace.id,
        owner_id="alice",
        query="scheduling",
        selected_source_ids=[blocked[2]],
    )
    assert only_indexing.selected_source_ids == only_indexing.chunks == []

    valid_query_count = len(provider.queries)
    for source_id in [foreign, elsewhere, uuid4()]:
        with pytest.raises(AppError) as exc:
            await retrieval.retrieve(
                workspace_id=workspace.id,
                owner_id="alice",
                query="scheduling",
                selected_source_ids=[source, source_id],
            )
        assert (exc.value.status_code, exc.value.code, exc.value.message) == (
            422,
            "INVALID_SOURCE_SELECTION",
            "One or more selected sources are invalid.",
        )
    assert len(provider.queries) == valid_query_count

    mixed_ids = [source, second, foreign, elsewhere, *blocked]
    dense = await store.search_dense_chunks(
        workspace.id, "alice", QUERY_VECTOR, source_ids=mixed_ids, limit=30
    )
    lexical = await store.search_lexical_chunks(
        workspace.id, "alice", "scheduling", source_ids=mixed_ids, limit=30
    )
    assert {chunk.source_id for chunk in dense} == {source, second}
    assert {chunk.source_id for chunk in lexical} == {source, second}
    assert (
        await store.search_lexical_chunks(
            workspace.id, "alice", "the ?  ", source_ids=mixed_ids, limit=30
        )
        == []
    )


async def test_queries_are_validated_before_provider_calls(corpus) -> None:
    store, _, provider, retrieval, _ = corpus
    empty = await store.create_workspace("alice", "Empty workspace")
    blank = await store.create_workspace("alice", "Blank query")
    result = await retrieval.retrieve(workspace_id=empty.id, owner_id="alice", query="scheduling")
    assert result.chunks == result.retrieval_trace == result.selected_source_ids == []
    with pytest.raises(AppError) as exc:
        await retrieval.retrieve(workspace_id=blank.id, owner_id="alice", query=" \n ")
    assert (exc.value.status_code, exc.value.code) == (422, "EMPTY_QUERY")
    assert provider.queries == []


async def test_startup_embeds_demo_and_limits_retrieval_to_demo_chunks(offline_settings) -> None:
    app = create_app(settings=offline_settings)
    store = app.state.phase1_store
    owned = await store.create_workspace("alice", "Private coursework")
    private = await _add_source(
        store, owned, "Private notes.pdf", texts=["Deadlock avoidance"], vectors=[QUERY_VECTOR]
    )
    workspace_id = UUID(offline_settings.demo_workspace_id)
    async with app.router.lifespan_context(app):
        for owner in (None, "alice"):
            result = await app.state.retrieval_service.retrieve(
                workspace_id=workspace_id, owner_id=owner, query="deadlock banker algorithm"
            )
            assert result.chunks and result.retrieval_trace
            assert {chunk.owner_id for chunk in result.chunks} == {RESERVED_DEMO_OWNER_ID}
            assert any(
                chunk.lexical_rank is not None and chunk.dense_rank is not None
                for chunk in result.chunks
            )
            for source_id in result.selected_source_ids:
                assert (
                    await store.count_unembedded_chunks(
                        source_id, workspace_id, RESERVED_DEMO_OWNER_ID
                    )
                    == 0
                )
        with pytest.raises(AppError, match="One or more selected sources"):
            await app.state.retrieval_service.retrieve(
                workspace_id=workspace_id,
                owner_id="alice",
                query="deadlock",
                selected_source_ids=[private],
            )
        with pytest.raises(AppError) as exc:
            await app.state.retrieval_service.retrieve(
                workspace_id=workspace_id,
                owner_id="alice",
                query="deadlock",
                allow_demo=False,
            )
        assert exc.value.code == "WORKSPACE_NOT_FOUND"


async def test_startup_marks_legacy_ready_source_with_missing_embeddings_retryable(corpus) -> None:
    store, workspace, _, retrieval, current = corpus
    legacy = await _add_source(
        store, workspace, "Phase 1.pdf", texts=["scheduling"], vectors=[None]
    )
    await store.reconcile_interrupted_on_startup()
    record = await store.get_source_by_id(legacy)
    assert record.status == SourceStatus.FAILED
    assert record.error_code == "EMBEDDING_REINDEX_REQUIRED"
    assert record.retryable
    result = await retrieval.retrieve(
        workspace_id=workspace.id, owner_id="alice", query="scheduling"
    )
    assert result.selected_source_ids == [current]


def test_compound_search_keeps_topics_intact_and_respects_web_search_syntax():
    assert _compound_topics("Compare page replacement policies & explain Belady's Anomaly") == (
        "page replacement policies",
        "Belady's Anomaly",
    )
    assert _compound_topics("Describe  round robin AND define Banker’s algorithm") == (
        "round robin",
        "Banker's algorithm",
    )
    for question in (
        "What is Belady's anomaly under FIFO replacement?",
        "Compare FIFO and LRU",
        'Compare "round robin" & explain CPU scheduling',
        "Compare page faults OR misses & explain virtual memory",
        "Compare page faults & explain virtual memory -paging",
    ):
        assert _compound_topics(question) == ()


@pytest.mark.parametrize("scan", ["full", "short", "unsupported"])
async def test_postgres_search_uses_scoped_sql_and_exact_fallback(corpus, scan) -> None:
    store, workspace, _, _, source = corpus
    candidates = await store.search_dense_chunks(
        workspace.id, "alice", QUERY_VECTOR, source_ids=[source], limit=3
    )
    executed = []

    class UnknownParameter(Exception):
        sqlstate = "42704"

    class Session:
        savepoint_rolled_back = False

        @asynccontextmanager
        async def begin_nested(self):
            try:
                yield
            except DBAPIError:
                self.savepoint_rolled_back = True
                raise

        async def execute(self, stmt):
            assert str(stmt) == "SET LOCAL hnsw.iterative_scan = strict_order"
            executed.append(str(stmt))
            if scan == "unsupported":
                raise DBAPIError(str(stmt), None, UnknownParameter(), False)

    session = Session()

    class Sessions:
        @asynccontextmanager
        async def begin(self):
            yield session

        __call__ = begin

    class StatementCapture(PostgresPhase1Store):
        async def get_workspace(self, *args, **kwargs):
            return await store.get_workspace(*args, **kwargs)

        async def _fetch_candidates(self, query_session, stmt):
            assert query_session is session
            compiled = stmt.compile(dialect=dialect())
            executed.append(compiled)
            if scan == "short" and len(executed) == 2:
                return candidates[:1]
            return candidates

    pg = StatementCapture(Sessions())
    dense = await pg.search_dense_chunks(
        workspace.id, "alice", QUERY_VECTOR, source_ids=[source], limit=3
    )
    assert dense == candidates
    assert len(executed) == (3 if scan == "short" else 2)
    assert session.savepoint_rolled_back == (scan == "unsupported")
    dense_sql = str(executed[-1])
    assert ("+ 0.0" in dense_sql.split("ORDER BY", 1)[1]) == (scan != "full")

    query = 'round robin OR "page faults" -paging'
    await pg.search_lexical_chunks(workspace.id, "alice", query, source_ids=[source], limit=3)
    for compiled, term, clauses in [
        (executed[-2], QUERY_VECTOR, (" <=> ", "chunks.embedding IS NOT NULL", " ASC")),
        (executed[-1], query, (" @@ ", "websearch_to_tsquery", "ts_rank_cd", " DESC")),
    ]:
        sql = str(compiled)
        for fragment in (
            "JOIN source_documents",
            "chunks.workspace_id =",
            "chunks.owner_id =",
            "source_documents.status =",
            "chunks.source_id IN",
            "chunks.id ASC",
            "LIMIT",
            *clauses,
        ):
            assert fragment in sql
        assert "alice" in compiled.params.values()
        assert query not in sql
        assert term in compiled.params.values()


async def test_trace_jsonb_payload_and_visibility(corpus, offline_settings) -> None:
    _, workspace, _, retrieval, _ = corpus
    result = await retrieval.retrieve(
        workspace_id=workspace.id, owner_id="alice", query="scheduling"
    )
    payload = [item.model_dump(mode="json") for item in result.retrieval_trace]
    message = Message(retrieval_trace_json=payload)
    jsonb = Message.__table__.c.retrieval_trace_json.type.dialect_impl(dialect())
    encode = jsonb.bind_processor(dialect())
    json_payload = json.loads(encode(message.retrieval_trace_json))
    assert all(item.keys() == TRACE_FIELDS for item in json_payload)
    assert [
        RetrievalTraceItem.model_validate(item) for item in json_payload
    ] == result.retrieval_trace
    assert filter_trace_for_owner(result.chunks, workspace, "bob", allow_demo=True) == []

    app = create_app(settings=offline_settings)
    demo_id = UUID(offline_settings.demo_workspace_id)
    async with app.router.lifespan_context(app):
        demo = await app.state.retrieval_service.retrieve(
            workspace_id=demo_id, owner_id=None, query="process scheduling"
        )
        demo_workspace = await app.state.phase1_store.get_workspace(demo_id, None)
        assert demo.retrieval_trace
        injected = replace(result.chunks[0], workspace_id=demo_id)
        assert (
            filter_trace_for_owner(
                [injected, *demo.chunks],
                demo_workspace,
                None,
                allow_demo=True,
            )
            == demo.retrieval_trace
        )
        assert filter_trace_for_owner(demo.chunks, demo_workspace, None, allow_demo=False) == []


@pytest.mark.parametrize("status", [SourceStatus.READY, SourceStatus.FAILED])
async def test_reindex_recovers_legacy_demo_source(offline_settings, status) -> None:
    app = create_app(settings=offline_settings)
    store = app.state.phase1_store
    workspace_id = UUID(offline_settings.demo_workspace_id)
    async with app.router.lifespan_context(app):
        demo_source = (await store.list_sources(workspace_id, None))[0]
        scope = (demo_source.id, workspace_id, RESERVED_DEMO_OWNER_ID)
        chunks = await store.list_chunks_for_indexing(*scope)
        await store.replace_source_chunks(
            *scope,
            [
                ChunkCreate(
                    ordinal=chunk.ordinal,
                    text=chunk.text,
                    section_heading=chunk.section_heading,
                    content_type=chunk.content_type,
                    page_start=chunk.page_start,
                    page_end=chunk.page_end,
                    page_segments_json=chunk.page_segments_json,
                    extraction_method=chunk.extraction_method,
                    content_sha256=chunk.content_sha256,
                )
                for chunk in chunks
            ],
            expected_attempt=demo_source.ingestion_attempt,
        )
        await store.update_source_progress(
            demo_source.id,
            expected_attempt=demo_source.ingestion_attempt,
            status=status,
            error_code="EMBEDDINGS_MISSING" if status == SourceStatus.FAILED else None,
        )
        assert await store.count_unembedded_chunks(*scope) == len(chunks) > 0
        provider = DeterministicOfflineEmbeddingProvider()
        assert (
            await reindex_demo_sources(
                store=store,
                embedding_provider=provider,
                settings=offline_settings,
            )
            == 1
        )
        ready = await store.get_source_by_id(demo_source.id)
        assert ready.status == SourceStatus.READY
        assert ready.error_code is None
        assert ready.ingestion_attempt == demo_source.ingestion_attempt + 1
        assert await store.count_unembedded_chunks(*scope) == 0
        assert (
            await reindex_demo_sources(
                store=store,
                embedding_provider=provider,
                settings=offline_settings,
            )
            == 0
        )
