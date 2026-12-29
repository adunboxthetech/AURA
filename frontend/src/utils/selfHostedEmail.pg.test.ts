/**
 * Opt-in reproducible PostgreSQL 18 + Better Auth + loopback SMTP verification.
 *
 * Run explicitly from frontend/:
 *   AURA_RUN_LOCAL_PG_EMAIL_TEST=1 npx tsx --test src/utils/selfHostedEmail.pg.test.ts
 *
 * Safety invariants:
 * - Skips unless AURA_RUN_LOCAL_PG_EMAIL_TEST=1.
 * - Never reads or writes any provided DATABASE_URL / AUTH_DATABASE_URL.
 * - Spawns an isolated Homebrew PostgreSQL 18 initdb cluster on 127.0.0.1 with
 *   a unique ephemeral port and private temp directory, then stops it and
 *   deletes the temp directory on teardown.
 * - Uses only synthetic @aura-rehearsal.org addresses and an in-process
 *   loopback SMTP sink; zero external network calls or mail delivery.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { buildBetterAuthOptions } from '../../api/_auth.ts';
import { loadSelfHostedAuthConfig } from '../../api/_authConfig.ts';
import {
  createSmtpMailSender,
  type ValidSmtpMailConfig,
} from '../../api/_authEmail.ts';
import {
  EMAIL_COOLDOWN_WINDOW_SECONDS,
  EMAIL_HOURLY_MAX,
  checkDailySendBudget,
  consumeDailySendBudget,
  enforceRecipientEmailLimits,
  getUtcDayBucketKey,
  hashRecipientKey,
  type MinimalRateLimitAdapter,
} from '../../api/_emailGuard.ts';
import handler from '../../api/auth.ts';

const ENABLED = process.env.AURA_RUN_LOCAL_PG_EMAIL_TEST === '1';
const SKIP_REASON =
  'Set AURA_RUN_LOCAL_PG_EMAIL_TEST=1 to run disposable local PostgreSQL 18 email verification.';

const TEST_SECRET = randomBytes(32).toString('base64url');
const SYNTHETIC_SENDER = 'AURA Auth Test <noreply@aura-rehearsal.org>';
const SYNTHETIC_USER_ID = 'orig-neon-owner-pg-0001';
const SYNTHETIC_EMAIL = 'pg-student@aura-rehearsal.org';
const SYNTHETIC_INITIAL_PW = 'InitialPgPass!2026';
const SYNTHETIC_NEW_PW = 'RotatedPgPass!2026';
const TEST_DB_NAME = 'aura_email_pg_test';
const SMTP_USER = 'pg-sink-user';
const SMTP_PASS = `pg-sink-${randomBytes(12).toString('hex')}`;

interface CapturedMail {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  authMechanismsUsed: string[];
  otp: string | null;
}

interface LocalPgCluster {
  pgBin: string;
  tmpDir: string;
  dataDir: string;
  socketDir: string;
  host: string;
  port: number;
  databaseUrl: string;
  stopAndCleanup(): Promise<void>;
}

function findPostgres18Bin(): string {
  const candidates = [
    process.env.PG_BIN,
    '/opt/homebrew/opt/postgresql@18/bin',
    '/usr/local/opt/postgresql@18/bin',
  ].filter((v): v is string => Boolean(v));

  try {
    const brewPrefix = execFileSync('brew', ['--prefix', 'postgresql@18'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (brewPrefix) candidates.push(path.join(brewPrefix, 'bin'));
  } catch {
    // Homebrew prefix lookup optional if direct path exists.
  }

  for (const dir of candidates) {
    const initdb = path.join(dir, 'initdb');
    const pgCtl = path.join(dir, 'pg_ctl');
    const postgres = path.join(dir, 'postgres');
    if (
      fs.existsSync(initdb) &&
      fs.existsSync(pgCtl) &&
      fs.existsSync(postgres)
    ) {
      return dir;
    }
  }
  throw new Error('Homebrew postgresql@18 binaries not found.');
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

async function startDisposablePg18Cluster(): Promise<LocalPgCluster> {
  const pgBin = findPostgres18Bin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-email-pg-'));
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
    } catch {
      // Best-effort shutdown before removing temp cluster.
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
        '-A',
        'trust',
        '--encoding=UTF8',
        '--locale=C',
        '--no-sync',
      ],
      { stdio: 'pipe' },
    );

    const opts = [
      `-h 127.0.0.1`,
      `-p ${port}`,
      `-k ${socketDir}`,
      `-c listen_addresses=127.0.0.1`,
      `-c unix_socket_directories=${socketDir}`,
      `-c max_connections=60`,
      `-c fsync=off`,
      `-c synchronous_commit=off`,
    ].join(' ');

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
      pgBin,
      tmpDir,
      dataDir,
      socketDir,
      host: '127.0.0.1',
      port,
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
  const expectedPlainToken = Buffer.from(
    `\0${expectedUser}\0${expectedPass}`,
    'utf8',
  ).toString('base64');

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let lineBuffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let mailFrom = '';
    let rcptTo: string[] = [];
    let authenticated = false;
    const authMechanismsUsed: string[] = [];
    let awaitingAuthPlainNext = false;

    const send = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    send('220 127.0.0.1 ESMTP local-pg-sink');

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
            const raw = dataLines.join('\r\n');
            const otpMatch = /\b([0-9]{6})\b/.exec(raw);
            messages.push({
              mailFrom,
              rcptTo: [...rcptTo],
              raw,
              authMechanismsUsed: [...authMechanismsUsed],
              otp: otpMatch ? otpMatch[1] : null,
            });
            dataLines = [];
            mailFrom = '';
            rcptTo = [];
            send('250 2.0.0 Ok: queued locally');
            continue;
          }
          dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          continue;
        }

        if (awaitingAuthPlainNext) {
          awaitingAuthPlainNext = false;
          if (line.trim() === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication credentials invalid');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          send('250-127.0.0.1');
          send('250-AUTH PLAIN');
          send('250 OK');
        } else if (upper.startsWith('AUTH PLAIN')) {
          authMechanismsUsed.push('PLAIN');
          const token = line.slice('AUTH PLAIN'.length).trim();
          if (!token) {
            awaitingAuthPlainNext = true;
            send('334 ');
          } else if (token === expectedPlainToken) {
            authenticated = true;
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication credentials invalid');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          if (!authenticated) {
            send('530 5.7.0 Authentication required');
            continue;
          }
          mailFrom = line.slice('MAIL FROM:'.length).trim();
          rcptTo = [];
          send('250 2.1.0 Ok');
        } else if (upper.startsWith('RCPT TO:')) {
          rcptTo.push(line.slice('RCPT TO:'.length).trim());
          send('250 2.1.5 Ok');
        } else if (upper === 'DATA') {
          inData = true;
          dataLines = [];
          send('354 End data with <CR><LF>.<CR><LF>');
        } else if (upper === 'RSET') {
          mailFrom = '';
          rcptTo = [];
          dataLines = [];
          inData = false;
          send('250 2.0.0 Ok');
        } else if (upper === 'NOOP') {
          send('250 2.0.0 Ok');
        } else if (upper === 'QUIT') {
          send('221 2.0.0 Bye');
          socket.end();
        } else {
          send('502 5.5.2 Command not implemented');
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    host: '127.0.0.1',
    port: addr.port,
    messages,
    clear() {
      messages.length = 0;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function extractCookies(response: Response): string {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function makeEnv(
  databaseUrl: string,
  smtpHost: string,
  smtpPort: number,
  dailyLimit: number,
): Record<string, string> {
  return {
    BETTER_AUTH_SECRET: TEST_SECRET,
    BETTER_AUTH_URL: 'http://127.0.0.1:3000',
    AUTH_DATABASE_URL: databaseUrl,
    GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-not-real',
    AUTH_ENABLE_EMAIL_PASSWORD: 'true',
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_SMTP_HOST: smtpHost,
    AUTH_SMTP_PORT: String(smtpPort),
    AUTH_SMTP_USER: SMTP_USER,
    AUTH_SMTP_PASS: SMTP_PASS,
    AUTH_SMTP_FROM: SYNTHETIC_SENDER,
    AUTH_EMAIL_ALLOW_INSECURE_LOCAL_SMTP: 'true',
    AUTH_EMAIL_DAILY_LIMIT: String(dailyLimit),
  };
}

function invokeHandler(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const reqStream = payload ? Readable.from([payload]) : Readable.from([]);
  const req = Object.assign(reqStream, {
    method,
    url,
    headers: {
      host: '127.0.0.1:3000',
      'x-forwarded-proto': 'http',
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      ...headers,
    },
  }) as unknown as IncomingMessage;

  return new Promise((resolve) => {
    const respHeaders: Record<string, string | string[] | undefined> = {};
    const chunks: Buffer[] = [];
    const resState = {
      statusCode: 200,
      headersSent: false,
      setHeader(name: string, value: string | string[]) {
        respHeaders[name.toLowerCase()] = value;
      },
      getHeader(name: string) {
        return respHeaders[name.toLowerCase()];
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: Buffer | string) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        resState.headersSent = true;
        resolve({
          status: resState.statusCode,
          headers: respHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      },
      destroy() {
        resolve({ status: resState.statusCode, headers: respHeaders, body: '' });
      },
    };

    void handler(req, resState as unknown as ServerResponse);
  });
}

test(
  'Better Auth getMigrations + loopback SMTP + concurrency + pruning + revocation on disposable PostgreSQL 18',
  { skip: ENABLED ? false : SKIP_REASON },
  async (t) => {
    const cluster = await startDisposablePg18Cluster();
    const sink = await startLocalSmtpSink(SMTP_USER, SMTP_PASS);
    const pool = new Pool({
      connectionString: cluster.databaseUrl,
      ssl: false,
      max: 20,
    });
    const closedPort = await allocateLoopbackPort();
    const loggedLines: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const mailSenders: Array<{ close(): void }> = [];

    console.log = (...args) => loggedLines.push(args.map(String).join(' '));
    console.warn = (...args) => loggedLines.push(args.map(String).join(' '));
    console.error = (...args) => loggedLines.push(args.map(String).join(' '));

    const makeAuth = (smtpPort: number, dailyLimit: number) => {
      const loaded = loadSelfHostedAuthConfig(
        makeEnv(cluster.databaseUrl, sink.host, smtpPort, dailyLimit),
      );
      assert.equal(loaded.ok, true);
      if (!loaded.ok) throw new Error('Config failed');
      const mailSender = createSmtpMailSender(loaded.config.mail as ValidSmtpMailConfig);
      mailSenders.push(mailSender);
      const auth = betterAuth(buildBetterAuthOptions(loaded.config, pool, { mailSender }));
      return { auth, loaded };
    };

    type PgAuth = ReturnType<typeof betterAuth<ReturnType<typeof buildBetterAuthOptions>>>;

    const post = (
      auth: PgAuth,
      route: string,
      body: Record<string, unknown>,
      ip: string,
    ) =>
      auth.handler(
        new Request(`http://127.0.0.1:3000/api/auth${route}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://127.0.0.1:3000',
            'x-forwarded-for': ip,
          },
          body: JSON.stringify(body),
        }),
      );

    const getSession = (auth: PgAuth, cookieHeader: string, ip = '203.0.113.10') =>
      auth.handler(
        new Request('http://127.0.0.1:3000/api/auth/get-session', {
          method: 'GET',
          headers: {
            Cookie: cookieHeader,
            'x-forwarded-for': ip,
          },
        }),
      );

    const seedSyntheticUser = async (
      auth: PgAuth,
      id: string,
      email: string,
      emailVerified: boolean,
      password: string,
    ) => {
      const ctx = await auth.$context;
      const hash = await ctx.password.hash(password);
      await pool.query(
        `INSERT INTO "user" (id, email, "emailVerified", name, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, NOW(), NOW())`,
        [id, email, emailVerified, 'Synthetic Student'],
      );
      await pool.query(
        `INSERT INTO "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         VALUES ($1, $2, 'credential', $2, $3, NOW(), NOW())`,
        [`acct-${id}`, id, hash],
      );
    };

    try {
      await t.test('getMigrations creates schema cleanly with unique rateLimit.key and is idempotent', async () => {
        const { auth } = makeAuth(sink.port, 80);
        const plan = await getMigrations(auth.options);
        assert.equal(plan.unsafeChanges.length, 0);
        assert.equal(plan.schemaProblems.length, 0);
        const createdTables = plan.toBeCreated.map((tbl) => tbl.table);
        for (const expected of ['user', 'session', 'account', 'verification', 'jwks', 'rateLimit']) {
          assert.ok(createdTables.includes(expected), `expected ${expected} in ${createdTables.join(',')}`);
        }
        await plan.runMigrations();

        const cols = await pool.query<{ column_name: string; data_type: string }>(
          `SELECT column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'rateLimit'
           ORDER BY column_name`,
        );
        const colMap = new Map(cols.rows.map((r) => [r.column_name, r.data_type]));
        assert.equal(colMap.get('key'), 'text');
        assert.equal(colMap.get('count'), 'integer');
        assert.equal(colMap.get('lastRequest'), 'bigint');

        const uniqueConstraints = await pool.query<{ conname: string; def: string }>(
          `SELECT conname, pg_get_constraintdef(oid) AS def
           FROM pg_constraint
           WHERE conrelid = 'public."rateLimit"'::regclass AND contype IN ('u', 'p')`,
        );
        assert.ok(
          uniqueConstraints.rows.some((r) => r.def.includes('UNIQUE (key)')),
          `expected UNIQUE (key) on rateLimit, got ${JSON.stringify(uniqueConstraints.rows)}`,
        );

        const secondPlan = await getMigrations(auth.options);
        assert.equal(secondPlan.toBeCreated.length, 0);
        assert.equal(secondPlan.toBeAdded.length, 0);
      });

      await t.test('full verification OTP, HMAC storage, expiry, lockout, ID preservation, and multi-session revocation', async () => {
        const { auth } = makeAuth(sink.port, 80);
        await seedSyntheticUser(auth, SYNTHETIC_USER_ID, SYNTHETIC_EMAIL, false, SYNTHETIC_INITIAL_PW);

        // Unsupported OTP type rejected before lookup.
        const badType = await post(
          auth,
          '/email-otp/send-verification-otp',
          { email: SYNTHETIC_EMAIL, type: 'sign-in' },
          '203.0.113.10',
        );
        assert.equal(badType.status, 400);
        assert.equal((await badType.json()).code, 'INVALID_OTP_TYPE');
        assert.equal(sink.messages.length, 0);

        // Unverified sign-in blocked.
        const unverified = await post(
          auth,
          '/sign-in/email',
          { email: SYNTHETIC_EMAIL, password: SYNTHETIC_INITIAL_PW },
          '203.0.113.10',
        );
        assert.equal(unverified.status, 403);

        // Nonexistent email returns identical 200 without sending mail.
        const ghost = await post(
          auth,
          '/email-otp/send-verification-otp',
          { email: 'nobody@aura-rehearsal.org', type: 'email-verification' },
          '203.0.113.10',
        );
        assert.equal(ghost.status, 200);
        assert.equal(sink.messages.length, 0);

        // Real verification OTP delivered via SMTP AUTH PLAIN.
        const send1 = await post(
          auth,
          '/email-otp/send-verification-otp',
          { email: SYNTHETIC_EMAIL, type: 'email-verification' },
          '203.0.113.10',
        );
        assert.equal(send1.status, 200);
        assert.equal(sink.messages.length, 1);
        const msg1 = sink.messages[0];
        assert.deepEqual(msg1.authMechanismsUsed, ['PLAIN']);
        assert.ok(msg1.otp && /^[0-9]{6}$/.test(msg1.otp));

        // Stored OTP in Postgres is HMAC-SHA256 keyed (not plaintext, not bare SHA-256).
        const verifyRow = await pool.query<{ value: string }>(
          `SELECT value FROM "verification" WHERE identifier LIKE 'email-verification-otp-%'`,
        );
        assert.equal(verifyRow.rows.length, 1);
        const bareSha = createHash('sha256').update(msg1.otp!).digest('base64url');
        assert.ok(!verifyRow.rows[0].value.includes(msg1.otp!));
        assert.ok(!verifyRow.rows[0].value.includes(bareSha));

        // Immediate resend from a DIFFERENT IP (with mixed case/whitespace) triggers cooldown.
        const cooldown = await post(
          auth,
          '/email-otp/send-verification-otp',
          { email: `  ${SYNTHETIC_EMAIL.toUpperCase()}  `, type: 'email-verification' },
          '203.0.113.11',
        );
        assert.equal(cooldown.status, 429);
        assert.equal((await cooldown.json()).code, 'EMAIL_RATE_LIMITED');
        assert.ok(Number(cooldown.headers.get('retry-after')) >= 1);

        // Wrong OTP rejected, expired OTP rejected.
        const wrongOtp = msg1.otp === '000000' ? '111111' : '000000';
        const badVerify = await post(
          auth,
          '/email-otp/verify-email',
          { email: SYNTHETIC_EMAIL, otp: wrongOtp },
          '203.0.113.12',
        );
        assert.equal(badVerify.status, 400);

        await pool.query(
          `UPDATE "verification" SET "expiresAt" = NOW() - INTERVAL '1 minute'
           WHERE identifier LIKE 'email-verification-otp-%'`,
        );
        const expiredVerify = await post(
          auth,
          '/email-otp/verify-email',
          { email: SYNTHETIC_EMAIL, otp: msg1.otp! },
          '203.0.113.12',
        );
        assert.equal(expiredVerify.status, 400);
        assert.equal((await expiredVerify.json()).code, 'OTP_EXPIRED');

        // Clear rateLimit, resend, verify email, confirm ID preserved and replay rejected.
        await pool.query(`DELETE FROM "rateLimit"`);
        const send2 = await post(
          auth,
          '/email-otp/send-verification-otp',
          { email: SYNTHETIC_EMAIL, type: 'email-verification' },
          '203.0.113.10',
        );
        assert.equal(send2.status, 200);
        const msg2 = sink.messages[1];
        assert.ok(msg2.otp);
        const verifyOk = await post(
          auth,
          '/email-otp/verify-email',
          { email: SYNTHETIC_EMAIL, otp: msg2.otp! },
          '203.0.113.10',
        );
        assert.equal(verifyOk.status, 200);
        const verifiedUser = await pool.query<{ id: string; emailVerified: boolean }>(
          `SELECT id, "emailVerified" FROM "user" WHERE email = $1`,
          [SYNTHETIC_EMAIL],
        );
        assert.equal(verifiedUser.rows.length, 1);
        assert.equal(verifiedUser.rows[0].id, SYNTHETIC_USER_ID);
        assert.equal(verifiedUser.rows[0].emailVerified, true);

        const replayVerify = await post(
          auth,
          '/email-otp/verify-email',
          { email: SYNTHETIC_EMAIL, otp: msg2.otp! },
          '203.0.113.10',
        );
        assert.equal(replayVerify.status, 400);

        // Sign in from two separate sessions; confirm both mint EdDSA JWT with preserved sub.
        await pool.query(`DELETE FROM "rateLimit"`);
        const signInA = await post(
          auth,
          '/sign-in/email',
          { email: SYNTHETIC_EMAIL, password: SYNTHETIC_INITIAL_PW },
          '203.0.113.20',
        );
        const signInB = await post(
          auth,
          '/sign-in/email',
          { email: SYNTHETIC_EMAIL, password: SYNTHETIC_INITIAL_PW },
          '203.0.113.21',
        );
        assert.equal(signInA.status, 200);
        assert.equal(signInB.status, 200);
        const cookieA = extractCookies(signInA);
        const cookieB = extractCookies(signInB);
        assert.ok(cookieA && cookieB);
        const sessionA = await getSession(auth, cookieA, '203.0.113.20');
        const jwtA = sessionA.headers.get('set-auth-jwt');
        assert.ok(jwtA);
        assert.equal(
          JSON.parse(Buffer.from(jwtA!.split('.')[1], 'base64url').toString('utf8')).sub,
          SYNTHETIC_USER_ID,
        );
        const sessionsBefore = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM "session" WHERE "userId" = $1`,
          [SYNTHETIC_USER_ID],
        );
        assert.equal(Number(sessionsBefore.rows[0].count), 2);

        // Password reset lockout after 5 wrong attempts.
        await pool.query(`DELETE FROM "rateLimit"`);
        const resetLockReq = await post(
          auth,
          '/email-otp/request-password-reset',
          { email: SYNTHETIC_EMAIL },
          '203.0.113.22',
        );
        assert.equal(resetLockReq.status, 200);
        const lockMsg = sink.messages[2];
        assert.ok(lockMsg.otp);
        const badGuess = lockMsg.otp === '123456' ? '654321' : '123456';
        for (let i = 0; i < 6; i++) {
          await pool.query(`DELETE FROM "rateLimit"`);
          const res = await post(
            auth,
            '/email-otp/reset-password',
            { email: SYNTHETIC_EMAIL, otp: badGuess, password: SYNTHETIC_NEW_PW },
            '203.0.113.22',
          );
          assert.ok(res.status === 400 || res.status === 403);
        }
        await pool.query(`DELETE FROM "rateLimit"`);
        const locked = await post(
          auth,
          '/email-otp/reset-password',
          { email: SYNTHETIC_EMAIL, otp: lockMsg.otp!, password: SYNTHETIC_NEW_PW },
          '203.0.113.22',
        );
        assert.ok(locked.status === 400 || locked.status === 403);

        // Fresh reset OTP revokes BOTH prior sessions and preserves owner ID.
        await pool.query(`DELETE FROM "rateLimit"`);
        const resetReq = await post(
          auth,
          '/email-otp/request-password-reset',
          { email: SYNTHETIC_EMAIL },
          '203.0.113.23',
        );
        assert.equal(resetReq.status, 200);
        const resetMsg = sink.messages[3];
        assert.ok(resetMsg.otp);
        const resetOk = await post(
          auth,
          '/email-otp/reset-password',
          { email: SYNTHETIC_EMAIL, otp: resetMsg.otp!, password: SYNTHETIC_NEW_PW },
          '203.0.113.23',
        );
        assert.equal(resetOk.status, 200);

        const sessionsAfter = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM "session" WHERE "userId" = $1`,
          [SYNTHETIC_USER_ID],
        );
        assert.equal(Number(sessionsAfter.rows[0].count), 0);
        assert.equal(await (await getSession(auth, cookieA, '203.0.113.20')).text(), 'null');
        assert.equal(await (await getSession(auth, cookieB, '203.0.113.21')).text(), 'null');

        // Old password fails, new password succeeds with preserved ID.
        await pool.query(`DELETE FROM "rateLimit"`);
        const oldPw = await post(
          auth,
          '/sign-in/email',
          { email: SYNTHETIC_EMAIL, password: SYNTHETIC_INITIAL_PW },
          '203.0.113.24',
        );
        assert.equal(oldPw.status, 401);
        const newPw = await post(
          auth,
          '/sign-in/email',
          { email: SYNTHETIC_EMAIL, password: SYNTHETIC_NEW_PW },
          '203.0.113.24',
        );
        assert.equal(newPw.status, 200);
        const newJwt = (await getSession(auth, extractCookies(newPw), '203.0.113.24')).headers.get(
          'set-auth-jwt',
        );
        assert.ok(newJwt);
        assert.equal(
          JSON.parse(Buffer.from(newJwt!.split('.')[1], 'base64url').toString('utf8')).sub,
          SYNTHETIC_USER_ID,
        );

        // Replay of reset OTP rejected.
        await pool.query(`DELETE FROM "rateLimit"`);
        const replayReset = await post(
          auth,
          '/email-otp/reset-password',
          { email: SYNTHETIC_EMAIL, otp: resetMsg.otp!, password: 'AnotherPgPass!2026' },
          '203.0.113.24',
        );
        assert.equal(replayReset.status, 400);

        // No raw emails stored in rateLimit keys.
        const rlKeys = await pool.query<{ key: string }>(`SELECT key FROM "rateLimit"`);
        for (const row of rlKeys.rows) {
          assert.ok(!row.key.includes(SYNTHETIC_EMAIL));
          assert.ok(!row.key.includes('aura-rehearsal'));
        }
      });

      await t.test('concurrent recipient cooldown allows exactly 1 of 12 parallel requests on Postgres', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        sink.clear();
        const { auth } = makeAuth(sink.port, 80);

        const responses = await Promise.all(
          Array.from({ length: 12 }, (_, idx) =>
            post(
              auth,
              '/email-otp/request-password-reset',
              { email: SYNTHETIC_EMAIL },
              `198.51.100.${idx + 1}`,
            ),
          ),
        );
        const statuses = responses.map((r) => r.status);
        const okCount = statuses.filter((s) => s === 200).length;
        const limitedCount = statuses.filter((s) => s === 429).length;
        assert.equal(okCount, 1, `expected 1 x 200, got statuses=${statuses.join(',')}`);
        assert.equal(limitedCount, 11, `expected 11 x 429, got statuses=${statuses.join(',')}`);
        assert.equal(sink.messages.length, 1);

        for (let i = 0; i < responses.length; i++) {
          if (responses[i].status === 429) {
            const body = (await responses[i].json()) as { code?: string };
            assert.equal(body.code, 'EMAIL_RATE_LIMITED');
            assert.ok(Number(responses[i].headers.get('retry-after')) >= 1);
          }
        }

        const cdKey = hashRecipientKey(TEST_SECRET, 'cd', SYNTHETIC_EMAIL);
        const cdRow = await pool.query<{ count: number }>(
          `SELECT count FROM "rateLimit" WHERE key = $1`,
          [cdKey],
        );
        assert.equal(cdRow.rows.length, 1);
        assert.equal(cdRow.rows[0].count, 1);
      });

      await t.test('concurrent daily cap allows exactly dailyLimit of 10 parallel distinct users on Postgres', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        sink.clear();
        const { auth } = makeAuth(sink.port, 2);

        const users = Array.from({ length: 10 }, (_, idx) => ({
          id: `orig-pg-daily-${idx}`,
          email: `daily-${idx}@aura-rehearsal.org`,
        }));
        for (const u of users) {
          await seedSyntheticUser(auth, u.id, u.email, true, SYNTHETIC_INITIAL_PW);
        }

        const responses = await Promise.all(
          users.map((u, idx) =>
            post(
              auth,
              '/email-otp/request-password-reset',
              { email: u.email },
              `198.51.101.${idx + 1}`,
            ),
          ),
        );
        const statuses = responses.map((r) => r.status);
        const okCount = statuses.filter((s) => s === 200).length;
        const limitedCount = statuses.filter((s) => s === 429).length;
        assert.equal(okCount, 2, `expected 2 x 200, got statuses=${statuses.join(',')}`);
        assert.equal(limitedCount, 8, `expected 8 x 429, got statuses=${statuses.join(',')}`);
        assert.equal(sink.messages.length, 2);

        for (const r of responses) {
          if (r.status === 429) {
            const body = (await r.json()) as { code?: string };
            assert.equal(body.code, 'EMAIL_DAILY_LIMIT_REACHED');
            assert.ok(Number(r.headers.get('retry-after')) >= 1);
          }
        }

        const dayKey = getUtcDayBucketKey();
        const dayRow = await pool.query<{ count: number }>(
          `SELECT count FROM "rateLimit" WHERE key = $1`,
          [dayKey],
        );
        assert.equal(dayRow.rows.length, 1);
        assert.equal(dayRow.rows[0].count, 2);

        // Once exhausted, existing and nonexistent emails both receive 429.
        for (const email of [SYNTHETIC_EMAIL, 'ghost-daily@aura-rehearsal.org']) {
          const blocked = await post(
            auth,
            '/email-otp/request-password-reset',
            { email },
            '198.51.101.200',
          );
          assert.equal(blocked.status, 429);
          assert.equal((await blocked.json()).code, 'EMAIL_DAILY_LIMIT_REACHED');
          assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
        }
      });

      await t.test('direct emailGuard concurrency against Postgres adapter (cold-start daily cap + cooldown + hourly)', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        const { auth } = makeAuth(sink.port, 80);
        const ctx = await auth.$context;
        const adapter = ctx.adapter as unknown as MinimalRateLimitAdapter;
        const baseNow = Date.UTC(2026, 11, 26, 12, 0, 0);

        const dailyRace = await Promise.all(
          Array.from({ length: 15 }, () => consumeDailySendBudget(adapter, 3, baseNow)),
        );
        assert.equal(dailyRace.filter((d) => d.allowed).length, 3);
        assert.equal(dailyRace.filter((d) => !d.allowed).length, 12);
        assert.equal((await checkDailySendBudget(adapter, 3, baseNow + 1000)).allowed, false);

        const raceEmail = 'guard-race@aura-rehearsal.org';
        const cdRace = await Promise.all(
          Array.from({ length: 12 }, () =>
            enforceRecipientEmailLimits(adapter, TEST_SECRET, raceEmail, baseNow),
          ),
        );
        assert.equal(cdRace.filter((d) => d.allowed).length, 1);
        assert.equal(cdRace.filter((d) => !d.allowed).length, 11);

        // Space past cooldown until hourly cap (5/hr) is hit; 6th rejected.
        for (let i = 1; i < EMAIL_HOURLY_MAX; i++) {
          const ok = await enforceRecipientEmailLimits(
            adapter,
            TEST_SECRET,
            raceEmail,
            baseNow + i * (EMAIL_COOLDOWN_WINDOW_SECONDS + 5) * 1000,
          );
          assert.equal(ok.allowed, true);
        }
        const sixth = await enforceRecipientEmailLimits(
          adapter,
          TEST_SECRET,
          raceEmail,
          baseNow + EMAIL_HOURLY_MAX * (EMAIL_COOLDOWN_WINDOW_SECONDS + 5) * 1000,
        );
        assert.equal(sixth.allowed, false);
        assert.ok((sixth.retryAfterSeconds ?? 0) >= 1);

        // Concurrent expired-cooldown reset race: exactly 1 of 10 allowed.
        const expiredResetRace = await Promise.all(
          Array.from({ length: 10 }, () =>
            enforceRecipientEmailLimits(
              adapter,
              TEST_SECRET,
              'reset-race@aura-rehearsal.org',
              baseNow,
            ),
          ),
        );
        assert.equal(expiredResetRace.filter((d) => d.allowed).length, 1);
        const resetRaceAfter = await Promise.all(
          Array.from({ length: 10 }, () =>
            enforceRecipientEmailLimits(
              adapter,
              TEST_SECRET,
              'reset-race@aura-rehearsal.org',
              baseNow + (EMAIL_COOLDOWN_WINDOW_SECONDS + 5) * 1000,
            ),
          ),
        );
        assert.equal(resetRaceAfter.filter((d) => d.allowed).length, 1);
        assert.equal(resetRaceAfter.filter((d) => !d.allowed).length, 9);

        // Higher-contention cold-start daily race: 20 parallel requests with limit 15.
        await pool.query(`DELETE FROM "rateLimit"`);
        const highContention = await Promise.all(
          Array.from({ length: 20 }, () => consumeDailySendBudget(adapter, 15, baseNow)),
        );
        assert.equal(highContention.filter((d) => d.allowed).length, 15);
        assert.equal(highContention.filter((d) => !d.allowed).length, 5);
        const highRow = await pool.query<{ count: number }>(
          `SELECT count FROM "rateLimit" WHERE key = $1`,
          [getUtcDayBucketKey(baseNow)],
        );
        assert.equal(highRow.rows[0]?.count, 15);
      });

      await t.test('Better Auth rateLimit pruning preserves active hourly/daily email buckets and prunes >25h stale rows', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        const { auth } = makeAuth(sink.port, 80);
        const dayKey = getUtcDayBucketKey();
        const staleDayKey = 'mail:day:2026-12-20';
        const hrKey = hashRecipientKey(TEST_SECRET, 'hr', SYNTHETIC_EMAIL);
        const now = Date.now();
        const twentyThreeHoursAgo = now - 23 * 3600_000;
        const fiftyMinutesAgo = now - 50 * 60_000;
        const twentySixHoursAgo = now - 26 * 3600_000;
        const twoMinutesAgo = now - 120_000;

        await pool.query(
          `INSERT INTO "rateLimit" (id, key, count, "lastRequest")
           VALUES ($1, $2, 79, $3), ($4, $5, 5, $6), ($7, $8, 12, $9), ($10, $11, 3, $12)`,
          [
            'rl-day-prune-test',
            dayKey,
            twentyThreeHoursAgo,
            'rl-hr-prune-test',
            hrKey,
            fiftyMinutesAgo,
            'rl-stale-day-test',
            staleDayKey,
            twentySixHoursAgo,
            'rl-ip-prune-test',
            '198.51.102.5|/get-session',
            twoMinutesAgo,
          ],
        );

        // Any request from the expired IP key triggers Better Auth's deleteExpiredRows().
        const sessionRes = await getSession(auth, '', '198.51.102.5');
        assert.equal(sessionRes.status, 200);

        // Give any background prune promise a moment to settle.
        await new Promise((resolve) => setTimeout(resolve, 100));

        const surviving = await pool.query<{ key: string; count: number }>(
          `SELECT key, count FROM "rateLimit" WHERE key = ANY($1::text[])`,
          [[dayKey, hrKey, staleDayKey]],
        );
        const byKey = new Map(surviving.rows.map((r) => [r.key, r.count]));
        assert.equal(byKey.get(dayKey), 79, 'active daily email cap row must survive IP rate-limit pruning');
        assert.equal(byKey.get(hrKey), 5, 'active hourly email cap row must survive IP rate-limit pruning');
        assert.equal(byKey.get(staleDayKey), undefined, 'stale (>25h) daily bucket should be pruned');
      });

      await t.test('unavailable SMTP sender returns 503 EMAIL_SEND_FAILED and deletes un-emailed OTP on Postgres', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        await pool.query(`DELETE FROM "verification"`);
        const { auth } = makeAuth(closedPort, 5);
        const failRes = await post(
          auth,
          '/email-otp/request-password-reset',
          { email: SYNTHETIC_EMAIL },
          '198.51.103.1',
        );
        assert.equal(failRes.status, 503);
        const failBody = (await failRes.json()) as { code?: string };
        assert.equal(failBody.code, 'EMAIL_SEND_FAILED');
        assert.ok(!JSON.stringify(failBody).includes('127.0.0.1'));
        assert.ok(!JSON.stringify(failBody).includes(SYNTHETIC_EMAIL));
        const remainingOtps = await pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM "verification"`,
        );
        assert.equal(Number(remainingOtps.rows[0].count), 0);
      });

      await t.test('api/auth Vercel handler mirrors Retry-After and normalizes 429 envelope on Postgres', async () => {
        await pool.query(`DELETE FROM "rateLimit"`);
        const savedEnv = { ...process.env };
        try {
          Object.assign(process.env, makeEnv(cluster.databaseUrl, sink.host, sink.port, 80));
          for (let i = 0; i < 3; i++) {
            const res = await invokeHandler(
              'POST',
              '/api/auth/email-otp/request-password-reset',
              { 'x-forwarded-for': '198.51.104.9' },
              { email: `envelope-${i}@aura-rehearsal.org` },
            );
            assert.equal(res.status, 200);
          }
          const limited = await invokeHandler(
            'POST',
            '/api/auth/email-otp/request-password-reset',
            { 'x-forwarded-for': '198.51.104.9' },
            { email: 'envelope-3@aura-rehearsal.org' },
          );
          assert.equal(limited.status, 429);
          assert.ok(Number(limited.headers['retry-after']) >= 1);
          const parsed = JSON.parse(limited.body) as {
            code?: string;
            error?: { code?: string; retryable?: boolean };
          };
          assert.equal(parsed.code, 'AUTH_RATE_LIMITED');
          assert.equal(parsed.error?.code, 'AUTH_RATE_LIMITED');
          assert.equal(parsed.error?.retryable, true);
        } finally {
          process.env = savedEnv;
        }
      });

      // Verify zero secrets, OTPs, or synthetic emails were logged.
      const allLogs = loggedLines.join('\n');
      for (const msg of sink.messages) {
        if (msg.otp) assert.ok(!allLogs.includes(msg.otp), 'OTP must never be logged');
      }
      assert.ok(!allLogs.includes(SYNTHETIC_EMAIL), 'email must never be logged');
      assert.ok(!allLogs.includes(SMTP_PASS), 'SMTP password must never be logged');
      assert.ok(!allLogs.includes(TEST_SECRET), 'secret must never be logged');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      for (const sender of mailSenders) sender.close();
      await sink.close();
      await pool.end().catch(() => {});
      await cluster.stopAndCleanup();
      assert.equal(fs.existsSync(cluster.tmpDir), false, 'disposable PG tmpdir must be removed');
    }
  },
);
