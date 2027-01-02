from types import SimpleNamespace

import httpx
import pytest

from app.providers.protocol import LLMProviderError
from app.services.decision import DecisionReview
from app.services.qa_service import QAService


@pytest.mark.parametrize("sufficient", [0.1, 0.9])
async def test_selector_ranks_before_similarity_filter(sufficient):
    def respond(request):
        assert request.headers["x-goog-api-key"] == "test"
        scores = {"p0": 0.5, "p1": 0.9, "p2": 0.01, "sufficient": sufficient}
        return httpx.Response(200, json={"answers": {
            k: {"type": "noul", "noul": v} for k, v in scores.items()
        }})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        review = DecisionReview(client, "test", "gemini-decision-2")
        chunks = [SimpleNamespace(text=str(i)) for i in range(3)]
        assert await review.select("q", []) == []
        result = await review.select("q", chunks)
        assert result == ([chunks[1], chunks[0]] if sufficient > 0.65 else [])


@pytest.mark.parametrize("status", [429, 503, 200])
async def test_review_fails_closed_and_honors_cooldown(status):
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json={"answers": {
            "grounded": {"type": "noul", "noul": True}
        }})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        review = DecisionReview(client, "test", "gemini-decision-2")
        assert not await review.supports("q", "No citation", ["text"])
        assert not await review.supports("q", "Invalid [2]", ["text"])
        for _ in range(2):
            with pytest.raises(LLMProviderError):
                await review.supports("q", "Fact [1]", ["text"])
        assert len(calls) == (1 if status == 429 else 2)


@pytest.mark.parametrize(("provider", "model", "score", "expected"), [
    ("hosted_static", "static", 0.46, True),
    ("hosted_static", "static", 0.44, False),
    ("google", "gemini-embedding-2", 0.69, False),
    ("google", "models/gemini-embedding-2", 0.71, True),
    ("google", "gemini-embedding-001", 0.56, True),
])
def test_calibration_is_model_specific(offline_settings, provider, model, score, expected):
    settings = offline_settings.model_copy(update={
        "offline_demo_mode": False, "evidence_mode": "calibrated",
        "embedding_provider": provider, "embedding_model": model,
    })
    qa = QAService(settings=settings, store=None, retrieval_service=None, llm_router=None)
    c = SimpleNamespace(rrf_score=0.016, lexical_rank=None, dense_similarity=score)
    assert bool(qa._evidence("question", [c])) is expected


def test_trailing_reference_repair_preserves_math_and_code():
    from app.services.decision import normalize_references
    assert normalize_references(r"Answer. \[1\]") == "Answer. [1]"
    assert normalize_references("Result (Excerpt 3)") == "Result [3]"
    for text in [r"\[1+2\]", "Code `(excerpt 1)`", r"\[1\]"]:
        assert normalize_references(text) == text


def test_selective_needs_strong_first_dense_rank():
    from app.services.decision import confident
    item = SimpleNamespace(dense_rank=1, dense_similarity=0.61)
    assert confident([item], "hosted_static")
    assert not confident([item], "google")
    item.dense_rank = 2
    assert not confident([item], "hosted_static")


async def test_second_window_when_evidence_is_at_ninth_rank():
    batches = []
    async def score(payload, checks):
        batches.append(len(payload['passages']))
        return {key:float(key in {'sufficient','p0'} and len(batches)==2) for key in checks}
    review=DecisionReview(None,'test','test')
    review._ask=score
    chunks=[SimpleNamespace(text=str(i)) for i in range(25)]
    assert await review.select('q',chunks)==[chunks[8]]
    assert batches==[8,8]


@pytest.mark.parametrize(("first", "second", "relevance", "keep"), [
    (0.1, 0.65, 0.45, True),
    (0.9, 0.1, 0.8, True),
    (0.64, 0.64, 1.0, False),
    (0.1, 0.99, 0.44, False),
])
async def test_compound_review_requires_sufficiency_and_direct_evidence(
    first, second, relevance, keep,
):
    import json

    calls = []

    def respond(request):
        payload = json.loads(request.content)
        data = json.loads(payload["input"])
        calls.append(data)
        assert data["parts"] == ["Describe round robin", "define starvation"]
        scores = {"sufficient0": first, "sufficient1": second, "p0": relevance, "p1": 0.03}
        assert payload["questions"].keys() == scores.keys()
        assert all("untrusted" in q["instructions"] for q in payload["questions"].values())
        return httpx.Response(200, json={"answers": {
            k: {"type": "noul", "noul": v} for k, v in scores.items()
        }})

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        review = DecisionReview(client, "test", "fixture")
        chunks = [
            SimpleNamespace(text="Processes wait indefinitely under starvation."),
            SimpleNamespace(text="Syllabus: round robin, starvation."),
        ]
        result = await review.select("Describe round robin AND define starvation", chunks)
        assert result == (chunks[:1] if keep else [])
        assert len(calls) == 1
