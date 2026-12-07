from __future__ import annotations

import hashlib
import re

from app.db.models import ChunkContentType, ExtractionMethod
from app.documents.pdf_extractor import ExtractedPage
from app.repositories.protocols import ChunkCreate

DEFAULT_CHUNK_SIZE_CHARS = 1200
DEFAULT_CHUNK_OVERLAP_CHARS = 150

_HEADING_RE = re.compile(
    r"^(?:(?:module|unit|chapter|section)\s+\d+[\.:]?.*|\d+(?:\.\d+){0,3}\s+[A-Z].{2,75})$",
    re.IGNORECASE,
)
_FORMULA_RE = re.compile(r"[=∑∫∏√±≤≥≠≈∈∀∃λθμσ]|(?:\bO\([^)]+\))")


def _detect_section_heading(text: str) -> str | None:
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or len(stripped) > 90:
            continue
        if _HEADING_RE.match(stripped):
            return stripped
        if stripped.isupper() and 4 <= len(stripped) <= 70 and any(c.isalpha() for c in stripped):
            return stripped
    return None


def _detect_content_type(text: str) -> ChunkContentType:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    pipe_lines = sum(1 for ln in lines if ln.count("|") >= 2 or "\t" in ln)
    has_table = pipe_lines >= 2
    has_formula = len(_FORMULA_RE.findall(text)) >= 2
    if has_table and has_formula:
        return ChunkContentType.MIXED
    if has_table:
        return ChunkContentType.TABLE
    if has_formula:
        return ChunkContentType.FORMULA
    return ChunkContentType.TEXT


def _split_page_text(
    text: str,
    *,
    chunk_size: int,
    overlap: int,
) -> list[str]:
    cleaned = text.strip()
    if not cleaned:
        return []
    if len(cleaned) <= chunk_size:
        return [cleaned]

    pieces: list[str] = []
    start = 0
    total = len(cleaned)
    step_floor = max(1, chunk_size - overlap)

    while start < total:
        end = min(total, start + chunk_size)
        if end < total:
            # Prefer breaking on paragraph or whitespace near the end of the window
            para_break = cleaned.rfind("\n\n", start + step_floor // 2, end)
            if para_break > start:
                end = para_break
            else:
                ws_break = cleaned.rfind(" ", start + step_floor // 2, end)
                if ws_break > start:
                    end = ws_break

        piece = cleaned[start:end].strip()
        if piece:
            pieces.append(piece)

        if end >= total:
            break
        next_start = max(start + 1, end - overlap)
        start = next_start

    return pieces


def chunk_extracted_pages(
    pages: list[ExtractedPage],
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE_CHARS,
    overlap: int = DEFAULT_CHUNK_OVERLAP_CHARS,
) -> list[ChunkCreate]:
    """Deterministically chunk extracted pages while preserving exact page provenance."""
    # Build atomic page segments (preserving page_number and extraction_method)
    segments: list[tuple[int, str, ExtractionMethod]] = []
    for page in pages:
        for part in _split_page_text(page.text, chunk_size=chunk_size, overlap=overlap):
            segments.append((page.page_number, part, page.extraction_method))

    if not segments:
        return []

    chunks: list[ChunkCreate] = []
    current_segments: list[tuple[int, str, ExtractionMethod]] = []
    current_len = 0
    last_heading: str | None = None

    def _flush() -> None:
        nonlocal current_segments, current_len, last_heading
        if not current_segments:
            return
        # Merge adjacent segments from the same page within one chunk
        merged_segments: list[dict[str, object]] = []
        for pg, txt, method in current_segments:
            if merged_segments and merged_segments[-1]["page_number"] == pg:
                merged_segments[-1]["text"] = f"{merged_segments[-1]['text']}\n{txt}"
                if method == ExtractionMethod.OCR:
                    merged_segments[-1]["extraction_method"] = ExtractionMethod.OCR.value
            else:
                merged_segments.append(
                    {
                        "page_number": pg,
                        "text": txt,
                        "extraction_method": method.value,
                    }
                )

        joined_text = "\n\n".join(str(seg["text"]) for seg in merged_segments).strip()
        if not joined_text:
            current_segments = []
            current_len = 0
            return

        detected_heading = _detect_section_heading(joined_text)
        if detected_heading:
            last_heading = detected_heading

        page_start = min(int(seg["page_number"]) for seg in merged_segments)
        page_end = max(int(seg["page_number"]) for seg in merged_segments)
        overall_method = (
            ExtractionMethod.OCR
            if any(seg["extraction_method"] == ExtractionMethod.OCR.value for seg in merged_segments)
            else ExtractionMethod.EMBEDDED
        )
        content_sha256 = hashlib.sha256(joined_text.encode("utf-8")).hexdigest()

        chunks.append(
            ChunkCreate(
                ordinal=len(chunks),
                text=joined_text,
                section_heading=detected_heading or last_heading,
                content_type=_detect_content_type(joined_text),
                page_start=page_start,
                page_end=page_end,
                page_segments_json=merged_segments,
                extraction_method=overall_method,
                content_sha256=content_sha256,
            )
        )
        current_segments = []
        current_len = 0

    for pg, txt, method in segments:
        projected = current_len + (2 if current_segments else 0) + len(txt)
        if current_segments and projected > chunk_size:
            _flush()
        current_segments.append((pg, txt, method))
        current_len += (2 if len(current_segments) > 1 else 0) + len(txt)

    _flush()
    return chunks
