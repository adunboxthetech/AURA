from __future__ import annotations

import math
import re
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.core.config import Settings, is_missing_or_placeholder
from app.providers.http import post_json, unavailable
from app.providers.protocol import (
    WebSearchProvider,
    WebSearchSnippet,
    web_citation,
)

TAVILY_SEARCH_URL = "https://api.tavily.com/search"
WEB_SEARCH_MAX_RESULTS = 5
WEB_SEARCH_TIMEOUT_SECONDS = 6.0
MAX_SEARCH_QUERY_CHARS = 400
MAX_SNIPPET_CHARS = 1500
MIN_SNIPPET_CHARS = 20
MIN_SNIPPET_WORDS = 3
MIN_SNIPPET_UNIQUE_WORDS = 2
MIN_SNIPPET_SCORE = 0.2

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_WORD_RE = re.compile(r"[^\W\d_]{2,}")
_LETTER_RE = re.compile(r"[^\W\d_]")

_BOILERPLATE_SNIPPET_RE = re.compile(
    r"^(?:"
    r"(?:please\s+)?enable\s+javascript|"
    r"javascript\s+is\s+(?:required|disabled)|"
    r"verify\s+you\s+are\s+(?:a\s+)?human|"
    r"checking\s+your\s+browser|"
    r"access\s+denied\b|"
    r"(?:403\s+forbidden|404\s+not\s+found|page\s+not\s+found)\b|"
    r"sign\s+in\s+to\s+(?:continue|view|read|access)|"
    r"log\s+in\s+to\s+(?:continue|view|read|access)|"
    r"cookies?\s+(?:are\s+)?(?:disabled|required)|"
    r"subscribe\s+to\s+(?:continue\s+reading|read\s+the\s+full)"
    r")",
    re.IGNORECASE,
)

# Only the current question is eligible. Decline the entire search instead of
# trying to redact and forward fragments of credentials or pasted material.
_UNSAFE_QUERY = re.compile(
    r"```|-----BEGIN|Traceback \(most recent call last\)|<(/?source_excerpt|/?web_excerpt)\b|"
    r"\b(?:confidential|private (?:notes|document)|do not share)\b|"
    r"\b(?:excerpt|passage|my notes|document|raw text|pasted text)\s*[:=]|"
    r"\b(?:authorization|cookie|set-cookie)\s*:|\bbearer\s+[\w./+=-]{10,}|"
    r"\b(?:[\w-]*?(?:api[ _-]?key|token|secret|password|passwd|pwd|private[ _-]?key|"
    r"session[ _-]?id|database[ _-]?url|pin|passcode|signature|smtp[ _-]?pass)|"
    r"student\s*id|roll\s*no|passport|account\s*(?:no|number)|ssn|cvv)"
    r"[\"']?\s*(?:[:=]|\bis\b)\s*\S+|"
    r"\b(?:sk-|AIza|AKIA|gh[pousr]_|github_pat_|gsk_|tvly-|xox[baprs]-|eyJ|"
    r"glpat-|npm_|hf_|xkeysib-|sk_live_|rk_live_)[\w-]{10,}|"
    r"[\w.+-]+@[\w.-]+\.\w+|\b[a-z]{5}\d{4}[a-z]\b|\b\d{3}-\d{2}-\d{4}\b|"
    r"\b(?:localhost[:/]|[\w.-]+\.(?:local|internal|corp|lan|intranet)\b)|"
    r"\b(?:data:\w+/|javascript:|file:/|[a-z]:\\Users\\)|/(?:Users|home|root)/|~/|"
    r"\b(?:fe80:|f[cd][a-f0-9]{2}:)|::1\b|\b(?:\d{1,3}\.){3}\d{1,3}\b",
    re.IGNORECASE,
)
_OPAQUE = re.compile(r"[a-zA-Z0-9+/=_]{24,}")
_NUMBER = re.compile(r"\d(?:[\s().-]*\d){9,}")
_URL = re.compile(r"\b[\w+.-]+://\S+")


def safe_search_query(question: str) -> str | None:
    """Skip sensitive-looking questions. Never accept a PDF, prompt or history here."""
    if not isinstance(question, str) or not 2 <= len(question) <= MAX_SEARCH_QUERY_CHARS:
        return None
    if _CONTROL_CHAR_RE.search(question) or len(question.strip().splitlines()) > 2:
        return None
    query = " ".join(question.split())
    if not _LETTER_RE.search(query) or _UNSAFE_QUERY.search(query):
        return None
    for token in _OPAQUE.findall(query):
        if any(c.isdigit() for c in token) or re.fullmatch("[a-fA-F]{32,}", token):
            return None
    for number in _NUMBER.findall(query):
        if not re.fullmatch(r"97[89]\d{10}", re.sub(r"\D", "", number)):
            return None
    for url in _URL.findall(query):
        if not web_citation("", url) or "?" in url or "#" in url:
            return None
    return query


def _cap_timeout(timeout_seconds: float | None) -> float:
    if (
        timeout_seconds is None
        or isinstance(timeout_seconds, bool)
        or not math.isfinite(timeout_seconds)
        or timeout_seconds <= 0
    ):
        return WEB_SEARCH_TIMEOUT_SECONDS
    return min(float(timeout_seconds), WEB_SEARCH_TIMEOUT_SECONDS)


def _canonical_url_key(url: str) -> str:
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").rstrip(".").lower()
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    default_port = 80 if scheme == "http" else 443
    netloc = host if port is None or port == default_port else f"{host}:{port}"
    path = parts.path.rstrip("/") or "/"
    return urlunsplit((scheme, netloc, path, parts.query, ""))


def _clip_snippet(text: str, limit: int = MAX_SNIPPET_CHARS) -> str:
    if len(text) <= limit:
        return text
    clipped = text[:limit]
    cut = clipped.rfind(" ")
    if cut >= limit // 2:
        clipped = clipped[:cut]
    return clipped.rstrip(" ,;:-")


def _normalize_snippet(item: object) -> WebSearchSnippet | None:
    if not isinstance(item, dict):
        return None
    raw_url = item.get("url")
    raw_title = item.get("title")
    raw_content = item.get("content")
    if not isinstance(raw_url, str) or not isinstance(raw_content, str):
        return None
    if raw_title is not None and not isinstance(raw_title, str):
        return None
    if "\x00" in raw_content or (isinstance(raw_title, str) and "\x00" in raw_title):
        return None

    if "score" in item and item["score"] is not None:
        score = item["score"]
        if (
            isinstance(score, bool)
            or not isinstance(score, (int, float))
            or not MIN_SNIPPET_SCORE <= score <= 1.0
        ):
            return None

    citation = web_citation(raw_title, raw_url)
    if citation is None:
        return None

    cleaned_content = " ".join(_CONTROL_CHAR_RE.sub("", raw_content).split())
    if len(cleaned_content) < MIN_SNIPPET_CHARS:
        return None
    if len(cleaned_content) <= 180 and _BOILERPLATE_SNIPPET_RE.search(cleaned_content):
        return None
    words = _WORD_RE.findall(cleaned_content)
    if len(words) < MIN_SNIPPET_WORDS or len({w.lower() for w in words}) < MIN_SNIPPET_UNIQUE_WORDS:
        return None

    return WebSearchSnippet(citation.title, citation.url, _clip_snippet(cleaned_content))


class TavilyWebSearchProvider:
    def __init__(
        self,
        *,
        api_key: str,
        timeout_seconds: float = WEB_SEARCH_TIMEOUT_SECONDS,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._headers = {"Authorization": f"Bearer {api_key}"}
        self._timeout = _cap_timeout(timeout_seconds)
        self._transport = transport

    async def search(self, *, question: str) -> list[WebSearchSnippet]:
        safe_query = safe_search_query(question)
        if safe_query is None:
            return []
        data = await post_json(
            TAVILY_SEARCH_URL,
            headers=self._headers,
            timeout=self._timeout,
            transport=self._transport,
            payload={
                "query": safe_query,
                "max_results": WEB_SEARCH_MAX_RESULTS,
                "search_depth": "basic",
            },
        )
        raw_results = data.get("results")
        if raw_results is None:
            return []
        if not isinstance(raw_results, list):
            raise unavailable()

        snippets: list[WebSearchSnippet] = []
        seen: set[str] = set()
        for item in raw_results[:WEB_SEARCH_MAX_RESULTS]:
            snippet = _normalize_snippet(item)
            if snippet is None:
                continue
            key = _canonical_url_key(snippet.url)
            if key in seen:
                continue
            seen.add(key)
            snippets.append(snippet)
        return snippets


def build_web_search_provider(
    settings: Settings,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> WebSearchProvider | None:
    if settings.offline_demo_mode:
        return None
    if settings.web_search_provider == "tavily":
        key = settings.tavily_api_key
        if key is not None and not is_missing_or_placeholder(key):
            return TavilyWebSearchProvider(
                api_key=key.get_secret_value().strip(),
                transport=transport,
                timeout_seconds=_cap_timeout(settings.llm_request_timeout_seconds),
            )
    return None
