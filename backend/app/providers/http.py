from __future__ import annotations

import asyncio
import json
import math
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from app.providers.protocol import LLMProviderError


def unavailable() -> LLMProviderError:
    return LLMProviderError("PROVIDER_UNAVAILABLE", retryable=True)


def _retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        seconds = float(value)
        return max(0.0, seconds) if math.isfinite(seconds) else None
    except ValueError:
        try:
            return max(0.0, (parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return None


def check_response(response: httpx.Response) -> None:
    code = response.status_code
    if response.is_success:
        return
    if code == 429:
        raise LLMProviderError(
            "PROVIDER_RATE_LIMITED",
            retryable=True,
            status_code=code,
            retry_after_seconds=_retry_after(response.headers.get("Retry-After")),
        )
    if code >= 500 or code == 408:
        raise LLMProviderError("PROVIDER_UNAVAILABLE", retryable=True, status_code=code)
    raise LLMProviderError("PROVIDER_REQUEST_REJECTED", retryable=False, status_code=code)


def _json_object(payload: str) -> dict[str, Any]:
    data = json.loads(payload)
    if not isinstance(data, dict):
        raise unavailable()
    return data


async def post_json(
    url: str,
    *,
    headers: dict[str, str],
    payload: dict[str, Any],
    timeout: float,
    transport: httpx.AsyncBaseTransport | None,
) -> dict[str, Any]:
    try:
        async with (
            asyncio.timeout(timeout),
            httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False) as client,
        ):
            response = await client.post(url, headers=headers, json=payload)
            check_response(response)
            return _json_object(response.text)
    except (httpx.RequestError, TimeoutError, ValueError) as exc:
        raise unavailable() from exc


async def stream_json(
    url: str,
    *,
    headers: dict[str, str],
    payload: dict[str, Any],
    timeout: float,
    transport: httpx.AsyncBaseTransport | None,
) -> AsyncIterator[dict[str, Any] | None]:
    deadline = asyncio.get_running_loop().time() + timeout
    try:
        async with (
            httpx.AsyncClient(transport=transport, timeout=timeout, trust_env=False) as client,
            AsyncExitStack() as stack,
        ):
            async with asyncio.timeout_at(deadline):
                response = await stack.enter_async_context(
                    client.stream("POST", url, headers=headers, json=payload)
                )
            check_response(response)
            lines = response.aiter_lines()
            data_lines: list[str] = []
            while True:
                # Keep the deadline outside the caller's work between yielded frames.
                async with asyncio.timeout_at(deadline):
                    line = await anext(lines, None)
                if line is not None and line.startswith("data:"):
                    data_lines.append(line[5:].removeprefix(" "))
                if (line is None or line == "") and data_lines:
                    raw = "\n".join(data_lines)
                    data_lines.clear()
                    if raw == "[DONE]":
                        yield None
                        return
                    frame = _json_object(raw)
                    if "error" in frame:
                        raise unavailable()
                    yield frame
                if line is None:
                    return
    except (httpx.RequestError, TimeoutError, ValueError) as exc:
        raise unavailable() from exc
