from __future__ import annotations

import asyncio
import json
import shutil
import time
from typing import Any
from uuid import UUID

import jwt
import pymupdf
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from httpx import ASGITransport, AsyncClient
from jwt.algorithms import RSAAlgorithm

from app.core.auth import NeonAuthVerifier
from app.core.config import Settings
from app.db.models import ExtractionMethod
from app.documents.ocr import OcrEngine, TesseractOcrEngine
from app.documents.pdf_extractor import (
    OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
    _ocr_content,
    extract_pdf_pages,
)
from app.main import create_app


class _StaticJWKSProvider:
    def __init__(self, jwks: dict[str, Any]) -> None:
        self._jwks = jwks

    async def get_jwks(self, *, force_refresh: bool = False) -> dict[str, Any]:
        return self._jwks


class _TrackingFakeOcrEngine:
    """Fake OCR engine that verifies Semaphore(1) concurrency limits and records calls."""

    def __init__(self, *, delay_seconds: float = 0.01) -> None:
        self.delay_seconds = delay_seconds
        self.active = 0
        self.max_active = 0
        self.calls = 0

    async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
        assert len(image_bytes) > 0
        assert timeout_seconds > 0
        self.calls += 1
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            await asyncio.sleep(self.delay_seconds)
            return f"Scanned OCR lecture note content page call {self.calls} on virtual memory."
        finally:
            self.active -= 1


def _build_digital_pdf(page_count: int) -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(1, page_count + 1):
            page = doc.new_page(width=595, height=842)
            page.insert_text(
                (50, 72),
                (
                    f"Chapter {i}: Operating Systems Process Scheduling and Memory Management.\n"
                    f"Page {i} contains sufficient embedded digital text for extraction without OCR."
                ),
                fontsize=11,
            )
        return doc.tobytes()
    finally:
        doc.close()


def _build_mixed_pdf(*, digital_pages: int, scanned_pages: int) -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(1, digital_pages + 1):
            page = doc.new_page(width=595, height=842)
            page.insert_text(
                (50, 72),
                f"Embedded digital page {i}: Banker algorithm safe sequence and deadlock avoidance.",
                fontsize=11,
            )
        for _ in range(scanned_pages):
            # Blank page (< 40 embedded chars) forces OCR path
            doc.new_page(width=595, height=842)
        return doc.tobytes()
    finally:
        doc.close()


def _make_test_app(
    *, ocr_engine: OcrEngine | None = None
) -> tuple[Any, dict[str, str], Any]:
    rsa_priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rsa_jwk = json.loads(RSAAlgorithm.to_jwk(rsa_priv.public_key()))
    rsa_jwk["kid"] = "rsa-key-1"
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
        settings=settings,
        key_provider=_StaticJWKSProvider({"keys": [rsa_jwk]}),
    )
    fake_ocr = ocr_engine or _TrackingFakeOcrEngine()
    app = create_app(
        settings=settings,
        auth_verifier=verifier,
        ocr_engine=fake_ocr,
        ocr_semaphore=asyncio.Semaphore(1),
    )
    now = int(time.time())
    tok = jwt.encode(
        {
            "sub": "user-pdf-tester",
            "iss": settings.neon_auth_issuer,
            "aud": settings.neon_auth_audience,
            "iat": now,
            "exp": now + 600,
        },
        rsa_priv,
        algorithm="RS256",
        headers={"kid": "rsa-key-1"},
    )
    return app, {"Authorization": f"Bearer {tok}"}, fake_ocr


async def test_500_page_digital_pdf_succeeds_and_501_page_rejected() -> None:
    app, headers, fake_ocr = _make_test_app()
    transport = ASGITransport(app=app)

    pdf_500 = _build_digital_pdf(500)
    pdf_501 = _build_digital_pdf(501)

    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        ws_id = (
            await client.post("/api/workspaces", json={"name": "Textbook"}, headers=headers)
        ).json()["id"]

        r_ok = await client.post(
            f"/api/workspaces/{ws_id}/sources",
            headers=headers,
            files={"file": ("textbook500.pdf", pdf_500, "application/pdf")},
            data={"doc_type": "notes"},
        )
        assert r_ok.status_code == 202
        src_id = r_ok.json()["id"]

        r_status = await client.get(
            f"/api/workspaces/{ws_id}/sources/{src_id}", headers=headers
        )
        assert r_status.status_code == 200
        body = r_status.json()
        assert body["status"] == "ready"
        assert body["total_pages"] == 500
        assert body["processed_pages"] == 500
        assert body["extraction_summary"] == {
            "embedded_pages": 500,
            "ocr_pages": 0,
            "indexed_pages": 500,
            "progressive": False,
            "indexed_pages_verified": False,
        }
        assert fake_ocr.calls == 0

        chunks = await app.state.phase1_store.list_source_chunks(
            UUID(ws_id), UUID(src_id), "user-pdf-tester"
        )
        assert len(chunks) > 0
        assert chunks[0].page_start == 1
        assert chunks[-1].page_end == 500
        assert all(c.extraction_method == ExtractionMethod.EMBEDDED for c in chunks)

        # 501 pages must fail with 413 PDF_PAGE_LIMIT_EXCEEDED
        r_over = await client.post(
            f"/api/workspaces/{ws_id}/sources",
            headers=headers,
            files={"file": ("textbook501.pdf", pdf_501, "application/pdf")},
        )
        assert r_over.status_code == 413
        assert r_over.json()["error"]["code"] == "PDF_PAGE_LIMIT_EXCEEDED"


async def test_mixed_pdf_within_ocr_cap_records_provenance_progress_and_semaphore() -> None:
    app, headers, fake_ocr = _make_test_app(ocr_engine=_TrackingFakeOcrEngine(delay_seconds=0.015))
    store = app.state.phase1_store

    # Spy on update_source_progress to verify incremental processed_pages progression
    # and a liveness heartbeat before the first progressive batch runs.
    observed_progress: list[tuple[int, int | None]] = []
    heartbeat_before_first_batch = False
    seen_first_replace = False
    orig_update = store.update_source_progress
    orig_replace = store.replace_source_chunks

    async def _spy_update(source_id: UUID, **kwargs: Any) -> Any:
        nonlocal heartbeat_before_first_batch
        if (
            not seen_first_replace
            and kwargs.get("processed_pages") is None
            and kwargs.get("extraction_summary") is None
            and kwargs.get("status") is None
        ):
            heartbeat_before_first_batch = True
        res = await orig_update(source_id, **kwargs)
        if res is not None and kwargs.get("processed_pages") is not None:
            observed_progress.append((res.processed_pages, res.total_pages))
        return res

    async def _spy_replace(*args: Any, **kwargs: Any) -> Any:
        nonlocal seen_first_replace
        seen_first_replace = True
        return await orig_replace(*args, **kwargs)

    store.update_source_progress = _spy_update
    store.replace_source_chunks = _spy_replace

    mixed_pdf = _build_mixed_pdf(digital_pages=3, scanned_pages=4)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        ws_id = (
            await client.post("/api/workspaces", json={"name": "Mixed"}, headers=headers)
        ).json()["id"]

        r_up = await client.post(
            f"/api/workspaces/{ws_id}/sources",
            headers=headers,
            files={"file": ("mixed.pdf", mixed_pdf, "application/pdf")},
        )
        assert r_up.status_code == 202
        src_id = r_up.json()["id"]

        r_src = await client.get(
            f"/api/workspaces/{ws_id}/sources/{src_id}", headers=headers
        )
        body = r_src.json()
        assert body["status"] == "ready"
        assert body["total_pages"] == 7
        assert body["processed_pages"] == 7
        assert body["extraction_summary"] == {
            "embedded_pages": 3,
            "ocr_pages": 4,
            "indexed_pages": 7,
            "progressive": True,
            "indexed_pages_verified": True,
        }
        assert fake_ocr.calls == 4
        assert fake_ocr.max_active == 1

    # Embedded pages flush together first with total_pages known, followed by every OCR milestone.
    assert heartbeat_before_first_batch is True
    assert observed_progress.count((3, 7)) == 1
    assert observed_progress.count((4, 7)) == 1
    assert all((page, 7) in observed_progress for page in range(4, 8))

    chunks = await store.list_source_chunks(UUID(ws_id), UUID(src_id), "user-pdf-tester")
    assert any(c.extraction_method == ExtractionMethod.OCR for c in chunks)
    all_segments = [seg for c in chunks for seg in c.page_segments_json]
    assert {seg["page_number"] for seg in all_segments} == {1, 2, 3, 4, 5, 6, 7}

    # Also test Semaphore(1) across two concurrent ingestion jobs
    fake_ocr.max_active = 0
    ws = await store.create_workspace("user-pdf-tester", "Concurrent OCR")
    pdf_a = _build_mixed_pdf(digital_pages=1, scanned_pages=3)
    pdf_b = _build_mixed_pdf(digital_pages=1, scanned_pages=3)
    await app.state.object_storage.put_object("objects/a.pdf", pdf_a)
    await app.state.object_storage.put_object("objects/b.pdf", pdf_b)
    obj_a = (
        await store.acquire_or_create_stored_object(
            sha256="a" * 64, size_bytes=len(pdf_a), object_key="objects/a.pdf"
        )
    ).stored_object
    src_a = await store.mark_stored_object_ready_and_create_source(
        stored_object_id=obj_a.id,
        workspace_id=ws.id,
        owner_id="user-pdf-tester",
        filename="a.pdf",
        doc_type="notes",
    )
    obj_b = (
        await store.acquire_or_create_stored_object(
            sha256="b" * 64, size_bytes=len(pdf_b), object_key="objects/b.pdf"
        )
    ).stored_object
    src_b = await store.mark_stored_object_ready_and_create_source(
        stored_object_id=obj_b.id,
        workspace_id=ws.id,
        owner_id="user-pdf-tester",
        filename="b.pdf",
        doc_type="notes",
    )
    await asyncio.gather(
        app.state.ingestion_service.process_source_ingestion(src_a.id, expected_attempt=src_a.ingestion_attempt),
        app.state.ingestion_service.process_source_ingestion(src_b.id, expected_attempt=src_b.ingestion_attempt),
    )
    assert fake_ocr.max_active == 1


async def test_over_40_ocr_pages_fails_cleanly_with_zero_ocr_calls() -> None:
    app, headers, fake_ocr = _make_test_app()
    over_ocr_pdf = _build_mixed_pdf(digital_pages=1, scanned_pages=41)
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        ws_id = (
            await client.post("/api/workspaces", json={"name": "Scanned"}, headers=headers)
        ).json()["id"]

        r_up = await client.post(
            f"/api/workspaces/{ws_id}/sources",
            headers=headers,
            files={"file": ("scanned41.pdf", over_ocr_pdf, "application/pdf")},
        )
        assert r_up.status_code == 413
        error = r_up.json()["error"]
        assert error["code"] == "OCR_PAGE_LIMIT_EXCEEDED"
        assert error["message"] == OCR_PAGE_LIMIT_RECOVERY_MESSAGE
        assert error["retryable"] is False
        assert fake_ocr.calls == 0
        sources = await client.get(f"/api/workspaces/{ws_id}/sources", headers=headers)
        assert sources.json()["items"] == []
        usage, _ = await app.state.phase1_store.upload_preflight("user-pdf-tester")
        assert usage.active_sources == usage.logical_storage_bytes == 0


def _body_scan(header: bool, *, native_y: int = 45, caption: str = "", tiles: int = 1, overlap: bool = False) -> bytes:
    with pymupdf.open() as scan, pymupdf.open() as pdf:
        body = scan.new_page(width=500, height=600)
        body.insert_text((20, 100), "FIFO page replacement evicts the oldest loaded page.", fontsize=16)
        page = pdf.new_page(width=600, height=800)
        height = 600 / tiles
        for i in range(tiles):
            y = i * height
            tile = body.get_pixmap(matrix=pymupdf.Matrix(2, 2), clip=(0, y, 500, y + height))
            top = 100 if overlap else 100 + y
            page.insert_image((50, top, 550, top + height), pixmap=tile)
        if header:
            page.insert_text((40, native_y), "Department of Computer Science and Engineering - Lecture notes")
        if caption:
            page.insert_text((100, 550), caption)
        return pdf.tobytes()


@pytest.mark.parametrize("native_y,caption,expected_calls", [
    (45, "", 1), (765, "", 1), (400, "", 0),
    (45, "Fig. 1", 1), (765, "Figure 2.3", 1),
    (45, "FIFO\nQueue", 0),
    (45, "FIFO evicts the oldest page in memory.", 0),
])
async def test_image_with_native_margin_or_body(offline_settings, native_y, caption, expected_calls):
    engine = _TrackingFakeOcrEngine()
    result = await extract_pdf_pages(
        _body_scan(True, native_y=native_y, caption=caption), settings=offline_settings,
        ocr_engine=engine, ocr_semaphore=asyncio.Semaphore(1),
    )
    assert result.ocr_pages == engine.calls == expected_calls


@pytest.mark.parametrize("overlap,expected_calls", [(False, 1), (True, 0)])
async def test_tiled_scans_count_visible_area_once(offline_settings, overlap, expected_calls):
    engine = _TrackingFakeOcrEngine()
    result = await extract_pdf_pages(
        _body_scan(True, tiles=6, overlap=overlap), settings=offline_settings,
        ocr_engine=engine, ocr_semaphore=asyncio.Semaphore(1),
    )
    assert result.ocr_pages == engine.calls == expected_calls


async def test_scanned_body_answers_with_and_without_native_header() -> None:
    from tests.test_phase3_sse_qa import _frames, _payload

    if not shutil.which("tesseract"):
        pytest.skip("Requires local Tesseract")
    app, headers, _ = _make_test_app(ocr_engine=TesseractOcrEngine())
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver", headers=headers,
    ) as client:
        ws = (await client.post("/api/workspaces", json={"name": "Scans"})).json()["id"]
        for header, caption, tiles in [
            (False, "", 1), (True, "", 1), (True, "Fig. 1", 1), (True, "", 6),
        ]:
            pdf = _body_scan(header, caption=caption, tiles=tiles)
            upload = await client.post(
                f"/api/workspaces/{ws}/sources",
                files={"file": (f"scan-{header}-{bool(caption)}-{tiles}.pdf", pdf, "application/pdf")},
                data={"doc_type": "notes"},
            )
            source = upload.json()["id"]
            events = _frames(await client.post(
                f"/api/workspaces/{ws}/questions",
                json={"question": "What does FIFO page replacement evict?",
                      "selected_source_ids": [source]},
            ))
            answer = "".join(data["text"] for name, data in events if name == "token")
            assert "oldest loaded page" in answer, (header, caption, events)
            citation, = _payload(events, "citations")["items"]
            assert citation["source_id"] == source
            assert citation["page_start"] == citation["page_end"] == 1
            assert citation["extraction_method"] == "ocr"
            assert "oldest loaded page" in citation["excerpt"]


async def test_nul_normalization_and_chunk_guard(offline_settings):
    from dataclasses import replace

    from app.documents.chunker import chunk_extracted_pages
    from app.documents.pdf_extractor import _clean_text

    formula = "∑ α² + β = 15 × 10¹²"
    assert _clean_text("∑ α\x00² + β = 15 × 10¹²", 5, "embedded") == formula

    class Ocr:
        async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
            return "\x00" + formula + "\x00"

    result = await extract_pdf_pages(
        _build_mixed_pdf(digital_pages=1, scanned_pages=1), settings=offline_settings,
        ocr_engine=Ocr(), ocr_semaphore=asyncio.Semaphore(1),
    )
    assert result.pages[1].text == formula
    chunk = chunk_extracted_pages(result.pages)[-1]
    assert chunk.page_segments_json[-1] == {"text": formula, "page_number": 2, "extraction_method": "ocr"}
    for change in ({"text": "x\0"}, {"section_heading": "\0"}, {"page_segments_json": [{"text": "\0"}]}):
        with pytest.raises(ValueError, match="Invalid NUL"):
            replace(chunk, **change)


async def test_camel_pdf_regression(offline_settings):
    import os
    from pathlib import Path

    from app.documents.chunker import chunk_extracted_pages

    if not (path := os.getenv("AURA_CAMEL_PDF")):
        pytest.skip("Set AURA_CAMEL_PDF to arXiv 2503.18813v2")
    data = Path(path).read_bytes()
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        original = doc[4].get_text()
    assert original.count("\0") == 3
    result = await extract_pdf_pages(
        data, settings=offline_settings, ocr_engine=_TrackingFakeOcrEngine(),
        ocr_semaphore=asyncio.Semaphore(1),
    )
    assert len(result.pages) == 125
    assert result.pages[4].text == original.replace("\0", "").strip()
    chunks = chunk_extracted_pages(result.pages)
    assert any(s["page_number"] == 5 and s["extraction_method"] == "embedded"
               for chunk in chunks for s in chunk.page_segments_json)
    assert all(c.page_start <= s["page_number"] <= c.page_end
               for c in chunks for s in c.page_segments_json)

    if url := os.getenv("AURA_TEST_CAMEL_POSTGRES_URL"):
        import asyncpg

        connection = await asyncpg.connect(url)
        try:
            async with connection.transaction():
                await connection.execute("""
                    CREATE TEMP TABLE camel_chunks (
                        ordinal int, body text, heading text, segments jsonb,
                        search tsvector GENERATED ALWAYS AS (to_tsvector('english', body)) STORED
                    ) ON COMMIT DROP
                """)
                await connection.executemany(
                    "INSERT INTO pg_temp.camel_chunks VALUES ($1,$2,$3,$4)",
                    [(c.ordinal, c.text, c.section_heading, json.dumps(c.page_segments_json))
                     for c in chunks],
                )
                rows = await connection.fetch(
                    "SELECT body, heading, segments FROM pg_temp.camel_chunks ORDER BY ordinal"
                )
                for row, chunk in zip(rows, chunks, strict=True):
                    assert row["body"] == chunk.text
                    assert row["heading"] == chunk.section_heading
                    assert json.loads(row["segments"]) == chunk.page_segments_json
        finally:
            await connection.close()


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Page 2\nhttps://example.org/watermark", ""),
        ("  www.example.org/scan\r\n\r\n PAGE 2 of 4 ", ""),
        ("Page 2  https://example.org/scan", ""),
        ("https://www.camscanner.com/share/123", ""),
        ("Page 2\nF = ma\nhttps://example.org/scan", "F = ma"),
        ("Page 2 explains F = ma", "Page 2 explains F = ma"),
        ("See https://example.org/notes", "See https://example.org/notes"),
        (
            "Read the course notes:\nhttps://example.edu/notes",
            "Read the course notes:\nhttps://example.edu/notes",
        ),
        ("https://example.edu/notes", "https://example.edu/notes"),
        ("https://example.edu/scan-guide", "https://example.edu/scan-guide"),
        ("http://[invalid", "http://[invalid"),
    ],
)
def test_ocr_filters_only_metadata_lines(text: str, expected: str) -> None:
    assert _ocr_content(text) == expected


async def test_ocr_fallback_does_not_restore_embedded_watermark(offline_settings) -> None:
    class EmptyOcr:
        async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
            return ""

    with pymupdf.open() as pdf:
        for text in ("Page 1\nwww.example.org/scan", "Page 2\nF = ma"):
            pdf.new_page().insert_text((30, 40), text)
        data = pdf.tobytes()

    result = await extract_pdf_pages(
        data, settings=offline_settings, ocr_engine=EmptyOcr(), ocr_semaphore=asyncio.Semaphore(1),
    )
    assert result.ocr_pages == 2
    assert [(page.page_number, page.text) for page in result.pages] == [(1, ""), (2, "F = ma")]


@pytest.mark.parametrize(
    ("page_three", "has_content"),
    [
        ("https://example.org/watermark", False),
        ("F = ma", True),
        ("Page 3\nhttps://example.org/watermark", False),
        ("Page 3\nF = ma\nhttps://example.org/watermark", True),
    ],
)
async def test_blank_scan_pages_do_not_unlock_chat_or_count_as_indexed(
    page_three: str, has_content: bool,
) -> None:
    class Ocr:
        results = iter(["", "Page 2", page_three, ""])

        async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
            return next(self.results)

    app, headers, _ = _make_test_app(ocr_engine=Ocr())
    store = app.state.phase1_store
    milestones = []
    update = store.update_source_progress

    async def observe(source_id: UUID, **kwargs: Any) -> Any:
        result = await update(source_id, **kwargs)
        if kwargs.get("processed_pages") is not None:
            milestones.append((result.processed_pages, result.extraction_summary.get("indexed_pages", 0)))
        return result

    store.update_source_progress = observe
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        workspace = await client.post("/api/workspaces", json={"name": "Blank covers"}, headers=headers)
        ws = workspace.json()["id"]
        pdf = _build_mixed_pdf(digital_pages=0, scanned_pages=4)
        response = await client.post(
            f"/api/workspaces/{ws}/sources", headers=headers,
            files={"file": ("scan.pdf", pdf, "application/pdf")},
        )
        source_id = response.json()["id"]
        body = (await client.get(f"/api/workspaces/{ws}/sources/{source_id}", headers=headers)).json()
    assert (1, 0) in milestones and (2, 0) in milestones
    chunks = await store.list_source_chunks(UUID(ws), UUID(source_id), "user-pdf-tester")
    if has_content:
        assert (3, 1) in milestones
        assert body["status"] == "ready"
        assert body["processed_pages"] == 4
        assert body["extraction_summary"]["indexed_pages"] == 1
        assert [(chunk.page_start, chunk.text) for chunk in chunks] == [(3, "F = ma")]
    else:
        assert body["status"] == "failed"
        assert body["error_code"] == "NO_READABLE_TEXT"
        assert all(indexed == 0 for _, indexed in milestones)
        assert chunks == []
