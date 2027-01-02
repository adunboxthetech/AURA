# Architecture

## Deployment

See the [deployment runbook](DEPLOYMENT.md) for provider limits, release checks and shutdown. Postgres serializes monthly PDF byte reservations across instances before storage reads. Database traffic needs separate monitoring.

```text
Browser ── Vercel Hobby: React + Vite (Spaces Home gallery + 3-panel floating studio)
  ├─ left: collapsible Sources rail (workspaces, PDF dropzone/status, selected sources)
  ├─ center: Chat (streamed answers, Retrieval Inspector) & Curriculum Audit
  └─ right: PDF.js (pdfjs-dist) viewer
       │ HTTPS / SSE / CORS
       ▼
FastAPI Docker API (Azure Container Apps → later Render Free)
  ├─ Neon Auth token validation
  ├─ async SQLAlchemy repositories → Neon Postgres
  │    ├─ metadata/conversations/messages/audits
  │    ├─ pgvector dense search + tsvector lexical search → RRF
  │    └─ chunks and citation provenance
  ├─ ObjectStorage → Neon S3-compatible Object Storage
  ├─ PyMuPDF native text + bounded Tesseract OCR
  └─ hosted EmbeddingProvider + Groq/Gemini LLMProvider
```

All persistent application data stays in Neon from day one. Moving the stateless backend image from Azure Container Apps to Render requires deployment/configuration only; there is no database or object migration. Keep current plan rules and quotas verified; never promise a free tier indefinitely.

## Repository layout

```text
.
├── README.md, AGENTS.md, CONTRACTS.md, .env.example
├── docs/PROJECT_BRIEF.md
├── docs/TECH_STACK.md
├── docs/ARCHITECTURE.md
├── docs/DEVELOPMENT_PLAN.md
├── backend/Dockerfile
├── backend/app/{api,core,db,repositories,storage,documents,embeddings,retrieval,providers,services}/
├── backend/tests/
├── frontend/src/{api,assets,components,pages,types,utils}/
├── evaluation/
└── demo-fixtures/
```

## Ingestion flow

Before transfer, the signed-in browser checks up to twelve evenly distributed pages with PDF.js. It discounts URL watermarks and margin-only text. Suspicious samples trigger further checks. The picker requires a smaller section once it observes more than 40 suspected scans, or the full file exceeds the size or page limit. Client detection is approximate. Sparse native pages may look scanned, and a sample may miss scans in a mixed document. The server enforces the actual limits.

The reader can open the file locally without uploading. The range picker starts at the current page when opened from the reader. It reuses the document inspection and renders only the selected boundaries. Reading positions stay in memory within one workspace. Citations override reading positions. The reader prepares at most one adjacent page on narrow screens and two on desktop, suspending speculative work when zoomed in. Its shared bitmap cache keeps up to 24 entries with estimated RGBA budgets of 32 MiB on narrow screens and 64 MiB on desktop. These bounds exclude the active canvas, decoded PDF resources and other browser memory.

A worker can create a separate PDF of 1–40 consecutive pages. It preserves image streams, omits interactive annotations and links, and refuses to rewrite signed files. Each excerpt counts as one source, with one-based citations relative to that excerpt. The original stays unchanged. Existing failed uploads remain until the owner removes them. A new section does not replace the original.

1. Authenticated upload request declares `doc_type` and includes PDF. Validate ownership, MIME/signature, 40 MB byte limit, 500 page maximum, user source count, and logical storage quota. Calculate SHA-256 while streaming to a temporary bounded buffer/stream; do not persist user files on local disk.
2. For documents longer than the OCR limit, run the PyMuPDF text pass before creating a source or charging logical storage. Return `413 OCR_PAGE_LIMIT_EXCEEDED` at the first over-limit page. Temporary direct uploads can still consume transfer budget. Otherwise reuse or create `stored_objects` row for the digest, upload once to private Neon object storage, and increment reference count transactionally. Source record starts `pending`, `processed_pages=0`, `total_pages` initially null; return 202.
3. FastAPI `BackgroundTasks` moves source to `parsing`. Since this execution is in-process, use idempotent phase markers and reconcile stale jobs. A retry increments the source ingestion attempt so older workers lose write access. A watchdog marks `parsing` or `indexing` with no heartbeat/progress for the configured 300 seconds as `failed` with retry action; startup scan catches jobs interrupted by restart.
4. Reuse the text pass from the in-memory handoff when available. Otherwise extract embedded text with PyMuPDF. Pages below `OCR_MIN_TEXT_CHARS` require OCR. A page also requires OCR when images together cover at least a quarter of the middle 70% of the page and that region contains at most one line of native text with up to 16 non-space characters. A 256 × 256 grid estimates tiled image coverage and counts overlaps once. The same page limit applies during recovery.
5. For eligible files, track every page locally and persist progress on the first, last and OCR pages and at 50-page or one-second boundaries. One initial upload per service can reuse its in-memory bytes after durable storage. Concurrent overflow and retries use budgeted storage reads. OCR is one page at a time at configured 150 DPI, protected by `asyncio.Semaphore(1)`, with image pixel and timeout limits. Each indexed batch publishes its count with the page heartbeat before notifying pollers. OCR and its embedded-text fallback discard lines containing only scanner URLs, page labels or a combination of both. Inline references and short equations are preserved. A page with no remaining text does not enable chat. The first OCR page with text flushes immediately, even after blank covers. If no pages yield text, ingestion reports `NO_READABLE_TEXT`. Record extraction method (`embedded` or `ocr`), page, and text. Chunk with page provenance and `section_heading`/`content_type` where available.
6. Status `indexing`: reuse newly inserted chunk records and batch hosted embedding calls at 64 chunks with at most two in flight per indexer; bounded exponential backoff and retry honors provider retry-after; persist each batch of `vector(768)` embeddings transactionally and refresh its heartbeat after persistence. PostgreSQL generates `search_tsv` from the chunk text. Source becomes `ready` only when all expected chunks and indexes are available.
   Google quota responses use the longer of the HTTP Retry-After and Google RPC RetryInfo delays. A daily limit stops retries immediately. The provider remembers long cooldowns in process. The optional server-hosted model uses a separate database and serves both document and query vectors. No request can switch embedding models when a quota is exhausted.
7. The UI uses a single source-list polling loop per active space. Live delays start at 90 ms, then 180 ms, 450 ms, 1.2 s, 3 s and 6 s thereafter. Hidden tabs pause. A server Retry-After takes priority. Terminal states render before quota refresh. The UI displays `processed_pages/total_pages`, current status, and a safe error/retry action.

## File deduplication and deletion

`stored_objects.sha256` is unique. Multiple source rows may reference the same stored object, including across owners. `ref_count` equals the count of referencing source rows and is changed under a transaction/lock. Uploading an existing digest does not transfer or store duplicate bytes. Per-user quota counts logical source bytes for each source, even if physically deduplicated. On source delete, remove its chunks, decrement user's logical quota and object ref count; delete the remote object only when ref_count becomes zero. Retry/reconcile partial object/database failures; never orphan data silently.

## Query/retrieval flow

1. Authenticate request or authorize public demo access. Verify workspace owner unless it is read-only `is_demo=true`. Resolve optional `selected_source_ids`; reject IDs outside workspace/owner and include only ready sources.
2. If conversation exists, verify ownership and workspace. Load at most `MAX_HISTORY_TURNS=3` turns, rewrite follow-up question into a standalone query using only prior **user** questions from those turns (never prior assistant answers) via a lightweight provider call or deterministic local rule; retain original question. Keep all outbound prompts under `MAX_CONTEXT_TOKENS=3500` using conservative token-run estimation plus message framing overhead.
3. Search dense vector and `tsvector` lexical results independently, filtering by `workspace_id` and selected ready sources. For two explicit requests such as “compare … and explain …”, PostgreSQL also checks each multiword topic as a phrase outside syllabi. Fuse ranks with configurable RRF (`RRF_K=60`). Persist diagnostic fields: chunk/source/page, dense/lexical ranks, RRF score, extraction method. Optional reranking is not MVP; Phase 6 only.
4. Apply the provisional `DEFAULT_ABSTENTION_THRESHOLD=0.015` RRF cutoff and check actual relevance. Live retrieval requires lexical support or a dense cosine similarity of at least `0.55`. The offline fixture checks distinctive term overlap. On the deterministic Phase 3 development set (`backend/tests/test_phase3_abstention_calibration.py`, 5 answerable vs. 5 out-of-domain queries over the seeded demo corpus with `RRF_K=60`), all 5 answerable queries score `0.032787` (`1/61 + 1/61`) and retain evidence, while all 5 unanswerable queries stay at the dense-only baseline `0.016393` (`1/61`) and abstain. Final held-out calibration runs in Phase 5. In `"local"` mode with sufficient evidence, send only the system prompt, standalone question, and currently selected `<source_excerpt>` blocks to the configured LLM (never prior assistant turns that may reference deselected PDFs or web results). Treat PDF/OCR text as untrusted data.
5. Resolve inline citation indices against the excerpts actually packed into the prompt; reject explicit local-only answers with zero valid citations (`CITATION_VALIDATION_FAILED`). Derive each source, excerpt, and one-based page range from stored evidence. For chunks spanning several pages, narrow the citation to a single stored page only if its term overlap with the cited paragraphs wins outright with at least two matches. Otherwise retain the original range. Persist both messages, `grounding_mode`, validated `web_citations_json` (if applicable), and compact retrieval trace in one transaction for signed-in users. The demo is IP-rate-limited and ephemeral.

Questions accept optional `search_mode`: `"auto"` (default: optional web search first plus selected local sources), `"local"` (PDFs only; explicit scope can abstain when unsupported), and `"web"` (no workspace retrieval; clearly marked unverified general knowledge if unavailable). Legacy `allow_web_search` maps omitted/`true` to `"auto"` and `false` to `"local"`, with `search_mode` taking precedence. The live guest demo supports all three modes (IP-rate-limited, ephemeral); offline fixtures make no provider calls. Optional Tavily Basic runs at most once per request with only the current question after privacy checks—never history, rewrites, or document text. The LLM receives the question, selected excerpts, and web snippets under `MAX_CONTEXT_TOKENS=3500` and may use clearly marked general knowledge when no usable grounding is available (service availability is not guaranteed). New `web`, `mixed`, `general`, and `sources` answers emit `abstained=false`; `citations` always emits the local list, and `web_citations` emits only for `web`/`mixed` with `grounding_mode`. Both lists (SSE and persisted JSON) may include optional integer `citation_index` values in one shared namespace matching inline `[n]` or `[1, 2]` references for cited items only. Legacy `web_fallback` rows remain readable. Tavily Basic uses one search credit per request. [Tavily API credits](https://docs.tavily.com/documentation/api-credits)

## Curriculum audit

A user selects a ready syllabus and at least one ready notes or PYQ source. The audit service extracts up to 40 topics and scores each topic using normalized reciprocal rank fusion and distinctive term overlap. In `hybrid-rrf-audit-v5`, the best matching statement on a page determines the evidence label. The classifier rejoins likely PDF line wraps while keeping answers separate from prompts. It strips common exam numbering and treats headings and cross-references as mentions. FIFO and LRU match their respective spelled-out forms without changing quoted source text. Long excerpts focus on the supporting statement. Questions and mentions are capped at 0.4. A potential explanation must match all distinct topic terms in one statement and normally add at least two distinct content terms. An explicit least-recently-used eviction rule also qualifies when acronym normalization leaves only the eviction verb. This is a heuristic. A dense similarity of at least 0.8 can raise a paraphrase without shared terms to weak coverage for review. It retains the stored page range when no term identifies one page. It stores the selected source IDs, algorithm version, status, and topic results in `curriculum_audits`. Covered and weak topics cite up to two retrieved chunks with their stored page and extraction details. Missing topics have an empty citation list. Startup reconciliation and the periodic watchdog fail stale `processing` audits after the configured `INGESTION_STALE_TIMEOUT_SECONDS` timeout so the owner can run them again. The offline demo seeds a read-only audit using its fixture syllabus and notes.

## PDF viewer and caching

`GET /api/workspaces/{workspace_id}/sources/{source_id}/file` checks auth, owner, source-workspace link, and object reference. Demo source is readable without login. Proxy object bytes with HTTP byte ranges (`206`, `Content-Range`, `Accept-Ranges`), ETag, `If-None-Match`/`304`, and `Cache-Control: private, max-age=86400`. Configure CORS with `Access-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length, ETag, Retry-After` so the Vercel client can inspect range and throttling headers. Never emit public permanent object URLs or storage keys. PDF citation click selects source, navigates to exact page, highlights matching text-layer snippet for embedded text; for OCR-only content show a “Cited Excerpt” callout instead of inaccurate page-coordinate highlight.

## Ownership and demo security

Protected routes require a valid Neon Auth bearer token; backend validates issuer, audience, expiry, signature/JWKS and derives `owner_id` from `sub`. All repository access includes owner/workspace predicates; child IDs are never trusted alone. Demo workspace rows use `is_demo=true`, `owner_id='__demo__'`, are seeded read-only, and cannot be edited/deleted/uploaded into. Demo Q&A can use ephemeral/nonpersistent messages under stricter IP limits. Rate limit per user for authenticated requests and per IP for anonymous demo. API errors follow `CONTRACTS.md`.

## Reliability and quotas

Set per-user limits to 100 MB logical stored PDFs and 10 sources, plus project-wide object/database circuit breakers; many individually compliant users can still exhaust a shared free project. The upload cap is 40 MB; digital PDFs may be up to 500 pages; only up to 40 pages may require OCR. One process-wide OCR semaphore prevents parallel page rasterization. Batch embeddings (64) with bounded retries. Stale-job watchdog uses configured timeout (300 seconds), marks stalled work failed with retry affordance; run periodic checks and startup reconciliation. BackgroundTasks are not durable; this design is appropriate for bounded capstone usage, not high-reliability production jobs.

`OFFLINE_DEMO_MODE` serves fixtures and deterministic responses without calling Neon, OCR, embedding, or LLM providers. Clearly identify demo data/results. If a provider quota is exhausted, show safe retry/limit errors; do not enable billing.

### Optional Q&A evidence review

The inspector retains the original RRF trace. Decision mode scores up to eight
owner-scoped passages in one request and requires a sufficiency probability of
0.65 and individual relevance of 0.45. For two explicit requests joined by
“and” or “&”, the same call scores sufficiency separately for each request.
At least one must pass, and each retained passage must still pass the
relevance check. The answer must identify any unsupported part. Verification
uses the full original or rewritten question, even for a partial answer.
The context budget is unchanged.
After generation the second request checks the draft against only the cited
prompt excerpts, requiring 0.70 support. These experimental cutoffs are not
accuracy guarantees. Each review has a five-second deadline. A 429 pauses
review in that process for the reported retry interval, falling back to one
minute or one hour for a daily limit. Uploads, Curriculum Audit, offline
demo and answers without excerpts skip these checks. Web and mixed drafts use the same citation review when enabled.


Selective mode reuses the calibrated evidence set if the first fused passage
also has dense rank one and similarity at least 0.60 for hosted static or 0.75
for Google. It skips only the selection call. The verification request still
checks citations against the actual prompt excerpts. If the service cannot
run a review, a labeled source excerpt can be displayed and saved with its
citation. After an explicit rejection the server asks for a shorter answer
once, with up to three previously selected passages and an eight-second
retry budget. Review checks the new draft against its own prompt. If it
fails, only the labeled excerpt is shown and saved. For a multi-page PDF
chunk, a unique matching page can supply the fallback quote when the entire
stored segment is in the prompt and fits within 650 characters. The user sees
a short source preview in a status event during generation.

After the upload API accepts a PDF, the viewer can use the selected file
in memory for the initial read. The normal workspace and source cache key,
invalidation and sign-out handling still apply. A failed local byte read falls
back to the API. Upload percentages measure browser request progress only.

### Optional direct transfer and secondary search

Migration 20261220_0006 adds upload_tickets and enrichment_jobs. The client hashes the selected bytes and requests a signed PUT into an opaque incoming key. Account-scoped reuse skips the PUT. Both paths read back the private object for validation and the usual ingestion pipeline. Migration 20261220_0007 records an opaque direct key. A new PDF needs one metered storage read for verification and parsing. After verification the database adopts the conditional-create object without a second PUT. A ticket row lock serializes adoption with cleanup. Duplicate uploads use the existing object and cleanup discards the redundant one. Legacy tickets still use the copy path. Small files use multipart. A failed PUT may fall back to multipart, consuming another upload attempt. Expired reservations survive workspace deletion so cleanup can remove abandoned objects.

The same transaction that marks a private source ready schedules enrichment. Each active worker leases up to 16 chunks per batch, deduplicates identical texts within the batch and saves vectors independently of the primary index. An expired 90-second lease allows another worker to resume. Scale-to-zero pauses progress until a replica starts. Deletes cascade. After eight consecutive failures the job stays incomplete with a null due date for operator review. Existing sources are not automatically backfilled.

Q&A only uses the secondary column when all selected ready sources have completed their current attempt. A failed query embedding or 1.5-second timeout falls back to primary retrieval. The enriched path uses the Gemini evidence threshold and can skip passage selection on confident hits. Answer verification stays enabled in review modes. Curriculum Audit continues using the primary index to avoid an external request per topic.

Hosted static jobs of 1–512 chunks compute the local vectors before a single fenced insert. PostgreSQL receives float4 arrays via asyncpg and casts to vector(768). Larger jobs and remote embedding retain incremental persistence. The final missing-vector check still gates ready. Per-source extraction metadata records durations without document text. A signed-in poll can wait up to 1.25 seconds on local completion events scoped to its owner and workspace. It never holds a database connection while waiting.
