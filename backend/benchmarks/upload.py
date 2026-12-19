"""Run from backend with python -m benchmarks.upload against disposable local Postgres."""

import argparse
import asyncio
import json
import os
from time import perf_counter
from uuid import uuid4

if __name__ == "__main__":
    os.environ["OFFLINE_DEMO_MODE"] = "true"

import pymupdf
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.engine import make_url
from sqlalchemy.util import await_only

from app.db.session import create_engine_and_sessionmaker
from app.main import create_app
from app.repositories.postgres import PostgresPhase1Store
from app.storage.memory import InMemoryObjectStorage
from tests.test_phase1_quotas_and_dedup import _auth_header, _setup_app


def document(pages):
    with pymupdf.open() as doc:
        for i in range(pages):
            page = doc.new_page()
            page.insert_text(
                (50, 70),
                f"Page {i + 1}\n"
                + (
                    "A process waits for a resource while holding a lock. Deadlocks can occur.\n"
                    * 8
                ),
            )
        return doc.tobytes()


async def run(args):
    url = os.environ["AURA_TEST_POSTGRES_URL"]
    parsed = make_url(url)
    host = parsed.query.get("host", parsed.host)
    if not isinstance(host, str) or not (
        host in ("localhost", "127.0.0.1") or host.startswith("/")
    ):
        raise ValueError("Use a disposable local test database")
    fixture, key, issuer, audience, _, _ = _setup_app(database_url=url)
    settings = fixture.state.settings
    engine, sessions = create_engine_and_sessionmaker(settings)
    counts = []

    @event.listens_for(engine.sync_engine, "before_cursor_execute")
    def count(conn, cursor, sql, params, context, many):
        counts.append(sql.split()[0])
        if args.sql_ms:
            await_only(asyncio.sleep(args.sql_ms / 1000))

    store = PostgresPhase1Store(sessions)
    app = create_app(
        settings=settings,
        auth_verifier=fixture.state.auth_verifier,
        phase1_store=store,
        object_storage=InMemoryObjectStorage(),
    )
    app.state.demo_seeded = True
    timings = {}

    async def measure(scope, receive, send):
        async def timed_send(message):
            if message["type"] == "http.response.start":
                timings["accepted"] = perf_counter()
                timings["upload_sql"] = len(counts)
            await send(message)

        await app(scope, receive, timed_send)

    try:
        async with AsyncClient(
            transport=ASGITransport(app=measure), base_url="http://test"
        ) as client:
            for _ in range(args.runs):
                owner = str(uuid4())
                client.headers.update(_auth_header(key, issuer, audience, owner))
                ws = await client.post("/api/workspaces", json={"name": "Benchmark"})
                ws.raise_for_status()
                path = "/api/workspaces/" + ws.json()["id"]
                try:
                    files = {"file": ("test.pdf", document(args.pages), "application/pdf")}
                    counts.clear()
                    start = perf_counter()
                    result = await client.post(path + "/sources", files=files)
                    end = perf_counter()
                    result.raise_for_status()
                    upload_sql = timings["upload_sql"]
                    row = {
                        "pages": args.pages,
                        "sql_delay_ms": args.sql_ms,
                        "upload_ms": round((timings["accepted"] - start) * 1000, 1),
                        "ready_ms": round((end - start) * 1000, 1),
                        "upload_sql": upload_sql,
                        "job_sql": len(counts) - upload_sql,
                    }
                    counts.clear()
                    start = perf_counter()
                    listed = await client.get(path + "/sources")
                    row.update(
                        list_ms=round((perf_counter() - start) * 1000, 1), list_sql=len(counts)
                    )
                    listed.raise_for_status()
                    source = listed.json()["items"][0]
                    assert (
                        source["status"] == "ready" and source["processed_pages"] == args.pages
                    ), source
                    print(json.dumps(row), flush=True)
                finally:
                    (await client.delete(path)).raise_for_status()
    finally:
        await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pages", type=int, default=100)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--sql-ms", type=float, default=0)
    asyncio.run(run(parser.parse_args()))
