from __future__ import annotations

import logging
import uuid
from time import perf_counter

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response

from app.core.performance import QueryStats, current_stats


def _coerce_uuid(candidate: str | None) -> str:
    if not candidate:
        return str(uuid.uuid4())
    try:
        return str(uuid.UUID(candidate.strip()))
    except ValueError:
        return str(uuid.uuid4())


class RequestIDMiddleware(BaseHTTPMiddleware):
    """Attaches a UUID request_id to request.state and echoes X-Request-ID on responses."""

    async def dispatch(
        self, request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        request_id = _coerce_uuid(request.headers.get("X-Request-ID"))
        request.state.request_id = request_id
        stats = QueryStats()
        token = current_stats.set(stats)
        start = perf_counter()
        try:
            response = await call_next(request)
        finally:
            current_stats.reset(token)
        logging.getLogger("aura.performance").info(
            "route=%s method=%s status=%d headers_ms=%.1f sql_count=%d sql_ms=%.1f",
            getattr(request.scope.get("route"), "path", "unknown"), request.method,
            response.status_code, (perf_counter() - start) * 1000, stats.count, stats.seconds * 1000,
        )
        response.headers.setdefault("Cache-Control", "private, no-store")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers["X-Request-ID"] = request_id
        return response
