from __future__ import annotations

import asyncio
import json
import time
from typing import Any
from uuid import UUID

import jwt
import pymupdf
from cryptography.hazmat.primitives.asymmetric import rsa
from httpx import ASGITransport, AsyncClient
from jwt.algorithms import RSAAlgorithm

from app.core.auth import NeonAuthVerifier
from app.core.config import Settings
from app.db.models import DocType, ExtractionMethod, SourceStatus
from app.documents.pdf_extractor import extract_pdf_pages
from app.main import create_app
from app.providers.protocol import WebSearchSnippet
from app.providers.router import FailoverLLMRouter
from app.repositories.protocols import filter_ready_source_selection
from app.services.ingestion import _Upload
from app.services.transfers import MAX_UPLOAD_PARTS, part_layout
from tests.test_phase3_providers_and_failover import Provider


class _StaticJWKSProvider:
    def __init__(self, jwks: dict[str, Any]) -> None:
        self._jwks = jwks

    async def get_jwks(self, *, force_refresh: bool = False) -> dict[str, Any]:
        return self._jwks


class _BlockingOcrEngine:
    def __init__(self, gate: asyncio.Event, started: asyncio.Event) -> None:
        self.gate = gate
        self.started = started
        self.calls = 0

    async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
        assert len(image_bytes) > 0
        self.calls += 1
        if self.calls == 1:
            return "First scanned page explains gradient descent convergence and learning rate schedules."
        self.started.set()
        await self.gate.wait()
        return "Second scanned page discusses regularization with weight decay and dropout."


class _FakeWebProvider:
    provider_name = "tavily"
    model = "fake-web"

    async def search(self, *, question):
        return [WebSearchSnippet("Web Reference", "https://example.edu/notes",
                                 "Learning rates control step size in gradient descent.")]


def _make_mixed_pdf() -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(1, 3):
            page = doc.new_page(width=595, height=842)
            page.insert_text(
                (50, 72),
                (
                    f"Embedded page {i}: Virtual memory paging uses page tables and a TLB cache "
                    "to translate virtual addresses into physical frames efficiently."
                ),
                fontsize=11,
            )
        for i in range(1, 3):
            # Blank/watermark page (< 40 chars) forces OCR.
            page = doc.new_page(width=595, height=842)
            page.insert_text((20, 820), f"Page {i + 2}", fontsize=7)
        return doc.tobytes()
    finally:
        doc.close()


def _parse_sse(body: str) -> list[tuple[str, dict[str, Any]]]:
    events = []
    for block in body.split("\n\n"):
        lines = [ln for ln in block.splitlines() if ln.strip()]
        if len(lines) >= 2 and lines[0].startswith("event:") and lines[1].startswith("data:"):
            events.append((lines[0][6:].strip(), json.loads(lines[1][5:].strip())))
    return events


def _make_app(ocr_engine: Any, *, web_provider: Any = None):
    rsa_priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rsa_jwk = json.loads(RSAAlgorithm.to_jwk(rsa_priv.public_key()))
    rsa_jwk["kid"] = "rsa-p05"
    rsa_jwk["use"] = "sig"
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        neon_auth_issuer="https://auth.test.neon.tech",
        neon_auth_audience="aura-api",
        neon_auth_jwks_url="https://auth.test.neon.tech/.well-known/jwks.json",
    )
    verifier = NeonAuthVerifier(
        settings=settings, key_provider=_StaticJWKSProvider({"keys": [rsa_jwk]})
    )
    app = create_app(
        settings=settings,
        auth_verifier=verifier,
        ocr_engine=ocr_engine,
        ocr_semaphore=asyncio.Semaphore(1),
    )
    if web_provider is not None:
        app.state.qa_service._settings = settings.model_copy(update={"offline_demo_mode": False})
        app.state.qa_service._web = web_provider
        app.state.qa_service._llm = FailoverLLMRouter(Provider("groq", ["Step size [1]."]))
    now = int(time.time())
    token = jwt.encode(
        {
            "sub": "user-p05-tester",
            "iss": settings.neon_auth_issuer,
            "aud": settings.neon_auth_audience,
            "iat": now,
            "exp": now + 600,
        },
        rsa_priv,
        algorithm="RS256",
        headers={"kid": "rsa-p05"},
    )
    return app, {"Authorization": f"Bearer {token}"}


def test_part_layout_supports_up_to_40_parts_for_large_scanned_pdf() -> None:
    size = 38_840_000
    parts = 39
    assert parts <= MAX_UPLOAD_PARTS
    layout = part_layout("ticket-1", size, parts)
    assert len(layout) == parts
    assert sum(n for _, n in layout) == size
    assert max(n for _, n in layout) <= 1024 * 1024


def test_filter_ready_source_selection_keeps_ready_only_unless_partial_explicit() -> None:
    a, b = UUID(int=1), UUID(int=2)
    rows = [(a, SourceStatus.READY), (b, SourceStatus.PARSING)]
    assert filter_ready_source_selection(rows, None) == [a]
    assert filter_ready_source_selection(rows, None, partial_ready_ids={b}) == [a, b]
    assert filter_ready_source_selection(rows, [b], partial_ready_ids={b}) == [b]


async def test_progressive_ocr_serves_indexed_pages_and_keeps_citations_immutable() -> None:
    gate = asyncio.Event()
    started = asyncio.Event()
    ocr = _BlockingOcrEngine(gate, started)
    app, headers = _make_app(ocr)
    store = app.state.phase1_store
    ingestion = app.state.ingestion_service

    ws = await store.create_workspace("user-p05-tester", "Scanned OS")
    pdf_bytes = _make_mixed_pdf()

    # Upload via store directly so we can inspect mid-OCR state deterministically.
    acq = await store.acquire_or_create_stored_object(
        sha256="a" * 64, size_bytes=len(pdf_bytes), object_key="objects/aa/test.pdf"
    )
    src = await store.mark_stored_object_ready_and_create_source(
        stored_object_id=acq.stored_object.id,
        workspace_id=ws.id,
        owner_id="user-p05-tester",
        filename="mixed_scan.pdf",
        doc_type=DocType.NOTES,
    )
    task = asyncio.create_task(
        ingestion.process_source_ingestion(
            src.id, expected_attempt=src.ingestion_attempt, upload=_Upload(pdf_bytes)
        )
    )
    await asyncio.wait_for(started.wait(), timeout=5)
    # Give the progressive flush a moment to update source status metadata.
    await asyncio.sleep(0.05)

    mid = await store.get_source(ws.id, src.id, "user-p05-tester")
    assert mid is not None
    assert mid.status == SourceStatus.PARSING
    assert mid.extraction_summary.get("indexed_pages", 0) >= 3
    assert mid.extraction_summary.get("progressive") is True

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        # Chat works while OCR page 4 is still running!
        r = await client.post(
            f"/api/workspaces/{ws.id}/questions",
            headers=headers,
            json={
                "question": "How does virtual memory paging translate addresses?",
                "selected_source_ids": [str(src.id)],
            },
        )
        assert r.status_code == 200
        events = _parse_sse(r.text)
        assert any("while OCR continues" in d.get("message", "") for ev, d in events if ev == "status")
        cites = [c for ev, d in events if ev == "citations" for c in d.get("items", [])]
        assert cites, f"Expected live citations from indexed pages, got {events}"
        cited_chunk_id = cites[0]["chunk_id"]

        # Curriculum Audit strictly refuses a parsing source.
        r_audit = await client.post(
            f"/api/workspaces/{ws.id}/curriculum-audit",
            headers=headers,
            json={"syllabus_source_id": str(src.id), "comparison_source_ids": [str(src.id)]},
        )
        assert r_audit.status_code == 422

    # Release final OCR page and verify the previously cited chunk ID is preserved unchanged.
    gate.set()
    await asyncio.wait_for(task, timeout=5)

    done = await store.get_source(ws.id, src.id, "user-p05-tester")
    assert done is not None and done.status == SourceStatus.READY
    assert done.extraction_summary.get("indexed_pages") == 4
    final_chunks = await store.list_source_chunks(ws.id, src.id, "user-p05-tester")
    assert any(str(c.id) == cited_chunk_id for c in final_chunks)
    assert any(c.extraction_method == ExtractionMethod.OCR for c in final_chunks)


async def test_web_search_works_while_source_has_zero_indexed_pages() -> None:
    app, headers = _make_app(_BlockingOcrEngine(asyncio.Event(), asyncio.Event()), web_provider=_FakeWebProvider())
    store = app.state.phase1_store
    ws = await store.create_workspace("user-p05-tester", "Uploading Space")
    acq = await store.acquire_or_create_stored_object(
        sha256="b" * 64, size_bytes=128, object_key="objects/bb/test.pdf"
    )
    src = await store.mark_stored_object_ready_and_create_source(
        stored_object_id=acq.stored_object.id,
        workspace_id=ws.id,
        owner_id="user-p05-tester",
        filename="big_scan.pdf",
        doc_type=DocType.NOTES,
    )
    await store.update_source_progress(
        src.id,
        expected_attempt=src.ingestion_attempt,
        status=SourceStatus.PARSING,
        total_pages=152,
        processed_pages=0,
        extraction_summary={"embedded_pages": 0, "ocr_pages": 0, "indexed_pages": 0},
    )

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        r = await client.post(
            f"/api/workspaces/{ws.id}/questions",
            headers=headers,
            json={
                "question": "Explain gradient descent learning rates",
                "selected_source_ids": [str(src.id)],
                "allow_web_search": True,
            },
        )
        assert r.status_code == 200
        events = _parse_sse(r.text)
        done = next(d for ev, d in events if ev == "done")
        assert done["grounding_mode"] == "web"
        web_cites = [c for ev, d in events if ev == "web_citations" for c in d.get("items", [])]
        assert web_cites and web_cites[0]["url"] == "https://example.edu/notes"


async def test_extract_pdf_pages_handles_grayscale_scan_with_watermark() -> None:
    src = pymupdf.open()
    pg = src.new_page(width=595, height=842)
    pg.insert_textbox(
        (48, 56, 547, 790),
        "Machine Learning Notes\n\nGradient descent minimizes loss by stepping opposite the gradient.",
        fontsize=14,
    )
    pix = pg.get_pixmap(dpi=150, colorspace=pymupdf.csRGB)
    scan_doc = pymupdf.open()
    sp = scan_doc.new_page(width=595, height=842)
    sp.insert_image(sp.rect, stream=pix.tobytes("jpeg", jpg_quality=75))
    sp.insert_text((20, 825), "Page 1", fontsize=7)  # short watermark
    data = scan_doc.tobytes()

    captured: list[list[Any]] = []
    from app.documents.ocr import TesseractOcrEngine
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        neon_auth_issuer="https://auth.test.neon.tech",
        neon_auth_audience="aura-api",
        neon_auth_jwks_url="https://auth.test.neon.tech/.well-known/jwks.json",
    )
    extracted = await extract_pdf_pages(
        data,
        settings=settings,
        ocr_engine=TesseractOcrEngine(),
        ocr_semaphore=asyncio.Semaphore(1),
        on_pages_ready=lambda batch: _capture(captured, batch),
    )
    assert extracted.ocr_pages == 1
    assert extracted.embedded_pages == 0
    assert "gradient descent" in extracted.pages[0].text.lower()
    assert len(captured) == 1 and len(captured[0]) == 1


async def _capture(target: list[list[Any]], batch: list[Any]) -> None:
    target.append(list(batch))
