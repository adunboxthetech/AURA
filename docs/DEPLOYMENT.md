# AURA deployment and recovery

The [hosted coursework demo](https://studywithaura.vercel.app) is an academic preview with two synthetic PDFs and a read-only audit. The canonical production origin for authentication and API CORS is `https://studywithaura.vercel.app`. The previous host (`aura-coursework.vercel.app`) redirects permanently to this domain; keep the redirect host out of every authentication and CORS allowlist.

## Authorized production cutover configuration (self-hosted Better Auth)

> [!IMPORTANT]
> [Production verification and rollback](AUTH_MIGRATION.md) covers the 27 December 2026 migration. Check that the release contains `frontend/api/auth.ts` and the `/api/auth` rewrite before promoting a new build.

| Layer | Target configuration |
| --- | --- |
| Frontend (Vercel Hobby, root `frontend/`, region `sin1`) | Canonical origin `https://studywithaura.vercel.app`. [`frontend/vercel.json`](../frontend/vercel.json) pins `"regions": ["sin1"]` and rewrites `/api/auth/:path*` to `/api/auth?__aura_auth_path=:path*` so Better Auth runs same-origin. Public build vars: `VITE_OFFLINE_DEMO_MODE=false`, `VITE_AUTH_MODE=self_hosted`, `VITE_NEON_AUTH_URL=/api/auth`, `VITE_GOOGLE_SIGN_IN=true`, `VITE_EMAIL_PASSWORD_SIGN_IN=true`, and `VITE_API_BASE_URL` pointing at `aura-api-sg`'s `/api` base. Never put server-only secrets in `VITE_*` variables. |
| Auth database (Neon Free, Singapore) | Dedicated, separate Singapore Neon Postgres database connected via pooled `AUTH_DATABASE_URL` (Vercel server-only). Contains Better Auth `public` tables only (`user`, `account`, `session`, `verification`, `jwks`, `rateLimit`). Never share with or run Alembic against this database. |
| Auth server env (Vercel Functions, server-only) | `BETTER_AUTH_SECRET` (>= 32 random chars), `BETTER_AUTH_URL=https://studywithaura.vercel.app`, `AUTH_TRUSTED_ORIGINS` empty (or exact approved origins only; no wildcards, no `aura-coursework.vercel.app`), `AUTH_JWT_ISSUER` and `AUTH_JWT_AUDIENCE` defaulting to `https://studywithaura.vercel.app`, `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (callback `https://studywithaura.vercel.app/api/auth/callback/google`), `AUTH_ENABLE_EMAIL_PASSWORD=true`, `AUTH_EMAIL_TRANSPORT_ENABLED=true`, `AUTH_BREVO_VERIFIED_SENDER=true`, `AUTH_SMTP_HOST=smtp-relay.brevo.com`, `AUTH_SMTP_PORT=587` (STARTTLS), `AUTH_SMTP_USER`, `AUTH_SMTP_PASS`, `AUTH_SMTP_FROM` (Brevo-verified `@gmail.com`), `AUTH_EMAIL_DAILY_LIMIT=80`, `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP=false`. |
| Application DB (unchanged, Singapore) | Separate Singapore Neon Postgres database (`DATABASE_URL`). Keeps `owner_id` as `text` equal to verified JWT `sub`. |
| FastAPI backend (unchanged, Azure Southeast Asia `aura-api-sg`) | Keep `FRONTEND_ORIGINS=https://studywithaura.vercel.app` (exact origin) and do not place `BETTER_AUTH_*`, `AUTH_*`, or `GOOGLE_*` secrets in the container. Set `NEON_AUTH_URL=https://studywithaura.vercel.app/api/auth`, `NEON_AUTH_ISSUER=https://studywithaura.vercel.app`, `NEON_AUTH_AUDIENCE=https://studywithaura.vercel.app`, and `NEON_AUTH_JWKS_URL=https://studywithaura.vercel.app/api/auth/jwks`. |

### Operating the migrated configuration

- **Identity & session behavior:** Existing `user.id` / `owner_id` values are preserved verbatim (never `__demo__`). Managed Neon Auth sessions are not migrated, so all users must sign in fresh after cutover. Unverified accounts (`emailVerified=false`) receive `403 EMAIL_NOT_VERIFIED` on password sign-in and must complete user-initiated email OTP verification first. Existing linked Google accounts use the Google account chooser (`prompt=select_account`). Unlinked password accounts require explicit linking (`disableImplicitLinking: true`, `requireLocalEmailVerified: true`: verify email if needed, sign in with password, then click **Connect Google**).
- **Email delivery (Brevo Free):** Transactional verification, account deletion and password-reset OTPs only — no marketing, no links, no tracking pixels. The app enforces `AUTH_EMAIL_DAILY_LIMIT=80` per UTC day below Brevo's current 300/day free cap (subject to change; check dashboard before demos). Because `@gmail.com` senders cannot pass DMARC alignment over an external relay, Brevo may temporarily rewrite `From` to a `t-sender-sib.com` domain; see [SELF_HOSTED_AUTH.md](SELF_HOSTED_AUTH.md#opt-in-brevo-free-verified-gmail-sender-auth_brevo_verified_sendertrue).
- The one-time production importer was removed. Keep the [rehearsal CLI](../frontend/scripts/migrateUsersFromNeonAuth.ts) locked.
- **Pre-/post-cutover checks (record results separately):** Verify `/api/auth/jwks` serves public `EdDSA` keys only, `/api/auth/get-session` returns `200 null` (`no-store`), Google sign-in displays the account chooser with the canonical callback URI, `aura-api-sg` accepts fresh self-hosted JWTs and rejects old managed/wrong-issuer/wrong-audience/`__demo__` tokens with `401`, cross-owner reads return `404`, demo mutations return `403`, and OTP verification/reset work within the `80`/day cap. Check [AUTH_MIGRATION.md](AUTH_MIGRATION.md) for backup, restore, and pre-/post-write rollback steps.

## Historical release verification on 15 December 2026 (managed Neon Auth / Central India)

The following snapshot records the prior [FastAPI in Central India](https://aura-api.wonderfulwave-f3626e03.centralindia.azurecontainerapps.io/api/health) deployment using managed Neon Auth (kept for historical traceability; not the self-hosted cutover target):

- Vercel production deployment `dpl_8QPAFKnhpPsKwuLUyz55MfraUeGd` serves the new hostname. The former homepage and a nested path returned 308 redirects. API preflight accepted the new origin and rejected the former origin.
- Azure served image `sha256:8a61b4e57d9b439738c486f590d311d97a04d1ec47df7b03c91c2e26891659c8`. The running revision reported healthy with 100% traffic. The API accepted a newly issued JWT for the same test user. Browser checks covered signup, reload, sign-out, a fresh sign-in and saved conversations.
- A synthetic digital PDF yielded 23 tasks and a scanned PDF yielded 17 milliseconds via OCR. Each answer opened its correct page. Both PDF endpoints passed range, ETag, anonymous access and deletion checks. A 202 deletion can briefly report `deleting` before returning 404. The final UI check also verified that cancelling removal kept the file and confirming removal reset its quota.
- The public question about Belady’s anomaly and the read-only curriculum audit both opened page 2. Test spaces, documents and synthetic accounts were removed. These checks cover a small preview workload. They do not establish capacity under sustained traffic.

## Operating limits

Checked 15 December 2026. Check each provider's dashboard before a team demo. Keep spending limits on, avoid paid upgrades and switch to the offline build if the remaining allowance is uncertain.

| Service | Current boundary and action |
| --- | --- |
| [Vercel Hobby](https://vercel.com/pricing) | Static frontend only, 100 GB monthly fast data transfer. PDF traffic goes through Azure. |
| [Neon Free](https://neon.com/docs/introduction/plans) | Per project, 1 GB Postgres, 5 GB object storage and 5 GB monthly public transfer shared by Postgres, storage and functions. Exceeding transfer can suspend compute. Check total usage daily during previews. Pause access by 4 GB combined transfer or earlier if growth is rapid. |
| [Azure Container Apps Consumption](https://learn.microsoft.com/en-us/azure/container-apps/billing) | Per subscription each month, 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million HTTP requests included. One 1 vCPU, 2 GiB replica running continuously at active rates would consume the compute allowance in 50 hours. Registry, networking and other services can use student credit separately. |
| [Azure for Students](https://azure.microsoft.com/en-us/free/students) | The offer includes USD 100 for 12 months. Spending limit was on. May 2027 is the owner's planning date. Confirm the exact expiry and remaining balance in Azure Education and Cost Management before relying on it. Move or stop early if credit runs low. |
| [Brevo Free](https://www.brevo.com/pricing/) | 300 emails/day (daily reset, no rollover; excess transactional queued). Used via explicit opt-in verified Gmail SMTP (`smtp-relay.brevo.com:587` STARTTLS) with an app-enforced `AUTH_EMAIL_DAILY_LIMIT=80` UTC-day cap. Transactional OTPs only; free terms can change and Brevo may temporarily rewrite `From` to `t-sender-sib.com`. |
| [Groq](https://console.groq.com/docs/rate-limits) and [Gemini](https://ai.google.dev/gemini-api/docs/rate-limits) | Groq Free lists 10 requests/minute, 100/day, 8,000 tokens/minute and 200,000/day for openai/gpt-oss-120b. Check actual organization limits and AI Studio model quotas, including embeddings. Web search is disabled in this deployment. |

The app reserves 3,000 MiB per UTC calendar month for PDF reads from storage, including ingestion, retries and ranges. It does not count SQL results, other clients or network overhead. A 304 costs no PDF reservation. A failed stream can consume its reservation. Two demo downloads measured 1,591 and 2,360 bytes, far smaller than a student upload. On `PDF_TRANSFER_LIMIT_REACHED` check provider usage before retrying next month. Never reset the counter to bypass the limit.

Defaults allow 40 MiB, 500 pages and 40 OCR pages per file, 10 sources and 100 MiB per user, 4,500 MiB global objects and 850 MiB database usage. Live throttles allow 20 requests/minute by IP on demo routes, 40/minute per signed-in user and 10 uploads/hour. They reset with the process. Keep one worker and zero to one replicas. Scale-to-zero and sleeping Neon compute can delay the first request. Open the demo ahead of a presentation. In-process background work can be interrupted. After 300 seconds without progress the watchdog can flag stale work on startup or while running. Check source status before retrying.

## Release

1. Use the [configuration contract](../CONTRACTS.md) and [backend template](../backend/.env.example). Set production mode, disable offline mode, set `FRONTEND_ORIGINS` to the exact HTTPS frontend origin and configure Neon issuer, audience, JWKS, private S3 bucket and model IDs. Store database credentials, storage keys and provider keys only as backend secrets. Keep `WEB_SEARCH_PROVIDER=none`. Set `TRUSTED_PROXY_HOSTS=azure-container-apps` only behind mandatory [Azure ingress](https://learn.microsoft.com/en-us/azure/container-apps/ingress). Keep Uvicorn proxy-header rewriting disabled.
2. From backend with the intended Neon database configured, run `alembic upgrade head`. Migration `20261215_0005` adds the shared transfer counter. Run `python -m app.services.demo_seed` explicitly for the public fixtures. It calls the embedding service when seeding is necessary. Never run integration tests against the live database.
3. Build the [Dockerfile](../backend/Dockerfile) for Linux amd64. Use a new tag for every release. The build checks [Tesseract 5.5.5](https://github.com/tesseract-ocr/tesseract/releases/tag/5.5.5), English OCR data and [PyMuPDF 2.2](https://pypi.org/project/pymupdf/2.2/). From the repository root with the registry authenticated and a unique TAG set, run

   ```sh
   az acr login --name auracourseworkad26
   docker buildx build --platform linux/amd64 --provenance=false \
     --output "type=image,name=auracourseworkad26.azurecr.io/aura-api:${TAG:?},push=true,oci-mediatypes=true" backend
   ```

4. Record the previous digest. Update `aura-api` in `rg-aura-coursework` to the new digest. Keep registry admin disabled and use the `aura-pull` managed identity with AcrPull. Use external HTTPS ingress, target port 8000, readiness path `/api/health` and single revision mode. Verify the served responses in addition to the provisioning state.
5. Deploy only `frontend/` to Vercel project `aura-coursework` (region `sin1` per [`frontend/vercel.json`](../frontend/vercel.json)) with Vite output `dist`. For the **authorized self-hosted production cutover**, apply the `VITE_*` and server-only env vars from the [Authorized production cutover configuration](#authorized-production-cutover-configuration-self-hosted-better-auth) table above (do not overwrite them with managed Neon Auth or `VITE_GOOGLE_SIGN_IN=false` during routine redeploys). Supply public `VITE_*` build vars on each release; never copy backend environment files into Vercel. *(Historical 15 December 2026 baseline used `VITE_API_BASE_URL=https://aura-api.wonderfulwave-f3626e03.centralindia.azurecontainerapps.io/api`, managed `VITE_NEON_AUTH_URL`, and `VITE_GOOGLE_SIGN_IN=false`.)*
6. Verify the public demo question about Belady's anomaly opens lecture page 2. Check the audit and PDF range, ETag and private cache headers. Verify anonymous session requests fail. With an approved test account, check sign-in, refreshed token, private workspace, digital and image-only PDF upload, ready status, streamed citations, page navigation, owner isolation, deletion and logout. Use only synthetic material. Google receives text and queries for embedding. Generation providers receive questions and selected excerpts. Follow-up rewriting can use recent history. Private PDF responses can remain in browser cache for up to a day.

## Rollback, shutdown and offline presentation

Restore the previous compatible image digest and Vercel deployment if a release fails. Preserve the transfer counter through rollback. Avoid downgrading the live database. For a quota incident stop the Container App in Azure, verify that the API no longer serves traffic and switch the frontend to offline fixtures. Scaling the minimum to zero alone still allows requests to restart it. Review registry and other continuing costs. Preserve Neon data and a recoverable image before retiring any infrastructure.

Before credit expiry, verify a no-card host can run the image and handle OCR within memory limits. [Render Free](https://render.com/docs/free) sleeps after 15 idle minutes. Recreate backend secrets, adjust proxy trust for the new ingress, update the frontend API URL and repeat the smoke tests. Neon can remain in place. Retire Azure resources only after verifying the replacement and reviewing the group for unrelated resources.

For a local viva run `npm ci` ahead of time in frontend, then `VITE_OFFLINE_DEMO_MODE=true npm run build` and `npm run preview -- --host 127.0.0.1`. Check the offline label and a fixture citation with the network disconnected. Rebuild with live values before publishing online again.

## Optional server-hosted retrieval model

Google remains the default. For quota-independent staging, the API image can also host [Static Retrieval MRL English v1](https://huggingface.co/sentence-transformers/static-retrieval-mrl-en-v1) under Apache 2.0. The Docker build downloads the pinned weights and tokenizer, verifies their SHA-256 digests and bundles them with the service. Inference uses CPU, with no downloaded code or runtime network calls for embeddings. The provider averages wordpiece embeddings and normalizes the first 768 dimensions. It is optimized for English. Evaluate representative multilingual, code and mathematical queries before selecting it for a new deployment. LLM requests still use the configured hosted providers.

1. Build from `backend/` with `docker build --build-arg INCLUDE_STATIC_EMBEDDINGS=true -t aura-static .`.
2. Create a fresh database and private bucket. Run migrations to head. As the database owner, run the following **only in the empty target database** before seeding. Grant the app role usage on the marker schema as well as normal app permissions.

```sql
CREATE SCHEMA aura_embedding;
COMMENT ON SCHEMA aura_embedding IS 'sentence-transformers/static-retrieval-mrl-en-v1';
```

3. Set `EMBEDDING_PROVIDER=hosted_static`, `EMBEDDING_MODEL=sentence-transformers/static-retrieval-mrl-en-v1` and `EMBEDDING_DIMENSIONS=768`. Use the same settings for the seed command and API. The API, seeder and demo reindex command reject mismatched database markers. Keep the default Google configuration on existing Google databases.
4. Seed the new database and test retrieval with known questions. To roll back, restore the original image, model settings, database and bucket together. Never relabel an existing vector database or silently mix vector spaces. Existing user content would require a separate migration with full re-embedding.

### Staging evidence review

Keep `EVIDENCE_MODE=legacy` for existing environments. A staging instance may use
`calibrated` for provisional model-specific dense cutoffs or `decision` / `selective` with
`GEMINI_API_KEY` and `DECISION_MODEL=gemini-decision-2`. Publish the updated privacy
notice before enabling review. Switching evidence mode does not require reindexing.
Switching embedding models still requires a separate pinned index.
Both review modes buffer generated PDF answers until verification. Service
failures return a cited source excerpt if calibrated or selected evidence
exists, otherwise a retryable error. A rejected answer is withheld.
The background enrichment experiment uses a temporary independent vector
table on synthetic evaluation inputs. Neither deployment mode requires a second
index or enables background enrichment for user uploads.
Revert the mode to legacy to disable review. Monitor both quota and time to
first visible answer before rollout.

### Opt-in Singapore preview

Run migration 20261220_0008 and grant the runtime role DML on upload_tickets and enrichment_jobs. Confirm the bucket supports signed Content-Length, conditional create and browser PUT CORS. Enable DIRECT_UPLOAD_ENABLED before building the preview with VITE_DIRECT_UPLOAD. Keep the bucket private. Monitor the incoming prefix, monthly transfer and SQL storage. Cleanup normally runs once per minute on active replicas after a two-minute grace period beyond ticket expiry. No cleanup runs at scale zero.

ENRICHMENT_ENABLED requires hosted_static, Postgres, and a Gemini key. Each vector adds approximately 3 KiB before database overhead. Monitor incomplete jobs and provider quota. To roll back, disable the frontend flag, drain signed uploads, disable both backend flags and retain migration 0006. Leave a worker active for cleanup. An older schema cannot serve the new ORM.

The direct upload path requires enforced signed length and If-None-Match on PUT. Keep objects/direct/ private and exempt from age-based deletion. It contains permanent PDFs. A ticket is the cleanup record for abandoned uploads. Drain reservations before rolling back the worker and keep migration 0007 until all direct tickets have drained.

Migration 0008 adds optional wire size and part count. Keep the incoming prefix private. Set VITE_PARALLEL_UPLOAD_MIB=0 for the measured single-PUT default. Set a positive MiB threshold to test splitting. Drain pending alternate uploads before rolling back the API. The standard multipart fallback can consume a second upload attempt. Opening stored PDFs still needs shared read allowance. Preserve headroom for manual tests and cap automated usage separately.
