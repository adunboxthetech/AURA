from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import urlsplit

ProviderPreference = Literal["default", "groq", "gemini"]


@dataclass(frozen=True)
class LLMMessage:
    role: Literal["system", "user", "assistant"]
    content: str


@dataclass(frozen=True)
class WebCitation:
    title: str
    url: str


@dataclass(frozen=True)
class WebSearchSnippet:
    title: str
    url: str
    content: str


def web_citation(title: object, url: object) -> WebCitation | None:
    if (
        not isinstance(url, str)
        or not url
        or any(ch.isspace() or ord(ch) < 32 or ch == "\\" for ch in url)
    ):
        return None
    try:
        parts = urlsplit(url)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
        ):
            return None
        _ = parts.port  # Reject invalid port syntax.
    except ValueError:
        return None
    label = title.strip() if isinstance(title, str) else ""
    return WebCitation(label[:320] or parts.hostname, url)


class LLMProviderError(Exception):
    def __init__(
        self,
        code: str,
        *,
        message: str | None = None,
        retryable: bool,
        status_code: int | None = None,
        retry_after_seconds: float | None = None,
    ) -> None:
        super().__init__(code)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


class LLMProvider(Protocol):
    name: str

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 256,
        timeout_seconds: float | None = None,
    ) -> str: ...

    def stream(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 1024,
        timeout_seconds: float | None = None,
    ) -> AsyncIterator[str]: ...


class WebSearchLLMProvider(Protocol):
    def stream_web_grounded(
        self, *, system_prompt: str, question: str, timeout_seconds: float | None = None
    ) -> AsyncIterator[tuple[str | None, list[WebCitation]]]: ...
