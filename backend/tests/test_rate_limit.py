from __future__ import annotations

from httpx import ASGITransport, AsyncClient

from app.core.config import Settings
from app.core.rate_limit import InMemorySlidingWindowRateLimiter
from app.main import create_app


async def test_ip_rate_limit_returns_429_and_retry_after() -> None:
    now = 1000.0
    limiter = InMemorySlidingWindowRateLimiter(clock=lambda: now)
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        app_env="test",
        offline_demo_mode=True,
        rate_limit_ip_per_minute=2,
    )
    app = create_app(settings=settings, rate_limiter=limiter)
    transport = ASGITransport(app=app)

    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        r1 = await client.get("/api/demo/session", headers={"X-Forwarded-For": "203.0.113.1"})
        r2 = await client.get("/api/demo/session", headers={"X-Forwarded-For": "203.0.113.1"})
        r3 = await client.get("/api/demo/session", headers={"X-Forwarded-For": "203.0.113.1"})
        r_other = await client.get(
            "/api/demo/session", headers={"X-Forwarded-For": "203.0.113.2"}
        )

    assert r1.status_code == 200
    assert r2.status_code == 200
    assert r3.status_code == 429
    assert int(r3.headers["Retry-After"]) >= 1
    body = r3.json()
    assert body["error"]["code"] == "RATE_LIMITED"
    assert body["error"]["retryable"] is True
    assert r_other.status_code == 200
