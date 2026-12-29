# Self-Hosted Better Auth (Opt-In Google Account Picker)

[AURA](https://studywithaura.vercel.app) has used self-hosted Better Auth since 27 December 2026. The code default remains `VITE_AUTH_MODE=managed`. See [production verification](AUTH_MIGRATION.md) for live results. The earlier preview measurements describe isolated tests.

## Why this exists

Neon Managed Auth ignores `prompt=select_account` and `idToken` on social OAuth redirects (see [Google sign-in notes](GOOGLE_SIGN_IN.md)). Hosting Better Auth (`1.7.31`) directly as a same-origin Vercel Node serverless function (`frontend/api/auth.ts`, rewritten from `/api/auth/:path*` via [`frontend/vercel.json`](../frontend/vercel.json)) lets AURA:

- Pass `prompt: "select_account"` to Google so users can switch accounts directly.
- Enforce `accountLinking.disableImplicitLinking: true` and `requireLocalEmailVerified: true` (zero automatic email-based account linking).
- Issue asymmetric `EdDSA` (`Ed25519`) JWTs with a single stable `issuer` and `audience`, verified by FastAPI via `/api/auth/jwks`.
- Keep all session cookies (`HttpOnly; SameSite=Lax; Secure`), OAuth callbacks, and JWKS same-origin under `$0` / no-card / no-trial limits.

## Free-tier limits (verified Dec 2026)

| Service | Limit | Notes |
|---|---|---|
| Vercel Hobby | $0, non-commercial; 1M function invocations/mo; 4 active CPU-hrs/mo; 360 GB-hrs memory/mo; 2 GB max memory; 300 s max duration; 100 GB Fast Data Transfer/mo | Auth runs only on explicit auth clicks, session restores, and JWKS refreshes (JWKS cached 5 min publicly + FastAPI TTL 5 min). |
| Neon Free | $0, no card; up to 100 projects; 1 GB storage per project (20 GB account cap); 100 CU-hours/mo per project; scale-to-zero after 5 min idle; 5 GB egress/mo per project | Use a dedicated empty Singapore Postgres project/database for preview testing; use the pooled connection string (`-pooler`). |
| Email sender | Brevo Free in the isolated preview as of 26 December 2026 | Opt-in SMTP transport (`nodemailer` `11.3.0`) supports owned-domain senders by default or an explicit opt-in Brevo-verified `@gmail.com` sender (`AUTH_BREVO_VERIFIED_SENDER=true`); disabled by default (`AUTH_EMAIL_TRANSPORT_ENABLED=false`) and fails closed with `503 EMAIL_SENDER_NOT_CONFIGURED` across all email-sending routes. Do not log OTPs, emails, or credentials. |

## Configuration

See [CONTRACTS.md Section 5](../CONTRACTS.md#5-environment-variables) for the complete list of variables.

Frontend (`VITE_*`, public):
- `VITE_AUTH_MODE=self_hosted` (default `managed`)
- `VITE_EMAIL_PASSWORD_SIGN_IN=false` (recommended for $0 Google-only previews without SMTP)
- `VITE_GOOGLE_SIGN_IN=true`
- `VITE_OFFLINE_DEMO_MODE=false`
- `VITE_API_BASE_URL=<isolated preview FastAPI /api URL>`
- `VITE_NEON_AUTH_URL=/api/auth` (optional in `self_hosted` mode; defaults to `<origin>/api/auth`)

Server-only (Vercel Function environment — NEVER prefix with `VITE_`):
- `BETTER_AUTH_SECRET` (random >= 32 chars)
- `BETTER_AUTH_URL` (exact preview origin, e.g. `https://<preview-project>.vercel.app`)
- `AUTH_DATABASE_URL` (pooled Postgres URL for isolated auth DB)
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (separate Web OAuth client with exact redirect URI `<origin>/api/auth/callback/google`)
- `AUTH_TRUSTED_ORIGINS` (optional comma-separated exact origins, no wildcards)
- `AUTH_JWT_ISSUER` / `AUTH_JWT_AUDIENCE` (defaults to `BETTER_AUTH_URL` origin; configure FastAPI `NEON_AUTH_ISSUER` and `NEON_AUTH_AUDIENCE` to match exactly, and `NEON_AUTH_JWKS_URL=<origin>/api/auth/jwks`)
- `AUTH_ENABLE_EMAIL_PASSWORD=false` (default `false`; requires verified owned-domain SMTP setup, or explicit opt-in Brevo-verified Gmail sender setup with transactional activation, before enabling)
- `AUTH_EMAIL_TRANSPORT_ENABLED=false` (explicit opt-in; even if `AUTH_SMTP_*` variables exist, mail stays disabled and fails closed unless exact `true` and no unknown `AUTH_EMAIL_*`/`AUTH_SMTP_*`/`AUTH_BREVO_*` flags are present)
- `AUTH_BREVO_VERIFIED_SENDER=false` (explicit opt-in for a Brevo-verified `@gmail.com` `AUTH_SMTP_FROM` ONLY via exact `smtp-relay.brevo.com` on TLS port `587` STARTTLS or `465` implicit; rejects confusing hosts, fallback/unsafe ports like `25`/`2525`, non-Gmail/subdomain/spoofed/sandbox/rewrite senders, insecure modes, unknown flags, and daily limits > `300`. Ordinary owned-domain SMTP is preserved when `false`/unset.)
- `AUTH_SMTP_HOST` / `AUTH_SMTP_PORT` / `AUTH_SMTP_USER` / `AUTH_SMTP_PASS` / `AUTH_SMTP_FROM` (server-only SMTP settings; port `465` enforces implicit TLS, other remote ports enforce mandatory STARTTLS with TLS >= 1.2 and certificate verification, port `25` is rejected outside loopback; by default `AUTH_SMTP_FROM` must belong to an owned domain and consumer webmail like `gmail.com`/`yahoo.com`/`outlook.com` plus sandbox/rewrite domains like `resend.dev`/`brevosend.com`/`t-sender-sib.com` are rejected. With `AUTH_BREVO_VERIFIED_SENDER=true`, `AUTH_SMTP_HOST` must be exact `smtp-relay.brevo.com`, `AUTH_SMTP_PORT` must be exact `587` or `465`, and `AUTH_SMTP_FROM` must be a valid Brevo-verified `@gmail.com` address.)
- `AUTH_EMAIL_DAILY_LIMIT=80` (default UTC-day global outgoing email cap; valid range `1..1000` for owned-domain SMTP or `1..300` with `AUTH_BREVO_VERIFIED_SENDER=true`, keeping headroom below bounded free daily quotas)
- `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP=false` (test-only flag allowing plaintext SMTP exclusively in ordinary owned-domain mode when `AUTH_SMTP_HOST` is loopback and `BETTER_AUTH_URL` is local HTTP; rejected elsewhere and unconditionally forbidden when `AUTH_BREVO_VERIFIED_SENDER=true`)

Fail-closed behavior: if any required server-only variable is missing, placeholder, or invalid (short secret, wildcard origin, non-HTTPS outside localhost), every `/api/auth/*` route returns `503 AUTH_NOT_CONFIGURED` with `Cache-Control: no-store`.

## Authorized production cutover configuration

Use these values for the canonical production deployment (see [DEPLOYMENT.md](DEPLOYMENT.md) and [AUTH_MIGRATION.md](AUTH_MIGRATION.md) for full runbook, backup, and rollback steps; live verification status is tracked separately):

- **Frontend (`frontend/` root on Vercel Hobby, region `sin1`, canonical origin `https://studywithaura.vercel.app`):**
  - `VITE_OFFLINE_DEMO_MODE=false`
  - `VITE_AUTH_MODE=self_hosted`
  - `VITE_NEON_AUTH_URL=/api/auth`
  - `VITE_GOOGLE_SIGN_IN=true`
  - `VITE_EMAIL_PASSWORD_SIGN_IN=true`
  - `VITE_API_BASE_URL=<aura-api-sg /api base URL>`
- **Vercel server-only env (never prefix with `VITE_`):**
  - `BETTER_AUTH_SECRET` (>= 32 random chars)
  - `BETTER_AUTH_URL=https://studywithaura.vercel.app`
  - `AUTH_DATABASE_URL=<pooled URL for dedicated Singapore Neon Postgres auth DB, separate from app DB>`
  - `AUTH_TRUSTED_ORIGINS=` (empty, or exact approved origins only; no wildcards, exclude redirect-only `aura-coursework.vercel.app`)
  - `AUTH_JWT_ISSUER` / `AUTH_JWT_AUDIENCE` (default to `https://studywithaura.vercel.app`)
  - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (Web OAuth client with exact redirect URI `https://studywithaura.vercel.app/api/auth/callback/google`)
  - `AUTH_ENABLE_EMAIL_PASSWORD=true`, `AUTH_EMAIL_TRANSPORT_ENABLED=true`, `AUTH_BREVO_VERIFIED_SENDER=true`, `AUTH_SMTP_HOST=smtp-relay.brevo.com`, `AUTH_SMTP_PORT=587` (STARTTLS), `AUTH_SMTP_USER`, `AUTH_SMTP_PASS`, `AUTH_SMTP_FROM=<Brevo-verified @gmail.com>`, `AUTH_EMAIL_DAILY_LIMIT=80`, `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP=false`
- **Backend (unchanged separate Singapore app DB and unchanged Azure Southeast Asia `aura-api-sg`):**
  - `NEON_AUTH_URL=https://studywithaura.vercel.app/api/auth`
  - `NEON_AUTH_ISSUER=https://studywithaura.vercel.app`
  - `NEON_AUTH_AUDIENCE=https://studywithaura.vercel.app`
  - `NEON_AUTH_JWKS_URL=https://studywithaura.vercel.app/api/auth/jwks`
- **Account semantics & tool locking:** Existing `user.id` / `owner_id` values are preserved verbatim; old managed sessions are excluded (fresh sign-in required); unverified accounts must verify via email OTP before password sign-in; existing linked Google accounts use Google's account chooser (`prompt=select_account`); other accounts use explicit linking (`Connect Google` after verified password sign-in). The one-time importer was removed.

## Database migration

Run once against the empty isolated Postgres database before testing:

```bash
cd frontend
AUTH_DATABASE_URL="postgresql://..." \
BETTER_AUTH_SECRET="..." \
BETTER_AUTH_URL="https://<preview-origin>" \
GOOGLE_CLIENT_ID="..." \
GOOGLE_CLIENT_SECRET="..." \
npx tsx scripts/migrateAuth.ts
```

The script calls `getMigrations(auth.options)` from `better-auth/db/migration` and prints only table/column names.

## Production migration & owner-ID preservation runbook

See the [migration and rollback guide](AUTH_MIGRATION.md) before changing issuers. The rehearsal CLI remains locked.

1. **Preserve `owner_id` values verbatim.** AURA stores `owner_id` as `text` equal to the JWT `sub` (`user.id`). During a future cutover, copy existing `neon_auth.user.id` values into Better Auth's `user.id` column rather than regenerating IDs, and verify zero rows equal `__demo__`.
2. **Password hash compatibility check (before cutover).** Inspect the hash algorithm prefix stored by Neon Managed Auth (`neon_auth.account.password`) on a synthetic test user only (never dump real hashes). Better Auth defaults to `scrypt` (`salt:hash`). Verify against a synthetic password in a disposable staging DB before assuming hashes transfer; if formats differ, provide either a verified custom `password.verify` adapter (dual-verify + rehash on login) or a password reset flow once SMTP is configured.
3. **Never copy or mutate production data during preview evaluation.** Do not point preview tokens at the production FastAPI API.
4. **One trusted issuer per environment.** FastAPI validates against a single `NEON_AUTH_ISSUER`, `NEON_AUTH_AUDIENCE`, and `NEON_AUTH_JWKS_URL`. Cutover requires coordinated deploy/config update and a rollback window.
5. **Email delivery prerequisite.** Optional SMTP transport for verification OTP and password-reset OTP is implemented in `frontend/api/_authEmail.ts` + `frontend/api/_emailGuard.ts` (see section below). Before enabling `AUTH_ENABLE_EMAIL_PASSWORD=true` and `AUTH_EMAIL_TRANSPORT_ENABLED=true` on live users, either verify an owned sending domain (SPF/DKIM/DMARC) or configure the explicit opt-in Brevo-verified Gmail sender (`AUTH_BREVO_VERIFIED_SENDER=true`) with provider sender verification and transactional SMTP activation, select a bounded no-card sender under current terms, and run a controlled owner-only delivery check.

## Optional Email Verification & Password Recovery Transport (Verified 26 Dec 2026)

Status: implemented behind explicit opt-in (`AUTH_EMAIL_TRANSPORT_ENABLED=false` by default) for Better Auth `1.7.31` using `nodemailer` `11.3.0` (zero runtime dependencies, bundled TypeScript types). Managed Neon Auth (`VITE_AUTH_MODE=managed`) and the Google-only preview (`VITE_EMAIL_PASSWORD_SIGN_IN=false`) are unchanged and emit zero extra startup requests.

### Official $0 / no-card bounded delivery options (subject to change — NOT free forever)

| Provider | Published $0 tier limits | Card required? | Domain / sender requirement | Transport notes |
|---|---|---|---|---|
| [Resend](https://resend.com/pricing) | 3,000/mo, 100/day (midnight UTC), up to 3 verified domains, 30-day logs, no overage billing on Free (`429` at cap) | No | `onboarding@resend.dev` can **only** mail the Resend account owner's address (`403` otherwise); an owned DNS-verified domain (SPF/DKIM/DMARC) is mandatory for users | SMTP `smtp.resend.com` (`465` TLS / `587` STARTTLS, user `resend`, password API key) or HTTPS API `POST https://api.resend.com/emails` (port `443`, requires `User-Agent`) |
| [Brevo](https://www.brevo.com/pricing/) | 300/day (daily reset, no rollover; excess transactional queued up to 1,000); free-tier footer branding | No | Owned domain with SPF/DKIM/DMARC recommended. Free webmail senders (`@gmail.com`) fail DMARC alignment unless Brevo verifies the sender and applies temporary rewrite (e.g. `t-sender-sib.com`); supported ONLY via explicit opt-in `AUTH_BREVO_VERIFIED_SENDER=true` | SMTP `smtp-relay.brevo.com` (`587` STARTTLS / `465` implicit TLS enforced; port `2525` rejected in opt-in mode) |
| [Mailjet](https://www.mailjet.com/pricing/) | 6,000/mo, 200/day, 1,000 contacts; free-tier branding | No | Free webmail senders fail DMARC; custom domain validation (SPF/DKIM/DMARC) required for deliverability | SMTP relay + API |
| [SMTP2GO](https://www.smtp2go.com/pricing/) | 1,000/mo, 200/day, up to 5 senders | No | Rejects `@gmail.com`/`@yahoo.com` sign-up and sender addresses; custom domain required (25/hr cap until domain is verified) | SMTP relay |
| MailerSend | 500/mo, 100/day | **Yes** (card or PayPal for verification) | Domain verification required | **Excluded** under strict no-card rule |
| Gmail SMTP (`smtp.gmail.com`) | ~100 SMTP recipients/day (rolling 24h) | No (personal Google account + 2SV + App Password) | Consumer mailbox; account-lock and reputation risk | Not recommended for multi-user auth mail |

**Vercel Hobby network constraint:** Outbound port `25` is blocked on Vercel serverless; ports `465` (implicit TLS) and `587` (STARTTLS) are allowed on the Node.js runtime, provided the handler `await`s the SMTP send promise before responding (as Better Auth does here with `runInBackgroundOrAwait` and bounded `5s/5s/8s` timeouts). If raw TCP SMTP connections prove flaky on Vercel in live testing, add an HTTPS API adapter (port `443`, e.g. Resend `POST /emails`) as a follow-up without changing the Better Auth OTP contract.

### Opt-in Brevo Free verified Gmail sender (`AUTH_BREVO_VERIFIED_SENDER=true`)

When no owned domain is available for preview/student testing, AURA supports an explicit server-only opt-in for Brevo Free transactional SMTP with a Brevo-verified `@gmail.com` sender (ordinary owned-domain SMTP remains the default when `AUTH_BREVO_VERIFIED_SENDER` is `false` or unset).

- **Required server-only env flags (never `VITE_`):**
  - `AUTH_EMAIL_TRANSPORT_ENABLED=true`
  - `AUTH_BREVO_VERIFIED_SENDER=true`
  - `AUTH_SMTP_HOST=smtp-relay.brevo.com` (exact match; confusing hosts, trailing dots, subdomains, alternate hosts, and loopback are rejected)
  - `AUTH_SMTP_PORT=587` (mandatory STARTTLS) or `AUTH_SMTP_PORT=465` (implicit TLS) — exact match only; ports `25`, `2525`, and all others are rejected
  - `AUTH_SMTP_USER=<Brevo SMTP login>`
  - `AUTH_SMTP_PASS=<Brevo SMTP key>`
  - `AUTH_SMTP_FROM=<Brevo-verified @gmail.com address>` (optional safe display name without `@`; rejects non-`gmail.com`, subdomains, `googlemail.com`, `brevosend.com`, `t-sender-sib.com`, `resend.dev`, reserved local parts such as `noreply`/`admin`/`postmaster`, `+` aliases, and placeholders)
  - `AUTH_EMAIL_DAILY_LIMIT=80` (default; valid range `1..300` with opt-in; values `> 300` fail closed)
  - `AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP=false` (must remain unset or `false`; unconditionally rejected if `true`)
  - Unknown `AUTH_EMAIL_*`, `AUTH_SMTP_*`, or `AUTH_BREVO_*` env flags fail closed with `invalid_config`.
- **Provider prerequisites & transactional-only policy:**
  - The `@gmail.com` sender address must be **verified inside Brevo**, and **transactional SMTP activation** must be enabled on the Brevo account before sending (Brevo rejects/holds unactivated SMTP accounts).
  - Auth OTP emails contain only the 6-digit code, expiry/single-use copy, and `Auto-Submitted: auto-generated` / `X-Auto-Response-Suppress: All` headers — zero marketing content, zero links, zero tracking pixels. Keep verification mail separate from marketing lists. Disable tracking where available and check the relay’s own tracking and preview settings.
- **Temporary sender rewrite caveat (`t-sender-sib.com`):** Per Brevo's Gmail/Yahoo/Microsoft sender-compliance guidance, free webmail `From` addresses (`@gmail.com`) cannot pass DMARC alignment over an external relay, so Brevo may temporarily rewrite the `From` address (for example to a `@t-sender-sib.com` domain) to keep delivery aligned. Expect possible rewritten `From` headers or reduced inbox placement compared to an owned domain with SPF/DKIM/DMARC. Free quotas (currently 300 emails/day, daily reset, no rollover; excess transactional emails queued) can change at any time — never promise free forever.
- **Checked Brevo references:**
  - [Comply with Gmail, Yahoo, and Microsoft's requirements for email senders](https://help.brevo.com/hc/en-us/articles/14925263522578-Comply-with-Gmail-Yahoo-and-Microsoft-s-requirements-for-email-senders)
  - [Troubleshooting issues with Brevo SMTP](https://help.brevo.com/hc/en-us/articles/115000188150-Troubleshooting-Issues-with-Brevo-SMTP)
  - [About Brevo's pricing plans](https://help.brevo.com/hc/en-us/articles/208589409-About-Brevo-s-pricing-plans)

### Security, anti-enumeration, and abuse controls

- **Fail closed by default:** When `AUTH_EMAIL_TRANSPORT_ENABLED` is not `'true'` or SMTP/sender validation fails, `frontend/api/auth.ts` returns `503 EMAIL_SENDER_NOT_CONFIGURED` (`Cache-Control: no-store`) on **all** mail-sending endpoints (`/email-otp/send-verification-otp`, `/email-otp/request-password-reset`, `/forget-password/email-otp`, `/request-password-reset`, `/send-verification-email`, `/email-otp/request-email-change`) before touching Better Auth or looking up users.
- **No swallowed delivery failures:** Better Auth `1.7.31`'s `runInBackgroundOrAwait` catches and logs thrown errors from `sendVerificationOTP` while still returning HTTP `200`. `_auth.ts` suppresses raw throws inside that callback, deletes the un-emailed OTP row, records a sanitized failure per `Request` (`WeakMap`), and converts it inside `hooks.after` to a real `503 EMAIL_SEND_FAILED` or `429 EMAIL_DAILY_LIMIT_REACHED` (`Retry-After`) response without logging raw errors, OTPs, emails, or credentials.
- **Note on timing & live SMTP outages:** When mail is enabled and healthy, existing and nonexistent emails return the same `200` body, though awaiting SMTP adds latency on existing accounts. During a live SMTP outage (`503 EMAIL_SEND_FAILED`), nonexistent users skipped by Better Auth can still return `200`, which is an accepted trade-off against returning fake `200` delivery responses for real users.
- **OTP & password hardening:** OTPs are 6 digits, expire in `300s` (5 minutes), allow `5` attempts before atomic lockout, are single-use, and are stored as **HMAC-SHA256** keyed by `BETTER_AUTH_SECRET` (stronger than Better Auth's unkeyed SHA-256). Unsupported OTP types (`sign-in`, `change-email`) are rejected with `400 INVALID_OTP_TYPE` before user lookup. `revokeSessionsOnPasswordReset: true` atomically revokes existing sessions in the same transaction as consuming the reset OTP and updating the credential hash while preserving `user.id` (`owner_id`).
- **Database-backed abuse guards:** `rateLimit.storage` is set to `'database'` (Better Auth's built-in `rateLimit` table; note that `scripts/migrateAuth.ts` / `getMigrations` creates this table automatically when `storage: 'database'` is set) with per-IP caps (`3/min` send, `5/min` verify/reset) and `X-Retry-After` mirrored to standard `Retry-After` + `code: 'AUTH_RATE_LIMITED'`. `_emailGuard.ts` adds per-recipient cooldown (`60s`, max `1`) and hourly cap (`5/hr`) keyed only by HMAC-SHA256 email digests (no raw email stored) **before** user lookup, plus a UTC-day global send cap (`AUTH_EMAIL_DAILY_LIMIT`, default `80`) checked read-only before user lookup and consumed only on actual send attempts.
- **Minimal self-hosted password recovery UI:** `AuthModal.tsx` shows **Forgot password?** only when `authMode === 'self_hosted'`, `emailPasswordEnabled === true`, `!isOfflineDemo`, and `emailVerificationEnabled === true` (using `/email-otp/request-password-reset` and `/email-otp/reset-password`). Managed mode, Google-only preview, and offline demo are unchanged.

### Historical live Brevo check on 26 December 2026 (isolated preview)

The isolated [auth preview](https://aura-auth-picker-preview.vercel.app/) runs both auth and preview API functions in Singapore. Brevo Free accepted the verified Gmail sender over STARTTLS on port 587. The preview has an 80-message daily application cap. Brevo was set to never store new transactional message previews and to anonymize tracking. Anonymous tracking still permits aggregate analytics.

An Ardia test using a temporary address delivered both verification and password-reset codes to the Gmail inbox. Verification and sign-in succeeded. The reset invalidated the old password. The new password opened the same private space, with the same account and space IDs. The first create-space and reset-request attempts timed out in the browser and succeeded on retry. The test account and space were removed. This test covers one mailbox. Delivery to other providers remains unverified.

### Setup for another environment

- Choosing and registering a $0 no-card provider account (e.g., Resend or Brevo) and acknowledging current provider terms (quotas can change; never promise free forever).
- Either owning a custom sending domain and publishing SPF, DKIM, and DMARC DNS records (recommended for reliable inbox placement and branded `From` headers) **or** opting in explicitly with `AUTH_BREVO_VERIFIED_SENDER=true` using a Brevo-verified `@gmail.com` sender with transactional SMTP activation (noting Brevo may temporarily rewrite `From` to `t-sender-sib.com`, and disabling marketing/tracking).
- Provisioning `AUTH_EMAIL_TRANSPORT_ENABLED=true`, `AUTH_SMTP_*` (plus `AUTH_BREVO_VERIFIED_SENDER=true` if using the Brevo-verified Gmail option), and `AUTH_ENABLE_EMAIL_PASSWORD=true` exclusively in Vercel server-side environment settings (never `VITE_`), running `getMigrations` so the `rateLimit` table exists on the target Postgres database, and performing a controlled owner-mailbox verification/reset check before migrating real users.
- Deciding whether to rely on SMTP (`465`/`587`) from Vercel Node functions or add a port-`443` HTTPS email API adapter if live serverless SMTP handshakes are slow or dropped.

### Rehearsed isolated tests (26 Dec 2026)

`frontend/src/utils/selfHostedEmail.test.ts` exercises the real Better Auth `1.7.31` handler against `@better-auth/memory-adapter` and an in-process loopback SMTP server sink (`AUTH PLAIN`, synthetic `@aura-rehearsal.org` addresses, zero external network/mail/production data): config fail-closed and sender-domain/TLS validation, HMAC-keyed cooldown/hourly/daily guards, `503 EMAIL_SENDER_NOT_CONFIGURED` across all 6 mail endpoints, unsupported `type: 'sign-in'` rejection, unverified sign-in rejection, HMAC OTP storage check, bad/expired/replayed/5-attempt-locked OTPs, password reset revoking prior sessions, original `owner_id` (`sub`) preserved across verification and password reset, `503 EMAIL_SEND_FAILED` with un-emailed OTP cleanup on closed SMTP port, zero logged OTPs/emails/credentials, client/coordinator error mapping, and `AuthModal` SSR visibility gating.

Opt-in disposable PostgreSQL `18.7` verification (`AURA_RUN_LOCAL_PG_EMAIL_TEST=1 npx tsx --test src/utils/selfHostedEmail.pg.test.ts`, isolated loopback `initdb` cluster on an ephemeral port with temp-dir cleanup and zero writes to any provided URL) passed against real `getMigrations(auth.options)` and the same loopback SMTP sink: idempotent table creation (`rateLimit` has `key text UNIQUE`, `count integer`, `lastRequest bigint`, zero unsafe changes/schema problems), verification OTP + HMAC storage + case/whitespace cooldown normalization + expiry + 5-attempt lockout + replay rejection, password reset revoking 2 prior sessions in Postgres while preserving `owner_id` (`sub`) in `EdDSA` JWTs, `503 EMAIL_SEND_FAILED` with OTP cleanup, Vercel `api/auth.ts` `Retry-After` + `429 AUTH_RATE_LIMITED` envelope mirroring, concurrent cooldown (`1/12` allowed), concurrent end-to-end daily cap (`2/10` distinct users), direct `emailGuard` cold-start daily races (`3/15` and `15/20`) + expired-cooldown reset race (`1/10`), and zero logged OTPs/emails/credentials or raw emails in `rateLimit.key`. Rehearsal caught and fixed a Better Auth `rateLimit` pruning issue: `deleteExpiredRows` previously used a `60s` horizon and deleted active `mail:hr:*` and `mail:day:*` rows when expired IP rows reset; adding a non-routed `customRules` retention entry (`EMAIL_RATE_LIMIT_RETENTION_SECONDS = 90_000` in `_emailGuard.ts` / `_auth.ts`) keeps active hourly/daily buckets intact while still pruning `>25h` stale rows. `pool.on('error', () => {})` was also added in `_auth.ts` so idle Postgres disconnects (e.g. scale-to-zero) do not emit uncaught errors. The live relay check is recorded above. Production remains on managed auth.

## Rollback

- For an isolated preview or a cutover with no subsequent writes, restore the matching managed frontend and API configuration together. Set `VITE_AUTH_MODE=managed`, restore `VITE_NEON_AUTH_URL` and FastAPI `NEON_AUTH_*`, redeploy, and check access with the managed issuer.
- After any production writes, pause writes and follow the [rollback procedure](AUTH_MIGRATION.md). Reconcile new IDs, password resets, linked providers, and verification changes before switching issuers. Preserve all new space data. Reverting configuration alone could lock users out or reactivate an old password.

## Profile names

Email registration requires a name of up to 100 characters. Google supplies profile information during sign-in. On a successful Google sign-in, AURA can replace a legacy email prefix or placeholder with the Google name. Users can also add or edit their name in the account menu.

The client reads the name from the existing Better Auth session and checks that the user ID matches the verified API owner. The header shows the full name on desktop and the first name on phones. Missing names fall back to **Account**. The home page and empty private chat use the first name when available. Names do not affect ownership, and the public demo chat has no greeting tied to an account.

## Account deletion

Open the account menu and choose **Delete account**. A warning explains which data will be removed. Opening the dialog does not send email or change any data. Requesting a code sends a separate six-digit code to the verified email on the current session. Confirm within ten minutes using that code and the word `DELETE`. The account and its spaces cannot be restored through the app.

The auth function uses `VITE_API_BASE_URL` as the configured application API destination. Never take a cleanup URL, owner ID or recipient address from a deletion request. The signed-in owner is the only target. The normal workspace deletion path handles dependent records and reference-counted PDF storage. Remaining owners keep access to their own copies of shared content. Deleting the AURA identity removes linked sign-ins and sessions. It has no effect on the Google account.

The application database, auth database and object storage do not share a transaction. Cleanup may be partial if a service becomes unavailable or the request limit is reached. Check the account and remaining spaces before requesting a fresh code to retry. Already-issued FastAPI bearer tokens can remain valid until their ordinary expiry (15 minutes). An active client that creates a space after the final empty-list check could leave an orphaned row. Backups and provider retention policies are outside the live deletion path.

Test destructive cases only with disposable fixtures. For a non-destructive live check, open the warning and cancel before requesting a code. Verify the same session and spaces are still present.

## Returning sessions and cold starts

The live build preloads the public demo session so the API can wake during the initial download. Only fingerprinted files under `/assets/` use immutable caching. The HTML and private session responses stay outside that rule. The offline build has no demo preload.

After a fresh cookie check, the header can show **Signed in · Loading spaces…** while FastAPI verifies the bearer and loads spaces in parallel. That status contains no identity or workspace data. The account menu and personal spaces require the verified API response. A successful sign-in sends a same-origin tab notification with no identity or token. An idle guest tab then checks its own cookie.

Transient restore failures get bounded retries. Rate limits, login submissions and OAuth code exchanges are excluded. After four seconds of inactivity, hovering or focusing a sign-in control can warm the same-origin connection with a static `HEAD /` request. The visible guest page schedules up to three checks over 16 seconds. Opening the dialog replaces that schedule with up to 12 checks over one minute. These static checks skip data-saver mode.

On desktop, a signed-out user pointing at or keyboard-focusing the Google button can prepare a one-use redirect using Better Auth’s same-origin `POST /sign-in/social` with `disableRedirect: true`. This creates the usual signed state cookie and verification record and counts toward the auth rate limit. The URL stays in memory for up to 20 seconds. A shared local-storage timestamp limits unused preparation to once per minute and discourages competing tabs from replacing the state. Closing the dialog discards the URL. Mobile, data-saver mode and restricted storage skip preparation. The popup wait accounts for time already spent preparing the URL.

Only a button click opens Google. A desktop click uses the ready URL immediately, joins an in-flight request or starts the ordinary flow. Google still redirects to Better Auth at `/api/auth/callback/google`. Better Auth then returns the popup to `/google-auth-callback.html`. Serve this file and `/google-auth-callback.js` from the same origin with `Cache-Control: no-store`. The popup reports a result for a random attempt ID through BroadcastChannel and tries to close itself. The original tab verifies the cookie and API session independently. No token or user profile crosses the channel. As with full-page cookie returns, users must confirm any pending space draft again.

During the wait (starting once Google's authorization URL is ready and navigation begins), the original tab requests only the headers of the static home page every 4 seconds to keep the connection available. These same-origin requests reject redirects, never overlap and stop on completion, cancellation or timeout after six minutes. A slow connection check shows a warning without cancelling the login. After three seconds waiting for the URL, the user can restart sign-in without waiting for a timeout. Retry cancels the previous attempt and requires a click. Browsers may throttle background timers. The user can cancel or retry even if the browser breaks the reference to the popup. Mobile and unsupported browsers, including those that block the popup, use the full-page flow. See the [sign-in checks](GOOGLE_SIGN_IN.md#self-hosted-sign-in-checks).

The signed OAuth state cookie lasts six minutes, matching the maximum popup wait. Better Auth checks the signed cookie against the single-use database record, which has a ten-minute expiry. Changing the state cookie lifetime does not change session duration. If the browser leaves Google's window open after cancellation, close it before starting a new sign-in.

To diagnose a slow visit, compare browser navigation and resource timings with `aura:auth:cookie_confirmed`, `aura:auth:verified_shown` and `aura:auth:spaces_usable` in User Timing. The `Server-Timing` metrics `auth_cb` and `auth_session` cover server work only. Record durations and statuses without OAuth URLs, cookies, authorization headers or response bodies.

Measure from account selection through the first usable space. In a production Ardia test on 27 December 2026, selecting an account promptly took about 2.5 seconds to reach the spaces. After 46 seconds on the chooser, the return took 12.6 seconds. The browser spent 10.1 seconds before sending the callback request, and the callback handler took 129 ms. The same delay occurred on a static HEAD request after inactivity. AURA cannot warm its connection from the Google page during a full-page redirect. Avoid replaying OAuth callbacks when diagnosing this delay.

### Popup checks in production (28 December 2026)

In Ardia, the original AURA tab displayed both existing spaces without a reload after choosing a linked account. The observed selection-to-spaces times were 3.9 seconds after 30 seconds on the chooser, 3.8 seconds after 46 seconds, and 3.4 seconds after 60 seconds. The 46-second run included a 10.2-second background request that finished before the return.

The first five-minute attempt expired. After aligning the signed state cookie with the six-minute popup limit, selecting the account after 301 seconds succeeded in 15.4 seconds. A concurrent static request spent 8.8 seconds waiting to send. Connection warming can overlap a stall with account selection but cannot guarantee low latency. One sign-out and one initiation with a simulated popup blocker timed out and required manual retry. The fallback completed in the same tab on retry.

## Historical verification checklist & measurements (isolated preview, 24 December 2026)

Measured live on 24 December 2026 against the isolated preview (`https://aura-auth-picker-preview.vercel.app`) backed by the empty free Neon Singapore project (`aura-auth-picker-test`, `ap-southeast-1`, pooled Postgres):

- **Fail-closed unconfigured check:** `GET /api/auth/get-session` returned `503 AUTH_NOT_CONFIGURED` with `Cache-Control: no-store` before env secrets were set.
- **JWKS & caching:** `GET /api/auth/jwks` returned `200 OK`, `keys: 1`, `alg: EdDSA`, `crv: Ed25519`, `kty: OKP`, `hasPrivate: false`, `Cache-Control: public, max-age=300` (`4254 ms` cold MISS, `306 ms` warm HIT on Vercel edge).
- **Session & unauthenticated state:** `GET /api/auth/get-session` returned `200 null`, `Cache-Control: no-store` (`283–559 ms`).
- **Fail-closed email OTP without SMTP:** `POST /api/auth/email-otp/send-verification-otp` returned `503 EMAIL_SENDER_NOT_CONFIGURED` unconditionally (no fake `200` delivery response).
- **Origin CSRF guard:** `POST /api/auth/sign-in/social` with untrusted `Origin` returned `403 INVALID_ORIGIN`; path traversal (`/api/auth/..%2F..%2Fetc`) returned `400`.
- **Google OAuth initiation:** `POST /api/auth/sign-in/social` returned `200 OK` (`536 ms`) with `Set-Cookie`, `https://accounts.google.com/o/oauth2/v2/auth`, `prompt=select_account`, `redirect_uri=https://aura-auth-picker-preview.vercel.app/api/auth/callback/google`, `scope=email profile openid`, `response_type=code`, PKCE `code_challenge`, and `state`.
- **Bundle secret hygiene:** Live HTML/JS chunk scan confirmed zero server secrets, DB URLs, or client secrets in client bundles.
- **Live Google account chooser UI (Ardia):** Clicked **Sign in → Continue with Google** on `https://aura-auth-picker-preview.vercel.app`; confirmed Google-only modal (no password field) navigated to `https://accounts.google.com/v3/signin/accountchooser` with `prompt=select_account`, exact `redirect_uri`, `Choose an account`, `Use another account`, and `AURA` visible. Stopped strictly before account selection/consent; tab left open for owner review.
- **Session → JWT → FastAPI integration (disposable synthetic users on isolated Singapore DB, deleted in `finally`):**
  - Unverified email sign-in rejected (`requireEmailVerification=true`).
  - Better Auth `/get-session` minted real `EdDSA` `set-auth-jwt` header in `221 ms`.
  - FastAPI `NeonAuthVerifier` verified real JWTs against live `https://aura-auth-picker-preview.vercel.app/api/auth/jwks` (`421 ms` cold JWKS fetch, `1 ms` cached).
  - Two distinct synthetic owners verified distinct `owner_id` values; wrong issuer and wrong audience tokens both rejected with `401`.
- **Follow-up on 26 December 2026.** In the [live Google rehearsal](AUTH_MIGRATION.md#live-google-rehearsal-on-26-december-2026), the existing preview user signed out, selected the original Google account, and regained access to the same private space. Linking a password account still needs a live email verification check.

## Historical isolated `/preview-api` FastAPI backend (24 December 2026)

To eliminate the prior `VITE_API_BASE_URL=http://127.0.0.1:8000/api` preview issue without leaking bearer tokens to localhost or pointing preview at production, the isolated `aura-auth-picker-preview` Vercel Hobby project now also hosts a lightweight Python 3.12 FastAPI function (`backend/preview_api/app.py`) under `/preview-api/*` (separate from Better Auth's `/api/auth/*`).

- **Isolation:** Deployed from an ephemeral staging directory bound strictly to `aura-auth-picker-preview` (`prj_7tAYL0ypI8cPxZXrLtE9b0MERpWH`) and backed exclusively by the isolated Singapore Postgres test database (`aura-auth-picker-test`, `sweet-heart-83096204`, migrated to Alembic head `20261221_0009` with only the read-only demo workspace row seeded). Normal `aura-coursework` deployments and `frontend/vercel.json` are untouched.
- **Reused core code:** Uses AURA's `NeonAuthVerifier`, `HttpJWKSKeyProvider`, `PostgresPhase1Store`, `normalize_asyncpg_url`, error envelope, `RequestIDMiddleware`, and `InMemorySlidingWindowRateLimiter` (with `NullPool` and `statement_cache_size=0` for serverless + PgBouncer compatibility).
- **Bundle & URL verification:** `VITE_API_BASE_URL` on `aura-auth-picker-preview` is now `https://aura-auth-picker-preview.vercel.app/preview-api`. Live JS bundle scan confirmed zero `127.0.0.1`/`localhost` URLs and zero server secrets. Adding `"typeRoots": ["../node_modules/@types"]` in `frontend/api/tsconfig.json` eliminated the Vercel TypeScript 7.0.2 `TS2688` error.
- **Verified live responses:** `/preview-api/health` (`200`, `mode: auth_preview`), `/preview-api/demo/session` (`200`), `/preview-api/workspaces/{demo}` (`200` from Neon Singapore DB), `/preview-api/workspaces/{demo}/sources` & `/curriculum-audits` (`200 {"items":[]}`), `/preview-api/workspaces/{demo}/questions` (`501 PREVIEW_FEATURE_UNAVAILABLE`), `/preview-api/auth/session` (`401` on missing/malformed/wrong-signature tokens; `alg=none` blocked at Vercel edge with `403`), `/api/preview_api?__aura_preview_path=../secrets` (`400 INVALID_REQUEST`), and `/api/auth/session` (`404`, confirming zero route conflict with Better Auth).
- **2-owner isolation (isolated Singapore DB):** Verified via `create_preview_app` + `PostgresPhase1Store` against `sweet-heart-83096204` using two disposable synthetic owners (wrong `iss`/`aud`/`__demo__` rejected with `401`, cross-owner GET/PATCH/DELETE/POST returned `404`, demo PATCH/DELETE returned `403`, owner CRUD succeeded, and synthetic rows were deleted in `finally` leaving `non_demo_workspaces=0`, `demo_workspaces=1`). Live Vercel-minted `EdDSA` JWT replay through `/preview-api` was not run because Vercel's `BETTER_AUTH_SECRET` is `sensitive` and intentionally not extracted.
- **Disabled in this $0 preview (`501 PREVIEW_FEATURE_UNAVAILABLE`):** PDF upload/OCR/object storage, source-grounded Q&A/LLM generation, persistent conversations, curriculum audit creation, and deleting workspaces with stored objects.
- **Cookie-only return draft safety:** Because self-hosted Better Auth redirects cleanly with only a same-origin HttpOnly session cookie (no `neon_auth_session_verifier`), `AuthCoordinator` never auto-creates a pending space draft on a `cookie_return`. If a pending draft existed before returning (e.g., an abandoned Google attempt followed by Back/reload after another tab set a valid cookie), the draft is discarded with `0` write requests and a `draft_not_created` status notice guides the user to confirm their account and create the space from My Spaces. If `/get-session` returns `guest`, the pending draft is cleared with cookie guidance instead of auto-opening the signup modal.
- **Live Ardia check:** Loaded `https://aura-auth-picker-preview.vercel.app/` with zero localhost or production requests (`200` on `/api/auth/get-session`, `/preview-api/demo/session`, and `/preview-api/workspaces/{demo}`), confirmed the visible **Isolated auth preview** limits notice, opened **Sign in → Continue with Google** (Google-only modal, 0 password/email inputs), and left a fresh `accounts.google.com/v3/signin/accountchooser` tab (`prompt=select_account`, exact callback URI) open for owner review.

## Updating the isolated auth preview

Use [the auth preview](https://aura-auth-picker-preview.vercel.app/) for Google sign-in, session recovery and workspace ownership. The normal Git preview can still run the offline demo. The two deployments update independently. The isolated site has no production data or PDF processing. Account deletion requires a full API ending in `/api` and is unavailable on this test site.

1. Review the target commit, including its dependency scripts and auth handlers. Use a trusted copy of [the staging script](../scripts/stage_auth_preview.py). Keep this project disconnected from automatic PR deployments so unreviewed code cannot access test credentials.
2. From the repository root, set `REVIEWED_SHA` to the full commit ID and run

   ```sh
   python3 scripts/stage_auth_preview.py --ref "$REVIEWED_SHA" --expect-sha "$REVIEWED_SHA"
   ```

3. In the printed temporary directory, run `vercel project inspect --non-interactive`. Verify the project is `aura-auth-picker-preview` (`prj_7tAYL0ypI8cPxZXrLtE9b0MERpWH`). Use the printed deploy command only for this project. Its `--prod` target owns the stable **test** URL registered with Google. The deployment metadata records `auraSourceSha`.
4. Check that `/preview-api/health` returns `auth_preview`, then test the Google chooser, return to the same origin and session recovery in a new tab. Use the preview account only. Delete the temporary directory after verification.

The script packages tracked files from the selected commit, including the OAuth callback and only the Python modules used by the preview. It combines the Singapore region and frontend headers with the isolated API rewrites. The remote build checks that Google and self-hosted auth are enabled, offline mode is off, and both services point at the test origin. It serves Vite's `dist` directory. Keep the database, OAuth credentials and SMTP configuration in the isolated project. Never copy production secrets into this deployment.
