from __future__ import annotations

import asyncio
import math
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class RateLimitResult:
    allowed: bool
    limit: int
    remaining: int
    retry_after_seconds: int


class RateLimiter(Protocol):
    """Swappable async rate-limiter protocol (in-memory in Phase 0)."""

    async def check(
        self, key: str, *, limit: int, window_seconds: int
    ) -> RateLimitResult: ...


class InMemorySlidingWindowRateLimiter:
    """Process-local sliding-window rate limiter keyed by user or IP."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._buckets: dict[str, deque[float]] = {}
        self._lock = asyncio.Lock()

    async def check(
        self, key: str, *, limit: int, window_seconds: int
    ) -> RateLimitResult:
        now = self._clock()
        cutoff = now - window_seconds

        async with self._lock:
            bucket = self._buckets.setdefault(key, deque())
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= limit:
                oldest = bucket[0]
                retry_after = max(1, math.ceil(window_seconds - (now - oldest)))
                return RateLimitResult(
                    allowed=False,
                    limit=limit,
                    remaining=0,
                    retry_after_seconds=retry_after,
                )

            bucket.append(now)
            remaining = max(0, limit - len(bucket))
            return RateLimitResult(
                allowed=True,
                limit=limit,
                remaining=remaining,
                retry_after_seconds=0,
            )

    async def reset(self) -> None:
        async with self._lock:
            self._buckets.clear()
