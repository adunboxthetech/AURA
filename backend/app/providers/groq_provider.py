from __future__ import annotations

import re
from collections.abc import AsyncIterator, Sequence
from contextlib import aclosing
from dataclasses import asdict
from typing import Any

import httpx

from app.providers.http import post_json, stream_json, unavailable
from app.providers.protocol import LLMMessage

_URL = "https://api.groq.com/openai/v1/chat/completions"
_OPEN_THINK = "<think>"
_CLOSE_THINK = "</think>"
_THINK_BLOCK = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


def _trailing_tag_prefix_len(text: str, tag: str) -> int:
    lower = text.lower()
    max_len = min(len(lower), len(tag) - 1)
    for size in range(max_len, 0, -1):
        if tag.startswith(lower[-size:]):
            return size
    return 0


class _ThinkStreamFilter:
    """Incrementally strips `<think>...</think>` blocks split across SSE deltas."""

    def __init__(self) -> None:
        self._in_think = False
        self._buf = ""

    def feed(self, chunk: str) -> str:
        self._buf += chunk
        out: list[str] = []
        while self._buf:
            lower = self._buf.lower()
            if self._in_think:
                end = lower.find(_CLOSE_THINK)
                if end != -1:
                    self._buf = self._buf[end + len(_CLOSE_THINK) :]
                    self._in_think = False
                    continue
                keep = _trailing_tag_prefix_len(self._buf, _CLOSE_THINK)
                self._buf = self._buf[len(self._buf) - keep :] if keep else ""
                break
            start = lower.find(_OPEN_THINK)
            if start != -1:
                if start > 0:
                    out.append(self._buf[:start])
                self._buf = self._buf[start + len(_OPEN_THINK) :]
                self._in_think = True
                continue
            keep = _trailing_tag_prefix_len(self._buf, _OPEN_THINK)
            emit_len = len(self._buf) - keep
            if emit_len > 0:
                out.append(self._buf[:emit_len])
                self._buf = self._buf[emit_len:]
            break
        return "".join(out)

    def flush(self) -> str:
        if self._in_think:
            self._buf = ""
            return ""
        tail = self._buf
        self._buf = ""
        return tail


class GroqLLMProvider:
    name = "groq"

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        timeout_seconds: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._headers = {"Authorization": f"Bearer {api_key}"}
        self._model = model
        self._timeout = timeout_seconds
        self._transport = transport

    def _payload(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int,
        stream: bool,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self._model,
            "messages": [asdict(message) for message in messages],
            "max_completion_tokens": max_tokens,
        }
        if stream:
            payload["stream"] = True
        model_lower = self._model.lower()
        if model_lower.startswith("openai/gpt-oss-"):
            payload["include_reasoning"] = False
        elif model_lower.startswith(("qwen/", "qwen-", "deepseek-", "deepseek/")):
            payload["reasoning_format"] = "hidden"
        return payload

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 256,
        timeout_seconds: float | None = None,
    ) -> str:
        data = await post_json(
            _URL,
            headers=self._headers,
            timeout=timeout_seconds or self._timeout,
            transport=self._transport,
            payload=self._payload(messages, max_tokens=max_tokens, stream=False),
        )
        try:
            content = data["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError) as exc:
            raise unavailable() from exc
        if not isinstance(content, str):
            return ""
        return _THINK_BLOCK.sub("", content).strip()

    async def stream(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 1024,
        timeout_seconds: float | None = None,
    ) -> AsyncIterator[str]:
        frames = stream_json(
            _URL,
            headers=self._headers,
            timeout=timeout_seconds or self._timeout,
            transport=self._transport,
            payload=self._payload(messages, max_tokens=max_tokens, stream=True),
        )
        think_filter = _ThinkStreamFilter()
        async with aclosing(frames):
            async for frame in frames:
                if frame is None:
                    if tail := think_filter.flush():
                        yield tail
                    return
                choices = frame.get("choices") or []
                if choices:
                    try:
                        content = choices[0].get("delta", {}).get("content")
                    except (AttributeError, KeyError, TypeError) as exc:
                        raise unavailable() from exc
                    if (
                        isinstance(content, str)
                        and content
                        and (visible := think_filter.feed(content))
                    ):
                        yield visible
        # Completion requires Groq's terminal SSE sentinel.
        raise unavailable()
