# P0–P3 performance report

The 10× target is workload-dependent. The local 300-page test with artificial SQL latency cleared it. The 100-page test with the same delay and both tests without added latency fell short. The staging comparison and provider failures are tracked in [PR 14](https://github.com/adunboxthetech/AURA/pull/14). These local runs cannot establish production performance.

## Matched upload measurements

All times are medians in milliseconds from three runs per cell. Each run created a workspace under a synthetic signed identity, submitted one generated PDF through the multipart endpoint, waited for the in-process background job, checked every page was processed and the source was ready, listed sources and deleted the workspace.

| Pages | Added delay per SQL execution | Acceptance before → after | Parsing before → after | Ready before → after | Ready speedup |
|---:|---:|---:|---:|---:|---:|
| 100 | 0 ms | 9.1 → 6.9 | 178.2 → 53.2 | 244.6 → 94.1 | 2.60× |
| 300 | 0 ms | 11.2 → 8.8 | 528.2 → 150.5 | 805.6 → 332.2 | 2.43× |
| 100 | 10 ms | 217.4 → 143.7 | 2,798.9 → 105.6 | 4,000.7 → 411.2 | 9.73× |
| 300 | 10 ms | 211.4 → 150.9 | 8,424.6 → 252.6 | 12,298.6 → 801.9 | 15.34× |

Acceptance ends at HTTP response start. Parsing covers extraction and progress persistence. Ready includes acceptance, storage, extraction, chunking, embeddings, writes and the background task returning. The list verification runs separately. Independent stage medians should not be added.

The benchmark uses local FastAPI via HTTPX ASGI transport, real PostgreSQL 16.2 with pgvector 0.8.1, in-memory object storage, deterministic offline embeddings and eight lines of searchable text per page. The test database package lacked pgcrypto. The vector extension was created directly and migrations 0002–0005 ran normally. Use the complete migration chain for a standard installation.

The added delay is an artificial sleep per SQLAlchemy cursor execution. It does not model actual network protocols, browser bandwidth, provider latency, object transfer or frontend polling. OCR was covered by regression tests but was not timed. Results are small-sample comparisons, not p95 estimates.

## Where the savings came from

| Operation | SQL executions before | After |
|---|---:|---:|
| Source list | 5 | 1 |
| Upload acceptance | 17 | 12 |
| 100-page background job | 268 | 13 |
| 300-page background job | 880 | 26 |

The initial upload can hand off existing PDF bytes to one background job. Overflow and retries retain the storage read and transfer reservation. Searchable pages coalesce progress writes. OCR pages still flush individually. Bulk chunk inserts avoid ORM retrieval of generated search data. Queued embedding batches refresh their heartbeat and verify the current attempt again at dispatch. Indexing reuses inserted records, writes vectors in batch order and updates the heartbeat transactionally. Set EMBEDDING_CONCURRENCY to 1 for sequential requests if provider quotas require it.

## Read-only remote checks

From the development machine, warm database pool checkout dropped from roughly 750 ms to 0.2 ms. The warm SELECT 1 query still took roughly 500 ms and connection release roughly 250 ms. The pool checks for closed sockets on every checkout and probes after five idle seconds. A network outage can still interrupt an operation. Writes are never blindly replayed.

The source-list handler returned two public demo sources on every call. Baseline times were 8,369 / 5,157 / 5,057 ms and optimized times were 2,451 / 756 / 729 ms. Both versions ran locally against the same configured remote database after a single warm-up SELECT 1. These timings exclude browser, ingress and authentication. Confirm actual backend-to-database latency from the deployment before deciding on colocation.

## Reproduction

Run from backend with the project virtual environment active. Set AURA_TEST_POSTGRES_URL to an isolated local asyncpg test database migrated to head. The benchmark writes temporary test rows and exercises quota accounting. Never point it at shared data. For a comparison, run the same harness on the pre-optimization backend with P0 timing enabled and on the current backend.

```sh
python -m benchmarks.upload --pages 100 --runs 3
python -m benchmarks.upload --pages 300 --runs 3
python -m benchmarks.upload --pages 100 --runs 3 --sql-ms 10
python -m benchmarks.upload --pages 300 --runs 3 --sql-ms 10
```

The JSON rows include acceptance, ready and list timings. Read parse_ms in the adjacent job logs. The independent read-only command `python -m benchmarks.database` uses DATABASE_URL from application settings, not the disposable test variable. It times checkout, SELECT 1 and release without printing the URL.

Before claiming a production speedup, repeat uploads in a staging account from the application region with hosted storage and embeddings, representative lecture notes and scans. Include browser file preparation, transfer, server acceptance, backend readiness and the delay until readiness is visible separately. Compare warm and cold runs, failed jobs, throttling and memory use.

## Account startup and sign-in (22 December 2026)

The [authentication plan](AUTHENTICATION_PLAN.md) separates personal spaces from demo loading. AURA starts session validation and the private list together as soon as the provider supplies a bearer. It displays the list only after the account is verified. The credential dialog closes at verification. Opening the demo starts its source and audit reads.

### Chrome with simulated network delays

Five local runs per case on the baseline (`966439f`) and the updated Vite build used fresh 1280×800 Chrome contexts with Playwright route interception, one synthetic personal space, and no live services. Each provider request, demo session and protected session took an injected 120 ms, the list took 220 ms and the demo detail took 300 ms. Other origins were blocked. Times end at the first animation frame where the personal card text is present and the dialog is absent. This approximates visibility and excludes real internet latency.

| Median elapsed time | Baseline | Updated |
| --- | ---: | ---: |
| Navigation to signed-in controls | 691 ms | 325 ms |
| Navigation to personal space | 903 ms | 432 ms |
| Sign-in submission to personal space | 483 ms | 364 ms |

All 20 timed flows reached the card. With demo detail delayed by five seconds in an additional run, personal space appeared at 440 ms. The original guest prompt appeared during restoration in the baseline check and was absent in the updated check. The test used the provider header path. A separate automated check at 360 and 1280 px in both themes exercised mode selection, password clearing, email retention, generic credential errors, Tab containment, Escape and focus return. The existing scan studio check passed for desktop and mobile emulation.

The live-mode Vite entry script went from 2,142.86 kB (802.46 kB gzip) to 768.18 kB (337.26 kB gzip). The split moves fixture generation, PDF.js, chat, viewer and account dialog code outside the entry script. These sizes exclude CSS and deferred requests. Vite still warns about the entry chunk exceeding 500 kB.

### Repeatable Node benchmark

The [offline timing script](../frontend/scripts/benchmarkAuth.ts) simulates the old sequential flow in before mode and uses the current coordinator in after mode. Each scenario uses its own fixed delays. These medians cover five runs per cell. They measure application state transitions before browser rendering.

| Scenario | Metric | Before | After | Requests | Failures |
| --- | --- | ---: | ---: | ---: | ---: |
| Warm reload | Verified / spaces | 161.4 / 208.3 ms | 77.9 / 87.5 ms | 7 → 5 | 0 → 0 |
| 400 ms demo detail | Verified / spaces | 480.1 / 526.4 ms | 76.8 / 87.1 ms | 7 → 5 | 0 → 0 |
| Demo detail 503 | Verified / spaces | Unavailable | 77.7 / 87.8 ms | 4 → 5 | 5 → 0 |
| Sign-in with JWT header | Dialog closed / spaces | 178.4 / 178.4 ms | 97.5 / 142.4 ms | 3 → 3 | 0 → 0 |
| Sign-in with opaque token | Dialog closed / spaces | 205.7 / 205.7 ms | 160.5 / 169.9 ms | 5 → 5 | 0 → 0 |
| Signup with JWT header | Dialog closed / empty list | 178.4 / 178.4 ms | 97.5 / 141.8 ms | 3 → 3 | 0 → 0 |
| Slow guest check | Demo ready | 532.9 ms | 62.5 ms | 6 → 3 | 0 → 0 |

Run from `frontend/` with local dependencies installed.

```sh
node --import tsx scripts/benchmarkAuth.ts --mode before --runs 5
node --import tsx scripts/benchmarkAuth.ts --mode after --runs 5
node --import tsx --test src/api/*.test.ts src/utils/*.test.ts src/components/*.test.ts
npm run lint
npm run build
```

The frontend tests passed 98/98. Type checking and both default and live-mode builds passed. From `backend/`, `pytest` reported 278 passed, 11 skipped and five deprecation warnings. [Local User Timing marks](../frontend/src/utils/authTiming.ts) identify account and demo stages without recording personal data.

### Limits

These are controlled local results. Production latency, real cross-origin preflights, blocked cookies, provider header visibility, verification settings, cold starts and real password-manager behavior remain unmeasured. Check the configured origin with an approved synthetic account before drawing production conclusions. No first-time human usability study was performed.
