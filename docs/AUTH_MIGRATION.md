# Auth Migration & Cutover Runbook (`neon_auth` → Self-Hosted Better Auth)

## Production verification on 27 December 2026

[AURA](https://studywithaura.vercel.app) now uses same-origin Better Auth. The identity database is separate from the application database in Singapore. Azure FastAPI trusts the canonical origin for both issuer and audience and reads public keys from `/api/auth/jwks`.

- Before the switch, encrypted logical backups of Ohio identities and Singapore application records were restored offline. The ownership audit found no orphan owners, invalid demo records, unsupported user roles, bans, or file reference mismatches.
- The importer held a short write lock on the source identity tables and copied six users, six password credentials and one linked Google identity. Two checks confirmed exact IDs, password hashes, provider mappings and scopes. No sessions, OTPs, OAuth tokens or signing keys were copied. The one-time importer was disabled, tested for refusal, and removed. The [rehearsal CLI](../frontend/scripts/migrateUsersFromNeonAuth.ts) still blocks production imports.
- After sign-in, all five owners and the IDs and ownership references of 20 private spaces, 15 documents, 314 chunks, nine conversations, 64 messages and four audits matched the pre-switch snapshot. No workspace records or PDF objects were moved.
- In Ardia, Google displayed an account chooser. Selecting the existing linked account returned both original spaces. Both PDFs rendered and both message requests succeeded. Anonymous requests received HTTP 401 for private endpoints and HTTP 206 for ranges from both demo PDFs.
- Brevo delivered a test email using the production SMTP configuration. Five accounts still need email verification. Existing passwords and OTP flows were tested using synthetic accounts or the isolated preview. No other user's credentials were used in production.

New sessions now exist. Follow the post-write rollback procedure below before changing issuers again. The deployment requires both `frontend/api/` and the auth rewrite in `frontend/vercel.json`. A build from an older branch without them will break sign-in.

See [SELF_HOSTED_AUTH.md](SELF_HOSTED_AUTH.md), [DEPLOYMENT.md](DEPLOYMENT.md), [CONTRACTS.md](../CONTRACTS.md), and [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md) for architecture, operating configuration, and contract rules.

## Owned Artifacts

- Rehearsal library: [authMigrationCore.ts](../frontend/scripts/authMigrationCore.ts)
- Locked rehearsal CLI (defaults to read-only `--mode audit`): [migrateUsersFromNeonAuth.ts](../frontend/scripts/migrateUsersFromNeonAuth.ts)
- TS unit + non-destructive fresh-DB PG18 + Better Auth `1.7.31` integration tests: [authMigration.test.ts](../frontend/scripts/authMigration.test.ts)
- Reproducible PG18 + `pgvector` + Better Auth `1.7.31` + FastAPI + `PostgresPhase1Store` + Alembic `20261221_0009` isolation test: [test_auth_migration_isolation.py](../backend/tests/test_auth_migration_isolation.py)

No external scratch scripts (`export_rehearsal_bundle.ts`) or `AURA_MIGRATION_TEST_BUNDLE` env handoffs are required. Previous temporary PostgreSQL clusters and scratch artifacts were stopped and removed.

## Live Schema Audit Assumptions & Parity Findings

Previously reported read-only observations (no live DB was read or modified during this rehearsal task):

- **Live Ohio Neon Auth source (`neon_auth`):** quoted camelCase columns with UUID primary/foreign keys — `"user"."id"` (`uuid`), `"account"."id"` (`uuid`), `"account"."userId"` (`uuid`), `"account"."accountId"` (`text`), `"role"`, `"banned"`, `"banReason"`, `"banExpires"`, and `timestamptz` timestamps.
- **Live Ohio population:** 6 users (**5 unverified**), 6 `credential` accounts, 1 `google` account, no banned/admin users.
- **Ownership check on 26 December 2026.** All five owners of the 20 private spaces in Singapore matched Ohio user IDs. Four owners had unverified email addresses. Repeat the read-only check before cutover because users and spaces can change.
- **Operational Singapore app DB (`public`):** `owner_id` is `text` on every owned application table (`workspaces`, `source_documents`, `chunks`, `conversations`, `messages`, `curriculum_audits`), matching canonical lowercase Postgres `uuid::text` and verified JWT `sub`.

How the migration code reflects these facts:

- Synthetic source fixtures in both [migrateUsersFromNeonAuth.ts](../frontend/scripts/migrateUsersFromNeonAuth.ts) and [authMigration.test.ts](../frontend/scripts/authMigration.test.ts) use live-Ohio-shaped quoted camelCase UUID tables (`id uuid`, `userId uuid`, `accountId text`, `role text`, `banned boolean`, `banReason text`, `banExpires timestamptz`, `timestamptz` timestamps).
- `introspectSourceSchema` records exact column types (`userColumnTypes`, `accountColumnTypes`) and flags naive `timestamp without time zone` columns (`SOURCE_TIMESTAMP_WITHOUT_TZ`).
- `buildMigrationPlan` preserves `emailVerified` verbatim (never promoting `false → true`), tracks `roleCounts`, warns when default `role='user'` is omitted on a target without Better Auth's `admin()` plugin (`USER_DEFAULT_ROLE_OMITTED`), and **fails closed** on any non-default role such as `admin` (`USER_ROLE_UNSUPPORTED_TARGET`) or any `banned=true` row (`USER_BANNED_UNSUPPORTED_TARGET`).
- `auditAppOwners` records `ownerIdColumnTypes` and emits `APP_OWNER_ID_TYPE_MISMATCH` if any app table's `owner_id` is not `text` (casting `owner_id::text` during inspection so a mismatched UUID column produces a structured error rather than crashing with PostgreSQL `22P02`).

## Schema Mapping (`neon_auth` → Better Auth `1.7.31`)

Read-only source extraction reads only `neon_auth."user"` and `neon_auth."account"` inside `BEGIN READ ONLY ... ROLLBACK`. Tables `session`, `verification`, `jwks`, and raw OAuth token columns (`accessToken`, `refreshToken`, `idToken`, `accessTokenExpiresAt`, `refreshTokenExpiresAt`) are never selected or copied.

| Source (`neon_auth`) | Target (Better Auth `public`) | Rule |
|---|---|---|
| `user.id` (`uuid`) | `user.id` (`text`) | Cast via `::text` verbatim (canonical lowercase UUID). Never regenerated, trimmed, or merged. Rejects empty, whitespace-padded, duplicate, and `__demo__`. |
| `user.email` | `user.email` | Lowercased (`toLowerCase()`) to match Better Auth `1.7.31` lookup. Case-insensitive collisions across distinct `user.id` values fail closed (`DUPLICATE_EMAIL_NO_MERGE`). |
| `user.emailVerified` | `user.emailVerified` | Preserved verbatim. `NULL`/non-boolean rejected (`AMBIGUOUS_EMAIL_VERIFIED`). Never promoted `false → true`. |
| `user.name`, `image`, `createdAt`, `updatedAt` | Same | Preserved verbatim (`timestamptz`). |
| `user.banned`, `banReason`, `banExpires` | Same *(only if target has all 3)* | **Fail-closed gap:** `frontend/api/_auth.ts` omits Better Auth's `admin()` plugin, so target `user` lacks these columns. Any banned user fails closed (`USER_BANNED_UNSUPPORTED_TARGET`). |
| `user.role` | Same *(only if target has `role`)* | Default `'user'` emits warning (`USER_DEFAULT_ROLE_OMITTED`) when target lacks `role`; any non-default role (e.g. `'admin'`) fails closed (`USER_ROLE_UNSUPPORTED_TARGET`). |
| `user.disabled`, `deletedAt`, `isDeleted` | None | Quarantined and rejected (`USER_DISABLED_OR_DELETED`). |
| `user.twoFactorEnabled` | None | Rejected (`USER_TWO_FACTOR_ENABLED`) so MFA is never silently stripped. |
| `account.id`, `userId` (`uuid`), `providerId`, `accountId` (`text`) | Same (`text`) | Cast via `::text` verbatim. Only `providerId IN ('credential','google')` allowed. Rejects orphans, duplicates on `(providerId, accountId)` or `(userId, providerId)`, and whitespace-padded IDs. |
| `account.password` | `account.password` | Copied **only** for `providerId='credential'` matching Better Auth `scrypt` (`32-hex:128-hex`). Rejected for `google` rows (`GOOGLE_ACCOUNT_WITH_PASSWORD`), missing hashes, or non-matching formats. |
| `account.accessToken`, `refreshToken`, `idToken`, expiry columns | `NULL` | Never selected (only boolean `IS NOT NULL` count is read) and inserted as `NULL`. |
| `session`, `verification`, `jwks` | Excluded | Users re-authenticate after any future cutover; target generates fresh `EdDSA` JWKS keys. |
| `twoFactor`, `passkey`, `ssoProvider`, `apikey` | Blocked | Non-empty tables abort planning (`BLOCKING_FEATURE_TABLE_NONEMPTY`). |
| `organization`, `member`, `invitation` | Blocked | Non-empty tables abort planning (`UNSUPPORTED_ORG_DATA_PRESENT`). |
| `users_sync` (legacy Stack Auth) | Warning only | Reported (`LEGACY_USERS_SYNC_PRESENT`); never used as migration source. |

## Hardened Safety Guards & Fail-Closed Controls

- **All CLI modes fail closed before connecting:**
  - `--mode import` unconditionally fails with `PRODUCTION_IMPORT_DISABLED`.
  - `--mode rehearse` without `--synthetic` unconditionally fails with `NON_SYNTHETIC_REHEARSE_FORBIDDEN` (non-synthetic local copy path removed entirely).
  - `--mode rehearse --synthetic` requires `--confirm-disposable-local`, rejects `--source-url-env` / `--app-url-env`, requires `targetSchema === 'public'`, and restricts `sourceSchema` to `^synthetic_neon_auth(?:_[a-z0-9]{1,24})?$` (default `synthetic_neon_auth`).
  - `--synthetic` and `--confirm-disposable-local` are rejected outside `--mode rehearse`; `--emit-private-e2e-bundle` is restricted to `--mode rehearse --synthetic`.
  - Duplicate flags, missing/empty values, invalid env var names, and unknown flags fail immediately.
- **Write-target URL & driver hardening:**
  - Rejects any `PG*` driver override env var (`PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGPASSFILE`, `PGSERVICE`, `PGSERVICEFILE`, `PGOPTIONS`, `PGSSLMODE`, `PGSSLCERT`, `PGSSLKEY`, `PGSSLROOTCERT`, `PGSSLCRL`, `PGSSLNEGOTIATION`, `PGREPLICATION`, `PGCLIENTENCODING`, `PGTARGETSESSIONATTRS`, `PGSYSCONFDIR`, `PGREALM`, `PGLOCALEDIR`, `PGLOADBALANCEHOSTS`).
  - Rejects query-string overrides on disposable local write targets (allows at most `sslmode=disable`; blocks `host`, `hostaddr`, `port`, `dbname`, `database`, `db`, `options`, `service`, `sslrootcert`, `user`, `password`, duplicate keys, etc.). Read-only URLs allow only `sslmode`, `channel_binding`, and `connect_timeout`.
  - Rejects Unix sockets, URL fragments, percent-encoded slashes, multi-host authorities, whitespace/control chars/backslashes, and non-canonical loopback aliases (`0x7f000001`, `2130706433`, `127.1`, `0.0.0.0`).
  - Strict disposable DB naming regex (rejects ambiguous/substring names such as `test_prod`, `prod_test`, `neondb_test`, `production_rehearsal`, `contest_db`, `latest_db`, `aura_auth_rehearsal_prod`, uppercase suffixes): `^aura_(?:auth|app)(?:_cli)?_(?:rehearsal|disposable)(?:_[0-9a-f]{6,32})?$`.
  - Unsafe schemas blocked: `neon_auth`, `neon_*`, `pg_*`, `information_schema`, `aura_embedding`.
  - Local `pg.Pool` is constructed with explicit `{ host, port, database, user, password, ssl: false }` (no `connectionString`) so `node-pg` cannot re-parse query overrides or fall back to `PG*` host/port/db/ssl env vars.
- **Post-connection verification & zero destructive DDL:**
  - `verifyConnectedDisposableLocalTarget` checks `current_database()`, `inet_server_addr()` (`127.0.0.1` or `::1` only, rejecting `NULL`/remote), `inet_server_port()`, and `pg_is_in_recovery() = false` before any write.
  - Synthetic rehearsal requires a **fresh** disposable DB (`TARGET_DB_NOT_FRESH` if `public` has any tables, any `neon_*` schema exists, or the synthetic source schema already exists) and uses plain `CREATE SCHEMA` with zero `DROP SCHEMA ... CASCADE` or `DROP TABLE ... CASCADE`.
  - `applyMigrationPlanToLocalTarget` requires `syntheticRehearsalOnly: true` (`NON_SYNTHETIC_WRITE_FORBIDDEN`), requires RFC 2606 `.invalid` synthetic emails (`NON_SYNTHETIC_EMAIL_FORBIDDEN`), pins transaction-local `search_path`, verifies `current_schema()`, locks via `pg_advisory_xact_lock`, verifies post-insert counts, and rolls back atomically on error or conflict.
- **Private ephemeral artifacts & anti-leak checks:**
  - `--emit-private-e2e-bundle` requires an existing owner-only non-symlink directory (`0700` or stricter), creates the file exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`), verifies zero private JWK fields (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`, `oth`), and blocks passwords, `BETTER_AUTH_SECRET`, emails, and dummy OAuth tokens.
  - `--report-path` writes with `O_NOFOLLOW` and mode `0600`. `assertReportHasNoSecrets` blocks URLs, hashes, JWTs, OAuth tokens, synthetic passwords/secrets, emails, and synthetic UUIDs from reports and stdout.
  - All temporary PG18 clusters, password files, reports, and E2E bundles created by the test harness are stopped and deleted in `finally`.

## Reproducible Commands

### Single safe end-to-end PG18 + `pgvector` + Better Auth + FastAPI rehearsal

Prerequisite: Homebrew `postgresql@18` and `pgvector` installed (no running background service needed; the test starts and deletes an ephemeral loopback cluster using `scram-sha-256` on a free port in a `0700` temp directory).

```bash
cd backend && AURA_RUN_LOCAL_AUTH_MIGRATION_E2E=1 .venv/bin/pytest tests/test_auth_migration_isolation.py -s
```

### Restore all three synthetic databases

Run the [backup and restore rehearsal](../backend/tests/test_auth_migration_backup_restore.py) from the repository root. It creates its own temporary PostgreSQL 18 cluster with pgvector, uses synthetic data, and removes the cluster and archives on exit.

```bash
cd backend && AURA_RUN_LOCAL_AUTH_MIGRATION_BACKUP_RESTORE=1 .venv/bin/pytest tests/test_auth_migration_backup_restore.py -s
```

The test checks archive integrity, restores each database into a fresh target, compares schemas and rows, and checks both sign-in and space access. It also verifies the rollback guard. The self-hosted database contains a new owner with a space who never existed in the managed database. The dry run must flag this owner with `ORPHAN_APP_OWNER`. Switching back without reconciling that ID would lock the new owner out.

The rehearsal restores existing self-hosted sessions with the same test secret. An initial migration from managed auth still requires a fresh sign-in. PostgreSQL backups cover object metadata only. Validate PDF availability in object storage separately, and preserve database grants and the matching auth secret through their own recovery procedures.

### Operator CLI (read-only modes; DB URLs from env vars only)

Run from `frontend/`:

```bash
# Default read-only audit (zero writes anywhere)
SOURCE_DATABASE_URL="postgresql://..." \
  ./node_modules/.bin/tsx scripts/migrateUsersFromNeonAuth.ts

# Read-only audit + app DB owner check + dry-run conflict diff
SOURCE_DATABASE_URL="postgresql://..." \
TARGET_AUTH_DATABASE_URL="postgresql://..." \
APP_DATABASE_URL="postgresql://..." \
  ./node_modules/.bin/tsx scripts/migrateUsersFromNeonAuth.ts --mode dry-run
```

## Historical Methodology & Verified Rehearsal Results (26 December 2026)

Local environment: Homebrew `postgresql@18` (`18.7`, ephemeral loopback TCP `127.0.0.1`, `scram-sha-256`, deleted in `finally`), `pgvector 1.0.0`, Alembic head `20261221_0009`, installed `better-auth 1.7.31` using the repo's actual `loadSelfHostedAuthConfig` + `buildBetterAuthOptions`, Python `3.13.5` FastAPI backend.

Fixture design: the hardened reproducible rehearsal seeds **3 synthetic users and 5 identities** (`Owner A`: `credential` + `google`, mixed-case email, `emailVerified=true`; `Owner B`: `credential` + `google`, `emailVerified=true`; `User C`: `credential`, `emailVerified=false`) with live-Ohio-shaped UUID/camelCase columns (`id uuid`, `userId uuid`, `accountId text`, `role='user'`, `banned=false`, `banReason=NULL`, `banExpires=NULL`, `timestamptz`) so **both** Owner A and Owner B sign in genuinely through Better Auth `POST /api/auth/sign-in/email` + `GET /api/auth/get-session` with zero `internalAdapter.createSession` shortcuts and zero fake post-migration issuer. (The prior rehearsal used 3 synthetic users / 4 identities; a dedicated unit test in `authMigration.test.ts` continues to verify Google-only accounts without a credential row.)

| Check | Command / Scope | Result |
|---|---|---|
| TS unit + non-destructive fresh-DB PG18 + Better Auth `1.7.31` suite | `scripts/authMigration.test.ts` (with `AURA_AUTH_REHEARSAL_PG_URL` on fresh ephemeral DB) | **PASS (8/8, 0 skipped, 6.05s)** — URL query overrides, ambiguous DB names, `PG*` env overrides, unsafe schemas, non-synthetic write/`.invalid` email guards, JWKS private-key check, Google-only user plan, `role='admin'` block & `role='user'` warning, `owner_id` type `uuid` mismatch (`APP_OWNER_ID_TYPE_MISMATCH` without `22P02` crash), CLI fail-closed matrix (including insecure `0755` bundle dir), `READ ONLY` enforcement, `rateLimit` table created, mid-tx rollback, conflict rollback, idempotent replay, genuine sign-in for both Owner A (`200`) and Owner B (`200`), wrong password (`401`), unverified (`403`). |
| Single-command reproducible PG18 + `pgvector` + Alembic + Better Auth + FastAPI E2E | `cd backend && AURA_RUN_LOCAL_AUTH_MIGRATION_E2E=1 .venv/bin/pytest tests/test_auth_migration_isolation.py -s` | **PASS (2/2, 5.46s)** — Fresh cluster initialized with `scram-sha-256`; Alembic `upgrade head` succeeded; Better Auth created `account`, `jwks`, `rateLimit`, `session`, `user`, `verification`; import `usersInserted=3, accountsInserted=5, oauthTokensStripped=2, sessionsCopied=0`; replay `0` inserts / `3` users & `5` accounts unchanged; both Google `accountId` values preserved verbatim with `password=NULL` and tokens `NULL`; genuine `EdDSA` (`Ed25519`) JWKS verified public-only (`0` private fields); Owner A (`2` workspaces, `2` sources, `1` conv, `2` msgs, `1` audit) & Owner B (`1` workspace, `1` source, `1` conv, `1` msg, `0` audits) exact resource IDs matched pre-cutover baseline vs genuine post-migration Better Auth JWTs; cross-owner GETs `404`; demo GET `200`, PATCH `403`; managed token `401`; wrong audience `401`; `__demo__` subject `401 INVALID_AUTH_SUBJECT`; CLI `--mode audit` & `--mode dry-run` passed (`blockingErrorCount=0`, `orphanOwnerCount=0`, `owner_id` type `text`, `storedObjectRefCountMismatches=0`, `0` conflicts); **7/7** live CLI fail-closed checks passed (including `TARGET_DB_NOT_FRESH` against already-populated DB). |
| Required backend `pytest` (default suite) | `cd backend && .venv/bin/pytest -q` | **PASS (`285 passed, 12 skipped, 6 warnings in 10.25s`)** — includes unconditional Python guard tests in `test_auth_migration_isolation.py`. |
| Required frontend `npm run build` | `cd frontend && npm run build` | **PASS (`✓ built in 300ms`)**. |
| Ephemeral cluster cleanup check | Process + temp-dir check after runs | **PASS** — zero running `postgres` processes and zero leftover `aura-*` temp cluster dirs. |

**Notable verified Better Auth `1.7.31` behavior:** With `rateLimit: { storage: 'database' }`, `getMigrations` automatically creates PostgreSQL table `"rateLimit"` and enforces Better Auth's built-in 3 req/10s per-IP rate limit on `/sign-in/email`. Initial synthetic calls lacking distinct `x-forwarded-for` headers hit `429` on the 4th sign-in request; supplying distinct RFC 5737 test-net client IPs (`192.0.2.10`–`192.0.2.13`) exercised real per-IP buckets and returned the expected `403` for the unverified user.

## Historical Password and Google Sign-In Rehearsal Checks (26 December 2026)

On 26 December 2026 the [password verifier](../frontend/scripts/verifyNeonPasswordCompat.ts) registered a synthetic account in a new Ohio Neon Free project. Better Auth 1.7.31 accepted the original password and preserved the Neon user ID in the signed JWT. The wrong password returned `401`. A correct password returned `403` until the test account was marked verified in the disposable local copy, then returned `200`. The helper confirmed removal of the temporary Neon project. This check did not send email.

The [Google callback test](../frontend/scripts/authMigrationGoogle.test.ts) uses the real AURA auth handler, a disposable PostgreSQL database, and simulated Google responses. It checks both Google-only and linked password accounts, exact user IDs, the account chooser request, and rejection of replayed callbacks and mismatched Google identities. Run from `frontend/` with PostgreSQL 18 installed.

```bash
AURA_RUN_LOCAL_PG_GOOGLE_TEST=1 ./node_modules/.bin/tsx --test scripts/authMigrationGoogle.test.ts
```

### Live Google rehearsal on 26 December 2026

The isolated preview contained one Google-only account. The migration planner found one unchanged user and one unchanged provider account with no conflicts. A temporary private space established an ownership check. After sign-out, the session count was zero. Clearing the preview account's access token, ID token and access-token expiry reproduced the state left by the migration. The account had no refresh token or password.

In a separate Ardia window, Google showed the account chooser and **Use another account**. Choosing the original account created one new session. The user ID, Google provider ID, account row ID and space ID matched the original values. The space opened successfully and remained accessible after reloading. The temporary space was removed. This used the existing preview identity. No managed production identity was imported into the preview.

## Unresolved Risks & Limits of Evidence

1. **Older passwords.** An aggregate SQL check found that all six credential records matched the expected scrypt format. The sign-in test used a newly issued Neon credential. No existing user's password was tested. Stop if the migration audit reports unsupported formats and verify the recovery path before switching.
2. **5 of 6 live Ohio users are unverified.** Because `frontend/api/_auth.ts` enforces `requireEmailVerification: true`, unverified users migrated verbatim (`emailVerified=false`) receive `403` on password sign-in until verified via SMTP email OTP delivery (owned-domain SMTP, or opt-in Brevo-verified Gmail sender via `AUTH_BREVO_VERIFIED_SENDER=true`; both disabled by default).
3. **Banned/admin plugin gap.** `frontend/api/_auth.ts` omits Better Auth's `admin()` plugin. Although live Ohio currently has no banned/admin users, any future `banned=true` or non-`'user'` role (`admin`, etc.) fails closed rather than silently stripping access restrictions.
4. **External delivery and account linking.** The [local email tests](SELF_HOSTED_AUTH.md) verified concurrent sending limits, password recovery and session revocation with PostgreSQL and a loopback SMTP receiver. The [historical live Brevo check](SELF_HOSTED_AUTH.md#historical-live-brevo-check-on-26-december-2026-isolated-preview) delivered both codes to one approved Gmail mailbox. Test explicit Google linking on a verified password account and verify the production sender before cutover.
5. **Backup freshness.** The recovery rehearsal below used temporary branches. Take fresh backups before cutover. The live application reported pgvector 0.8.7 and the local rehearsal used 1.0.0.

## Backup, Restore & Rollback Plan

### Live Neon recovery rehearsal on 26 December 2026

Both PostgreSQL 18.7 projects reported six hours of history. Each temporary branch used a read-only endpoint and stayed disconnected from AURA. Neon reported different effective recovery times for the requested 03:49:33 UTC point, 03:33:26 UTC in Ohio and 03:33:57 UTC in Singapore. Compare ownership across both restores even when requesting the same timestamp.

- Ohio matched the source schema, table counts, user IDs and account checks for six users and seven login methods. Managed Auth was disabled on the temporary branch.
- Singapore matched the source schema, table counts and owner IDs. The restore included 20 private spaces, 15 private document records, nine conversations and 64 messages. All five private owners matched Ohio identities. The demo stayed separate and object reference counts reconciled.
- Both temporary branches and their endpoints were removed. This check covered database records only. It did not restore PDF bytes or create a retained offline backup.

### Pre-Cutover Backups (Mandatory Before Any Future Authorized Cutover)

1. Freeze auth writes during the maintenance window.
2. Check each project's free allowance before creating snapshots or branches. Protect the Ohio managed identity source (`neon_auth`), the Singapore application database (`public`), and the target self-hosted auth database. Use Singapore for application records. The old Ohio application tables are stale.
3. Export verified logical backups (`pg_dump --format=custom --no-owner --no-acl`) to encrypted offline operator storage (never git or ephemeral backend disk), record SHA-256 checksums, and test-restore into a disposable branch/DB confirming row counts and Alembic head (`20261221_0009`).
4. Snapshot current auth/env configuration without printing secret values.

### Rollback Scenarios

- **Before any post-cutover writes:** Switch frontend back to `VITE_AUTH_MODE=managed` (and managed `VITE_NEON_AUTH_URL`) and FastAPI back to managed `NEON_AUTH_ISSUER`, `NEON_AUTH_AUDIENCE`, and `NEON_AUTH_JWKS_URL`, then redeploy. Neither `neon_auth` nor existing `owner_id` values are mutated.
- **After post-cutover writes:** Do **not** blindly drop the self-hosted auth DB or overwrite the app DB from pre-cutover backups. Freeze auth writes, preserve post-cutover app rows intact, run a read-only diff (counts + SHA-256 fingerprints only) to identify brand-new users and changed credentials/Google links, reconcile new users explicitly before switching issuers, and verify `401` on self-hosted tokens / `200` on managed tokens / `403` on demo mutations / zero unexpected orphans via `auditAppOwners`.
