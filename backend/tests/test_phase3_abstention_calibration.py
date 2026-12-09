from __future__ import annotations

from uuid import UUID, uuid4

from app.core.config import DEMO_WORKSPACE_ID, Settings
from app.db.models import ChunkContentType, ExtractionMethod
from app.embeddings.offline_provider import DeterministicOfflineEmbeddingProvider
from app.providers.router import FailoverLLMRouter
from app.repositories.memory import InMemoryPhase1Store
from app.retrieval.rrf import FusedChunk
from app.retrieval.service import HybridRetrievalService
from app.services.demo_seed import seed_offline_demo_corpus
from app.services.qa_service import DEFAULT_ABSTENTION_THRESHOLD, QAService
from app.storage.memory import InMemoryObjectStorage

_ANSWERABLE_DEV_QUERIES = [
    "Why does Belady's anomaly happen in FIFO page replacement?",
    "How does Shortest Job First affect average waiting time?",
    "How does Round Robin guarantee fair response times with time quantum?",
    "Why does LRU avoid Belady's anomaly as a stack algorithm?",
    "When is a state considered safe in Banker's algorithm?",
]

_UNANSWERABLE_DEV_QUERIES = [
    "What Kubernetes horizontal pod autoscaling metrics are configured?",
    "How does React Fiber schedule concurrent rendering lanes?",
    "How does PostgreSQL autovacuum prevent transaction ID wraparound?",
    "How are multi-head self-attention projections scaled in Transformers?",
    "What GraphQL federation directives resolve entity keys?",
]


def _make_fused_chunk(
    *,
    dense_rank: int | None,
    lexical_rank: int | None,
    dense_similarity: float | None,
) -> FusedChunk:
    rrf_k = 60
    score = (1.0 / (rrf_k + dense_rank) if dense_rank is not None else 0.0) + (
        1.0 / (rrf_k + lexical_rank) if lexical_rank is not None else 0.0
    )
    return FusedChunk(
        chunk_id=uuid4(),
        source_id=uuid4(),
        source_name="Notes.pdf",
        workspace_id=uuid4(),
        owner_id="alice",
        text="Operating systems notes.",
        section_heading=None,
        content_type=ChunkContentType.TEXT,
        page_start=1,
        page_end=1,
        page_segments_json=[],
        extraction_method=ExtractionMethod.EMBEDDED,
        dense_rank=dense_rank,
        lexical_rank=lexical_rank,
        rrf_score=score,
        dense_similarity=dense_similarity,
    )


async def test_phase3_dev_corpus_abstention_calibration() -> None:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        rrf_k=60,
    )
    store = InMemoryPhase1Store()
    storage = InMemoryObjectStorage()
    await seed_offline_demo_corpus(store=store, object_storage=storage, settings=settings)

    embedding_provider = DeterministicOfflineEmbeddingProvider(settings.embedding_dimensions)
    retrieval = HybridRetrievalService(
        store=store, embedding_provider=embedding_provider, settings=settings
    )
    qa = QAService(
        store=store,
        retrieval_service=retrieval,
        settings=settings,
        llm_router=FailoverLLMRouter.from_settings(settings),
    )

    workspace_id = UUID(DEMO_WORKSPACE_ID)
    answerable_top_scores: list[float] = []
    for query in _ANSWERABLE_DEV_QUERIES:
        result = await retrieval.retrieve(
            workspace_id=workspace_id, owner_id=None, query=query, allow_demo=True
        )
        evidence = qa._evidence(query, result.chunks)
        assert evidence, f"Expected answerable dev query to retain evidence: {query}"
        answerable_top_scores.append(evidence[0].rrf_score)

    unanswerable_top_rrf: list[float] = []
    for query in _UNANSWERABLE_DEV_QUERIES:
        result = await retrieval.retrieve(
            workspace_id=workspace_id, owner_id=None, query=query, allow_demo=True
        )
        evidence = qa._evidence(query, result.chunks)
        assert evidence == [], f"Expected unanswerable dev query to abstain: {query}"
        if result.chunks:
            unanswerable_top_rrf.append(result.chunks[0].rrf_score)

    # Answerable queries combine dense + lexical RRF ranks above the 0.015 cutoff,
    # whereas out-of-domain queries lack lexical support and stay at dense-only baseline (<= 1/61).
    assert min(answerable_top_scores) > DEFAULT_ABSTENTION_THRESHOLD
    assert min(answerable_top_scores) > max(unanswerable_top_rrf)


def test_live_evidence_gate_respects_provisional_rrf_and_similarity_cutoffs() -> None:
    live_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=False,
        database_url="postgresql+asyncpg://u:p@localhost/db",
        neon_auth_issuer="https://issuer.example.test",
        neon_auth_audience="api",
        neon_auth_jwks_url="https://issuer.example.test/.well-known/jwks.json",
        object_storage_endpoint="https://s3.example.test",
        object_storage_bucket="bucket",
        object_storage_access_key_id="ak",
        object_storage_secret_access_key="sk",
    )
    qa = QAService(
        store=InMemoryPhase1Store(),
        retrieval_service=HybridRetrievalService(
            store=InMemoryPhase1Store(),
            embedding_provider=DeterministicOfflineEmbeddingProvider(768),
            settings=live_settings,
        ),
        settings=live_settings,
        llm_router=FailoverLLMRouter(None),
    )

    strong_hybrid = _make_fused_chunk(dense_rank=1, lexical_rank=1, dense_similarity=0.72)
    dense_high_sim = _make_fused_chunk(dense_rank=2, lexical_rank=None, dense_similarity=0.61)
    dense_low_sim = _make_fused_chunk(dense_rank=1, lexical_rank=None, dense_similarity=0.40)
    below_rrf_cutoff = _make_fused_chunk(dense_rank=8, lexical_rank=None, dense_similarity=0.70)

    kept = qa._evidence(
        "Explain Belady anomaly",
        [strong_hybrid, dense_high_sim, dense_low_sim, below_rrf_cutoff],
    )
    assert kept == [strong_hybrid, dense_high_sim]
    assert DEFAULT_ABSTENTION_THRESHOLD == 0.015
