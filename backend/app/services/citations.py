from __future__ import annotations

import re
from collections.abc import AsyncIterator, Sequence
from dataclasses import replace
from typing import Any
from uuid import UUID

from app.db.models import ExtractionMethod
from app.providers.offline_provider import offline_question_terms
from app.providers.protocol import WebSearchSnippet, web_citation
from app.retrieval.rrf import FusedChunk
from app.services.context_budget import Evidence

# Mirror the renderer's prose-only numeric groups. Array subscripts, math,
# fenced examples and Markdown link labels cannot establish provenance.
_MARKER = r"\[\s*[0-9]+(?:\s*[,;]\s*[0-9]+)*\s*\]"
_MARKERS = re.compile(rf"(?<![A-Za-z0-9_\[\]]){_MARKER}(?:[ \t]*[,;]?[ \t]*{_MARKER})*")
_NON_PROSE = re.compile(
    r"(`{3,}|~{3,}|\$\$)[\s\S]*?(?:\1|$)|(`+)[^\n]*?\2|\$[^$\n]+\$|"
    r"!?\[[^]\n]*\]\([^)\n]*\)"
)


def citation_numbers(text: str) -> list[str]:
    prose = _NON_PROSE.sub(" ", text)
    return [n for match in _MARKERS.finditer(prose) for n in re.findall(r"[0-9]+", match[0])]


# Some models use full-width brackets with optional line references despite the requested [index] format.
# Only the excerpt index is meaningful. PDF locations always come from stored chunks.
_PROVIDER_REF = re.compile(r"【([1-9][0-9]{0,5})(?:†L[0-9]{1,8}(?:-L?[0-9]{1,8})?)?】")


async def normalize_pdf_citations(stream: AsyncIterator[str]) -> AsyncIterator[str]:
    """Convert provider references without buffering the entire response."""
    pending = ""
    async for delta in stream:
        text = pending + delta
        pending = ""
        start = text.rfind("【")
        if start >= 0 and len(text) - start < 32 and "】" not in text[start:]:
            pending = text[start:]
            text = text[:start]
        if text:
            yield _PROVIDER_REF.sub(r" [\1]", text)
    if pending:
        yield pending


def extract_citation_indices(answer_text: str, item_count: int) -> list[int]:
    """Return unique 1-based cited indices in order of appearance within 1..item_count."""
    if item_count <= 0:
        return []
    indices: list[int] = []
    seen: set[int] = set()
    max_digits = len(str(item_count))
    for value in citation_numbers(answer_text):
        digits = value.lstrip("0")
        if not digits or len(digits) > max_digits:
            continue
        index = int(digits)
        if index > item_count or index in seen:
            continue
        seen.add(index)
        indices.append(index)
    return indices


def resolve_answer_citations(
    answer_text: str,
    included: Sequence[Evidence],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Keep one numeric namespace, even when a provider skips or reorders excerpts."""
    pdfs, links = [], []
    seen: set[UUID] = set()
    for index in extract_citation_indices(answer_text, len(included)):
        chunk = included[index - 1]
        if isinstance(chunk, WebSearchSnippet):
            if link := web_citation(chunk.title, chunk.url):
                links.append({"citation_index": index, "title": link.title, "url": link.url})
            continue
        if chunk.chunk_id in seen:
            continue
        seen.add(chunk.chunk_id)
        citation = chunk_citation(chunk)
        citation["citation_index"] = index
        if len(chunk.page_segments_json) > 1:
            cited = [
                paragraph for paragraph in _NON_PROSE.sub(" ", answer_text).split("\n\n")
                if index in extract_citation_indices(paragraph, len(included))
            ]
            _focus_cited_page(citation, chunk, " ".join(cited))
        pdfs.append(citation)
    return pdfs, links


def _matching_page(chunk: FusedChunk, terms: set[str]) -> dict[str, Any] | None:
    """Keep the whole range unless one stored segment clearly matches the answer."""
    if len(chunk.page_segments_json) < 2:
        return None
    ranked = sorted(
        (
            (len(terms & offline_question_terms(str(seg.get("text", "")))), seg)
            for seg in chunk.page_segments_json
        ),
        key=lambda item: item[0],
        reverse=True,
    )
    score, best = ranked[0]
    page = best.get("page_number")
    method = best.get("extraction_method")
    if score < 2 or score == ranked[1][0]:
        return None
    if type(page) is not int or not chunk.page_start <= page <= chunk.page_end:
        return None
    if method not in ("ocr", "embedded") or not isinstance(best.get("text"), str):
        return None
    return best


def quoted_pdf_source(chunk: FusedChunk, question: str, excerpt: str) -> tuple[FusedChunk, str]:
    """Focus a fallback quote, never using material clipped from the model prompt."""
    best = _matching_page(chunk, offline_question_terms(question))
    if best and best["text"] in excerpt and len(best["text"]) <= 650:
        page = best["page_number"]
        return replace(
            chunk, text=best["text"], page_start=page, page_end=page,
            extraction_method=ExtractionMethod(best["extraction_method"]),
            page_segments_json=[best],
        ), best["text"]
    return chunk, excerpt[:650]


def _focus_cited_page(citation: dict[str, Any], chunk: FusedChunk, answer: str) -> None:
    terms = offline_question_terms(answer) - set(citation_numbers(answer))
    best = _matching_page(chunk, terms)
    if not best:
        return
    page = best["page_number"]
    method = best["extraction_method"]
    # A page heading can use most of the highlight budget. Start at the
    # sentence with the most matching terms and keep the excerpt contiguous.
    text = " ".join(best["text"].split())
    if len(text) > 320:
        sentences = re.split(r"(?<=[.!?]) ", text)
        focus = max(sentences, key=lambda sentence: len(terms & offline_question_terms(sentence)))
        # Include adjacent supporting sentences when they fit, without
        # cutting through a word just to fill the remaining space.
        start = text.index(focus)
        for sentence in reversed(sentences[:sentences.index(focus)]):
            earlier = start - len(sentence) - 1
            if len(text) - earlier > 320:
                break
            start = earlier
        text = text[start:]
    citation.update(
        page_start=page, page_end=page, extraction_method=method,
        excerpt=text[:320].rstrip(),
    )


def chunk_citation(chunk: FusedChunk) -> dict[str, Any]:
    return {
        "chunk_id": str(chunk.chunk_id),
        "source_id": str(chunk.source_id),
        "source_name": chunk.source_name,
        "page_start": chunk.page_start,
        "page_end": chunk.page_end,
        "excerpt": " ".join(chunk.text.split())[:320].rstrip(),
        "extraction_method": chunk.extraction_method.value,
    }
