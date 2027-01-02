from __future__ import annotations

import ipaddress
import re
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import urlsplit

ProviderPreference = Literal["default", "groq", "gemini"]

_MAX_WEB_URL_CHARS = 2048
_NON_PUBLIC_HOST_SUFFIXES = (
    ".localhost",
    ".local",
    ".localdomain",
    ".internal",
    ".home.arpa",
    ".in-addr.arpa",
    ".ip6.arpa",
    ".lan",
    ".intranet",
    ".corp",
    ".home",
)
_NUMERIC_LABEL_RE = re.compile(r"^(?:0x[0-9a-f]+|[0-9]+)$", re.IGNORECASE)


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


def _is_public_web_host(hostname: str) -> bool:
    if "%" in hostname:
        return False
    host = hostname.rstrip(".").lower()
    if not host or "." not in host or host.startswith(".") or ".." in host:
        return False
    if host == "localhost" or host.endswith(_NON_PUBLIC_HOST_SUFFIXES):
        return False
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        if ":" in host:
            return False
        labels = host.split(".")
        return not all(_NUMERIC_LABEL_RE.fullmatch(label) for label in labels)
    if isinstance(addr, ipaddress.IPv6Address):
        if addr.sixtofour is not None or addr.teredo is not None:
            return False
        if addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
    return addr.is_global and not (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


def web_citation(title: object, url: object) -> WebCitation | None:
    if (
        not isinstance(url, str)
        or not url
        or len(url) > _MAX_WEB_URL_CHARS
        or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 or ch == "\\" for ch in url)
    ):
        return None
    try:
        parts = urlsplit(url)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.hostname
            or not _is_public_web_host(parts.hostname)
            or parts.username is not None
            or parts.password is not None
        ):
            return None
        port = parts.port  # Reject invalid port syntax.
        if port == 0:
            return None
    except ValueError:
        return None
    cleaned_title = (
        " ".join(
            "".join(
                ch
                for ch in title
                if ch.isspace() or (ord(ch) >= 32 and not 127 <= ord(ch) <= 159)
            ).split()
        )
        if isinstance(title, str)
        else ""
    )
    return WebCitation(cleaned_title[:320] or parts.hostname, url)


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


class WebSearchProvider(Protocol):
    async def search(self, *, question: str) -> list[WebSearchSnippet]: ...
