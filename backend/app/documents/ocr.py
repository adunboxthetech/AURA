from __future__ import annotations

import asyncio
import io
from typing import Protocol

import pytesseract
from PIL import Image

_PROCESS_OCR_SEMAPHORE: asyncio.Semaphore | None = None


def get_ocr_semaphore() -> asyncio.Semaphore:
    """Return the process-wide Semaphore(1) bounding concurrent page rasterization/OCR."""
    global _PROCESS_OCR_SEMAPHORE
    if _PROCESS_OCR_SEMAPHORE is None:
        _PROCESS_OCR_SEMAPHORE = asyncio.Semaphore(1)
    return _PROCESS_OCR_SEMAPHORE


class OcrEngine(Protocol):
    """Protocol for single-page OCR recognition (mockable in offline tests)."""

    async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str: ...


class TesseractOcrEngine:
    """Local Tesseract OCR adapter running off the event loop with per-page timeout."""

    @staticmethod
    def _run_tesseract(image_bytes: bytes) -> str:
        with Image.open(io.BytesIO(image_bytes)) as img:
            return pytesseract.image_to_string(img, lang="eng")

    async def recognize(self, image_bytes: bytes, *, timeout_seconds: int) -> str:
        return await asyncio.wait_for(
            asyncio.to_thread(self._run_tesseract, image_bytes),
            timeout=float(timeout_seconds),
        )
