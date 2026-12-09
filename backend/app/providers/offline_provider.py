from __future__ import annotations

import re
from collections.abc import AsyncIterator, Sequence
from html import unescape

from app.providers.protocol import LLMMessage

_QUESTION = re.compile(r"<question>(.*?)</question>", re.DOTALL)
_WORD = re.compile(r"[^\W_]+")
_QUESTION_WORDS = frozenset(
    [
        "a",
        "an",
        "about",
        "above",
        "also",
        "and",
        "answer",
        "are",
        "be",
        "by",
        "can",
        "compare",
        "could",
        "covered",
        "describe",
        "did",
        "do",
        "does",
        "explain",
        "for",
        "from",
        "give",
        "how",
        "i",
        "in",
        "is",
        "it",
        "its",
        "me",
        "more",
        "of",
        "on",
        "or",
        "please",
        "previous",
        "question",
        "should",
        "show",
        "some",
        "than",
        "that",
        "the",
        "their",
        "them",
        "these",
        "they",
        "this",
        "those",
        "to",
        "was",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
    ]
)
_SENTENCE = re.compile(r"(?<=[.!?])\s+")
_EXCERPT = re.compile(r'<source_excerpt index="([0-9]+)"[^>]*>(.*?)</source_excerpt>', re.DOTALL)


def offline_question_terms(text: str) -> set[str]:
    return set(_WORD.findall(text.casefold())) - _QUESTION_WORDS


def _relevant_sentence(excerpt: str, terms: set[str]) -> str:
    sentences = _SENTENCE.split(" ".join(excerpt.split()))
    return max(sentences, key=lambda text: len(terms & offline_question_terms(text)))


class OfflineDeterministicLLMProvider:
    name = "offline"

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 256,
        timeout_seconds: float | None = None,
    ) -> str:
        return messages[-1].content if messages else ""

    async def stream(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 1024,
        timeout_seconds: float | None = None,
    ) -> AsyncIterator[str]:
        if not messages:
            return
        prompt = messages[-1].content
        excerpts = _EXCERPT.findall(prompt)
        question = _QUESTION.search(prompt)
        terms = offline_question_terms(unescape(question[1])) if question else set()
        if excerpts:
            yield "**From the selected sources**\n\n"
        for index, text in excerpts[:2]:
            snippet = _relevant_sentence(unescape(text), terms)
            if len(snippet) > 360:
                snippet = snippet[:360].rsplit(" ", 1)[0] + "…"
            yield f"- {snippet} [{index}]\n"
