from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from pydantic import SecretStr

from app.providers.protocol import LLMProviderError, WebSearchSnippet, web_citation
from app.providers.web_search import (
    MAX_SEARCH_QUERY_CHARS,
    MAX_SNIPPET_CHARS,
    WEB_SEARCH_TIMEOUT_SECONDS,
    TavilyWebSearchProvider,
    build_web_search_provider,
    safe_search_query,
)


def _mock_tavily(results, *, calls: list[httpx.Request] | None = None, status: int = 200):
    def handler(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(request)
        if isinstance(results, str):
            return httpx.Response(status, text=results)
        return httpx.Response(status, json=results)

    return httpx.MockTransport(handler)


@pytest.mark.parametrize(
    "question,expected",
    [
        ("Explain FIFO.", "Explain FIFO."),
        ("  What is a deadlock in operating systems?  ", "What is a deadlock in operating systems?"),
        ("Compare BFS and DFS with time complexity.", "Compare BFS and DFS with time complexity."),
        ("Explain Dijkstra's algorithm step by step.", "Explain Dijkstra's algorithm step by step."),
        ("Explain JWT authentication and bearer tokens.", "Explain JWT authentication and bearer tokens."),
        ("How does bcrypt password hashing work?", "How does bcrypt password hashing work?"),
        ("Public key vs private key cryptography", "Public key vs private key cryptography"),
        ("How should I store an API key securely?", "How should I store an API key securely?"),
        ("Explain OAuth 2.0 authorization code flow with PKCE.", "Explain OAuth 2.0 authorization code flow with PKCE."),
        ("Explain my lecture on paging.\nFocus on thrashing.", "Explain my lecture on paging. Focus on thrashing."),
        ("What is localhost in networking?", "What is localhost in networking?"),
        ("What is ISBN 978-0-262-03384-8?", "What is ISBN 978-0-262-03384-8?"),
        ("Explain API-key-best-practices-2026 in FastAPI.", "Explain API-key-best-practices-2026 in FastAPI."),
        ("Who won the 2026 Nobel Prize in Physics?", "Who won the 2026 Nobel Prize in Physics?"),
        ("Explain https://en.wikipedia.org/wiki/FIFO_(computing_and_electronics)", "Explain https://en.wikipedia.org/wiki/FIFO_(computing_and_electronics)"),
        ("How do I handle HTTP 429 Retry-After headers?", "How do I handle HTTP 429 Retry-After headers?"),
        ("What is the syllabus for CS-701?", "What is the syllabus for CS-701?"),
    ],
)
def test_safe_search_query_allows_normal_english_and_starters(
    question: str, expected: str
) -> None:
    cleaned = safe_search_query(question)
    assert cleaned == expected
    assert safe_search_query(cleaned) == cleaned


@pytest.mark.parametrize(
    "question",
    [
        "",
        "   \n\t  ",
        "12345 67890",
        "Explain\x00FIFO",
        "Explain\x1b[31mFIFO",
        # Oversized / pasted raw documents
        "a " * (MAX_SEARCH_QUERY_CHARS // 2 + 10),
        "Line one.\nLine two.\nLine three.\nLine four.",
        "```python\nprint('hello')\n```",
        "From: a@example.com\nSubject: Notes",
        "Can you explain this excerpt: a private paragraph from my workbook?",
        "Summarize my notes: the example product ships on Tuesday",
        "Confidential draft of section 3",
        "Traceback (most recent call last): KeyError: 'id'",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA",
        # Secrets & credentials
        "Check sk-proj-1234567890abcdefghijklmnop",
        "Key AIzaSyD1234567890123456789012345678901",
        "Token ghp_1234567890abcdefghijklmnopqrstuvwxyz",
        "AWS AKIAIOSFODNN7EXAMPLE",
        "Groq gsk_1234567890abcdefghijklmnop",
        "Tavily tvly-1234567890abcdef",
        "Slack xoxb-1234567890-abcdef",
        "JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "Authorization: Bearer shorttoken",
        "Bearer abcdef1234567890",
        "Cookie: session=abc123def456",
        "api_key=mysecretvalue123",
        "password: correcthorsebattery",
        "database_url=postgres://user:pass@host/db",
        "my password is hunter2",
        "https://example.com/data?token=abcdef123456",
        "Digest 0123456789abcdef0123456789abcdef",
        "Secret A9kLmP2qR7xZ4vN8wC3jH6fD1sT5",
        # Private URLs / local paths / internal hosts / private IPs
        "Check http://localhost:8000/api/workspaces",
        "Check http://127.0.0.1:8080/health",
        "Check http://169.254.169.254/latest/meta-data/",
        "Check http://[::1]/admin",
        "Check http://10.0.0.1/internal",
        "Check http://192.168.1.1/status",
        "Check https://wiki.internal/handbook",
        "Check https://nas.local/docs",
        "Check https://user:pass@example.com/private",
        "Check file:///etc/passwd",
        "Check postgres://admin:secret@db.host:5432/app",
        "Check data:text/html,<script>alert(1)</script>",
        "Check javascript:alert(1)",
        "Check localhost:5173/dashboard",
        "Check service.internal:8080/health",
        "What is running on 192.168.1.10?",
        "Connect to fe80::1",
        "Open /Users/student/Documents/notes.pdf",
        "Open C:\\Users\\student\\notes.pdf",
        "Read ~/.ssh/id_rsa",
        # Private data (PII)
        "Email alice@example.com about chapter 3",
        "Call +91 98765 43210 for notes",
        "Call (555) 234-5678 today",
        "My phone is 9876543210",
        "My SSN is 123-45-6789",
        "PAN ABCDE1234F status",
        "Aadhaar 2345 6789 0123",
        "Card 4111 1111 1111 1111",
        "Student ID: 210012345",
        "roll no: CS21B042",
    ],
)
def test_safe_search_query_blocks_private_secret_and_oversized_inputs(question: str) -> None:
    assert safe_search_query(question) is None


def test_safe_search_query_rejects_non_string() -> None:
    assert safe_search_query(None) is None  # type: ignore[arg-type]


async def test_search_success_dedupes_and_filters_unsafe_urls() -> None:
    calls: list[httpx.Request] = []
    provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(
            {
                "results": [
                    {
                        "title": "  Queue\n\tGuide ",
                        "url": "https://example.org/fifo",
                        "content": "  FIFO  schedules\nitems in first-in, first-out order. ",
                        "score": 0.85,
                    },
                    {
                        "title": "Duplicate Variant",
                        "url": "https://EXAMPLE.ORG:443/fifo/#section",
                        "content": "Duplicate page with fragment and uppercase host.",
                        "score": 0.9,
                    },
                    {
                        "title": "Second Valid",
                        "url": "https://example.org/queue?page=2",
                        "content": "Queues support enqueue at the rear and dequeue at the front.",
                    },
                    {
                        "title": "Private IP",
                        "url": "http://127.0.0.1/internal",
                        "content": "Internal dashboard content that must never be returned.",
                    },
                    {
                        "title": "",
                        "url": "https://example.org/fallback-title",
                        "content": "Fallback title should use hostname when title is empty.",
                    },
                ]
            },
            calls=calls,
        ),
    )

    snippets = await provider.search(question="  Explain\nFIFO. ")
    assert len(calls) == 1
    assert str(calls[0].url) == "https://api.tavily.com/search"
    assert calls[0].headers["Authorization"] == "Bearer mock-tavily-key"
    assert json.loads(calls[0].content) == {
        "query": "Explain FIFO.",
        "max_results": 5,
        "search_depth": "basic",
    }
    assert snippets == [
        WebSearchSnippet(
            "Queue Guide",
            "https://example.org/fifo",
            "FIFO schedules items in first-in, first-out order.",
        ),
        WebSearchSnippet(
            "Second Valid",
            "https://example.org/queue?page=2",
            "Queues support enqueue at the rear and dequeue at the front.",
        ),
        WebSearchSnippet(
            "example.org",
            "https://example.org/fallback-title",
            "Fallback title should use hostname when title is empty.",
        ),
    ]


async def test_search_skips_network_for_unsafe_question() -> None:
    calls: list[httpx.Request] = []
    provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily({"results": []}, calls=calls),
    )
    assert await provider.search(question="api_key=supersecret12345") == []
    assert calls == []


@pytest.mark.parametrize(
    "bad_url",
    [
        "file:///etc/passwd",
        "ftp://example.org/file",
        "http://localhost/admin",
        "http://localhost./admin",
        "http://sub.localhost/admin",
        "http://127.0.0.1/admin",
        "http://127.1/admin",
        "http://0177.0.0.1/admin",
        "http://2130706433/admin",
        "http://0x7f000001/admin",
        "http://10.0.0.1/admin",
        "http://172.16.0.1/admin",
        "http://192.168.1.1/admin",
        "http://169.254.169.254/latest/meta-data",
        "http://100.64.0.1/admin",
        "http://0.0.0.0/admin",
        "http://[::1]/admin",
        "http://[fc00::1]/admin",
        "http://[fe80::1]/admin",
        "http://[::ffff:127.0.0.1]/admin",
        "http://intranet/docs",
        "http://service.local/docs",
        "http://service.internal/docs",
        "http://service.home.arpa/docs",
        "http://1.0.0.127.in-addr.arpa/docs",
        "https://user:pass@example.org/docs",
        "https://example.org:0/docs",
        "https://example.org:99999/docs",
        "https://example.org\\@127.0.0.1/",
        "https://example..org/docs",
        "https://example.org/" + "a" * 2048,
    ],
)
def test_web_citation_rejects_unsafe_or_non_public_urls(bad_url: str) -> None:
    assert web_citation("Title", bad_url) is None


async def test_search_drops_malformed_empty_and_weak_snippets() -> None:
    provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(
            {
                "results": [
                    "not-a-dict",
                    {"title": 123, "url": "https://example.org/1", "content": "Valid enough text here."},
                    {"title": "Empty", "url": "https://example.org/2", "content": "   "},
                    {"title": "Short", "url": "https://example.org/3", "content": "Read more..."},
                    {"title": "Digits", "url": "https://example.org/4", "content": "12345 67890 11111 22222"},
                ]
            }
        ),
    )
    assert await provider.search(question="Explain FIFO.") == []

    provider_weak = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(
            {
                "results": [
                    {"title": "Repeat", "url": "https://example.org/5", "content": "loading loading loading loading"},
                    {
                        "title": "JS Wall",
                        "url": "https://example.org/6",
                        "content": "JavaScript is required to view this page.",
                    },
                    {
                        "title": "Low Score",
                        "url": "https://example.org/7",
                        "content": "Valid content with a score below the threshold.",
                        "score": 0.1,
                    },
                    {
                        "title": "Bad Score",
                        "url": "https://example.org/8",
                        "content": "Valid content with malformed boolean score.",
                        "score": True,
                    },
                    {
                        "title": "Null Byte",
                        "url": "https://example.org/9",
                        "content": "Valid content\x00with null byte.",
                    },
                ]
            }
        ),
    )
    assert await provider_weak.search(question="Explain FIFO.") == []

    provider_nan = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(
            '{"results": [{"title": "NaN Score", "url": "https://example.org/8b", '
            '"content": "Valid content with non-finite floating score.", "score": NaN}]}'
        ),
    )
    assert await provider_nan.search(question="Explain FIFO.") == []


async def test_search_clips_long_snippets_and_handles_missing_results() -> None:
    long_content = "FIFO queue scheduling explanation. " * 80
    provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(
            {
                "results": [
                    {
                        "title": "Long Page",
                        "url": "https://example.org/long",
                        "content": long_content,
                    }
                ]
            }
        ),
    )
    snippets = await provider.search(question="Explain FIFO.")
    assert len(snippets) == 1
    assert len(snippets[0].content) <= MAX_SNIPPET_CHARS
    assert not snippets[0].content.endswith(" ")

    empty_provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily({}),
    )
    assert await empty_provider.search(question="Explain FIFO.") == []


@pytest.mark.parametrize(
    "status,body,expected_code,retryable",
    [
        (429, "rate limited", "PROVIDER_RATE_LIMITED", True),
        (503, "down", "PROVIDER_UNAVAILABLE", True),
        (401, "unauthorized", "PROVIDER_REQUEST_REJECTED", False),
        (200, "not-json", "PROVIDER_UNAVAILABLE", True),
        (200, '["array"]', "PROVIDER_UNAVAILABLE", True),
        (200, '{"results": "bad"}', "PROVIDER_UNAVAILABLE", True),
    ],
)
async def test_search_failure_mapping_and_no_retries(
    status: int, body: str, expected_code: str, retryable: bool
) -> None:
    calls: list[httpx.Request] = []
    provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        transport=_mock_tavily(body, calls=calls, status=status),
    )
    with pytest.raises(LLMProviderError) as exc_info:
        await provider.search(question="Explain FIFO.")
    assert exc_info.value.code == expected_code
    assert exc_info.value.retryable is retryable
    assert len(calls) == 1


async def test_search_timeout_cap_and_timeout_error() -> None:
    provider_capped = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        timeout_seconds=60,
    )
    assert provider_capped._timeout == WEB_SEARCH_TIMEOUT_SECONDS
    assert TavilyWebSearchProvider(api_key="k", timeout_seconds=float("inf"))._timeout == WEB_SEARCH_TIMEOUT_SECONDS
    assert TavilyWebSearchProvider(api_key="k", timeout_seconds=0)._timeout == WEB_SEARCH_TIMEOUT_SECONDS

    calls = 0

    async def slow_handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        await asyncio.sleep(5)
        return httpx.Response(200, json={"results": []})

    slow_provider = TavilyWebSearchProvider(
        api_key="mock-tavily-key",
        timeout_seconds=0.05,
        transport=httpx.MockTransport(slow_handler),
    )
    with pytest.raises(LLMProviderError) as exc_info:
        await slow_provider.search(question="Explain FIFO.")
    assert exc_info.value.code == "PROVIDER_UNAVAILABLE"
    assert exc_info.value.retryable is True
    assert calls == 1


def test_build_web_search_provider_respects_configuration(offline_settings) -> None:
    live_settings = offline_settings.model_copy(
        update={
            "offline_demo_mode": False,
            "web_search_provider": "tavily",
            "tavily_api_key": SecretStr("mock-tavily-key"),
            "llm_request_timeout_seconds": 60,
        }
    )
    provider = build_web_search_provider(
        live_settings,
        transport=_mock_tavily({"results": []}),
    )
    assert isinstance(provider, TavilyWebSearchProvider)
    assert not hasattr(provider, "stream_web_grounded")
    assert provider._timeout == WEB_SEARCH_TIMEOUT_SECONDS

    assert build_web_search_provider(offline_settings) is None
    assert build_web_search_provider(live_settings.model_copy(update={"web_search_provider": "none"})) is None
    assert build_web_search_provider(live_settings.model_copy(update={"tavily_api_key": SecretStr("replace-me")})) is None
