import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import test from 'node:test';
import { getSelfHostedAuth } from '../../api/_auth.ts';
import {
  createPoolConfig,
  loadSelfHostedAuthConfig,
} from '../../api/_authConfig.ts';
import handler from '../../api/auth.ts';

const SYNTHETIC_SECRET = 'k8P2mX9vQ4rT7wZ1cB6nM3yF5hJ0dG8sA2eL4uV7xC9pN1qR';
const SYNTHETIC_GOOGLE_CLIENT_ID = '987654321-synthetic.apps.googleusercontent.com';
const SYNTHETIC_GOOGLE_CLIENT_SECRET = 'GOCSPX-synthetic-never-emit';
const SYNTHETIC_CODE = 'synthetic-oauth-code-should-not-leak';
const SYNTHETIC_STATE = 'synthetic-oauth-state-should-not-leak';

const SERVER_TIMING_CB_PATTERN =
  /^auth_cb;dur=\d+(?:\.\d+)?, auth_init;dur=\d+(?:\.\d+)?, auth_handler;dur=\d+(?:\.\d+)?$/;
const SERVER_TIMING_SESSION_PATTERN =
  /^auth_session;dur=\d+(?:\.\d+)?, auth_init;dur=\d+(?:\.\d+)?, auth_handler;dur=\d+(?:\.\d+)?$/;

async function getClosedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Expected TCP address'));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function invokeAuthHandler(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
}> {
  const req = Readable.from([]) as unknown as IncomingMessage & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  req.method = method;
  req.url = url;
  req.headers = {
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'studywithaura.vercel.app',
    ...headers,
  };

  const resHeaders: Record<string, string | string[]> = {};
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
      resHeaders[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return resHeaders[name.toLowerCase()];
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

  await handler(req, res as unknown as ServerResponse);
  return {
    status,
    headers: resHeaders,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

function assertNoSensitiveLeak(value: string, dbUrl: string): void {
  for (const needle of [
    SYNTHETIC_SECRET,
    SYNTHETIC_GOOGLE_CLIENT_ID,
    SYNTHETIC_GOOGLE_CLIENT_SECRET,
    SYNTHETIC_CODE,
    SYNTHETIC_STATE,
    dbUrl,
    'google',
    'desc=',
  ]) {
    assert.ok(!value.includes(needle), `Unexpected sensitive value in Server-Timing: ${needle}`);
  }
}

test('createPoolConfig enables TCP keepAlive while preserving existing serverless pool limits', () => {
  const loaded = loadSelfHostedAuthConfig({
    BETTER_AUTH_SECRET: SYNTHETIC_SECRET,
    BETTER_AUTH_URL: 'https://studywithaura.vercel.app',
    AUTH_DATABASE_URL:
      'postgresql://user:pass@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
    GOOGLE_CLIENT_ID: SYNTHETIC_GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: SYNTHETIC_GOOGLE_CLIENT_SECRET,
  });
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const poolConfig = createPoolConfig(loaded.config);
  assert.equal(poolConfig.max, 5);
  assert.equal(poolConfig.idleTimeoutMillis, 30_000);
  assert.equal(poolConfig.connectionTimeoutMillis, 10_000);
  assert.equal(poolConfig.keepAlive, true);
  assert.equal(poolConfig.keepAliveInitialDelayMillis, 10_000);
  assert.deepEqual(poolConfig.ssl, { rejectUnauthorized: true });
});

test('api/auth emits safe Server-Timing only on callback and get-session routes (including rewrites and 500s)', async () => {
  const savedEnv = { ...process.env };
  const closedPort = await getClosedLoopbackPort();
  const dbUrl = `postgresql://user:pass@127.0.0.1:${closedPort}/aura_auth_test`;

  const origConsoleError = console.error;
  console.error = () => {};

  try {
    process.env.BETTER_AUTH_SECRET = SYNTHETIC_SECRET;
    process.env.BETTER_AUTH_URL = 'https://studywithaura.vercel.app';
    process.env.AUTH_DATABASE_URL = dbUrl;
    process.env.GOOGLE_CLIENT_ID = SYNTHETIC_GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = SYNTHETIC_GOOGLE_CLIENT_SECRET;
    process.env.AUTH_ENABLE_EMAIL_PASSWORD = 'false';
    process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'false';

    // 1. Direct callback GET / POST and Vercel rewritten callback GET
    for (const [method, url] of [
      ['GET', `/api/auth/callback/google?code=${SYNTHETIC_CODE}&state=${SYNTHETIC_STATE}`],
      ['GET', `/api/auth/callback/google/?code=${SYNTHETIC_CODE}&state=${SYNTHETIC_STATE}`],
      [
        'GET',
        `/api/auth?__aura_auth_path=callback%2Fgoogle&code=${SYNTHETIC_CODE}&state=${SYNTHETIC_STATE}`,
      ],
      ['POST', `/api/auth/callback/google?code=${SYNTHETIC_CODE}&state=${SYNTHETIC_STATE}`],
    ] as const) {
      const res = await invokeAuthHandler(method, url);
      const timing = res.headers['server-timing'];
      assert.equal(typeof timing, 'string', `Expected Server-Timing on ${method} ${url}`);
      assert.match(timing as string, SERVER_TIMING_CB_PATTERN, `Unexpected format on ${url}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assertNoSensitiveLeak(timing as string, dbUrl);
    }

    // 2. Direct and rewritten get-session
    for (const url of [
      '/api/auth/get-session',
      '/api/auth/get-session/',
      '/api/auth?__aura_auth_path=get-session',
    ]) {
      const res = await invokeAuthHandler('GET', url);
      const timing = res.headers['server-timing'];
      assert.equal(typeof timing, 'string', `Expected Server-Timing on GET ${url}`);
      assert.match(timing as string, SERVER_TIMING_SESSION_PATTERN, `Unexpected format on ${url}`);
      assert.equal(res.headers['cache-control'], 'no-store');
      assertNoSensitiveLeak(timing as string, dbUrl);
    }

    // 3. Non-instrumented routes omit Server-Timing
    const badOrigin = await invokeAuthHandler('POST', '/api/auth/sign-in/social', {
      origin: 'https://untrusted.example.invalid',
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers['server-timing'], undefined);

    const disabledMail = await invokeAuthHandler(
      'POST',
      '/api/auth/email-otp/send-verification-otp',
    );
    assert.equal(disabledMail.status, 503);
    assert.equal(disabledMail.headers['server-timing'], undefined);

    const traversal = await invokeAuthHandler(
      'GET',
      '/api/auth?__aura_auth_path=..%2Fsecrets',
    );
    assert.equal(traversal.status, 400);
    assert.equal(traversal.headers['server-timing'], undefined);

    const nestedCallback = await invokeAuthHandler('GET', '/api/auth/callback/google/extra');
    assert.equal(nestedCallback.headers['server-timing'], undefined);

    // 4. Cleanly close cached pool created for closed loopback port
    const loaded = getSelfHostedAuth();
    if (loaded.ok) {
      await loaded.pool.end().catch(() => {});
    }
  } finally {
    console.error = origConsoleError;
    process.env = savedEnv;
  }
});

test('api/auth emits Server-Timing on happy-path 302 callback and 200 get-session without leaking data', async () => {
  const savedEnv = { ...process.env };
  const origConsoleError = console.error;
  console.error = () => {};

  try {
    process.env.BETTER_AUTH_SECRET = SYNTHETIC_SECRET;
    process.env.BETTER_AUTH_URL = 'https://studywithaura.vercel.app';
    process.env.AUTH_DATABASE_URL =
      'postgresql://user:pass@127.0.0.1:5432/aura_auth_test';
    process.env.GOOGLE_CLIENT_ID = SYNTHETIC_GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = SYNTHETIC_GOOGLE_CLIENT_SECRET;

    const loaded = getSelfHostedAuth();
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;

    // Stub the cached auth instance handler temporarily to exercise writeWebResponse
    // directly for 302 callback redirect, 200 get-session, and public cached 200 jwks.
    const originalHandler = loaded.auth.handler;
    let nextResponse: () => Response = () => new Response(null, { status: 200 });
    (loaded.auth as { handler: (req: Request) => Promise<Response> }).handler = async () =>
      nextResponse();

    try {
      nextResponse = () =>
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://studywithaura.vercel.app/',
            'set-cookie': 'better-auth.session_token=synthetic; Path=/; HttpOnly; SameSite=Lax; Secure',
            'server-timing': 'upstream;desc="should-be-replaced";dur=999',
          },
        });
      const cbRes = await invokeAuthHandler(
        'GET',
        `/api/auth?__aura_auth_path=callback%2Fgoogle&code=${SYNTHETIC_CODE}&state=${SYNTHETIC_STATE}`,
      );
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.location, 'https://studywithaura.vercel.app/');
      assert.equal(cbRes.headers['cache-control'], 'no-store');
      assert.equal(cbRes.headers['x-content-type-options'], 'nosniff');
      assert.match(String(cbRes.headers['server-timing']), SERVER_TIMING_CB_PATTERN);
      assert.ok(!String(cbRes.headers['server-timing']).includes('upstream'));
      assertNoSensitiveLeak(
        String(cbRes.headers['server-timing']),
        process.env.AUTH_DATABASE_URL,
      );

      nextResponse = () =>
        new Response(JSON.stringify({ session: null, user: null }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
          },
        });
      const sessRes = await invokeAuthHandler('GET', '/api/auth/get-session');
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.headers['cache-control'], 'no-store');
      assert.match(String(sessRes.headers['server-timing']), SERVER_TIMING_SESSION_PATTERN);
      assertNoSensitiveLeak(
        String(sessRes.headers['server-timing']),
        process.env.AUTH_DATABASE_URL,
      );

      nextResponse = () =>
        new Response(JSON.stringify({ keys: [] }), {
          status: 200,
          headers: {
            'content-type': 'application/json',
          },
        });
      const jwksRes = await invokeAuthHandler('GET', '/api/auth/jwks');
      assert.equal(jwksRes.status, 200);
      assert.equal(
        jwksRes.headers['cache-control'],
        'public, max-age=300, stale-while-revalidate=60',
      );
      assert.equal(jwksRes.headers['server-timing'], undefined);
    } finally {
      (loaded.auth as { handler: typeof originalHandler }).handler = originalHandler;
      await loaded.pool.end().catch(() => {});
    }
  } finally {
    console.error = origConsoleError;
    process.env = savedEnv;
  }
});
