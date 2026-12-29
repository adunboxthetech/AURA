/**
 * Opt-in disposable PostgreSQL + Better Auth + loopback SMTP + loopback FastAPI
 * end-to-end verification for server-side account deletion.
 *
 * Run explicitly from frontend/:
 *   AURA_RUN_LOCAL_PG_ACCOUNT_DELETION_TEST=1 npx tsx --test src/utils/accountDeletionServer.pg.test.ts
 *
 * Safety invariants:
 * - Skips unless AURA_RUN_LOCAL_PG_ACCOUNT_DELETION_TEST=1.
 * - Never reads or writes any real DATABASE_URL / AUTH_DATABASE_URL.
 * - Spawns an isolated local Postgres initdb cluster on 127.0.0.1 with an
 *   ephemeral port and temp directory, then stops and deletes it on teardown.
 * - Uses only synthetic @aura-rehearsal.org addresses, a loopback SMTP sink,
 *   and a loopback mock FastAPI server; zero external network calls or mail.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import {
  ACCOUNT_DELETION_CONFIRM_PATH,
  ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS,
  ACCOUNT_DELETION_REQUEST_PATH,
  getDeletionVerificationIdentifier,
  handleAccountDeletionRequest,
  type AccountDeletionDeps,
} from '../../api/_accountDeletion.ts';
import { buildBetterAuthOptions, getSelfHostedAuth } from '../../api/_auth.ts';
import { loadSelfHostedAuthConfig } from '../../api/_authConfig.ts';
import {
  createAccountDeletionMailSender,
  createSmtpMailSender,
  type ValidSmtpMailConfig,
} from '../../api/_authEmail.ts';
import { getUtcDayBucketKey } from '../../api/_emailGuard.ts';
import handler from '../../api/auth.ts';

const ENABLED = process.env.AURA_RUN_LOCAL_PG_ACCOUNT_DELETION_TEST === '1';
const SKIP_REASON =
  'Set AURA_RUN_LOCAL_PG_ACCOUNT_DELETION_TEST=1 to run disposable local PostgreSQL account deletion verification.';

const TEST_SECRET = randomBytes(32).toString('base64url');
const ORIGIN = 'http://127.0.0.1:3000';
const TEST_DB_NAME = 'aura_acct_del_pg_test';
const SMTP_USER = 'acct-del-sink-user';
const SMTP_PASS = `acct-del-sink-${randomBytes(12).toString('hex')}`;
const SYNTHETIC_PW = 'AccountDelPass!2026';

interface CapturedMail {
  rcptTo: string[];
  raw: string;
  otp: string | null;
}

function findPostgresBin(): string {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@18/bin',
    '/opt/homebrew/bin',
    '/usr/local/opt/postgresql@18/bin',
    '/usr/local/bin',
  ].filter((v): v is string => Boolean(v));
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'initdb')) &&
      fs.existsSync(path.join(dir, 'pg_ctl')) &&
      fs.existsSync(path.join(dir, 'postgres'))
    ) {
      return dir;
    }
  }
  throw new Error('Local PostgreSQL binaries not found.');
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Could not allocate loopback port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startDisposablePgCluster() {
  const pgBin = findPostgresBin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-acct-del-pg-'));
  const dataDir = path.join(tmpDir, 'data');
  const socketDir = path.join(tmpDir, 'sock');
  const logFile = path.join(tmpDir, 'postgres.log');
  fs.mkdirSync(socketDir, { mode: 0o700 });
  const port = await allocateLoopbackPort();
  let started = false;
  let cleaned = false;

  const stopAndCleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (started) {
        spawnSync(path.join(pgBin, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], {
          stdio: 'ignore',
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  try {
    execFileSync(
      path.join(pgBin, 'initdb'),
      ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--locale=C', '--no-sync'],
      { stdio: 'pipe' },
    );
    const opts = `-h 127.0.0.1 -p ${port} -k ${socketDir} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${socketDir} -c max_connections=60 -c fsync=off -c synchronous_commit=off`;
    execFileSync(
      path.join(pgBin, 'pg_ctl'),
      ['-D', dataDir, '-l', logFile, '-o', opts, '-w', 'start'],
      { stdio: 'pipe' },
    );
    started = true;
    const adminPool = new Pool({
      connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres`,
      ssl: false,
      max: 2,
    });
    try {
      await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    } finally {
      await adminPool.end();
    }
    return {
      databaseUrl: `postgresql://postgres@127.0.0.1:${port}/${TEST_DB_NAME}`,
      stopAndCleanup,
    };
  } catch (err) {
    await stopAndCleanup();
    throw err;
  }
}

async function startLocalSmtpSink(expectedUser: string, expectedPass: string) {
  const messages: CapturedMail[] = [];
  const sockets = new Set<net.Socket>();
  const expectedPlainToken = Buffer.from(`\0${expectedUser}\0${expectedPass}`, 'utf8').toString('base64');
  let failNext = false;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let lineBuffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let rcptTo: string[] = [];
    let authenticated = false;
    let awaitingPlain = false;
    const send = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    send('220 127.0.0.1 ESMTP acct-del-sink');
    socket.on('data', (chunk) => {
      lineBuffer += chunk.toString('utf8');
      while (true) {
        const idx = lineBuffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = lineBuffer.slice(0, idx);
        lineBuffer = lineBuffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            if (failNext) {
              failNext = false;
              dataLines = [];
              rcptTo = [];
              send('451 4.3.0 Temporary sink failure');
              continue;
            }
            const raw = dataLines.join('\r\n');
            const m = /\b([0-9]{6})\b/.exec(raw);
            messages.push({ rcptTo: [...rcptTo], raw, otp: m ? m[1] : null });
            dataLines = [];
            rcptTo = [];
            send('250 2.0.0 Ok');
            continue;
          }
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          continue;
        }
        if (awaitingPlain) {
          awaitingPlain = false;
          if (line.trim() === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 OK');
          } else {
            send('535 5.7.8 Auth failed');
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          send('250-127.0.0.1');
          send('250-AUTH PLAIN');
          send('250 OK');
        } else if (upper.startsWith('AUTH PLAIN')) {
          const tok = line.slice('AUTH PLAIN'.length).trim();
          if (!tok) {
            awaitingPlain = true;
            send('334 ');
          } else if (tok === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 OK');
          } else {
            send('535 5.7.8 Auth failed');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          if (!authenticated) {
            send('530 Auth required');
            continue;
          }
          rcptTo = [];
          send('250 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          rcptTo.push(line.slice('RCPT TO:'.length).trim());
          send('250 OK');
        } else if (upper === 'DATA') {
          inData = true;
          send('354 End with .');
        } else if (upper === 'QUIT') {
          send('221 Bye');
          socket.end();
        } else {
          send('250 OK');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    port: addr.port,
    messages,
    failNextSend: () => {
      failNext = true;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

async function startMockFastApiServer() {
  const workspacesByOwner = new Map<string, Set<string>>();
  const deleteCalls: Array<{ owner: string; id: string }> = [];
  const listCalls: Array<{ owner: string; token: string }> = [];
  let failDeleteIds = new Set<string>();
  let keepAfterDeleteIds = new Set<string>();
  let onDeleteHook: ((owner: string, id: string) => Promise<void>) | null = null;

  const server = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token || token.split('.').length !== 3) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: 'Missing JWT' } }));
      return;
    }
    const payload = decodeJwtPayload(token);
    const owner = String(payload.sub ?? '');
    if (!owner || owner === '__demo__') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INVALID_AUTH_SUBJECT', message: 'Bad sub' } }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/workspaces') {
      listCalls.push({ owner, token });
      const ids = Array.from(workspacesByOwner.get(owner) ?? []);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: ids.map((id) => ({ id, is_demo: false })) }));
      return;
    }
    const m = /^\/api\/workspaces\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && m) {
      const id = decodeURIComponent(m[1]);
      deleteCalls.push({ owner, id });
      if (onDeleteHook) {
        await onDeleteHook(owner, id);
      }
      if (failDeleteIds.has(id)) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: 'boom' } }));
        return;
      }
      if (!keepAfterDeleteIds.has(id)) {
        workspacesByOwner.get(owner)?.delete(id);
      }
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    apiBaseUrl: `http://127.0.0.1:${addr.port}/api`,
    workspacesByOwner,
    deleteCalls,
    listCalls,
    setFailDeleteIds: (ids: string[]) => {
      failDeleteIds = new Set(ids);
    },
    setKeepAfterDeleteIds: (ids: string[]) => {
      keepAfterDeleteIds = new Set(ids);
    },
    setOnDeleteHook: (fn: ((owner: string, id: string) => Promise<void>) | null) => {
      onDeleteHook = fn;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function cookieHeaderFromSetCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
  return cookies.map((c) => c.split(';', 1)[0]).join('; ');
}

function makeResCollector() {
  const headers: Record<string, string | string[]> = {};
  const chunks: Buffer[] = [];
  let status = 200;
  const res = {
    get statusCode() {
      return status;
    },
    set statusCode(code: number) {
      status = code;
    },
    headersSent: false,
    setHeader(name: string, value: string | string[]) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: Buffer | string) {
      res.headersSent = true;
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
    },
    destroy() {
      res.headersSent = true;
    },
  };
  return {
    res: res as unknown as ServerResponse,
    done: () => ({
      status,
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
      json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
    }),
  };
}

test(
  'local PostgreSQL + Better Auth + SMTP + FastAPI end-to-end account deletion',
  { skip: ENABLED ? false : SKIP_REASON },
  async (t) => {
    const pg = await startDisposablePgCluster();
    const sink = await startLocalSmtpSink(SMTP_USER, SMTP_PASS);
    const fastApi = await startMockFastApiServer();
    const pool = new Pool({ connectionString: pg.databaseUrl, ssl: false, max: 10 });

    const loaded = loadSelfHostedAuthConfig({
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: ORIGIN,
      AUTH_DATABASE_URL: pg.databaseUrl,
      GOOGLE_CLIENT_ID: '123456789-pg-synthetic.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'GOCSPX-pg-synthetic-secret',
      AUTH_ENABLE_EMAIL_PASSWORD: 'true',
      AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
      AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true',
      AUTH_EMAIL_DAILY_LIMIT: '80',
      AUTH_SMTP_HOST: '127.0.0.1',
      AUTH_SMTP_PORT: String(sink.port),
      AUTH_SMTP_USER: SMTP_USER,
      AUTH_SMTP_PASS: SMTP_PASS,
      AUTH_SMTP_FROM: 'AURA PgTest <noreply@aura-rehearsal.org>',
    });
    assert.equal(loaded.ok, true);
    if (!loaded.ok) throw new Error('Config failed');
    const config = loaded.config;
    assert.equal(config.mail.enabled, true);

    const authMailSender = createSmtpMailSender(config.mail as ValidSmtpMailConfig);
    const delMailSender = createAccountDeletionMailSender(config.mail as ValidSmtpMailConfig);
    const auth = betterAuth(buildBetterAuthOptions(config, pool, { mailSender: authMailSender }));

    const plan = await getMigrations(auth.options);
    await plan.runMigrations();

    const invokeDeletion = async (
      pathname: string,
      cookie: string,
      body: Record<string, unknown>,
      opts?: { origin?: string; ip?: string; deps?: Partial<AccountDeletionDeps> },
    ) => {
      const payload = JSON.stringify(body);
      const reqHeaders: Record<string, string> = {
        origin: opts?.origin ?? ORIGIN,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        cookie,
        'x-forwarded-for': opts?.ip ?? '203.0.113.50',
      };
      const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage & {
        method: string;
        url: string;
        headers: Record<string, string>;
      };
      req.method = 'POST';
      req.url = pathname;
      req.headers = reqHeaders;
      const webHeaders = new Headers();
      for (const [k, v] of Object.entries(reqHeaders)) webHeaders.set(k, v);
      const { res, done } = makeResCollector();
      await handleAccountDeletionRequest({
        req,
        res,
        pathname,
        resolvedOrigin: ORIGIN,
        webHeaders,
        auth,
        config,
        pool,
        deps: {
          env: { VITE_API_BASE_URL: fastApi.apiBaseUrl },
          mailSender: delMailSender,
          ...opts?.deps,
        },
      });
      return done();
    };

    const seedCredentialUser = async (id: string, email: string, emailVerified = true) => {
      const ctx = await auth.$context;
      const hash = await ctx.password.hash(SYNTHETIC_PW);
      await pool.query(
        `INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, NOW(), NOW())`,
        [id, email, emailVerified, 'Pg Test Student'],
      );
      await pool.query(
        `INSERT INTO "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         VALUES ($1, $2, 'credential', $2, $3, NOW(), NOW())`,
        [`acct-${id}`, id, hash],
      );
    };

    const signInCredential = async (email: string, ip = '203.0.113.10'): Promise<string> => {
      const res = await auth.handler(
        new Request(`${ORIGIN}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'x-forwarded-for': ip,
          },
          body: JSON.stringify({ email, password: SYNTHETIC_PW }),
        }),
      );
      assert.equal(res.status, 200);
      const cookie = cookieHeaderFromSetCookie(res);
      assert.ok(cookie.length > 0);
      return cookie;
    };

    const seedGoogleUserSession = async (id: string, email: string) => {
      const ctx = await auth.$context;
      await pool.query(
        `INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
         VALUES ($1, $2, true, 'Google Student', NOW(), NOW())`,
        [id, email],
      );
      await pool.query(
        `INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
         VALUES ($1, $2, 'google', $3, NOW(), NOW())`,
        [`acct-g-${id}`, `google-sub-${id}`, id],
      );
      const session = await ctx.internalAdapter.createSession(id);
      const { createHmac } = await import('node:crypto');
      const found = await ctx.internalAdapter.findSession(session.token);
      assert.ok(found);
      // Sign cookie using Better Auth's exact HMAC-SHA256 base64 format.
      const sig = createHmac('sha256', TEST_SECRET)
        .update(session.token)
        .digest('base64');
      const cookieToken = `${ctx.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${sig}`)}`;
      return { cookie: cookieToken, sessionId: session.id };
    };

    const resetRateLimits = async () => {
      await pool.query(`DELETE FROM "rateLimit"`);
    };

    try {
      await t.test('password user full deletion cleans workspaces, sessions, accounts, exact verifications, and preserves bystander data', async () => {
        await resetRateLimits();
        sink.messages.length = 0;
        fastApi.deleteCalls.length = 0;
        const userId = 'pg-del-pw-001';
        const email = 'pw-del-001@aura-rehearsal.org';
        const bystanderId = 'pg-bystander-001';
        const bystanderEmail = 'bystander@aura-rehearsal.org';
        const ws1 = randomUUID();
        const ws2 = randomUUID();

        await seedCredentialUser(userId, email);
        await seedCredentialUser(bystanderId, bystanderEmail);
        fastApi.workspacesByOwner.set(userId, new Set([ws1, ws2]));
        fastApi.workspacesByOwner.set(bystanderId, new Set([randomUUID()]));

        // Seed unrelated verification rows (must NOT be touched) and target email-linked OTP rows (must be removed)
        await pool.query(
          `INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
           VALUES
             ($1, $2, 'hash:0', NOW() + INTERVAL '5 minutes', NOW(), NOW()),
             ($3, $4, 'hash:0', NOW() + INTERVAL '5 minutes', NOW(), NOW()),
             ($5, $6, 'other-hash:0', NOW() + INTERVAL '5 minutes', NOW(), NOW())`,
          [
            randomUUID(),
            `email-verification-otp-${email}`,
            randomUUID(),
            `forget-password-otp-${email}`,
            randomUUID(),
            `email-verification-otp-${bystanderEmail}`,
          ],
        );

        const sessionA = await signInCredential(email, '203.0.113.11');
        const sessionB = await signInCredential(email, '203.0.113.12');

        // Confirm without prior request fails closed
        const noProof = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, sessionA, {
          email,
          code: '123456',
          confirmation: 'DELETE',
        });
        assert.equal(noProof.status, 400);
        assert.equal(fastApi.deleteCalls.length, 0);

        // Request deletion OTP
        const reqRes = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, sessionA, { email });
        assert.equal(reqRes.status, 200);
        assert.deepEqual(reqRes.json(), { ok: true });
        assert.equal(sink.messages.length, 1);
        const otp = sink.messages[0].otp!;
        assert.match(otp, /^[0-9]{6}$/);
        assert.match(sink.messages[0].raw, /permanently delete/i);
        assert.match(sink.messages[0].raw, /never share this code/i);

        // Stored verification row is hashed (never plaintext OTP), bound to purpose, expires in ~10m
        const ident = getDeletionVerificationIdentifier(TEST_SECRET, userId);
        const storedRow = await pool.query<{
          value: string;
          ttl_seconds: number;
        }>(
          `SELECT value, EXTRACT(EPOCH FROM ("expiresAt" - "createdAt"))::int AS ttl_seconds
           FROM "verification" WHERE identifier = $1`,
          [ident],
        );
        assert.equal(storedRow.rowCount, 1);
        assert.ok(!storedRow.rows[0].value.includes(otp));
        assert.equal(storedRow.rows[0].ttl_seconds, ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS);

        // Purpose separation: account deletion OTP cannot verify email or reset password via Better Auth
        const misuseVerify = await auth.handler(
          new Request(`${ORIGIN}/api/auth/email-otp/verify-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
            body: JSON.stringify({ email, otp }),
          }),
        );
        assert.equal(misuseVerify.status, 400);

        // Better Auth rejects 'account-deletion' type on generic send-verification-otp
        const misuseSend = await auth.handler(
          new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
            body: JSON.stringify({ email, type: 'account-deletion' }),
          }),
        );
        assert.equal(misuseSend.status, 400);

        // Session binding: session B of the same user cannot use session A's code
        const wrongSession = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, sessionB, {
          email,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(wrongSession.status, 400);
        assert.equal(wrongSession.json().code, 'INVALID_DELETION_CODE');

        // Confirm with session A succeeds and deletes both workspaces + all sessions + accounts + user
        const confirmRes = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, sessionA, {
          email,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(confirmRes.status, 200);
        assert.deepEqual(confirmRes.json(), { ok: true });
        assert.ok(Array.isArray(confirmRes.headers['set-cookie']));
        assert.ok(
          (confirmRes.headers['set-cookie'] as string[]).some((c) =>
            c.startsWith('better-auth.session_token=; '),
          ),
        );

        // Verify JWT issued to FastAPI matched exact owner_id, iss, aud
        assert.ok(fastApi.listCalls.length >= 2);
        const jwtPayload = decodeJwtPayload(fastApi.listCalls[0].token);
        assert.equal(jwtPayload.sub, userId);
        assert.equal(jwtPayload.iss, ORIGIN);
        assert.equal(jwtPayload.aud, ORIGIN);

        // All target auth rows deleted
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 0);
        assert.equal((await pool.query(`SELECT 1 FROM "account" WHERE "userId" = $1`, [userId])).rowCount, 0);
        assert.equal((await pool.query(`SELECT 1 FROM "session" WHERE "userId" = $1`, [userId])).rowCount, 0);
        assert.equal(
          (
            await pool.query(
              `SELECT 1 FROM "verification" WHERE identifier = ANY($1::text[])`,
              [[ident, `email-verification-otp-${email}`, `forget-password-otp-${email}`]],
            )
          ).rowCount,
          0,
        );
        assert.equal(fastApi.workspacesByOwner.get(userId)?.size, 0);

        // Bystander completely untouched
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [bystanderId])).rowCount, 1);
        assert.equal(
          (
            await pool.query(`SELECT 1 FROM "verification" WHERE identifier = $1`, [
              `email-verification-otp-${bystanderEmail}`,
            ])
          ).rowCount,
          1,
        );
        assert.equal(fastApi.workspacesByOwner.get(bystanderId)?.size, 1);

        // Replay of old session returns null session & 401 on deletion
        const replay = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, sessionA, {
          email,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(replay.status, 401);
      });

      await t.test('Google-only user can request OTP and permanently delete account', async () => {
        await resetRateLimits();
        sink.messages.length = 0;
        const googleUserId = 'pg-del-google-001';
        const googleEmail = 'google-del-001@aura-rehearsal.org';
        const wsG = randomUUID();
        fastApi.workspacesByOwner.set(googleUserId, new Set([wsG]));

        const { cookie } = await seedGoogleUserSession(googleUserId, googleEmail);
        const reqRes = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, {
          email: googleEmail,
        });
        assert.equal(reqRes.status, 200);
        const otp = sink.messages[0].otp!;

        const cfmRes = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email: googleEmail,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(cfmRes.status, 200);
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [googleUserId])).rowCount, 0);
        assert.equal((await pool.query(`SELECT 1 FROM "account" WHERE "userId" = $1`, [googleUserId])).rowCount, 0);
        assert.equal(fastApi.workspacesByOwner.get(googleUserId)?.size, 0);
      });

      await t.test('wrong code lockout, expiry, cross-user mismatch, quotas, and SMTP failure rollback', async () => {
        await resetRateLimits();
        sink.messages.length = 0;
        const userId = 'pg-del-lock-001';
        const email = 'lock-001@aura-rehearsal.org';
        const otherId = 'pg-del-other-001';
        const otherEmail = 'other-001@aura-rehearsal.org';
        await seedCredentialUser(userId, email);
        await seedCredentialUser(otherId, otherEmail);
        const cookie = await signInCredential(email, '203.0.113.21');
        const otherCookie = await signInCredential(otherEmail, '203.0.113.22');

        // Email mismatch does not send mail or touch victim
        const mismatch = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, otherCookie, { email });
        assert.equal(mismatch.status, 403);
        assert.equal(sink.messages.length, 0);

        // SMTP send failure deletes challenge and returns 503
        sink.failNextSend();
        const smtpFail = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email });
        assert.equal(smtpFail.status, 503);
        assert.equal(smtpFail.json().code, 'EMAIL_SEND_FAILED');
        assert.equal(
          (
            await pool.query(`SELECT 1 FROM "verification" WHERE identifier = $1`, [
              getDeletionVerificationIdentifier(TEST_SECRET, userId),
            ])
          ).rowCount,
          0,
        );

        // Reset cooldown, issue real OTP
        await resetRateLimits();
        assert.equal((await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email })).status, 200);
        const otp = sink.messages[0].otp!;
        const wrongOtp = otp === '000000' ? '999999' : '000000';

        // Shared 60s cooldown blocks immediate second request
        const cooldown = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email });
        assert.equal(cooldown.status, 429);
        assert.equal(cooldown.json().code, 'EMAIL_RATE_LIMITED');
        assert.ok(Number(cooldown.headers['retry-after']) >= 1);

        // Other user cannot confirm with victim's OTP
        const crossUser = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, otherCookie, {
          email: otherEmail,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(crossUser.status, 400);

        // 4 wrong guesses -> 400, 5th -> 429 lockout, 6th even with RIGHT code -> 429
        for (let i = 0; i < 4; i += 1) {
          const r = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
            email,
            code: wrongOtp,
            confirmation: 'DELETE',
          });
          assert.equal(r.status, 400);
        }
        const fifth = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: wrongOtp,
          confirmation: 'DELETE',
        });
        assert.equal(fifth.status, 429);
        assert.equal(fifth.json().code, 'TOO_MANY_ATTEMPTS');
        assert.ok(Number(fifth.headers['retry-after']) >= 1);

        const sixthRight = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: otp,
          confirmation: 'DELETE',
        });
        assert.equal(sixthRight.status, 429);
        assert.equal(sixthRight.json().code, 'TOO_MANY_ATTEMPTS');

        // Expired OTP rejected
        await resetRateLimits();
        sink.messages.length = 0;
        assert.equal((await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email })).status, 200);
        const expOtp = sink.messages[0].otp!;
        await pool.query(
          `UPDATE "verification" SET "expiresAt" = NOW() - INTERVAL '1 minute' WHERE identifier = $1`,
          [getDeletionVerificationIdentifier(TEST_SECRET, userId)],
        );
        const expRes = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: expOtp,
          confirmation: 'DELETE',
        });
        assert.equal(expRes.status, 400);
        assert.equal(expRes.json().code, 'DELETION_CODE_EXPIRED');

        // Global daily budget exhaustion blocks identically with 429 + Retry-After
        await resetRateLimits();
        const dayKey = getUtcDayBucketKey();
        await pool.query(
          `INSERT INTO "rateLimit" (id, key, count, "lastRequest") VALUES ($1, $2, 80, $3)`,
          [randomUUID(), dayKey, Date.now()],
        );
        const dailyBlocked = await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email });
        assert.equal(dailyBlocked.status, 429);
        assert.equal(dailyBlocked.json().code, 'EMAIL_DAILY_LIMIT_REACHED');
        assert.ok(Number(dailyBlocked.headers['retry-after']) >= 1);

        // User still completely intact
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 1);
      });

      await t.test('partial cleanup failure fails closed, burns OTP, concurrent confirm returns 409, and retry succeeds', async () => {
        await resetRateLimits();
        sink.messages.length = 0;
        const userId = 'pg-del-partial-001';
        const email = 'partial-001@aura-rehearsal.org';
        const ws1 = randomUUID();
        const ws2 = randomUUID();
        await seedCredentialUser(userId, email);
        fastApi.workspacesByOwner.set(userId, new Set([ws1, ws2]));
        const cookie = await signInCredential(email, '203.0.113.31');

        // 1. Concurrent confirm race: pause first DELETE and ensure second confirm gets 409 DELETION_IN_PROGRESS
        assert.equal((await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email })).status, 200);
        const raceOtp = sink.messages[0].otp!;
        let releaseFirst!: () => void;
        let firstEntered!: () => void;
        const enteredPromise = new Promise<void>((resolve) => {
          firstEntered = resolve;
        });
        const gatePromise = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        fastApi.setOnDeleteHook(async () => {
          firstEntered();
          await gatePromise;
        });
        fastApi.setFailDeleteIds([ws2]);

        const firstPromise = invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: raceOtp,
          confirmation: 'DELETE',
        });
        await enteredPromise;

        const concurrent = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: raceOtp,
          confirmation: 'DELETE',
        });
        assert.equal(concurrent.status, 409);
        assert.equal(concurrent.json().code, 'DELETION_IN_PROGRESS');

        releaseFirst();
        const firstRes = await firstPromise;
        fastApi.setOnDeleteHook(null);
        fastApi.setFailDeleteIds([]);

        assert.equal(firstRes.status, 503);
        assert.equal(firstRes.json().code, 'WORKSPACE_CLEANUP_FAILED');
        assert.equal((firstRes.json().error as { retryable: boolean }).retryable, true);
        assert.equal(firstRes.headers['set-cookie'], undefined);
        // User intact, ws1 deleted, ws2 still present
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 1);
        assert.equal(fastApi.workspacesByOwner.get(userId)?.has(ws2), true);

        // Old OTP is strictly one-use (cannot be replayed after partial failure)
        const replayAfterFail = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: raceOtp,
          confirmation: 'DELETE',
        });
        assert.equal(replayAfterFail.status, 400);

        // 2. Recheck non-empty fails closed with 409
        await resetRateLimits();
        sink.messages.length = 0;
        assert.equal((await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email })).status, 200);
        const recheckOtp = sink.messages[0].otp!;
        fastApi.setKeepAfterDeleteIds([ws2]);
        const recheckFail = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: recheckOtp,
          confirmation: 'DELETE',
        });
        fastApi.setKeepAfterDeleteIds([]);
        assert.equal(recheckFail.status, 409);
        assert.equal(recheckFail.json().code, 'WORKSPACE_CLEANUP_INCOMPLETE');
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 1);

        // 3. Final retry with fresh OTP succeeds and finishes account deletion
        await resetRateLimits();
        sink.messages.length = 0;
        assert.equal((await invokeDeletion(ACCOUNT_DELETION_REQUEST_PATH, cookie, { email })).status, 200);
        const finalOtp = sink.messages[0].otp!;
        const finalRes = await invokeDeletion(ACCOUNT_DELETION_CONFIRM_PATH, cookie, {
          email,
          code: finalOtp,
          confirmation: 'DELETE',
        });
        assert.equal(finalRes.status, 200);
        assert.equal(fastApi.workspacesByOwner.get(userId)?.size, 0);
        assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 0);
      });

      await t.test('Better Auth PG schema columns match queries, >100 spaces delete cleanly, and top-level api/auth.ts rewrite works end-to-end', async () => {
        // 1. Assert exact Better Auth Postgres columns used by _accountDeletion.ts
        const colRows = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
          `SELECT table_name, column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name IN ('user', 'session', 'account', 'verification', 'rateLimit', 'jwks')`,
        );
        const byTable = new Map<string, Set<string>>();
        for (const r of colRows.rows) {
          if (!byTable.has(r.table_name)) byTable.set(r.table_name, new Set());
          byTable.get(r.table_name)!.add(r.column_name);
        }
        for (const [tbl, cols] of [
          ['user', ['id', 'email', 'emailVerified']],
          ['session', ['id', 'userId', 'expiresAt']],
          ['account', ['userId', 'providerId']],
          ['verification', ['id', 'identifier', 'value', 'expiresAt', 'createdAt', 'updatedAt']],
          ['rateLimit', ['id', 'key', 'count', 'lastRequest']],
        ] as const) {
          const present = byTable.get(tbl);
          assert.ok(present, `missing table ${tbl}`);
          for (const col of cols) {
            assert.ok(present.has(col), `missing column ${tbl}.${col}`);
          }
        }

        // 2. Owner with 120 spaces deletes via actual top-level api/auth.ts handler using Vercel rewrite URL
        await resetRateLimits();
        sink.messages.length = 0;
        const userId = 'pg-del-many-001';
        const email = 'many-001@aura-rehearsal.org';
        const manySpaces = Array.from({ length: 120 }, () => randomUUID());
        await seedCredentialUser(userId, email);
        fastApi.workspacesByOwner.set(userId, new Set(manySpaces));

        const savedEnv = { ...process.env };
        try {
          process.env.BETTER_AUTH_SECRET = TEST_SECRET;
          process.env.BETTER_AUTH_URL = ORIGIN;
          process.env.AUTH_DATABASE_URL = pg.databaseUrl;
          process.env.GOOGLE_CLIENT_ID = '123456789-pg-synthetic.apps.googleusercontent.com';
          process.env.GOOGLE_CLIENT_SECRET = 'GOCSPX-pg-synthetic-secret';
          process.env.AUTH_ENABLE_EMAIL_PASSWORD = 'true';
          process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'true';
          process.env.AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP = 'true';
          process.env.AUTH_EMAIL_DAILY_LIMIT = '80';
          process.env.AUTH_SMTP_HOST = '127.0.0.1';
          process.env.AUTH_SMTP_PORT = String(sink.port);
          process.env.AUTH_SMTP_USER = SMTP_USER;
          process.env.AUTH_SMTP_PASS = SMTP_PASS;
          process.env.AUTH_SMTP_FROM = 'AURA PgTest <noreply@aura-rehearsal.org>';
          process.env.VITE_API_BASE_URL = fastApi.apiBaseUrl;

          const callTopLevel = async (
            url: string,
            cookie: string,
            body: Record<string, unknown>,
          ) => {
            const payload = JSON.stringify(body);
            const req = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage & {
              method: string;
              url: string;
              headers: Record<string, string>;
            };
            req.method = 'POST';
            req.url = url;
            req.headers = {
              origin: ORIGIN,
              'content-type': 'application/json',
              'sec-fetch-site': 'same-origin',
              'x-forwarded-proto': 'http',
              'x-forwarded-host': '127.0.0.1:3000',
              cookie,
              'x-forwarded-for': '203.0.113.99',
            };
            const { res, done } = makeResCollector();
            await handler(req, res);
            return done();
          };

          // Missing VITE_API_BASE_URL fails closed with 503 before sending mail
          delete process.env.VITE_API_BASE_URL;
          const cookie = await signInCredential(email, '203.0.113.41');
          const noApiRes = await callTopLevel(
            '/api/auth?__aura_auth_path=account-deletion%2Frequest',
            cookie,
            { email },
          );
          assert.equal(noApiRes.status, 503);
          assert.equal(noApiRes.json().code, 'WORKSPACE_CLEANUP_NOT_CONFIGURED');
          assert.equal(sink.messages.length, 0);

          // Missing BETTER_AUTH_SECRET fails closed with 503
          process.env.VITE_API_BASE_URL = fastApi.apiBaseUrl;
          delete process.env.BETTER_AUTH_SECRET;
          const noSecretRes = await callTopLevel(
            '/api/auth?__aura_auth_path=account-deletion%2Frequest',
            cookie,
            { email },
          );
          assert.equal(noSecretRes.status, 503);
          assert.equal(noSecretRes.json().code, 'AUTH_NOT_CONFIGURED');
          process.env.BETTER_AUTH_SECRET = TEST_SECRET;

          // Real rewrite request + confirm via top-level handler deletes all 120 spaces + user
          const reqRes = await callTopLevel(
            '/api/auth?__aura_auth_path=account-deletion%2Frequest',
            cookie,
            { email },
          );
          assert.equal(reqRes.status, 200);
          assert.deepEqual(reqRes.json(), { ok: true });
          const otp = sink.messages[0].otp!;

          const cfmRes = await callTopLevel(
            '/api/auth?__aura_auth_path=account-deletion%2Fconfirm',
            cookie,
            { email, code: otp, confirmation: 'DELETE' },
          );
          assert.equal(cfmRes.status, 200);
          assert.deepEqual(cfmRes.json(), { ok: true });
          assert.equal(fastApi.workspacesByOwner.get(userId)?.size, 0);
          assert.equal((await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [userId])).rowCount, 0);
          assert.equal((await pool.query(`SELECT 1 FROM "session" WHERE "userId" = $1`, [userId])).rowCount, 0);
        } finally {
          const cached = getSelfHostedAuth();
          if (cached.ok) await cached.pool.end().catch(() => {});
          process.env = savedEnv;
        }
      });
    } finally {
      authMailSender.close();
      delMailSender.close();
      await pool.end().catch(() => {});
      await fastApi.close();
      await sink.close();
      await pg.stopAndCleanup();
    }
  },
);
