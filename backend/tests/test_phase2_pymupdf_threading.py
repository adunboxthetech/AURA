from __future__ import annotations

import asyncio
import threading
import time
from io import BytesIO

import pymupdf
from fastapi import BackgroundTasks, UploadFile

from app.core.config import Settings
from app.db.models import DocType
from app.documents import pdf_extractor
from app.main import create_app
from app.services import ingestion


async def test_pdf_preflight_extraction_and_rendering_share_one_worker(
    offline_settings: Settings, monkeypatch
) -> None:
    with pymupdf.open() as pdf:
        pdf.new_page()
        pdf_bytes = pdf.tobytes()

    loop_thread = threading.get_ident()
    lock = threading.Lock()
    observed = []
    active = max_active = 0

    def watch(fn):
        def wrapped(*args, **kwargs):
            nonlocal active, max_active
            with lock:
                active += 1
                max_active = max(max_active, active)
                observed.append(
                    (fn.__name__, threading.current_thread().name, threading.get_ident())
                )
            try:
                time.sleep(0.01)  # Give calls on a second worker time to overlap.
                return fn(*args, **kwargs)
            finally:
                with lock:
                    active -= 1

        return wrapped

    monkeypatch.setattr(ingestion, "preflight_pdf_bytes", watch(ingestion.preflight_pdf_bytes))
    for name in ("_extract_embedded_pass", "_render_single_page_png"):
        monkeypatch.setattr(pdf_extractor, name, watch(getattr(pdf_extractor, name)))

    class FakeOcr:
        async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
            assert image_bytes.startswith(b"\x89PNG")
            return "Operating systems OCR coursework fixture."

    app = create_app(settings=offline_settings)
    workspace = await app.state.phase1_store.create_workspace("owner", "Coursework")
    semaphore = asyncio.Semaphore(1)
    await asyncio.gather(
        *(
            app.state.ingestion_service.upload_source(
                workspace_id=workspace.id,
                owner_id="owner",
                upload_file=UploadFile(BytesIO(pdf_bytes), filename=f"notes-{i}.pdf"),
                doc_type=DocType.NOTES,
                background_tasks=BackgroundTasks(),
            )
            for i in range(3)
        ),
        *(
            pdf_extractor.extract_pdf_pages(
                pdf_bytes, settings=offline_settings, ocr_engine=FakeOcr(), ocr_semaphore=semaphore
            )
            for _ in range(3)
        ),
    )

    assert len(observed) == 9
    assert {name for name, _, _ in observed} == {
        "preflight_pdf_bytes",
        "_extract_embedded_pass",
        "_render_single_page_png",
    }
    assert all(worker.startswith("pymupdf") for _, worker, _ in observed)
    assert len({ident for _, _, ident in observed}) == 1
    assert all(ident != loop_thread for _, _, ident in observed)
    assert max_active == 1
