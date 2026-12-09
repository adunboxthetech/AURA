from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager

import httpx

from app.core.config import Settings, is_missing_or_placeholder
from app.providers.gemini_provider import GeminiLLMProvider
from app.providers.groq_provider import GroqLLMProvider
from app.providers.http import unavailable
from app.providers.offline_provider import OfflineDeterministicLLMProvider
from app.providers.protocol import LLMMessage, LLMProvider, LLMProviderError, ProviderPreference


@asynccontextmanager
async def close_stream[Item](stream: AsyncIterator[Item]) -> AsyncIterator[AsyncIterator[Item]]:
    try:
        yield stream
    finally:
        if close := getattr(stream, "aclose", None):
            await close()


class FailoverLLMRouter:
    def __init__(self, primary: LLMProvider | None, fallback: LLMProvider | None = None) -> None:
        self._providers = tuple(
            provider for provider in (primary, fallback) if provider is not None
        )

    @classmethod
    def from_settings(
        cls,
        settings: Settings,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> FailoverLLMRouter:
        if settings.offline_demo_mode:
            return cls(OfflineDeterministicLLMProvider())

        provider_classes = {"groq": GroqLLMProvider, "gemini": GeminiLLMProvider}
        keys = {"groq": settings.groq_api_key, "gemini": settings.gemini_api_key}
        providers: dict[str, LLMProvider] = {}
        for name, model in (
            (settings.llm_primary, settings.llm_primary_model),
            (settings.llm_fallback, settings.llm_fallback_model),
        ):
            if name == "none" or name in providers or is_missing_or_placeholder(model):
                continue
            key = keys[name]
            if key is not None and not is_missing_or_placeholder(key):
                providers[name] = provider_classes[name](
                    api_key=key.get_secret_value().strip(),
                    model=model.strip(),
                    timeout_seconds=settings.llm_request_timeout_seconds,
                    transport=transport,
                )
        return cls(
            providers.get(settings.llm_primary),
            providers.get(settings.llm_fallback)
            if settings.llm_fallback != settings.llm_primary
            else None,
        )

    def get_provider(self, name: str) -> LLMProvider | None:
        return next((provider for provider in self._providers if provider.name == name), None)

    def _ordered(self, preference: ProviderPreference) -> Sequence[LLMProvider]:
        return sorted(self._providers, key=lambda provider: provider.name != preference)

    async def complete(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 256,
        timeout_seconds: float | None = None,
        preferred_provider: ProviderPreference = "default",
    ) -> str:
        failure = unavailable()
        for provider in self._ordered(preferred_provider):
            try:
                result = await provider.complete(
                    messages, max_tokens=max_tokens, timeout_seconds=timeout_seconds
                )
                if result.strip():
                    return result
                failure = unavailable()
            except LLMProviderError as exc:
                failure = exc
        raise failure

    async def stream(
        self,
        messages: Sequence[LLMMessage],
        *,
        max_tokens: int = 1024,
        timeout_seconds: float | None = None,
        preferred_provider: ProviderPreference = "default",
    ) -> AsyncIterator[str]:
        emitted_any_token = False
        failure = unavailable()
        for provider in self._ordered(preferred_provider):
            try:
                stream = provider.stream(
                    messages, max_tokens=max_tokens, timeout_seconds=timeout_seconds
                )
                async with close_stream(stream):
                    async for delta in stream:
                        if delta and (emitted_any_token or delta.strip()):
                            emitted_any_token = True
                            yield delta
                if emitted_any_token:
                    return
                failure = unavailable()
            except LLMProviderError as exc:
                if emitted_any_token:
                    raise
                failure = exc
        raise failure
