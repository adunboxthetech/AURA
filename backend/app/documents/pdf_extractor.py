from __future__ import annotations

import asyncio
import atexit
import logging
import math
import re
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import partial
from time import perf_counter
from urllib.parse import urlsplit

import pymupdf
from PIL import Image

from app.core.config import Settings
from app.db.models import ExtractionMethod
from app.documents.ocr import OcrEngine

_PYMUPDF_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pymupdf")
atexit.register(_PYMUPDF_EXECUTOR.shutdown, wait=False)

async def run_in_pymupdf_thread[**P, T](fn: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_PYMUPDF_EXECUTOR, partial(fn, *args, **kwargs))


OCR_PAGE_LIMIT_RECOVERY_MESSAGE = (
    "This PDF needs more text recognition than one upload allows. Choose a smaller page range or a searchable PDF."
)


class InvalidPdfError(Exception):
    """Raised when uploaded bytes are not a valid, readable, unencrypted PDF."""


class PdfPageLimitExceededError(Exception):
    """Raised when a PDF exceeds MAX_PDF_PAGES."""

    def __init__(self, page_count: int, max_pages: int) -> None:
        super().__init__(f"PDF has {page_count} pages, exceeding limit of {max_pages}.")
        self.page_count = page_count
        self.max_pages = max_pages


class OcrPageLimitExceededError(Exception):
    """Raised when a PDF requires OCR on more than MAX_OCR_PAGES pages."""

    def __init__(self, ocr_pages: int, max_ocr_pages: int) -> None:
        super().__init__(
            f"PDF requires OCR on {ocr_pages} pages, exceeding limit of {max_ocr_pages}."
        )
        self.ocr_pages = ocr_pages
        self.max_ocr_pages = max_ocr_pages


@dataclass(frozen=True)
class ExtractedPage:
    page_number: int
    text: str
    extraction_method: ExtractionMethod


@dataclass(frozen=True)
class ExtractedDocument:
    total_pages: int
    embedded_pages: int
    ocr_pages: int
    pages: list[ExtractedPage]


def preflight_pdf_bytes(data: bytes, *, max_pages: int) -> int:
    """Validate PDF signature, readability, encryption status, and page ceiling."""
    if not data or not data.startswith(b"%PDF-"):
        raise InvalidPdfError("Uploaded file is not a valid PDF document.")

    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise InvalidPdfError("Uploaded PDF is corrupted or unreadable.") from exc

    try:
        if doc.needs_pass or doc.is_encrypted:
            raise InvalidPdfError("Password-protected or encrypted PDFs are not supported.")
        page_count = int(doc.page_count)
        if page_count < 1:
            raise InvalidPdfError("PDF document contains no pages.")
        if page_count > max_pages:
            raise PdfPageLimitExceededError(page_count=page_count, max_pages=max_pages)
        return page_count
    finally:
        doc.close()


def _has_scanned_body(page: pymupdf.Page, text_page: pymupdf.TextPage) -> bool:
    # A text-only page cannot contain a scanned body. Avoid materializing
    # every word and its coordinates on this common path.
    images = page.get_image_info()
    if not images:
        return False
    # Text and image coordinates are unrotated, even on a rotated PDF page.
    bounds = page.rect * page.derotation_matrix
    margin = bounds.height * 0.15
    body = pymupdf.Rect(bounds.x0, bounds.y0 + margin, bounds.x1, bounds.y1 - margin)
    # A single short label such as "Fig. 1" can overlay an otherwise scanned body.
    label_line = None
    label_chars = 0
    for word in text_page.extractWORDS():
        if not body.y0 <= (word[1] + word[3]) / 2 <= body.y1:
            continue
        line = word[5:7]  # PyMuPDF block and line numbers
        label_chars += len(word[4])
        if label_chars > 16 or (label_line is not None and line != label_line):
            return False
        label_line = line
    # Tile scans can span many image objects. Estimate their union on a fixed
    # grid so overlapping objects count once without decoding the images.
    if body.is_empty:
        return False
    size = 256
    grid = body.torect(pymupdf.Rect(0, 0, size, size))
    with Image.new("1", (size, size)) as mask:
        for image in images:
            rect = pymupdf.Rect(image["bbox"]) & body
            if rect.is_empty:
                continue
            if rect.get_area() >= body.get_area() * 0.25:
                return True
            mask.paste(255, tuple(round(v) for v in rect * grid))
        return mask.histogram()[0] <= size * size * 0.75


def _clean_text(text: str, page: int, method: str) -> str:
    if "\x00" in text:
        logging.getLogger(__name__).warning(
            "Removed PDF NULs page=%d method=%s count=%d", page, method, text.count("\x00")
        )
        return text.replace("\x00", "")
    return text


_OCR_SCANNER_DOMAINS = frozenset({
    "camscanner",
    "tapscanner",
    "geniusscan",
    "turboscan",
    "vflat",
    "scannable",
    "tinyscan",
    "clearscanner",
    "simplescan",
    "fastscanner",
    "notebloc",
    "docscanner",
    "adobescan",
})
_OCR_SCANNER_PATH_SEGMENTS = frozenset({"scan", "watermark"})
_OCR_METADATA_TOKEN_RE = re.compile(
    r"(?:https?://|www\.)\S+|page\s+\d+(?:\s+of\s+\d+)?",
    re.IGNORECASE,
)


def _is_scanner_url(token: str) -> bool:
    lower = token.lower()
    if not lower.startswith(("http://", "https://", "www.")):
        return False
    try:
        parsed = urlsplit(lower if "://" in lower else f"https://{lower}")
    except ValueError:
        return False
    host = (parsed.hostname or "").strip(".")
    if any(label in _OCR_SCANNER_DOMAINS for label in host.split(".")):
        return True
    segments = [seg for seg in parsed.path.split("/") if seg]
    return any(seg in _OCR_SCANNER_PATH_SEGMENTS for seg in segments)


def _is_ocr_metadata_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    pos = 0
    matched_any = False
    for match in _OCR_METADATA_TOKEN_RE.finditer(stripped):
        if stripped[pos:match.start()].strip():
            return False
        token = match.group(0)
        if token.lower().startswith(("http://", "https://", "www.")) and not _is_scanner_url(token):
            return False
        matched_any = True
        pos = match.end()
    return matched_any and not stripped[pos:].strip()


def _ocr_content(text: str) -> str:
    """Drop scanner metadata-only lines, keeping document links, equations, and inline references."""
    return "".join(
        line for line in text.splitlines(keepends=True)
        if not _is_ocr_metadata_line(line)
    ).strip()


type EmbeddedPass = tuple[int, list[str], list[bool], int]


def _extract_embedded_pass(
    data: bytes,
    *,
    max_pages: int,
    ocr_min_text_chars: int,
    max_ocr_pages: int | None = None,
) -> EmbeddedPass:
    """Thread-confined PyMuPDF pass extracting embedded text and counting OCR pages."""
    if not data or not data.startswith(b"%PDF-"):
        raise InvalidPdfError("Uploaded file is not a valid PDF document.")

    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise InvalidPdfError("Uploaded PDF is corrupted or unreadable.") from exc

    try:
        if doc.needs_pass or doc.is_encrypted:
            raise InvalidPdfError("Password-protected or encrypted PDFs are not supported.")
        total_pages = int(doc.page_count)
        if total_pages < 1:
            raise InvalidPdfError("PDF document contains no pages.")
        if total_pages > max_pages:
            raise PdfPageLimitExceededError(page_count=total_pages, max_pages=max_pages)

        embedded_texts: list[str] = []
        needs_ocr: list[bool] = []
        ocr_required_count = 0
        for idx in range(total_pages):
            page = doc[idx]
            text_page = page.get_textpage(flags=pymupdf.TEXTFLAGS_TEXT)
            raw_text = _clean_text(text_page.extractText(), idx + 1, "embedded")
            embedded_texts.append(raw_text)
            page_needs_ocr = (
                len(raw_text.strip()) < ocr_min_text_chars or _has_scanned_body(page, text_page)
            )
            needs_ocr.append(page_needs_ocr)
            if page_needs_ocr:
                ocr_required_count += 1
                if max_ocr_pages is not None and ocr_required_count > max_ocr_pages:
                    raise OcrPageLimitExceededError(ocr_required_count, max_ocr_pages)

        return total_pages, embedded_texts, needs_ocr, ocr_required_count
    finally:
        doc.close()


def _render_single_page_png(
    data: bytes,
    *,
    page_index: int,
    render_dpi: int,
    max_pixels: int,
) -> bytes:
    """Thread-confined PyMuPDF render of a single page to grayscale PNG bytes."""
    doc = pymupdf.open(stream=data, filetype="pdf")
    try:
        return _render_doc_page_png(doc, page_index=page_index, render_dpi=render_dpi, max_pixels=max_pixels)
    finally:
        doc.close()


def _render_doc_page_png(
    doc: pymupdf.Document,
    *,
    page_index: int,
    render_dpi: int,
    max_pixels: int,
) -> bytes:
    page = doc[page_index]
    zoom = render_dpi / 72.0
    rect = page.rect
    width = max(1.0, float(rect.width))
    height = max(1.0, float(rect.height))
    projected_pixels = (width * zoom) * (height * zoom)
    if projected_pixels > max_pixels:
        zoom = math.sqrt(max_pixels / (width * height))
    matrix = pymupdf.Matrix(zoom, zoom)
    pixmap = page.get_pixmap(matrix=matrix, colorspace=pymupdf.csGRAY, alpha=False)
    return pixmap.tobytes("png")


class _PdfRenderSession:
    """Reuses one PyMuPDF document handle inside the single-threaded PyMuPDF executor."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._doc: pymupdf.Document | None = None

    def render_page_png(self, page_index: int, *, render_dpi: int, max_pixels: int) -> bytes:
        if self._doc is None:
            self._doc = pymupdf.open(stream=self._data, filetype="pdf")
        return _render_doc_page_png(
            self._doc, page_index=page_index, render_dpi=render_dpi, max_pixels=max_pixels
        )

    def close(self) -> None:
        if self._doc is not None:
            self._doc.close()
            self._doc = None


async def inspect_pdf_text(data: bytes, settings: Settings) -> EmbeddedPass:
    return await run_in_pymupdf_thread(
        _extract_embedded_pass, data, max_pages=settings.max_pdf_pages,
        ocr_min_text_chars=settings.ocr_min_text_chars, max_ocr_pages=settings.max_ocr_pages,
    )


async def extract_pdf_pages(
    data: bytes,
    *,
    settings: Settings,
    ocr_engine: OcrEngine,
    ocr_semaphore: asyncio.Semaphore,
    inspection: EmbeddedPass | None = None,
    on_page_done: Callable[[int, int, int, int], Awaitable[None]] | None = None,
    on_pages_ready: Callable[[list[ExtractedPage]], Awaitable[None]] | None = None,
) -> ExtractedDocument:
    """Extract per-page text with PyMuPDF and bounded sequential grayscale Tesseract OCR."""
    total_pages, embedded_texts, needs_ocr, ocr_required_count = (
        inspection or await inspect_pdf_text(data, settings)
    )

    pages: list[ExtractedPage | None] = [None] * total_pages
    embedded_done = 0
    ocr_done = 0

    # When OCR is required and progressive callback is supplied, publish embedded
    # pages immediately so users can search/chat with digital pages while OCR runs.
    embedded_batch: list[ExtractedPage] = []
    for idx in range(total_pages):
        if not needs_ocr[idx]:
            page = ExtractedPage(
                page_number=idx + 1,
                text=embedded_texts[idx].strip(),
                extraction_method=ExtractionMethod.EMBEDDED,
            )
            pages[idx] = page
            embedded_done += 1
            if ocr_required_count > 0 and on_pages_ready is not None:
                embedded_batch.append(page)
            if on_page_done is not None and ocr_required_count == 0:
                await on_page_done(idx + 1, total_pages, embedded_done, ocr_done)

    if embedded_batch and on_pages_ready is not None:
        await on_pages_ready(embedded_batch)
        if on_page_done is not None:
            await on_page_done(embedded_done, total_pages, embedded_done, 0)

    if ocr_required_count > 0:
        if not embedded_batch and on_page_done is not None:
            await on_page_done(0, total_pages, embedded_done, 0)
        session = _PdfRenderSession(data)
        pending_ocr: list[ExtractedPage] = []
        published_ocr = False
        last_flush = perf_counter()
        try:
            for idx in range(total_pages):
                if not needs_ocr[idx]:
                    continue
                page_number = idx + 1
                async with ocr_semaphore:
                    png_bytes = await run_in_pymupdf_thread(
                        session.render_page_png,
                        idx,
                        render_dpi=settings.ocr_render_dpi,
                        max_pixels=settings.ocr_max_page_pixels,
                    )
                    recognized = await ocr_engine.recognize(
                        png_bytes,
                        timeout_seconds=settings.ocr_page_timeout_seconds,
                    )
                text = (
                    _ocr_content(_clean_text(recognized, page_number, "ocr"))
                    or _ocr_content(embedded_texts[idx])
                )
                ocr_page = ExtractedPage(
                    page_number=page_number,
                    text=text,
                    extraction_method=ExtractionMethod.OCR,
                )
                pages[idx] = ocr_page
                ocr_done += 1
                if on_pages_ready is not None:
                    pending_ocr.append(ocr_page)
                    should_flush = (
                        (not published_ocr and bool(text))
                        or ocr_done == ocr_required_count
                        or len(pending_ocr) >= 3
                        or perf_counter() - last_flush >= 6.0
                    )
                    if should_flush:
                        published_ocr |= any(p.text for p in pending_ocr)
                        await on_pages_ready(pending_ocr)
                        pending_ocr = []
                        last_flush = perf_counter()
                if on_page_done is not None:
                    await on_page_done(embedded_done + ocr_done, total_pages, embedded_done, ocr_done)
        finally:
            await run_in_pymupdf_thread(session.close)

    final_pages = [p for p in pages if p is not None]
    return ExtractedDocument(
        total_pages=total_pages,
        embedded_pages=embedded_done,
        ocr_pages=ocr_done,
        pages=final_pages,
    )
