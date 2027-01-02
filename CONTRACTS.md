# PROJ-CS781 Technical Contracts

This is the authoritative contract for Postgres schema, REST, authentication, SSE, and environment variables. Change it before or alongside implementation changes; update `.env.example` and `docs/` in the same change. SQL types below use PostgreSQL. UUIDs are generated server-side. Timestamps are UTC `timestamptz`.

## 1. Database schema

Auth tables live in `neon_auth` on managed Neon Auth (provisioned by Neon) or in `public` of a dedicated, separate auth database for self-hosted Better Auth; the application backend must not modify them. `owner_id` is `text NOT NULL` on every application row that has an owner. Seeded demo rows use the reserved sentinel `__demo__`; authenticated subjects equal to this sentinel are rejected.

### Enums

```sql
CREATE TYPE source_status AS ENUM ('pending','parsing','indexing','ready','failed','deleting');
CREATE TYPE doc_type AS ENUM ('syllabus','notes','pyq','other');
CREATE TYPE chunk_content_type AS ENUM ('text','table','formula','mixed');
CREATE TYPE extraction_method AS ENUM ('embedded','ocr');
CREATE TYPE message_role AS ENUM ('user','assistant');
```

### Tables and exact columns

```sql
pdf_transfer_usage (
  month_utc integer PRIMARY KEY,
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0)
)

workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  is_demo boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((is_demo AND owner_id = '__demo__') OR (NOT is_demo AND owner_id <> '__demo__')),
  UNIQUE (id, owner_id)
)

stored_objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sha256 char(64) NOT NULL UNIQUE,
  object_key text NOT NULL UNIQUE,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  ref_count integer NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  state text NOT NULL CHECK (state IN ('uploading','ready','deleting','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)

source_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id text NOT NULL,
  stored_object_id uuid NOT NULL REFERENCES stored_objects(id) ON DELETE RESTRICT,
  filename text NOT NULL,
  doc_type doc_type NOT NULL DEFAULT 'other',
  status source_status NOT NULL DEFAULT 'pending',
  ingestion_attempt integer NOT NULL DEFAULT 1 CHECK (ingestion_attempt >= 1),
  total_pages integer NULL CHECK (total_pages IS NULL OR total_pages BETWEEN 1 AND 500),
  processed_pages integer NOT NULL DEFAULT 0 CHECK (processed_pages >= 0),
  error_code text NULL,
  error_message text NULL,
  retryable boolean NOT NULL DEFAULT false,
  extraction_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id, owner_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
)

chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  source_id uuid NOT NULL,
  owner_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  text text NOT NULL,
  section_heading text NULL,
  content_type chunk_content_type NOT NULL DEFAULT 'text',
  page_start integer NOT NULL CHECK (page_start >= 1),
  page_end integer NOT NULL CHECK (page_end >= page_start),
  page_segments_json jsonb NOT NULL,
  extraction_method extraction_method NOT NULL,
  embedding vector(768) NULL,
  gemini_embedding vector(768) NULL,
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(text,''))) STORED,
  content_sha256 char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, ordinal),
  FOREIGN KEY (source_id, workspace_id, owner_id)
    REFERENCES source_documents(id, workspace_id, owner_id) ON DELETE CASCADE
)

conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_id text NOT NULL,
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, workspace_id, owner_id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE
)

messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  owner_id text NOT NULL,
  role message_role NOT NULL,
  content text NOT NULL,
  citations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  retrieval_trace_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  abstained boolean NOT NULL DEFAULT false,
  grounding_mode text NOT NULL DEFAULT 'sources' CHECK (grounding_mode IN ('sources','abstained','web_fallback','web','mixed','general')),
  web_citations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  original_question text NULL,
  rewritten_question text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, workspace_id, owner_id)
    REFERENCES conversations(id, workspace_id, owner_id) ON DELETE CASCADE
)

curriculum_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  owner_id text NOT NULL,
  syllabus_source_id uuid NOT NULL,
  comparison_source_ids uuid[] NOT NULL,
  algorithm_version text NOT NULL,
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','ready','failed')),
  error_code text NULL,
  error_message text NULL,
  result_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES workspaces(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (syllabus_source_id, workspace_id, owner_id)
    REFERENCES source_documents(id, workspace_id, owner_id) ON DELETE CASCADE
)
```

For schema portability, implement dimensions as migration-defined `vector(768)` matching `EMBEDDING_DIMENSIONS=768`; changing dimensions requires a reviewed migration/re-embedding, not just an env edit. `page_segments_json` is an array of `{page_number, text, extraction_method}` records; no bounding-box field is part of MVP.

### Required indexes

```sql
CREATE INDEX ix_workspaces_owner_updated ON workspaces(owner_id, updated_at DESC) WHERE is_demo = false;
CREATE INDEX ix_sources_workspace_status ON source_documents(workspace_id, status, created_at DESC);
CREATE INDEX ix_sources_owner_workspace ON source_documents(owner_id, workspace_id, created_at DESC);
CREATE INDEX ix_sources_object ON source_documents(stored_object_id);
CREATE INDEX ix_chunks_workspace_source_page ON chunks(workspace_id, source_id, page_start, page_end);
CREATE INDEX ix_chunks_owner_workspace ON chunks(owner_id, workspace_id);
CREATE INDEX ix_chunks_search_tsv ON chunks USING gin(search_tsv);
CREATE INDEX ix_chunks_embedding_hnsw ON chunks USING hnsw (embedding vector_cosine_ops) WHERE embedding IS NOT NULL;
CREATE INDEX ix_conversations_owner_workspace_updated ON conversations(owner_id, workspace_id, updated_at DESC);
CREATE INDEX ix_messages_conversation_created ON messages(conversation_id, created_at);
CREATE INDEX ix_messages_owner_workspace ON messages(owner_id, workspace_id);
CREATE INDEX ix_audits_owner_workspace_created ON curriculum_audits(owner_id, workspace_id, created_at DESC);
```

All queries still include explicit workspace/owner predicates; indexes are not authorization. Demo data is seeded with `is_demo=true`, `owner_id='__demo__'`; no regular user can mutate it. Every application row uses a non-null owner key so composite foreign keys cannot bypass validation through SQL NULL semantics.

### Quota and deduplication invariants

- `MAX_USER_SOURCES` counts a user's active source rows across all owned workspaces. `MAX_USER_STORAGE_MB` counts logical PDF bytes per user even when bytes are deduplicated. Also enforce project-wide circuit breakers: `MAX_GLOBAL_OBJECT_STORAGE_MB` checks unique stored-object bytes, and `MAX_GLOBAL_DB_USAGE_MB` checks `pg_database_size`; reject new ingestion before the configured headroom is consumed. Per-user quotas alone do not cap aggregate usage.
- Before a storage GET, atomically reserve the full object or requested range against the UTC month (YYYYMM). 304 and rejected requests consume no PDF bytes. Failed or cancelled storage reads retain their reservation. Exhaustion yields 503 PDF_TRANSFER_LIMIT_REACHED or a retryable ingestion failure. This estimate excludes SQL traffic and other consumers.
- A source references one `stored_objects` row. `ref_count` must equal referencing source rows. On duplicate SHA-256, reuse the existing object only in `ready` state and increment ref count atomically. Serialize first-upload races on the digest; compensate/remove partial object on failed metadata commit.
- Source deletion atomically removes derived records and source reference, then deletes remote object only when the final reference count becomes zero. `deleting` and recovery paths handle partial failures idempotently.
- `processed_pages` ranges from 0 through `total_pages`; `total_pages` is populated after PyMuPDF validation. Enforce `processed_pages <= total_pages` once total_pages is non-null. Retry increments `ingestion_attempt` atomically; worker writes require the current attempt. Refresh `heartbeat_at` on first and last page, every OCR page, each batch and stage transition. Coalesce searchable page progress until 50 pages or one second elapses, checked at page boundaries; the stale watchdog measures time since heartbeat, not total job duration. Files over 500 pages return `413 PDF_PAGE_LIMIT_EXCEEDED`. Files requiring OCR on more than 40 pages return `413 OCR_PAGE_LIMIT_EXCEEDED` before creating a source or charging account storage. The user-facing message is “This PDF needs more text recognition than one upload allows. Choose a smaller page range or a searchable PDF.” Explain the same recovery path in the UI.
- `search_tsv` is generated from chunk text. `embedding` is null until successful indexing. A source is `ready` only when all its chunks are indexed. Queries and documents must use the same embedding model. The optional `hosted_static` deployment requires an isolated database with the model ID recorded as the comment on schema `aura_embedding`. Legacy databases without this marker are Google-only.

## 2. Authentication and authorization

- Manual registration collects a display name. Google supplies a name for Google accounts. Display names are presentation only. Associate a profile with a verified API session only when both user IDs match. Do not display the email or infer a display name from the email address in the collapsed account control or in greetings. When a name is unavailable, use neutral copy.
- Account deletion requires a verified, signed-in self-hosted session and a fresh, single-use email challenge for deletion. Bind the challenge to the account and session. Do not accept a sign-in, signup or password-reset code. Do not accept a target user ID from the client. Never delete the demo owner or any other owner's records. Delete application content through the existing owner-scoped workspace API before removing the authentication identity. A failure during cleanup can leave some spaces already deleted. Keep the identity available for recovery and retry when cleanup fails.

- The configured auth provider (managed Neon Auth or self-hosted Better Auth) owns sign-up/sign-in/session lifecycle. The frontend authenticates directly against the configured auth endpoints/SDK and never persists passwords or sends passwords to FastAPI.
- Optional [Google sign-in](docs/GOOGLE_SIGN_IN.md) uses the same session. Under managed Neon Auth, Google OAuth credentials belong only in Neon provider settings; under self-hosted Better Auth, they belong only in Vercel server-only env (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`). The frontend accepts a session verifier only after a recent same-tab sign-in attempt and resumes a draft once after account verification. Never link owners by email or send Google credentials to FastAPI.
- Self-hosted Google sign-in may use a desktop popup. Keep the provider callback on the exact same origin and verify the resulting session in the initiating tab. A popup notification cannot establish identity or authorize API access. Never send credentials, OAuth codes, or personal data across windows. Preserve full-page sign-in when popups are unavailable. Account linking remains a separate authenticated flow.
- [Self-hosted Better Auth](docs/SELF_HOSTED_AUTH.md) (`VITE_AUTH_MODE=self_hosted`) runs Better Auth as a same-origin Vercel Node function (`frontend/api/auth.ts`, rewritten from `/api/auth/:path*`) to support `prompt=select_account`, explicit account linking (`disableImplicitLinking: true`), and `EdDSA` JWKS verification while keeping FastAPI bound to a single trusted issuer/audience/JWKS per environment. Optional email verification, account deletion and password-reset OTP delivery uses either an explicit owned-domain SMTP transport (`AUTH_EMAIL_TRANSPORT_ENABLED=true` plus `AUTH_SMTP_*`) or the explicit opt-in Brevo-verified Gmail sender (`AUTH_BREVO_VERIFIED_SENDER=true`, exact `smtp-relay.brevo.com`, TLS port `587` STARTTLS or `465` implicit only, daily cap default `80` / max `300`; provider sender verification and transactional activation required, and Brevo may temporarily rewrite `From` to `t-sender-sib.com`), sends strictly transactional messages with no marketing/tracking, fails closed with `503 EMAIL_SENDER_NOT_CONFIGURED` across all mail-sending routes when disabled or misconfigured, and enforces HMAC-keyed OTP hashing, database-backed rate limits, per-recipient cooldown/hourly caps, a UTC-day global send cap, and session revocation on password reset. The code default remains `VITE_AUTH_MODE=managed`. For production on `https://studywithaura.vercel.app` (Vercel root `frontend/`, region `sin1`), the deployed configuration is `VITE_AUTH_MODE=self_hosted`, `VITE_NEON_AUTH_URL=/api/auth`, `VITE_GOOGLE_SIGN_IN=true`, `VITE_EMAIL_PASSWORD_SIGN_IN=true`, a dedicated Singapore Neon Postgres auth database separate from the Singapore application DB and unchanged Azure Southeast Asia `aura-api-sg` backend, `NEON_AUTH_ISSUER` and `NEON_AUTH_AUDIENCE` set to `https://studywithaura.vercel.app`, `NEON_AUTH_URL` ending in `/api/auth`, `NEON_AUTH_JWKS_URL` ending in `/api/auth/jwks`, and Brevo Free verified Gmail SMTP (`587` STARTTLS, `80`/day cap). Cutover preserves `user.id` / `owner_id` verbatim, excludes old sessions (fresh sign-in required), requires OTP verification for unverified accounts, uses the Google chooser for existing linked Google accounts and explicit linking for others, and keeps the rehearsal CLI locked (see [AUTH_MIGRATION.md](docs/AUTH_MIGRATION.md) and [DEPLOYMENT.md](docs/DEPLOYMENT.md); the one-time production importer has been removed).
- Protected API requests use `Authorization: Bearer <auth access token>`. Backend validates signature from configured JWKS, issuer, audience, and expiry; `owner_id` is the verified `sub`. Reject a validly signed token whose `sub` equals reserved `__demo__` with `401 INVALID_AUTH_SUBJECT`. Missing/invalid token returns `401`.
- Every workspace/source/chunk/conversation/message/audit/file query includes owner scope. Child resource IDs alone never authorize access. Cross-owner access returns `404` to avoid existence disclosure.
- Demo endpoints allow read-only access to seeded `is_demo=true`, `owner_id='__demo__'` workspace. No upload, mutation, delete, persisted chat, or audit creation is allowed there. Demo Q&A is nonpersistent and IP-rate-limited. Read-only demo audit GET endpoints may return pre-seeded audit results. `GET /api/demo/session` returns the demo workspace metadata.
- Demo and user routes cannot be used to enumerate other workspaces. Enforce request rate limits per authenticated `owner_id`, and per IP for demo/anonymous access; return `429` and `Retry-After`.

## 3. REST API

Base path `/api`. JSON uses `application/json`; upload uses `multipart/form-data`; IDs are UUID strings; timestamps are ISO-8601 UTC. Every non-streaming error is:

```json
{"error":{"code":"SOURCE_NOT_FOUND","message":"Source was not found.","retryable":false,"request_id":"uuid"}}
```

`details` may be included for field validation only; never include secrets, stack traces, or cross-owner existence. Rate-limit errors include HTTP `Retry-After`.

### Health and demo/auth

The following two routes are served by the same-origin self-hosted auth function. They do not change the FastAPI session response. Both require JSON, a matching origin, and the session cookie. The email is a stale-account check and the server always selects the destination from the authenticated session.

- `POST /api/auth/account-deletion/request` accepts `{"email":"string"}`, sends a six-digit code with a ten-minute lifetime, and returns `200 {"ok":true}`. Apply the configured mail quotas and recipient cooldown.
- `POST /api/auth/account-deletion/confirm` accepts `{"email":"string","code":"string","confirmation":"DELETE"}`. Verify the challenge and remove the owner's private workspaces with their contents, linked sign-in records, sessions, and AURA identity. Return `200 {"ok":true}` only after successful cleanup. Never delete an external Google account.

- `GET /api/health` → `200 {"status":"ok","version":"string"}`. No credentials/provider internals.
- Neon Auth signup/signin/signout routes are provided by configured Neon Auth endpoint and client, not duplicated by FastAPI.
- `GET /api/auth/session` requires bearer token → `200 {"user":{"id":"string","email":"string|null"},"web_search_available":false}`; invalid/missing auth → `401`. The flag indicates that a web provider is configured. The scope picker remains available when search is unavailable. Auto can still use PDFs and Web only can return labeled general knowledge.
- `GET /api/demo/session` → `200 {"demo":true,"workspace":{"id":"uuid","name":"string"},"read_only":true,"persistent_chat":false,"web_search_available":false}`.

### Workspaces

- `GET /api/workspaces` → owned workspaces only; response `{"items":[Workspace]}`. Demo workspace is obtained from demo endpoint.
- `POST /api/workspaces` body `{ "name":"string" }` → `201 Workspace`.
- `GET /api/workspaces/{workspace_id}` → `200 Workspace`; owner-scoped, allowing unauthenticated read access only for the seeded `is_demo=true` workspace.
- `PATCH /api/workspaces/{workspace_id}` body `{ "name":"string" }` → `200 Workspace`.
- `DELETE /api/workspaces/{workspace_id}` → `204`; cascades user rows and decrements object refs; demo workspace deletion is forbidden (`403`).

`Workspace = {"id":"uuid","name":"string","is_demo":false,"source_count":0,"storage_used_bytes":0,"created_at":"datetime","updated_at":"datetime"}`.

### Sources

- With `VITE_DIRECT_UPLOAD=true`, the browser may use `POST /api/workspaces/{workspace_id}/sources/prepare` with JSON `{size,digest,wire_size?,parts?}` (bytes and lowercase SHA-256). Counts as an upload attempt. Returns null when disabled or `{ticket,url,expires_in_seconds?}` with no-store. A null URL indicates a matching ready PDF in this account. Otherwise PUT the exact bytes once to the temporary HTTPS URL with `If-None-Match: *`, without credentials. Signed upload URLs expire after 900 seconds (15 minutes). Never log the capability. It authorizes only conditional creation. After validation, the service may adopt the private object at that same key. The URL cannot read or overwrite the PDF.
- The default transport is a single body. A smaller wire_size means gzip. For gzip or a split transfer, a nonempty `urls` array takes precedence over a null url. Send one conditional PUT per URL with equally sized slices rounded up except the last, then finish once. Up to 40 parts (targeting ~1 MiB per part for files ≥ 2 MiB) are supported so slow mobile connections can retry small parts without restarting. `POST /api/workspaces/{workspace_id}/sources/prepare/{ticket}/renew` (owner- and workspace-scoped, `Cache-Control: no-store`) extends an unclaimed upload ticket up to 30 minutes at a time (maximum 2 hours from `created_at`) and issues fresh create-only PUT URLs. A null plan indicates multipart fallback, including when the shared read allowance cannot cover verification.
- Authenticated `GET /api/workspaces/{workspace_id}/sources?wait=true` waits up to 1.25 seconds for an active local ingestion completion or progressive chunk flush before the owner-scoped read. Other workers and missed notifications use normal polling.
- `POST /api/workspaces/{workspace_id}/sources/finish` with JSON `{ticket,filename,doc_type}` claims a single-use ticket (30-minute default window, renewable up to 2 hours from creation) bound to the workspace and authenticated owner. Invalid or stale claims return 409. The server reserves PDF transfer budget, checks size and digest, and applies normal ingestion and quota checks. Returns 202 Source. Never automatically resubmit after an ambiguous finish (a route-level HTTP `429` before commit may keep the pending upload resumable).
- `POST /api/workspaces/{workspace_id}/sources` multipart fields: `file` (PDF), `doc_type` (`syllabus|notes|pyq|other`, default `other`). → `202 Source`. Enforces 40 MB, 500 total pages, 40 OCR-required pages, max 10 active sources, and 100 MB logical user storage.
- `GET /api/workspaces/{workspace_id}/sources` → `200 {"items":[Source]}`.
- `GET /api/workspaces/{workspace_id}/sources/{source_id}` → `200 Source`, including live progress.
- `POST /api/workspaces/{workspace_id}/sources/{source_id}/retry` → `202 Source`; allowed only for owner and retryable `failed` sources. Demo returns `403`.
- `DELETE /api/workspaces/{workspace_id}/sources/{source_id}` → `202 {"id":"uuid","status":"deleting"}`; final removal is idempotent/background-safe.
- `GET /api/workspaces/{workspace_id}/sources/{source_id}/file` → PDF bytes, supports `Range`, `If-None-Match`; statuses `200`, `206`, `304`, or standard error. Required response headers: `Accept-Ranges: bytes`, `ETag: "sha256-<hex>"`, `Cache-Control: private, max-age=86400`, `Content-Type: application/pdf`, `Content-Disposition: inline; filename="safe-name.pdf"`. For `206`: `Content-Range: bytes start-end/total`, accurate `Content-Length`. CORS must include `Access-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length, ETag, Retry-After` so PDF.js and frontend rate-limit handling can read them cross-origin. Never expose object key or public URL.

`Source = {"id":"uuid","workspace_id":"uuid","filename":"string","doc_type":"syllabus|notes|pyq|other","status":"pending|parsing|indexing|ready|failed|deleting","total_pages":500,"processed_pages":125,"size_bytes":1234,"extraction_summary":{"embedded_pages":120,"ocr_pages":5,"indexed_pages":125,"progressive":false,"indexed_pages_verified":false},"error_code":null,"error_message":null,"retryable":false,"created_at":"datetime","updated_at":"datetime"}`. `total_pages` may be null before validation; numbers above are examples. For progressive OCR, `processed_pages` includes attempted blank pages and `indexed_pages_verified` is `true` because `indexed_pages` counts only pages with text in indexed chunks (so it may be lower than `total_pages` even after completion). Legacy sources completed before this change and non-progressive runs leave `indexed_pages_verified: false` (their stored `indexed_pages` may equal `total_pages`). A scan with no readable text ends in `failed` with `NO_READABLE_TEXT` and `retryable=false`. When OCR is required, embedded pages and completed OCR batches are published progressively (`progressive: true`) with immutable chunk IDs and embeddings so `indexed_pages` can be searched in Q&A while OCR continues.

### Conversations and messages

- `GET /api/workspaces/{workspace_id}/conversations` → `200 {"items":[Conversation]}` (owner only).
- `POST /api/workspaces/{workspace_id}/conversations` body `{ "title":"string|null" }` → `201 Conversation`. Titles are trimmed and limited to 120 characters. An omitted or blank title becomes “New conversation.”
- `GET /api/workspaces/{workspace_id}/conversations/{conversation_id}` → `200 Conversation`.
- `DELETE /api/workspaces/{workspace_id}/conversations/{conversation_id}` → `204`, deleting messages.
- `GET /api/workspaces/{workspace_id}/conversations/{conversation_id}/messages?limit=50&before=<cursor>` → `200 {"items":[Message],"next_before":"string|null"}`. The limit is 1–100. Results are chronological and strictly older than the cursor. `before` accepts either an ISO-8601 UTC datetime or the tie-safe compound cursor `<iso_datetime>|<uuid>` emitted in `next_before`.
- `DELETE /api/workspaces/{workspace_id}/conversations/{conversation_id}/messages/{message_id}` → `204`, owner only. Only user messages may be individually removed; assistant messages are retained for citation integrity.

`Conversation = {"id":"uuid","workspace_id":"uuid","title":"string","created_at":"datetime","updated_at":"datetime"}`. `Message = {"id":"uuid","conversation_id":"uuid","role":"user|assistant","content":"string","citations_json":[],"retrieval_trace_json":[],"abstained":false,"grounding_mode":"sources|abstained|web_fallback|web|mixed|general","web_citations_json":[],"created_at":"datetime"}` (`Message` may also include optional `"abstention_reason":"string|null"`, `"original_question":"string|null"`, and `"rewritten_question":"string|null"`; items in `citations_json` and `web_citations_json` may include optional integer `"citation_index"` mapping inline `[n]` or `[1, 2]` references to one shared namespace, with only cited references persisted). Demo chat is not persisted. Conversation and message routes require authentication and return `403 DEMO_READ_ONLY` for the demo workspace. Individual assistant deletes return `403 ASSISTANT_MESSAGE_PROTECTED`.

### Q&A SSE

- `POST /api/workspaces/{workspace_id}/questions` requires bearer token except read-only demo access. Body:

```json
{"question":"string","conversation_id":"uuid|null","selected_source_ids":["uuid"],"search_mode":"auto","preferred_provider":"default"}
```

`selected_source_ids` may be omitted or empty to include all ready sources (and, on signed-in owned workspaces, `parsing`/`indexing` sources with `indexed_pages > 0` and embedded chunks); if supplied, every ID must belong to the workspace and owner, otherwise `422 INVALID_SOURCE_SELECTION`. Only embedded chunks from authorized ready sources (or partially indexed sources on owned workspaces while OCR continues) are searched; Curriculum Audit strictly requires `ready` sources. A null conversation creates one for authenticated users. Demo questions are ephemeral, ready-only for local retrieval, and IP-rate-limited; a non-null `conversation_id` returns `422 DEMO_NON_PERSISTENT_CHAT`. Offline fixtures make no provider calls. Response `200 text/event-stream`; events are defined below. Non-stream validation/auth failures use normal error envelope.

- `search_mode` is optional and supports `"auto"` (default: runs optional web search first plus selected local sources), `"local"` (searches only selected PDFs; this explicit scope can abstain when unsupported), and `"web"` (skips workspace retrieval and answers with clearly marked unverified general knowledge when web search is unavailable or yields no usable snippets). Legacy `allow_web_search` remains accepted: omitted defaults to `"auto"`, `false` maps to `"local"`, and `true` maps to `"auto"`; `search_mode` takes precedence when both are provided. Live guest demo supports the same three modes (IP-rate-limited, ephemeral).
- Optional web search uses Tavily Basic at most once per request, sending only the current question after privacy checks—never conversation history, rewritten queries, or document text. The LLM receives the question, selected excerpts, and web snippets, and may use clearly marked general knowledge when no usable grounding is available (outside explicit `"local"` abstention). Availability of web search or answer providers is not guaranteed.
- `preferred_provider` supports `default`, `groq`, and `gemini`. On an owned workspace this can prioritize a configured server provider for source-grounded answer generation. An unavailable preference leaves the configured order in effect. Model selection stays server-side. A non-default preference in the demo returns `403 DEMO_READ_ONLY`.

### Curriculum Audit

- `POST /api/workspaces/{workspace_id}/curriculum-audit` body:

```json
{"syllabus_source_id":"uuid","comparison_source_ids":["uuid"]}
```

Syllabus source must be ready and `doc_type=syllabus`; comparison IDs must be ready owned `notes` or `pyq` sources. Returns `202 {"audit_id":"uuid","status":"processing"}` for async work. Demo audit creation is forbidden (`403`).
- `GET /api/workspaces/{workspace_id}/curriculum-audit/{audit_id}` → `200 Audit` when ready or failed; `202 {"id":"uuid","status":"processing"}` (or the `Audit` payload with `"status":"processing"` and `"topics":[]`) while processing. On the seeded demo workspace, return only pre-seeded audit rows with `owner_id='__demo__'`.
- `GET /api/workspaces/{workspace_id}/curriculum-audits` → `200 {"items":[AuditSummary]}` for owned workspaces and the seeded demo workspace; demo results are pre-seeded and read-only.

`Audit = {"id":"uuid","workspace_id":"uuid","syllabus_source_id":"uuid","comparison_source_ids":["uuid"],"status":"processing|ready|failed","topics":[{"module":"string|null","topic":"string","status":"covered|weak|missing","coverage_score":0.0,"citations":[{"source_id":"uuid","source_name":"string","doc_type":"notes|pyq","page_start":1,"page_end":1,"chunk_id":"uuid","excerpt":"string","extraction_method":"embedded|ocr"}]}],"error_code":"string|null","error_message":"string|null","created_at":"datetime","updated_at":"datetime"}`. `AuditSummary = {"id":"uuid","workspace_id":"uuid","syllabus_source_id":"uuid","status":"processing|ready|failed","topic_count":0,"error_code":"string|null","created_at":"datetime","updated_at":"datetime"}`. `topics` is empty while processing or failed. `coverage_score` is an experimental score, not a calibrated probability. `missing` topics have an empty citation array. `Audit.topics[].citations[].extraction_method` is optional. Audit citations may include `evidence_kind` (`question`, `mention`, or `explanation`). Only explanatory matches can establish covered status in new audits.

## 4. SSE event contract

Each message is UTF-8 `event: <name>\ndata: <JSON>\n\n`. All payloads include `request_id`. IDs are strings. The stream starts with one or more `status` events, followed by `abstained` or `token` events, then `citations`, optional `web_citations`, optional `retrieval_trace`, and `done`. A persistent turn emits `status` with stage `saving` just before `done`. A terminal `error` closes the stream. Providers can fail over before the first text token.

```json
{"event":"status","data":{"request_id":"uuid","stage":"rewriting|retrieving|generating|saving","message":"string"}}
{"event":"token","data":{"request_id":"uuid","text":"string"}}
{"event":"citations","data":{"request_id":"uuid","items":[{"chunk_id":"uuid","source_id":"uuid","source_name":"string","page_start":1,"page_end":2,"excerpt":"string","extraction_method":"embedded|ocr","citation_index":1}]}}
{"event":"web_citations","data":{"request_id":"uuid","grounding_mode":"web|mixed","items":[{"title":"string","url":"string","citation_index":2}]}}
{"event":"retrieval_trace","data":{"request_id":"uuid","items":[{"chunk_id":"uuid","source_name":"string","page_start":1,"dense_rank":1,"lexical_rank":null,"rrf_score":0.03,"extraction_method":"embedded|ocr"}]}}
{"event":"abstained","data":{"request_id":"uuid","abstained":true,"reason":"insufficient_evidence","message":"The selected sources do not contain enough evidence to answer this."}}
{"event":"error","data":{"request_id":"uuid","code":"PROVIDER_RATE_LIMITED","message":"The answer service is temporarily unavailable. Please retry later.","retryable":true}}
{"event":"done","data":{"request_id":"uuid","conversation_id":"uuid|null","user_message_id":"uuid|null","assistant_message_id":"uuid|null","abstained":false,"grounding_mode":"sources|abstained|web_fallback|web|mixed|general"}}
```

`token.text` is a delta, not the complete answer. `citations` always emits the local list (empty when no local chunks are cited); `citations.items` only contains citations validated against chunks retrieved for this request. `web_citations` emits only when `grounding_mode` is `"web"` or `"mixed"`, carrying `grounding_mode` and web links separately from local PDF citations. Items in both lists (and persisted `citations_json` / `web_citations_json`) may include an optional integer `citation_index` mapping inline `[n]` or `[1, 2]` references in the answer text to one shared namespace; only cited references are emitted. Retrieval trace is owner-only and optional; public demo trace must not reveal user data. New answers with `grounding_mode` `"web"`, `"mixed"`, `"general"`, or `"sources"` emit `done.abstained: false`. Explicit `"local"` abstention emits `abstained`, zero `token` events, empty `citations`, no `web_citations`, `done.abstained: true`, and `done.grounding_mode: "abstained"`. Legacy `"web_fallback"` rows remain readable with `abstained: true`. In demo mode message IDs and conversation ID are null.

## 5. Environment variables

`.env.example` is the canonical placeholder list; no real secrets belong in it. Every key appears in the table and vice versa. Values shown are defaults/illustrative except secrets and provider/model IDs, which must be supplied and verified at implementation time.

| Variable | Default/example | Meaning |
|---|---|---|
| `APP_ENV` | `development` | Runtime environment |
| `API_HOST` | `0.0.0.0` | Bind address |
| `PORT` | `8000` | Container port |
| `FRONTEND_ORIGINS` | `http://localhost:3000,http://localhost:5173,https://your-app.vercel.app` | Allowed CORS origins |
| `CORS_EXPOSE_HEADERS` | `Accept-Ranges, Content-Range, Content-Length, ETag, Retry-After` | Response headers readable by cross-origin frontend |
| `VITE_API_BASE_URL` | `http://localhost:8000/api` | Public frontend API base URL |
| `VITE_NEON_AUTH_URL` | placeholder | Public auth endpoint for frontend SDK (in `self_hosted` mode set `/api/auth`; optional because it defaults to `<origin>/api/auth`) |
| `VITE_AUTH_MODE` | `managed` | Frontend auth transport mode: `managed` (Neon Auth code default) or `self_hosted` (same-origin Better Auth; target for `https://studywithaura.vercel.app` cutover) |
| `VITE_EMAIL_PASSWORD_SIGN_IN` | `true` | Show email/password form; set `false` for Google-only previews without SMTP |
| `VITE_GOOGLE_SIGN_IN` | `false` | Public opt-in for Google sign-in (`true` for the authorized self-hosted production cutover). Requires `VITE_OFFLINE_DEMO_MODE=false`, `VITE_API_BASE_URL` and configured auth endpoint |
| `BETTER_AUTH_SECRET` | placeholder | Server-only Better Auth signing/encryption secret (min 32 chars; required when self-hosted API is invoked) |
| `BETTER_AUTH_URL` | placeholder | Server-only exact origin for self-hosted Better Auth (`https://studywithaura.vercel.app` in production; HTTPS outside localhost) |
| `AUTH_DATABASE_URL` | placeholder | Server-only pooled Postgres URL for the dedicated self-hosted auth DB (separate Singapore Neon Postgres project in production, distinct from `DATABASE_URL`) |
| `AUTH_TRUSTED_ORIGINS` | empty | Optional comma-separated exact origins allowed by self-hosted Better Auth (no wildcards; exclude redirect-only hosts such as `aura-coursework.vercel.app`) |
| `AUTH_JWT_ISSUER` | empty | Optional JWT issuer origin for self-hosted Better Auth (defaults to `BETTER_AUTH_URL` origin; `https://studywithaura.vercel.app` in production) |
| `AUTH_JWT_AUDIENCE` | empty | Optional JWT audience for self-hosted Better Auth (defaults to `BETTER_AUTH_URL` origin; `https://studywithaura.vercel.app` in production) |
| `AUTH_ENABLE_EMAIL_PASSWORD` | `false` | Server-only toggle for self-hosted email/password auth (requires verified owned-domain SMTP sender, or opt-in Brevo-verified Gmail sender via `AUTH_BREVO_VERIFIED_SENDER=true`) |
| `AUTH_EMAIL_TRANSPORT_ENABLED` | `false` | Explicit server-only opt-in for self-hosted SMTP delivery of verification, account deletion and password-reset OTPs (fails closed unless exact `true`, config is valid, and no unknown `AUTH_EMAIL_*`/`AUTH_SMTP_*`/`AUTH_BREVO_*` flags are present) |
| `AUTH_BREVO_VERIFIED_SENDER` | `false` | Explicit server-only opt-in allowing a Brevo-verified `@gmail.com` `AUTH_SMTP_FROM` via exact `smtp-relay.brevo.com` on TLS port `587` (STARTTLS) or `465` (implicit) only; forbids insecure local mode, caps daily limit at `300` (default `80`), requires Brevo sender verification + transactional activation, and may temporarily rewrite `From` to `t-sender-sib.com` |
| `AUTH_EMAIL_DAILY_LIMIT` | `80` | Server-only UTC-day global outgoing auth email cap (`1..1000` for owned-domain SMTP; `1..300` when `AUTH_BREVO_VERIFIED_SENDER=true`; default `80` leaves headroom under bounded $0 daily quotas) |
| `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP` | `false` | Local-test-only flag allowing plaintext SMTP exclusively for owned-domain mode when host is loopback and `BETTER_AUTH_URL` is local HTTP (forbidden with `AUTH_BREVO_VERIFIED_SENDER=true`) |
| `GOOGLE_CLIENT_ID` | placeholder | Server-only Google OAuth Web client ID for self-hosted Better Auth |
| `GOOGLE_CLIENT_SECRET` | placeholder | Server-only Google OAuth Web client secret for self-hosted Better Auth |
| `AUTH_SMTP_HOST` | empty | Optional server-only SMTP hostname for self-hosted verification, account deletion and password-reset OTP delivery (must be exact `smtp-relay.brevo.com` when `AUTH_BREVO_VERIFIED_SENDER=true`) |
| `AUTH_SMTP_PORT` | empty | Optional server-only SMTP port (`465` implicit TLS, `587` mandatory STARTTLS; exact `587` or `465` only when `AUTH_BREVO_VERIFIED_SENDER=true`; port `25` rejected outside loopback) |
| `AUTH_SMTP_USER` | empty | Optional server-only SMTP username |
| `AUTH_SMTP_PASS` | empty | Optional server-only SMTP password |
| `AUTH_SMTP_FROM` | empty | Optional server-only sender address: owned-domain sender by default (rejects consumer webmail and sandbox/rewrite domains including `resend.dev`, `brevosend.com`, and `t-sender-sib.com`), or a Brevo-verified `@gmail.com` address only when `AUTH_BREVO_VERIFIED_SENDER=true` |
| `VITE_OFFLINE_DEMO_MODE` | `true` | Frontend fixture-only demo toggle (no backend calls when true) |
| `OFFLINE_DEMO_MODE` | `false` | Fixture-only mode; no external calls |
| `LOG_LEVEL` | `INFO` | Logging verbosity |
| `DATABASE_URL` | placeholder asyncpg URL | Neon Postgres connection string |
| `NEON_AUTH_URL` | placeholder | Auth base URL (for self-hosted production cutover, `https://studywithaura.vercel.app/api/auth`) |
| `NEON_AUTH_ISSUER` | placeholder | Expected token issuer origin (`https://studywithaura.vercel.app` for self-hosted production cutover) |
| `NEON_AUTH_AUDIENCE` | placeholder | Expected API audience (`https://studywithaura.vercel.app` for self-hosted production cutover) |
| `NEON_AUTH_JWKS_URL` | placeholder | Signing key set URL (for self-hosted production cutover, `https://studywithaura.vercel.app/api/auth/jwks`) |
| `OBJECT_STORAGE_ENDPOINT` | placeholder | S3-compatible endpoint |
| `OBJECT_STORAGE_REGION` | placeholder | Storage region/required SDK value |
| `OBJECT_STORAGE_BUCKET` | `coursework-pdfs` | Private bucket |
| `OBJECT_STORAGE_ACCESS_KEY_ID` | placeholder | Server-only credential |
| `OBJECT_STORAGE_SECRET_ACCESS_KEY` | placeholder | Server-only credential |
| `OBJECT_STORAGE_ADDRESSING_STYLE` | `path` | S3 client addressing mode |
| `PDF_CACHE_MAX_AGE_SECONDS` | `86400` | Private viewer cache lifetime |
| `DIRECT_UPLOAD_ENABLED` | `false` | Enable private PUT reservations with S3-compatible storage |
| `VITE_PARALLEL_UPLOAD_MIB` | `0` | Positive threshold for splitting direct uploads into ~1 MiB retryable parts (up to 40 parts; concurrency 2 normally, 1 on `saveData`). Zero disables splitting. |
| `VITE_DEVICE_SEARCH` | `false` | Enable in-memory viewer search and extractive Ask for new PDFs. Local excerpts are separate from verified server Q&A. |
| `VITE_RESUME_HOST` | empty | Exact storage hostname. Enables pending browser uploads with short-lived signed part checkpoints. No auth JWT stored. |
| `VITE_DIRECT_UPLOAD` | `false` | Browser opt-in for 256 KiB through 40 MiB |
| `ENRICHMENT_ENABLED` | `false` | Enable asynchronous secondary indexing for newly ready private sources on hosted_static |
| `ENRICHMENT_MODEL` | `gemini-embedding-2` | Pinned to the separate 768-dimensional secondary column |
| `MAX_UPLOAD_MB` | `40` | Max PDF upload size |
| `MAX_PDF_PAGES` | `500` | Max total PDF pages |
| `MAX_OCR_PAGES` | `40` | Max pages requiring OCR |
| `MAX_USER_STORAGE_MB` | `100` | Logical source storage quota per user |
| `MAX_USER_SOURCES` | `10` | Active source count per user |
| `MAX_GLOBAL_OBJECT_STORAGE_MB` | `4500` | Circuit breaker under current Neon object-storage allowance |
| `MAX_GLOBAL_DB_USAGE_MB` | `850` | Circuit breaker under current Neon database allowance |
| `MAX_MONTHLY_PDF_TRANSFER_MB` | `3000` | Monthly PDF read budget in MiB, shared across ingestion, retries, demo and viewer reads |
| `OCR_MIN_TEXT_CHARS` | `40` | OCR below this length or for large combined image coverage with only margin text or a short body label |
| `OCR_RENDER_DPI` | `150` | Page rasterization target |
| `OCR_MAX_PAGE_PIXELS` | `12000000` | Raster resource ceiling |
| `OCR_PAGE_TIMEOUT_SECONDS` | `30` | Per-page OCR timeout |
| `INGESTION_STALE_TIMEOUT_SECONDS` | `300` | Parsing/indexing stale threshold |
| `EMBEDDING_CONCURRENCY` | `2` | Maximum concurrent document embedding requests per indexer (1 or 2) |
| `EMBEDDING_BATCH_SIZE` | `64` | Texts per provider request batch |
| `EMBEDDING_MAX_RETRIES` | `5` | Max transient retry count |
| `EMBEDDING_BACKOFF_BASE_SECONDS` | `1` | Exponential backoff base |
| `EMBEDDING_PROVIDER` | `google` | Embedding adapter, either `google` or `hosted_static` |
| `EMBEDDING_MODEL` | `configure-current-supported-model` | Active model ID, verified at implementation |
| `EMBEDDING_DIMENSIONS` | `768` | Must match DB vector migration/model output |
| `MAX_HISTORY_TURNS` | `3` | Conversation turns available to query rewrite |
| `MAX_CONTEXT_TOKENS` | `3500` | Strict history + evidence + prompt budget |
| `RRF_K` | `60` | Reciprocal rank fusion constant |
| `DENSE_CANDIDATE_LIMIT` | `30` | Dense candidate count |
| `LEXICAL_CANDIDATE_LIMIT` | `30` | Lexical candidate count |
| `RETRIEVAL_TOP_K` | `8` | Final evidence count |
| `EVIDENCE_MODE` | `legacy` | Grounded Q&A only. `calibrated` changes the dense floor to 0.45 for hosted static or 0.70 for Gemini Embedding 2. `decision` checks up to eight fused candidates and, if none pass, up to eight more before filtering and checks the answer before emitting any text. `selective` skips selection on a strong first dense hit with calibrated evidence and retains verification. Both review modes show a source preview via a retrieving status. After a rejected draft, retry once with a shorter independently verified answer. On repeated rejection or provider failure with included evidence, show only a labeled, fenced source excerpt with its citation. Never stream or persist the rejected draft. Offline mode never calls Decision. |
| `DECISION_MODEL` | `gemini-decision-2` | Google Decisions API model. Both review modes require GEMINI_API_KEY. Google receives the rewritten question and candidate passages for selection, then the answer and cited prompt excerpts for support checks. |
| `ABSTENTION_THRESHOLD` | `configure-after-evaluation` | Phase 3 uses a provisional RRF cutoff of 0.015 and checks lexical or semantic relevance |
| `LLM_PRIMARY` | `groq` | Primary provider, `groq\|gemini` |
| `LLM_FALLBACK` | `gemini` | Pre-first-token fallback, `gemini\|groq\|none` |
| `GROQ_API_KEY` | placeholder | Server-side provider secret |
| `GEMINI_API_KEY` | placeholder | Server-side provider secret |
| `LLM_PRIMARY_MODEL` | `configure-current-supported-model` | Verified active primary model ID |
| `LLM_FALLBACK_MODEL` | `configure-current-supported-model` | Verified active fallback model ID |
| `LLM_REQUEST_TIMEOUT_SECONDS` | `60` | Provider timeout |
| `WEB_SEARCH_PROVIDER` | `none` | Optional Tavily Basic web search, `none\|tavily` (current question only) |
| `TAVILY_API_KEY` | `replace-me` | Server-only Tavily credential |
| `TRUSTED_PROXY_HOSTS` | `127.0.0.1,::1,testclient` | Trusted proxy hosts, or `azure-container-apps` only behind mandatory ACA ingress with Uvicorn proxy processing disabled (rightmost IP only) |
| `RATE_LIMIT_USER_PER_MINUTE` | `20` | Authenticated request rate |
| `RATE_LIMIT_IP_PER_MINUTE` | `10` | Anonymous/demo IP rate |
| `RATE_LIMIT_UPLOADS_PER_HOUR` | `10` | Per-user upload rate; independent of source quota |


