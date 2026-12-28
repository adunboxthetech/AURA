/**
 * Focused integration test exercising the real app Vercel handler (`api/auth.ts`)
 * and Better Auth 1.7.31 Google OAuth callback after a synthetic Ohio-shaped
 * `neon_auth` -> self-hosted Better Auth migration.
 *
 * Run from frontend/:
 *   AURA_RUN_LOCAL_PG_GOOGLE_TEST=1 npx tsx --test scripts/authMigrationGoogle.test.ts
 *
 * Safety invariants:
 * - Spawns a fresh disposable loopback Homebrew PostgreSQL 18 cluster
 *   (`scram-sha-256`, owner-only 0700 temp dir, ephemeral port) and removes it
 *   in `finally`.
 * - Strips all `PG*` driver override env vars for child processes and target
 *   checks, and restores `process.env` and `globalThis.fetch` in `finally`.
 * - Intercepts `globalThis.fetch` fail-closed: only exact mocked Google OAuth
 *   token and certs URLs are handled; any other outbound call throws.
 * - Uses only synthetic RFC 2606 `.invalid` identities, ephemeral test-only
 *   keys/credentials, and zero production hooks or live network calls.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  type JsonWebKey,
  type KeyObject,
  createHash,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify as cryptoVerify,
} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashPassword } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { getSelfHostedAuth } from '../api/_auth.ts';
import handler from '../api/auth.ts';
import {
  PG_DRIVER_ENV_OVERRIDES,
  applyMigrationPlanToLocalTarget,
  assertDisposableLocalTarget,
  assertJwksHasNoPrivateKeys,
  buildMigrationPlan,
  buildStrictLocalPoolConfig,
  introspectTargetSchema,
  readSourceSnapshot,
  verifyConnectedDisposableLocalTarget,
  withReadOnlyTransaction,
} from './authMigrationCore.ts';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const GOOGLE_AUTH_ORIGIN_PATH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_CERTS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_KEY_ID = 'synth-google-rs256-key-1';

const ALICE_ID = '11111111-1111-4111-8111-111111111101';
const ALICE_EMAIL_RAW = 'Alice.Migrated@Test.Invalid';
const ALICE_EMAIL_NORM = 'alice.migrated@test.invalid';
const ALICE_CRED_ACC_ID = 'aaaa1111-1111-4111-8111-111111111101';
const ALICE_GOOGLE_ACC_ID = 'aaaa1111-1111-4111-8111-111111111102';
const ALICE_GOOGLE_SUB = '110000000000000000101';
const ALICE_WRONG_GOOGLE_SUB = '119999999999999999999';

const BOB_ID = '22222222-2222-4222-8222-222222222202';
const BOB_EMAIL = 'bob.googleonly@test.invalid';
const BOB_GOOGLE_ACC_ID = 'bbbb2222-2222-4222-8222-222222222201';
const BOB_GOOGLE_SUB = '110000000000000000202';

const CAROL_ID = '33333333-3333-4333-8333-333333333303';
const CAROL_EMAIL = 'carol.verified@test.invalid';
const CAROL_CRED_ACC_ID = 'cccc3333-3333-4333-8333-333333333301';
const CAROL_GOOGLE_SUB = '110000000000000000399';

const DANA_ID = '44444444-4444-4444-8444-444444444404';
const DANA_EMAIL = 'dana.unverified@test.invalid';
const DANA_CRED_ACC_ID = 'dddd4444-4444-4444-8444-444444444401';
const DANA_GOOGLE_SUB = '110000000000000000499';

const OLD_TOKEN_MARKERS = [
  'synth-old-access-alice',
  'synth-old-refresh-alice',
  'synth-old-id-alice',
  'synth-old-access-bob',
  'synth-old-refresh-bob',
  'synth-old-id-bob',
] as const;

interface DisposablePgCluster {
  port: number;
  databaseUrl: string;
  stopAndCleanup(): void;
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  setCookies: string[];
  body: string;
}

interface SyntheticAuthCode {
  codeChallenge: string;
  redirectUri: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  accessToken: string;
  refreshToken: string;
  used: boolean;
}

function findPostgres18Bin(): string {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@18/bin',
    '/usr/lib/postgresql/18/bin',
  ];
  for (const dir of candidates) {
    if (
      dir && fs.existsSync(path.join(dir, 'initdb')) &&
      fs.existsSync(path.join(dir, 'pg_ctl'))
    ) {
      return dir;
    }
  }
  throw new Error(
    'PostgreSQL 18 binaries (initdb/pg_ctl) are required. Set PG_BIN to their directory.',
  );
}

function cleanSubprocessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PG_DRIVER_ENV_OVERRIDES) {
    delete env[key];
  }
  delete env.DATABASE_URL;
  delete env.AUTH_DATABASE_URL;
  delete env.SOURCE_DATABASE_URL;
  delete env.TARGET_AUTH_DATABASE_URL;
  delete env.APP_DATABASE_URL;
  return env;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Failed to allocate loopback port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startDisposablePg18Cluster(): Promise<DisposablePgCluster> {
  const pgBin = findPostgres18Bin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-google-mig-pg-'));
  fs.chmodSync(tmpDir, 0o700);
  const dataDir = path.join(tmpDir, 'data');
  const socketDir = path.join(tmpDir, 'sock');
  const pwFile = path.join(tmpDir, 'pgpass.txt');
  const logFile = path.join(tmpDir, 'postgres.log');
  fs.mkdirSync(socketDir, { mode: 0o700 });

  const pgPassword = randomBytes(18).toString('base64url');
  fs.writeFileSync(pwFile, `${pgPassword}\n`, { mode: 0o600 });

  const dbName = `aura_auth_disposable_${randomBytes(6).toString('hex')}`;
  const port = await allocateLoopbackPort();
  const subEnv = cleanSubprocessEnv();
  let started = false;
  let cleaned = false;

  const stopAndCleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (started) {
        spawnSync(
          path.join(pgBin, 'pg_ctl'),
          ['-D', dataDir, '-m', 'fast', '-w', 'stop'],
          { env: subEnv, stdio: 'ignore' },
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  try {
    execFileSync(
      path.join(pgBin, 'initdb'),
      [
        '-D',
        dataDir,
        '-U',
        'postgres',
        '--auth=scram-sha-256',
        `--pwfile=${pwFile}`,
        '--encoding=UTF8',
        '--locale=C',
        '--no-sync',
      ],
      { env: subEnv, stdio: 'pipe' },
    );

    const opts = [
      `-h 127.0.0.1`,
      `-p ${port}`,
      `-k ${socketDir}`,
      `-c listen_addresses=127.0.0.1`,
      `-c unix_socket_directories=${socketDir}`,
      `-c max_connections=40`,
      `-c fsync=off`,
      `-c synchronous_commit=off`,
    ].join(' ');

    execFileSync(
      path.join(pgBin, 'pg_ctl'),
      ['-D', dataDir, '-l', logFile, '-o', opts, '-w', 'start'],
      { env: subEnv, stdio: 'pipe' },
    );
    started = true;

    const adminPool = new Pool({
      host: '127.0.0.1',
      port,
      database: 'postgres',
      user: 'postgres',
      password: pgPassword,
      ssl: false,
      max: 2,
    });
    try {
      await adminPool.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await adminPool.end();
    }

    const databaseUrl = `postgresql://postgres:${encodeURIComponent(pgPassword)}@127.0.0.1:${port}/${dbName}`;
    // Validate against the migration library's strict write-target guard immediately.
    assertDisposableLocalTarget(databaseUrl, {
      confirmDisposableLocal: true,
      env: {},
    });
    return { port, databaseUrl, stopAndCleanup };
  } catch (err) {
    stopAndCleanup();
    throw err;
  }
}

function httpRequestLocal(
  origin: string,
  method: 'GET' | 'POST',
  pathAndQuery: string,
  options?: {
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<HttpResult> {
  const target = new URL(pathAndQuery, origin);
  if (target.origin !== origin) {
    throw new Error(`Refusing non-loopback HTTP request to ${target.origin}`);
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawSetCookie = res.headers['set-cookie'];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
              ? [rawSetCookie]
              : [];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function cookieHeaderFromSetCookies(setCookies: string[]): string {
  return setCookies.map((entry) => entry.split(';')[0]).join('; ');
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signRs256Jwt(
  privateKey: KeyObject,
  kid: string,
  payload: Record<string, unknown>,
): string {
  const headerB64 = base64UrlJson({ alg: 'RS256', typ: 'JWT', kid });
  const payloadB64 = base64UrlJson(payload);
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

function verifyEdDsaJwtWithJwks(
  token: string,
  jwks: { keys?: Array<Record<string, unknown>> },
): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = token.split('.');
  assert.equal(parts.length, 3, 'Expected compact 3-part JWS');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(
    Buffer.from(headerB64, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  const payload = JSON.parse(
    Buffer.from(payloadB64, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;

  assert.equal(header.alg, 'EdDSA');
  assert.ok(Array.isArray(jwks.keys) && jwks.keys.length > 0);
  const matched = jwks.keys!.find((k) => k.kid === header.kid);
  assert.ok(matched, 'JWT kid must match a public key in /api/auth/jwks');
  assert.equal(matched!.kty, 'OKP');
  assert.equal(matched!.crv, 'Ed25519');

  const publicKey = createPublicKey({
    key: matched as JsonWebKey,
    format: 'jwk',
  });
  const ok = cryptoVerify(
    null,
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  assert.equal(ok, true, 'EdDSA JWT signature verification failed');
  return { header, payload };
}

function resolveCallbackLocation(locationHeader: string | string[] | undefined, origin: string): URL {
  const raw = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
  assert.ok(raw, 'Expected Location header on OAuth callback redirect');
  return new URL(raw, origin);
}

test('real api/auth.ts Google OAuth callback preserves migrated owner IDs and rejects silent linking', async (t) => {
  if (process.env.AURA_RUN_LOCAL_PG_GOOGLE_TEST !== '1') {
    t.skip('Set AURA_RUN_LOCAL_PG_GOOGLE_TEST=1 to run against disposable PostgreSQL 18.');
    return;
  }
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;

  const cluster = await startDisposablePg18Cluster();
  const targetInfo = assertDisposableLocalTarget(cluster.databaseUrl, {
    confirmDisposableLocal: true,
    env: {},
  });
  const srcSchema = `synthetic_neon_auth_${randomBytes(4).toString('hex')}`;
  const testPool = new Pool(
    buildStrictLocalPoolConfig(cluster.databaseUrl, {
      confirmDisposableLocal: true,
      env: {},
    }),
  );

  // Ephemeral test-only Google OAuth client credentials & RS256 signing key.
  const synthGoogleClientId = `synth-${randomBytes(8).toString('hex')}.apps.googleusercontent.invalid`;
  const synthGoogleClientSecret = `synth-secret-${randomBytes(16).toString('hex')}`;
  const synthBetterAuthSecret = randomBytes(32).toString('hex');
  const synthCredentialPassword = `SynthCred-${randomBytes(8).toString('hex')}!`;
  const synthGoogleKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const synthGooglePublicJwk = {
    ...(synthGoogleKeys.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: GOOGLE_KEY_ID,
    alg: 'RS256',
    use: 'sig',
  };

  // Start a real loopback HTTP server wired directly to frontend/api/auth.ts.
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  // Synthetic Google fixture state (no live network calls).
  const issuedCodes = new Map<string, SyntheticAuthCode>();
  let tokenExchangeCount = 0;
  let certsFetchCount = 0;
  const blockedUrls: string[] = [];

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (rawUrl === GOOGLE_CERTS_ENDPOINT) {
      certsFetchCount += 1;
      return new Response(JSON.stringify({ keys: [synthGooglePublicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (rawUrl === GOOGLE_TOKEN_ENDPOINT) {
      tokenExchangeCount += 1;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      assert.equal(method, 'POST');
      const rawBody =
        init?.body instanceof URLSearchParams
          ? init.body
          : typeof init?.body === 'string'
            ? new URLSearchParams(init.body)
            : null;
      assert.ok(rawBody, 'Expected form-encoded token exchange body');

      assert.equal(rawBody.get('grant_type'), 'authorization_code');
      assert.equal(rawBody.get('client_id'), synthGoogleClientId);
      assert.equal(rawBody.get('client_secret'), synthGoogleClientSecret);

      const code = rawBody.get('code') ?? '';
      const entry = issuedCodes.get(code);
      if (!entry || entry.used) {
        return new Response(
          JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or reused synthetic code.' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      entry.used = true;

      assert.equal(rawBody.get('redirect_uri'), entry.redirectUri);
      const codeVerifier = rawBody.get('code_verifier') ?? '';
      assert.ok(codeVerifier.length >= 43, 'Expected PKCE code_verifier');
      const computedChallenge = createHash('sha256')
        .update(codeVerifier)
        .digest('base64url');
      assert.equal(computedChallenge, entry.codeChallenge, 'PKCE S256 verifier mismatch');

      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signRs256Jwt(synthGoogleKeys.privateKey, GOOGLE_KEY_ID, {
        iss: 'https://accounts.google.com',
        aud: synthGoogleClientId,
        sub: entry.sub,
        email: entry.email,
        email_verified: entry.emailVerified,
        name: entry.name,
        iat: nowSec,
        exp: nowSec + 3600,
      });

      return new Response(
        JSON.stringify({
          access_token: entry.accessToken,
          refresh_token: entry.refreshToken,
          id_token: idToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid email profile',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    blockedUrls.push(rawUrl);
    throw new Error(`UNEXPECTED_EXTERNAL_FETCH: ${rawUrl}`);
  };

  let handlerPoolToClose: Pool | null = null;
  try {
    // Clean PG* env overrides and configure the real self-hosted handler env.
    for (const key of PG_DRIVER_ENV_OVERRIDES) {
      delete process.env[key];
    }
    process.env.BETTER_AUTH_SECRET = synthBetterAuthSecret;
    process.env.BETTER_AUTH_URL = origin;
    process.env.AUTH_DATABASE_URL = cluster.databaseUrl;
    process.env.GOOGLE_CLIENT_ID = synthGoogleClientId;
    process.env.GOOGLE_CLIENT_SECRET = synthGoogleClientSecret;
    process.env.AUTH_JWT_ISSUER = origin;
    process.env.AUTH_JWT_AUDIENCE = origin;
    process.env.AUTH_ENABLE_EMAIL_PASSWORD = 'true';
    process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'false';

    const loaded = getSelfHostedAuth();
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    handlerPoolToClose = loaded.pool;

    // 1. Confirm disposable fresh DB (zero DROP DDL) & seed Ohio-shaped synthetic source.
    const setupClient = await testPool.connect();
    try {
      await verifyConnectedDisposableLocalTarget(setupClient, targetInfo, {
        targetSchema: 'public',
        requireTargetSchemaExists: true,
        requireFreshClusterDb: true,
        syntheticSourceSchema: srcSchema,
      });

      await setupClient.query(`CREATE SCHEMA "${srcSchema}"`);
      await setupClient.query(`
        CREATE TABLE "${srcSchema}"."user" (
          "id" uuid PRIMARY KEY,
          "name" text NOT NULL,
          "email" text NOT NULL,
          "emailVerified" boolean NOT NULL,
          "image" text,
          "createdAt" timestamptz NOT NULL,
          "updatedAt" timestamptz NOT NULL,
          "role" text NOT NULL DEFAULT 'user',
          "banned" boolean NOT NULL DEFAULT false,
          "banReason" text,
          "banExpires" timestamptz
        );
        CREATE TABLE "${srcSchema}"."account" (
          "id" uuid PRIMARY KEY,
          "accountId" text NOT NULL,
          "providerId" text NOT NULL,
          "userId" uuid NOT NULL REFERENCES "${srcSchema}"."user"("id"),
          "accessToken" text,
          "refreshToken" text,
          "idToken" text,
          "accessTokenExpiresAt" timestamptz,
          "refreshTokenExpiresAt" timestamptz,
          "scope" text,
          "password" text,
          "createdAt" timestamptz NOT NULL,
          "updatedAt" timestamptz NOT NULL
        );
        CREATE TABLE "${srcSchema}"."session" (
          "id" uuid PRIMARY KEY,
          "token" text NOT NULL,
          "userId" uuid NOT NULL
        );
        CREATE TABLE "${srcSchema}"."verification" (
          "id" uuid PRIMARY KEY,
          "identifier" text NOT NULL,
          "value" text NOT NULL
        );
      `);

      const scryptHash = await hashPassword(synthCredentialPassword);
      await setupClient.query(
        `INSERT INTO "${srcSchema}"."user" VALUES
          ($1::uuid, 'Alice Migrated', $5, true, NULL, $9, $9, 'user', false, NULL, NULL),
          ($2::uuid, split_part($6::text, '@', 1), $6, true, NULL, $9, $9, 'user', false, NULL, NULL),
          ($3::uuid, 'Carol Verified', $7, true, NULL, $9, $9, 'user', false, NULL, NULL),
          ($4::uuid, 'Dana Unverified', $8, false, NULL, $9, $9, 'user', false, NULL, NULL)`,
        [
          ALICE_ID,
          BOB_ID,
          CAROL_ID,
          DANA_ID,
          ALICE_EMAIL_RAW,
          BOB_EMAIL,
          CAROL_EMAIL,
          DANA_EMAIL,
          NOW,
        ],
      );
      await setupClient.query(
        `INSERT INTO "${srcSchema}"."account" VALUES
          ($1::uuid, $2::text, 'credential', $2::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $10, $11, $11),
          ($3::uuid, $4::text, 'google', $2::uuid, 'synth-old-access-alice', 'synth-old-refresh-alice', 'synth-old-id-alice', $11, $11, 'openid email profile', NULL, $11, $11),
          ($5::uuid, $6::text, 'google', $7::uuid, 'synth-old-access-bob', 'synth-old-refresh-bob', 'synth-old-id-bob', $11, $11, 'openid email profile', NULL, $11, $11),
          ($8::uuid, $9::text, 'credential', $9::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $10, $11, $11),
          ($12::uuid, $13::text, 'credential', $13::uuid, NULL, NULL, NULL, NULL, NULL, NULL, $10, $11, $11)`,
        [
          ALICE_CRED_ACC_ID,
          ALICE_ID,
          ALICE_GOOGLE_ACC_ID,
          ALICE_GOOGLE_SUB,
          BOB_GOOGLE_ACC_ID,
          BOB_GOOGLE_SUB,
          BOB_ID,
          CAROL_CRED_ACC_ID,
          CAROL_ID,
          scryptHash,
          NOW,
          DANA_CRED_ACC_ID,
          DANA_ID,
        ],
      );
      await setupClient.query(
        `INSERT INTO "${srcSchema}"."session" VALUES ($1::uuid, 'synth-old-session-never-copy', $2::uuid)`,
        [randomUUID(), ALICE_ID],
      );
      await setupClient.query(
        `INSERT INTO "${srcSchema}"."verification" VALUES ($1::uuid, 'email-otp', 'synth-old-verif-never-copy')`,
        [randomUUID()],
      );
    } finally {
      setupClient.release();
    }

    // 2. Run Better Auth's real schema migrations on the target `public` schema.
    const mig = await getMigrations(loaded.auth.options);
    await mig.runMigrations();

    // 3. Plan & apply the production-like migration with stripped old OAuth tokens.
    let expectedTokenExchanges = 0;
    await t.test('migration plan preserves Google accountId mapping and strips old tokens/sessions', async () => {
      const snapshot = await withReadOnlyTransaction(testPool, (client) =>
        readSourceSnapshot(client, srcSchema),
      );
      const targetSchema = await withReadOnlyTransaction(testPool, (client) =>
        introspectTargetSchema(client, 'public'),
      );
      const plan = buildMigrationPlan(snapshot, targetSchema);
      assert.equal(plan.blockingErrors.length, 0);
      assert.equal(plan.summary.plannedUserCount, 4);
      assert.equal(plan.summary.plannedCredentialAccountCount, 3);
      assert.equal(plan.summary.plannedGoogleAccountCount, 2);
      assert.equal(plan.summary.unverifiedUserCount, 1);
      assert.equal(plan.summary.oauthTokensStrippedCount, 2);
      assert.equal(plan.summary.emailCaseNormalizedCount, 1);
      assert.equal(plan.summary.roleCounts.user, 4);
      assert.ok(plan.warnings.some((w) => w.code === 'USER_DEFAULT_ROLE_OMITTED'));
      assert.ok(plan.warnings.some((w) => w.code === 'OAUTH_TOKENS_STRIPPED'));
      assert.ok(plan.warnings.some((w) => w.code === 'SESSIONS_EXCLUDED'));
      assert.ok(plan.warnings.some((w) => w.code === 'VERIFICATIONS_EXCLUDED'));

      const plannedAliceGoogle = plan.plannedAccounts.find((a) => a.id === ALICE_GOOGLE_ACC_ID);
      assert.equal(plannedAliceGoogle?.providerId, 'google');
      assert.equal(plannedAliceGoogle?.accountId, ALICE_GOOGLE_SUB);
      assert.equal(plannedAliceGoogle?.userId, ALICE_ID);
      assert.equal(plannedAliceGoogle?.password, null);

      const plannedBobGoogle = plan.plannedAccounts.find((a) => a.id === BOB_GOOGLE_ACC_ID);
      assert.equal(plannedBobGoogle?.providerId, 'google');
      assert.equal(plannedBobGoogle?.accountId, BOB_GOOGLE_SUB);
      assert.equal(plannedBobGoogle?.userId, BOB_ID);
      assert.equal(plannedBobGoogle?.password, null);

      const serializedPlan = JSON.stringify(plan);
      for (const oldMarker of OLD_TOKEN_MARKERS) {
        assert.equal(serializedPlan.includes(oldMarker), false);
      }

      const applied = await applyMigrationPlanToLocalTarget(testPool, cluster.databaseUrl, plan, {
        confirmDisposableLocal: true,
        syntheticRehearsalOnly: true,
        sourceSchema: srcSchema,
        targetSchema: 'public',
        env: {},
      });
      assert.equal(applied.committed, true);
      assert.equal(applied.usersInserted, 4);
      assert.equal(applied.accountsInserted, 5);
      assert.equal(applied.oauthTokensStripped, 2);
      assert.equal(applied.sessionsCopied, 0);

      const dbCheck = await testPool.query<{
        users: string;
        accounts: string;
        sessions: string;
        verifications: string;
        non_null_tokens: string;
        google_with_password: string;
      }>(`
        SELECT
          (SELECT count(*)::text FROM "user") AS users,
          (SELECT count(*)::text FROM "account") AS accounts,
          (SELECT count(*)::text FROM "session") AS sessions,
          (SELECT count(*)::text FROM "verification") AS verifications,
          (SELECT count(*)::text FROM "account"
             WHERE "accessToken" IS NOT NULL
                OR "refreshToken" IS NOT NULL
                OR "idToken" IS NOT NULL
                OR "accessTokenExpiresAt" IS NOT NULL
                OR "refreshTokenExpiresAt" IS NOT NULL) AS non_null_tokens,
          (SELECT count(*)::text FROM "account"
             WHERE "providerId" = 'google' AND "password" IS NOT NULL) AS google_with_password
      `);
      assert.deepEqual(dbCheck.rows[0], {
        users: '4',
        accounts: '5',
        sessions: '0',
        verifications: '0',
        non_null_tokens: '0',
        google_with_password: '0',
      });
    });

    async function startGoogleAndCallback(params: {
      clientIp: string;
      useVercelRewritePath?: boolean;
      googleProfile: {
        sub: string;
        email: string;
        emailVerified: boolean;
        name: string;
      };
    }): Promise<{
      callbackPath: string;
      state: string;
      code: string;
      stateCookieHeader: string;
      callbackRes: HttpResult;
      freshAccessToken: string;
      freshRefreshToken: string;
    }> {
      const startRes = await httpRequestLocal(origin, 'POST', '/api/auth/sign-in/social', {
        headers: {
          'content-type': 'application/json',
          origin,
          'x-forwarded-for': params.clientIp,
        },
        body: JSON.stringify({
          provider: 'google',
          callbackURL: '/',
          errorCallbackURL: '/',
          disableRedirect: true,
        }),
      });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.headers['cache-control'], 'no-store');
      assert.equal(startRes.headers['x-content-type-options'], 'nosniff');

      const startBody = JSON.parse(startRes.body) as { url?: string; redirect?: boolean };
      assert.equal(startBody.redirect, false);
      assert.ok(startBody.url);

      const authUrl = new URL(startBody.url!);
      assert.equal(`${authUrl.origin}${authUrl.pathname}`, GOOGLE_AUTH_ORIGIN_PATH);
      assert.equal(authUrl.searchParams.get('prompt'), 'select_account');
      assert.equal(authUrl.searchParams.get('client_id'), synthGoogleClientId);
      assert.equal(authUrl.searchParams.get('redirect_uri'), `${origin}/api/auth/callback/google`);
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
      const codeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
      const state = authUrl.searchParams.get('state') ?? '';
      const scopeParts = new Set((authUrl.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean));
      assert.ok(codeChallenge.length > 0);
      assert.ok(state.length > 0);
      assert.ok(scopeParts.has('openid') && scopeParts.has('email') && scopeParts.has('profile'));

      const stateCookieHeader = cookieHeaderFromSetCookies(startRes.setCookies);
      assert.ok(stateCookieHeader.length > 0, 'Expected Better Auth OAuth state cookie');
      const stateCookie = startRes.setCookies.find(cookie => /^(?:__Secure-)?better-auth\.state=/.test(cookie));
      assert.equal(Number(stateCookie?.match(/Max-Age=(\d+)/i)?.[1]), 360,
        'Signed OAuth state must survive five minutes on the chooser');
      for (const cookie of startRes.setCookies) {
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /SameSite=Lax/i);
      }

      const code = `synth-code-${randomBytes(12).toString('base64url')}`;
      const freshAccessToken = `synth-fresh-access-${randomBytes(8).toString('hex')}`;
      const freshRefreshToken = `synth-fresh-refresh-${randomBytes(8).toString('hex')}`;
      issuedCodes.set(code, {
        codeChallenge,
        redirectUri: `${origin}/api/auth/callback/google`,
        sub: params.googleProfile.sub,
        email: params.googleProfile.email,
        emailVerified: params.googleProfile.emailVerified,
        name: params.googleProfile.name,
        accessToken: freshAccessToken,
        refreshToken: freshRefreshToken,
        used: false,
      });

      const callbackPath = params.useVercelRewritePath
        ? `/api/auth?__aura_auth_path=callback%2Fgoogle&code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
        : `/api/auth/callback/google?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;

      const callbackRes = await httpRequestLocal(origin, 'GET', callbackPath, {
        headers: {
          cookie: stateCookieHeader,
          'x-forwarded-for': params.clientIp,
        },
      });
      expectedTokenExchanges += 1;

      return {
        callbackPath,
        state,
        code,
        stateCookieHeader,
        callbackRes,
        freshAccessToken,
        freshRefreshToken,
      };
    }

    async function assertPublicJwksAndVerifyJwt(
      mintedJwt: string,
      expectedSub: string,
      expectedEmail: string,
      clientIp: string,
    ): Promise<void> {
      const jwksRes = await httpRequestLocal(origin, 'GET', '/api/auth/jwks', {
        headers: { 'x-forwarded-for': clientIp },
      });
      assert.equal(jwksRes.status, 200);
      assert.equal(
        jwksRes.headers['cache-control'],
        'public, max-age=300, stale-while-revalidate=60',
      );
      const jwks = JSON.parse(jwksRes.body) as { keys?: Array<Record<string, unknown>> };
      assertJwksHasNoPrivateKeys(jwks);

      const { payload } = verifyEdDsaJwtWithJwks(mintedJwt, jwks);
      assert.equal(payload.sub, expectedSub);
      assert.equal(payload.iss, origin);
      assert.equal(payload.aud, origin);
      assert.equal(payload.email, expectedEmail);
      assert.equal(payload.email_verified, true);
    }

    async function getTableCounts(): Promise<{ users: number; accounts: number; sessions: number }> {
      const res = await testPool.query<{ users: string; accounts: string; sessions: string }>(`
        SELECT
          (SELECT count(*)::text FROM "user") AS users,
          (SELECT count(*)::text FROM "account") AS accounts,
          (SELECT count(*)::text FROM "session") AS sessions
      `);
      return {
        users: Number(res.rows[0].users),
        accounts: Number(res.rows[0].accounts),
        sessions: Number(res.rows[0].sessions),
      };
    }

    await t.test('Alice (credential + google) callback preserves owner ID, JWT sub, strips old tokens, blocks replay', async () => {
      const flow = await startGoogleAndCallback({
        clientIp: '198.51.100.10',
        googleProfile: {
          sub: ALICE_GOOGLE_SUB,
          email: ALICE_EMAIL_RAW,
          emailVerified: true,
          name: 'Alice Google Profile',
        },
      });

      assert.equal(flow.callbackRes.status, 302);
      assert.equal(flow.callbackRes.headers['cache-control'], 'no-store');
      const location = resolveCallbackLocation(flow.callbackRes.headers.location, origin);
      assert.equal(location.origin, origin);
      assert.equal(location.pathname, '/');
      assert.equal(location.searchParams.get('error'), null);

      const sessionCookie = cookieHeaderFromSetCookies(flow.callbackRes.setCookies);
      assert.ok(sessionCookie.includes('session_token'), 'Expected Better Auth session cookie');
      for (const cookie of flow.callbackRes.setCookies) {
        assert.match(cookie, /HttpOnly/i);
        assert.match(cookie, /SameSite=Lax/i);
      }

      const sessRes = await httpRequestLocal(origin, 'GET', '/api/auth/get-session', {
        headers: { cookie: sessionCookie, 'x-forwarded-for': '198.51.100.10' },
      });
      assert.equal(sessRes.status, 200);
      const sessBody = JSON.parse(sessRes.body) as { user: { id: string; email: string; name: string } };
      assert.equal(sessBody.user.id, ALICE_ID);
      assert.equal(sessBody.user.name, 'Alice Migrated', 'Preserve the chosen name on Google sign-in');
      assert.equal(sessBody.user.email, ALICE_EMAIL_NORM);

      const rawJwt = sessRes.headers['set-auth-jwt'];
      const mintedJwt = Array.isArray(rawJwt) ? rawJwt[0] : rawJwt;
      assert.ok(mintedJwt, 'Expected set-auth-jwt header');
      await assertPublicJwksAndVerifyJwt(mintedJwt!, ALICE_ID, ALICE_EMAIL_NORM, '198.51.100.10');

      const counts = await getTableCounts();
      assert.deepEqual(counts, { users: 4, accounts: 5, sessions: 1 });

      const aliceAcc = await testPool.query<{
        id: string;
        accountId: string;
        providerId: string;
        userId: string;
        accessToken: string | null;
        refreshToken: string | null;
        idToken: string | null;
        password: string | null;
      }>(
        `SELECT "id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken", "password"
         FROM "account" WHERE "userId" = $1 ORDER BY "providerId"`,
        [ALICE_ID],
      );
      assert.equal(aliceAcc.rows.length, 2);
      const googleRow = aliceAcc.rows.find((r) => r.providerId === 'google');
      assert.ok(googleRow);
      assert.equal(googleRow!.id, ALICE_GOOGLE_ACC_ID);
      assert.equal(googleRow!.accountId, ALICE_GOOGLE_SUB);
      assert.equal(googleRow!.password, null);
      assert.equal(googleRow!.accessToken, flow.freshAccessToken);
      assert.equal(googleRow!.refreshToken, flow.freshRefreshToken);
      assert.ok(googleRow!.idToken && !OLD_TOKEN_MARKERS.includes(googleRow!.idToken as never));
      for (const oldMarker of OLD_TOKEN_MARKERS) {
        assert.notEqual(googleRow!.accessToken, oldMarker);
        assert.notEqual(googleRow!.refreshToken, oldMarker);
        assert.notEqual(googleRow!.idToken, oldMarker);
      }

      // Replay of the exact same state/code must be rejected with no duplicate rows or session.
      const replayRes = await httpRequestLocal(origin, 'GET', flow.callbackPath, {
        headers: {
          cookie: flow.stateCookieHeader,
          'x-forwarded-for': '198.51.100.10',
        },
      });
      assert.equal(replayRes.status, 302);
      const replayLocation = resolveCallbackLocation(replayRes.headers.location, origin);
      assert.ok(replayLocation.searchParams.get('error'), 'Expected error on replayed OAuth callback');
      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 1 });
    });

    await t.test('Bob (google-only) callback via Vercel rewrite path preserves owner ID and JWT sub', async () => {
      const flow = await startGoogleAndCallback({
        clientIp: '198.51.100.20',
        useVercelRewritePath: true,
        googleProfile: {
          sub: BOB_GOOGLE_SUB,
          email: BOB_EMAIL,
          emailVerified: true,
          name: 'Bob GoogleOnly',
        },
      });

      assert.equal(flow.callbackRes.status, 302);
      const location = resolveCallbackLocation(flow.callbackRes.headers.location, origin);
      assert.equal(location.pathname, '/');
      assert.equal(location.searchParams.get('error'), null);

      const sessionCookie = cookieHeaderFromSetCookies(flow.callbackRes.setCookies);
      assert.ok(sessionCookie.includes('session_token'));

      const sessRes = await httpRequestLocal(origin, 'GET', '/api/auth/get-session', {
        headers: { cookie: sessionCookie, 'x-forwarded-for': '198.51.100.20' },
      });
      assert.equal(sessRes.status, 200);
      const sessBody = JSON.parse(sessRes.body) as { user: { id: string; email: string; name: string } };
      assert.equal(sessBody.user.id, BOB_ID);
      assert.equal(sessBody.user.name, 'Bob GoogleOnly', 'Replace legacy email prefixes from the Google profile');
      assert.equal(sessBody.user.email, BOB_EMAIL);

      const rawJwt = sessRes.headers['set-auth-jwt'];
      const mintedJwt = Array.isArray(rawJwt) ? rawJwt[0] : rawJwt;
      assert.ok(mintedJwt);
      await assertPublicJwksAndVerifyJwt(mintedJwt!, BOB_ID, BOB_EMAIL, '198.51.100.20');

      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 2 });
      const bobAcc = await testPool.query<{ id: string; providerId: string; accountId: string; password: string | null }>(
        `SELECT "id", "providerId", "accountId", "password" FROM "account" WHERE "userId" = $1`,
        [BOB_ID],
      );
      assert.deepEqual(bobAcc.rows, [
        {
          id: BOB_GOOGLE_ACC_ID,
          providerId: 'google',
          accountId: BOB_GOOGLE_SUB,
          password: null,
        },
      ]);
    });

    await t.test('Carol (verified credential-only) same email with different Google provider ID is NOT silently linked', async () => {
      const flow = await startGoogleAndCallback({
        clientIp: '198.51.100.30',
        googleProfile: {
          sub: CAROL_GOOGLE_SUB,
          email: CAROL_EMAIL,
          emailVerified: true,
          name: 'Carol Attacker',
        },
      });

      assert.equal(flow.callbackRes.status, 302);
      const location = resolveCallbackLocation(flow.callbackRes.headers.location, origin);
      assert.equal(location.searchParams.get('error'), 'account_not_linked');
      assert.equal(
        flow.callbackRes.setCookies.some((c) => c.includes('session_token=')),
        false,
      );
      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 2 });

      const carolAcc = await testPool.query<{ providerId: string }>(
        `SELECT "providerId" FROM "account" WHERE "userId" = $1`,
        [CAROL_ID],
      );
      assert.deepEqual(carolAcc.rows, [{ providerId: 'credential' }]);
    });

    await t.test('Dana (unverified credential-only) same email with verified Google claim is NOT silently linked or promoted', async () => {
      const flow = await startGoogleAndCallback({
        clientIp: '198.51.100.40',
        googleProfile: {
          sub: DANA_GOOGLE_SUB,
          email: DANA_EMAIL,
          emailVerified: true,
          name: 'Dana Attacker',
        },
      });

      assert.equal(flow.callbackRes.status, 302);
      const location = resolveCallbackLocation(flow.callbackRes.headers.location, origin);
      assert.equal(location.searchParams.get('error'), 'account_not_linked');
      assert.equal(
        flow.callbackRes.setCookies.some((c) => c.includes('session_token=')),
        false,
      );
      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 2 });

      const danaRow = await testPool.query<{ emailVerified: boolean }>(
        `SELECT "emailVerified" FROM "user" WHERE "id" = $1`,
        [DANA_ID],
      );
      assert.equal(danaRow.rows[0]?.emailVerified, false);
    });

    await t.test('Alice same email with DIFFERENT Google provider ID is NOT silently linked', async () => {
      const flow = await startGoogleAndCallback({
        clientIp: '198.51.100.50',
        googleProfile: {
          sub: ALICE_WRONG_GOOGLE_SUB,
          email: ALICE_EMAIL_NORM,
          emailVerified: true,
          name: 'Alice Imposter',
        },
      });

      assert.equal(flow.callbackRes.status, 302);
      const location = resolveCallbackLocation(flow.callbackRes.headers.location, origin);
      assert.equal(location.searchParams.get('error'), 'account_not_linked');
      assert.equal(
        flow.callbackRes.setCookies.some((c) => c.includes('session_token=')),
        false,
      );
      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 2 });

      const aliceGoogle = await testPool.query<{ id: string; accountId: string }>(
        `SELECT "id", "accountId" FROM "account" WHERE "userId" = $1 AND "providerId" = 'google'`,
        [ALICE_ID],
      );
      assert.deepEqual(aliceGoogle.rows, [
        { id: ALICE_GOOGLE_ACC_ID, accountId: ALICE_GOOGLE_SUB },
      ]);
    });

    await t.test('forged Google idToken is rejected via mocked Google certs JWKS (validation remains active)', async () => {
      const wrongKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const nowSec = Math.floor(Date.now() / 1000);
      const forgedToken = signRs256Jwt(wrongKeys.privateKey, GOOGLE_KEY_ID, {
        iss: 'https://accounts.google.com',
        aud: synthGoogleClientId,
        sub: ALICE_GOOGLE_SUB,
        email: ALICE_EMAIL_NORM,
        email_verified: true,
        name: 'Alice Forged',
        iat: nowSec,
        exp: nowSec + 3600,
      });

      const res = await httpRequestLocal(origin, 'POST', '/api/auth/sign-in/social', {
        headers: {
          'content-type': 'application/json',
          origin,
          'x-forwarded-for': '198.51.100.60',
        },
        body: JSON.stringify({
          provider: 'google',
          idToken: { token: forgedToken },
        }),
      });
      assert.equal(res.status, 401);
      assert.ok(certsFetchCount >= 1, 'Expected Google idToken verifier to fetch mocked certs JWKS');
      assert.deepEqual(await getTableCounts(), { users: 4, accounts: 5, sessions: 2 });
    });

    // Confirm zero unexpected outbound calls and exact mocked token exchange count.
    assert.deepEqual(blockedUrls, []);
    assert.equal(tokenExchangeCount, expectedTokenExchanges);
  } finally {
    globalThis.fetch = savedFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (handlerPoolToClose) {
      await handlerPoolToClose.end().catch(() => {});
    }
    await testPool.end().catch(() => {});
    process.env = savedEnv;
    cluster.stopAndCleanup();
  }
});
