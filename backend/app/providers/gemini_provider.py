from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import aclosing
from typing import Any
from urllib.parse import quote

import httpx

from app.providers.http import post_json, stream_json
from app.providers.protocol import LLMMessage, LLMProviderError

_URL = "https://generativelanguage.googleapis.com/v1beta/models"
_VALID_TERMINAL_REASONS = frozenset({"STOP", "MAX_TOKENS"})


def _candidate(frame: dict[str, Any]) -> dict[str, Any]:
    candidates = frame.get("candidates")
    if isinstance(candidates, list) and candidates and isinstance(candidates[0], dict):
        return candidates[0]
    return {}


def _finish_reason_state(candidate: dict[str, Any]) -> bool:
    """Return True if candidate carries a valid terminal finishReason; raise on rejection."""
    reason = candidate.get("finishReason")
    if reason is None or reason == "FINISH_REASON_UNSPECIFIED":
        return False
    if isinstance(reason, str) and reason in _VALID_TERMINAL_REASONS:
        return True
    raise LLMProviderError(
        code="PROVIDER_UNAVAILABLE",
        message="The answer service could not complete this response.",
        retryable=True,
    )


def _text(candidate: dict[str, Any]) -> str:
    content = candidate.get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    return "".join(
        part["text"]
        for part in (parts if isinstance(parts, list) else [])
        if isinstance(part, dict)
        and part.get("thought") is not True
        and isinstance(part.get("text"), str)
    )


class GeminiLLMProvider:
    name = "gemini"

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        timeout_seconds: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._headers = {"x-goog-api-key": api_key}
        self._model = model.removeprefix("models/")
        self._url = f"{_URL}/{quote(self._model, safe='')}"
        self._timeout = timeout_seconds
        self._transport = transport

    def _payload(self, messages: Sequence[LLMMessage], max_tokens: int) -> dict[str, Any]:
        systems = [{"text": message.content} for message in messages if message.role == "system"]
        payload = {
            "contents": [
                {
                    "role": "model" if message.role == "assistant" else "user",
                    "parts": [{"text": message.content}],
                }
                for message in messages
                if message.role != "system"
            ],
            "generationConfig": {
                "maxOutputTokens": max_tokens,
                **(
                    {"thinkingConfig": {"thinkingLevel": "LOW"}}
                    if self._model.startswith("gemini-4-")
                    else {"temperature": 0.1}
                ),
            },
        }
        if systems:
            payload["systemInstruction"] = {"parts": systems}
        return payload

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 256,
        timeout_seconds: float | None = None,
    ) -> str:
        data = await post_json(
            f"{self._url}:generateContent",
            headers=self._headers,
            payload=self._payload(messages, max_tokens),
            timeout=timeout_seconds or self._timeout,
            transport=self._transport,
        )
        candidate = _candidate(data)
        _finish_reason_state(candidate)
        return _text(candidate)

    async def _stream_candidates(
        self, payload: dict[str, Any], timeout_seconds: float | None
    ) -> AsyncIterator[dict[str, Any]]:
        frames = stream_json(
            f"{self._url}:streamGenerateContent?alt=sse",
            headers=self._headers,
            payload=payload,
            timeout=timeout_seconds or self._timeout,
            transport=self._transport,
        )
        async with aclosing(frames):
            async for frame in frames:
                if frame is not None:
                    yield _candidate(frame)

    async def stream(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 1024,
        timeout_seconds: float | None = None,
    ) -> AsyncIterator[str]:
        saw_terminal_finish = False
        candidates = self._stream_candidates(self._payload(messages, max_tokens), timeout_seconds)
        async with aclosing(candidates):
            async for candidate in candidates:
                if _finish_reason_state(candidate):
                    saw_terminal_finish = True
                if text := _text(candidate):
                    yield text
        if not saw_terminal_finish:
            raise LLMProviderError(
                code="PROVIDER_UNAVAILABLE",
                message="The answer stream ended prematurely.",
                retryable=True,
            )
