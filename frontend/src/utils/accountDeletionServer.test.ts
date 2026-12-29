import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  ACCOUNT_DELETION_CONFIRM_PATH,
  ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS,
  ACCOUNT_DELETION_REQUEST_PATH,
  buildExpiredSessionCookies,
  deleteAllOwnerWorkspaces,
  generateDeletionOtp,
  getDeletionVerificationIdentifier,
  getRelevantVerificationIdentifiers,
  handleAccountDeletionRequest,
  hashDeletionOtp,
  hashDeletionSessionBinding,
  parseAccountDeletionApiBaseUrl,
  type AccountDeletionAuthLike,
} from '../../api/_accountDeletion.ts';
import { loadSelfHostedAuthConfig } from '../../api/_authConfig.ts';
import {
  buildAccountDeletionOtpEmailMessage,
  buildOtpEmailMessage,
  type OtpEmailPurpose,
} from '../../api/_authEmail.ts';
import { getSelfHostedAuth } from '../../api/_auth.ts';
import handler from '../../api/auth.ts';

const SYNTHETIC_SECRET = 'd4K8mP2qR9vW5xZ1cB7nL3yF6hJ0gS4tU8aE2wN5qM9rT1xV';
const SYNTHETIC_ORIGIN = 'https://studywithaura.vercel.app';
const SYNTHETIC_OTHER_TRUSTED_ORIGIN = 'https://trusted-secondary.aura.test';
const SYNTHETIC_API_URL = 'https://aura-api-sg.aura.test/api';
const SYNTHETIC_DB_URL = 'postgresql://user:pass@127.0.0.1:5432/aura_auth_unit_test';
const SYNTHETIC_USER_ID = 'user-del-unit-001';
const SYNTHETIC_SESSION_ID = 'sess-del-unit-001';
const SYNTHETIC_EMAIL = 'student-del@aura-rehearsal.org';
const WS_1 = '11111111-1111-4111-8111-111111111111';
const WS_2 = '22222222-2222-4222-8222-222222222222';
const SYNTHETIC_JWT = 'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1c2VyLWRlbC11bml0LTAwMSJ9.synthetic_sig';

function loadTestConfig(overrides: Record<string, string | undefined> = {}) {
  const loaded = loadSelfHostedAuthConfig({
    BETTER_AUTH_SECRET: SYNTHETIC_SECRET,
    BETTER_AUTH_URL: SYNTHETIC_ORIGIN,
    AUTH_DATABASE_URL: SYNTHETIC_DB_URL,
    AUTH_TRUSTED_ORIGINS: SYNTHETIC_OTHER_TRUSTED_ORIGIN,
    GOOGLE_CLIENT_ID: '123456789-synthetic.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'GOCSPX-synthetic-unit-secret',
    AUTH_ENABLE_EMAIL_PASSWORD: 'true',
    AUTH_EMAIL_TRANSPORT_ENABLED: 'true',
    AUTH_SMTP_HOST: 'smtp.aura-rehearsal.org',
    AUTH_SMTP_PORT: '587',
    AUTH_SMTP_USER: 'smtp-unit-user',
    AUTH_SMTP_PASS: 'smtp-unit-secret-pass',
    AUTH_SMTP_FROM: 'AURA Test <noreply@aura-rehearsal.org>',
    ...overrides,
  });
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error('Expected valid synthetic config');
  return loaded.config;
}

function makeMockRes() {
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
    result: () => ({
      status,
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }),
  };
}

function makeMockReq(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  const stream = Readable.from(body !== undefined ? [Buffer.from(body, 'utf8')] : []);
  const req = stream as unknown as IncomingMessage & {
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
  return req;
}

function makeStubAuth(
  session: Awaited<ReturnType<AccountDeletionAuthLike['api']['getSession']>>,
): AccountDeletionAuthLike {
  return {
    api: {
      getSession: async () => session,
      getToken: async () => {
        throw new Error('getToken should not be called');
      },
    },
  };
}

const UNEXPECTED_POOL = {
  connect: async () => {
    throw new Error('DB pool should not be touched on rejected requests');
  },
  query: async () => {
    throw new Error('DB pool should not be queried on rejected requests');
  },
} as never;

test('account-deletion email template warns of destructive action and blocks misuse via buildOtpEmailMessage', () => {
  const msg = buildAccountDeletionOtpEmailMessage({
    from: 'AURA <noreply@aura-rehearsal.org>',
    to: `  ${SYNTHETIC_EMAIL.toUpperCase()}  `,
    otp: '042917',
    expiresInSeconds: ACCOUNT_DELETION_OTP_EXPIRES_IN_SECONDS,
  });
  assert.equal(msg.to, SYNTHETIC_EMAIL);
  assert.match(msg.subject, /account deletion/i);
  assert.match(msg.text, /042917/);
  assert.match(msg.text, /10 minutes/i);
  assert.match(msg.text, /permanently delete/i);
  assert.match(msg.text, /cannot be undone/i);
  assert.match(msg.text, /never share this code/i);
  assert.match(msg.html, /042917/);
  assert.match(msg.html, /permanently delete/i);
  assert.match(msg.html, /never share this code/i);
  assert.equal(msg.headers['Auto-Submitted'], 'auto-generated');

  assert.throws(
    () =>
      buildAccountDeletionOtpEmailMessage({
        from: 'AURA <noreply@aura-rehearsal.org>',
        to: SYNTHETIC_EMAIL,
        otp: '12345',
        expiresInSeconds: 600,
      }),
    /INVALID_OTP/,
  );
  assert.throws(
    () =>
      buildAccountDeletionOtpEmailMessage({
        from: 'AURA <noreply@aura-rehearsal.org>',
        to: 'bad\r\nheader@aura-rehearsal.org',
        otp: '123456',
        expiresInSeconds: 600,
      }),
    /INVALID_RECIPIENT/,
  );

  // Generic OTP builder must refuse 'account-deletion' even if cast at runtime.
  assert.throws(
    () =>
      buildOtpEmailMessage({
        from: 'AURA <noreply@aura-rehearsal.org>',
        to: SYNTHETIC_EMAIL,
        otp: '123456',
        purpose: 'account-deletion' as unknown as OtpEmailPurpose,
        expiresInSeconds: 600,
      }),
    /INVALID_OTP_PURPOSE/,
  );
});

test('OTP generation and HMAC binding isolate purpose, user, session, challenge, and secret', () => {
  for (let i = 0; i < 50; i += 1) {
    assert.match(generateDeletionOtp(), /^[0-9]{6}$/);
  }
  const base = hashDeletionOtp(SYNTHETIC_SECRET, {
    userId: SYNTHETIC_USER_ID,
    sessionId: SYNTHETIC_SESSION_ID,
    challengeId: 'chal-1',
    code: '012345',
  });
  assert.notEqual(
    base,
    hashDeletionOtp(SYNTHETIC_SECRET, {
      userId: 'other-user',
      sessionId: SYNTHETIC_SESSION_ID,
      challengeId: 'chal-1',
      code: '012345',
    }),
  );
  assert.notEqual(
    base,
    hashDeletionOtp(SYNTHETIC_SECRET, {
      userId: SYNTHETIC_USER_ID,
      sessionId: 'other-session',
      challengeId: 'chal-1',
      code: '012345',
    }),
  );
  assert.notEqual(
    base,
    hashDeletionOtp(SYNTHETIC_SECRET, {
      userId: SYNTHETIC_USER_ID,
      sessionId: SYNTHETIC_SESSION_ID,
      challengeId: 'chal-2',
      code: '012345',
    }),
  );
  assert.notEqual(
    base,
    hashDeletionOtp('other-secret-'.padEnd(40, 'x'), {
      userId: SYNTHETIC_USER_ID,
      sessionId: SYNTHETIC_SESSION_ID,
      challengeId: 'chal-1',
      code: '012345',
    }),
  );
  assert.notEqual(
    hashDeletionSessionBinding(SYNTHETIC_SECRET, 's1'),
    hashDeletionSessionBinding(SYNTHETIC_SECRET, 's2'),
  );

  const ident = getDeletionVerificationIdentifier(SYNTHETIC_SECRET, SYNTHETIC_USER_ID);
  assert.ok(ident.startsWith('aura-acct-del-v1:'));
  assert.ok(!ident.includes(SYNTHETIC_USER_ID));
  assert.ok(!ident.includes(SYNTHETIC_EMAIL));

  const relevant = getRelevantVerificationIdentifiers(
    SYNTHETIC_SECRET,
    SYNTHETIC_USER_ID,
    [SYNTHETIC_EMAIL],
  );
  assert.ok(relevant.includes(ident));
  assert.ok(relevant.includes(`email-verification-otp-${SYNTHETIC_EMAIL}`));
  assert.ok(relevant.includes(`forget-password-otp-${SYNTHETIC_EMAIL}`));
  assert.ok(relevant.includes(`sign-in-otp-${SYNTHETIC_EMAIL}`));
  assert.ok(relevant.every((id) => !id.includes('%') && !id.includes('*')));
});

test('parseAccountDeletionApiBaseUrl enforces HTTPS in production and safe API paths', () => {
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://aura-api-sg.aura.test/api/', { isHttps: true }),
    'https://aura-api-sg.aura.test/api',
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('http://127.0.0.1:8000/api', { isHttps: false }),
    'http://127.0.0.1:8000/api',
  );
  // Production HTTPS auth must reject HTTP (even loopback) and malformed URLs.
  assert.equal(
    parseAccountDeletionApiBaseUrl('http://127.0.0.1:8000/api', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('http://aura-api-sg.aura.test/api', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://user:pass@aura-api-sg.aura.test/api', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://aura-api-sg.aura.test/api?x=1', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://aura-api-sg.aura.test/api/../admin', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://*.aura.test/api', { isHttps: true }),
    null,
  );
  assert.equal(
    parseAccountDeletionApiBaseUrl('https://aura-api-sg.aura.test/', { isHttps: true }),
    null,
  );
  assert.equal(parseAccountDeletionApiBaseUrl('replace-me', { isHttps: true }), null);
  assert.equal(parseAccountDeletionApiBaseUrl(undefined, { isHttps: true }), null);
});

test('handleAccountDeletionRequest enforces method, exact same-origin CSRF, content-type, schema, session, email match, and fail-closed config', async () => {
  const config = loadTestConfig();
  const validSession = {
    session: { id: SYNTHETIC_SESSION_ID, expiresAt: new Date(Date.now() + 60_000) },
    user: { id: SYNTHETIC_USER_ID, email: SYNTHETIC_EMAIL, emailVerified: true },
  };

  const invoke = async (
    pathname: string,
    opts: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      session?: typeof validSession | null;
      configOverride?: typeof config;
      apiBaseUrl?: string | undefined;
    } = {},
  ) => {
    const req = makeMockReq(
      opts.method ?? 'POST',
      pathname,
      {
        origin: SYNTHETIC_ORIGIN,
        'content-type': 'application/json; charset=utf-8',
        ...opts.headers,
      },
      opts.body ?? JSON.stringify({ email: SYNTHETIC_EMAIL }),
    );
    const { res, result } = makeMockRes();
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      headers.set(k, v);
    }
    await handleAccountDeletionRequest({
      req,
      res,
      pathname,
      resolvedOrigin: SYNTHETIC_ORIGIN,
      webHeaders: headers,
      auth: makeStubAuth(opts.session === undefined ? validSession : opts.session),
      config: opts.configOverride ?? config,
      pool: UNEXPECTED_POOL,
      deps: {
        env: { VITE_API_BASE_URL: opts.apiBaseUrl === undefined ? SYNTHETIC_API_URL : opts.apiBaseUrl },
        mailSender: {
          sendDeletionOtp: async () => {
            throw new Error('mail sender must not be called on rejected requests');
          },
          close: () => {},
        },
      },
    });
    return result();
  };

  // Non-POST rejected with 405 and Allow: POST
  const getRes = await invoke(ACCOUNT_DELETION_REQUEST_PATH, { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.allow, 'POST');
  assert.equal(getRes.headers['cache-control'], 'no-store');

  // Missing Origin, cross-origin, trusted-but-different origin, and cross-site Sec-Fetch-Site rejected
  const noOrigin = makeMockReq('POST', ACCOUNT_DELETION_REQUEST_PATH, {
    'content-type': 'application/json',
  }, JSON.stringify({ email: SYNTHETIC_EMAIL }));
  {
    const { res, result } = makeMockRes();
    await handleAccountDeletionRequest({
      req: noOrigin,
      res,
      pathname: ACCOUNT_DELETION_REQUEST_PATH,
      resolvedOrigin: SYNTHETIC_ORIGIN,
      webHeaders: new Headers(),
      auth: makeStubAuth(validSession),
      config,
      pool: UNEXPECTED_POOL,
      deps: { env: { VITE_API_BASE_URL: SYNTHETIC_API_URL } },
    });
    assert.equal(result().status, 403);
    assert.equal(JSON.parse(result().body).code, 'INVALID_ORIGIN');
  }

  for (const origin of ['https://evil.aura.test', SYNTHETIC_OTHER_TRUSTED_ORIGIN, 'null']) {
    const res = await invoke(ACCOUNT_DELETION_REQUEST_PATH, { headers: { origin } });
    assert.equal(res.status, 403, `expected 403 for origin ${origin}`);
    assert.equal(JSON.parse(res.body).code, 'INVALID_ORIGIN');
  }
  const badFetchSite = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(badFetchSite.status, 403);

  // Content-type, oversized body, malformed JSON, unexpected keys, invalid fields
  const formRes = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(formRes.status, 415);

  const bigRes = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    body: JSON.stringify({ email: SYNTHETIC_EMAIL, pad: 'x'.repeat(20_000) }),
  });
  assert.equal(bigRes.status, 413);

  const badJson = await invoke(ACCOUNT_DELETION_REQUEST_PATH, { body: '{bad' });
  assert.equal(badJson.status, 400);

  const extraKey = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    body: JSON.stringify({ email: SYNTHETIC_EMAIL, userId: 'victim' }),
  });
  assert.equal(extraKey.status, 400);

  const badConfirmation = await invoke(ACCOUNT_DELETION_CONFIRM_PATH, {
    body: JSON.stringify({ email: SYNTHETIC_EMAIL, code: '123456', confirmation: 'delete' }),
  });
  assert.equal(badConfirmation.status, 400);
  assert.equal(JSON.parse(badConfirmation.body).code, 'INVALID_CONFIRMATION');

  const badCode = await invoke(ACCOUNT_DELETION_CONFIRM_PATH, {
    body: JSON.stringify({ email: SYNTHETIC_EMAIL, code: '12345', confirmation: 'DELETE' }),
  });
  assert.equal(badCode.status, 400);
  assert.equal(JSON.parse(badCode.body).code, 'INVALID_DELETION_CODE');

  // Unauthenticated, __demo__, unverified email, expired session, email mismatch
  const unauth = await invoke(ACCOUNT_DELETION_REQUEST_PATH, { session: null });
  assert.equal(unauth.status, 401);

  const demo = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    session: {
      ...validSession,
      user: { ...validSession.user, id: '__demo__' },
    },
  });
  assert.equal(demo.status, 401);
  assert.equal(JSON.parse(demo.body).code, 'INVALID_AUTH_SUBJECT');

  const unverified = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    session: {
      ...validSession,
      user: { ...validSession.user, emailVerified: false },
    },
  });
  assert.equal(unverified.status, 403);
  assert.equal(JSON.parse(unverified.body).code, 'EMAIL_NOT_VERIFIED');

  const expired = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    session: {
      ...validSession,
      session: { ...validSession.session, expiresAt: new Date(Date.now() - 1000) },
    },
  });
  assert.equal(expired.status, 401);

  const mismatch = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    body: JSON.stringify({ email: 'other-student@aura-rehearsal.org' }),
  });
  assert.equal(mismatch.status, 403);
  assert.equal(JSON.parse(mismatch.body).code, 'EMAIL_MISMATCH');

  // Missing API URL and disabled mail fail closed
  const noApi = await invoke(ACCOUNT_DELETION_REQUEST_PATH, { apiBaseUrl: '' });
  assert.equal(noApi.status, 503);
  assert.equal(JSON.parse(noApi.body).code, 'WORKSPACE_CLEANUP_NOT_CONFIGURED');

  const disabledMailConfig = loadTestConfig({ AUTH_EMAIL_TRANSPORT_ENABLED: 'false' });
  const noMail = await invoke(ACCOUNT_DELETION_REQUEST_PATH, {
    configOverride: disabledMailConfig,
  });
  assert.equal(noMail.status, 503);
  assert.equal(JSON.parse(noMail.body).code, 'EMAIL_SENDER_NOT_CONFIGURED');
});

test('deleteAllOwnerWorkspaces enforces demo/ID validation, no redirects, partial failure, 429 Retry-After, empty recheck, and timeout', async () => {
  const seenCalls: Array<{ url: string; method: string; auth: string | null; redirect: string | undefined }> = [];

  // Happy path + 404 idempotent delete + recheck empty
  let listCount = 0;
  const okRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      seenCalls.push({
        url,
        method,
        auth: headers.get('authorization'),
        redirect: init?.redirect,
      });
      if (method === 'GET') {
        listCount += 1;
        return new Response(
          JSON.stringify({
            items:
              listCount === 1
                ? [
                    { id: WS_1, is_demo: false },
                    { id: WS_2, is_demo: false },
                  ]
                : [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith(WS_1)) return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    },
  });
  assert.deepEqual(okRes, { ok: true, deletedIds: [WS_1, WS_2] });
  assert.equal(seenCalls.length, 4);
  assert.ok(seenCalls.every((c) => c.auth === `Bearer ${SYNTHETIC_JWT}`));
  assert.ok(seenCalls.every((c) => c.redirect === 'manual'));

  // Rejects demo workspace without calling DELETE
  let deleteAttempted = false;
  const demoRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (_input, init) => {
      if (init?.method === 'DELETE') deleteAttempted = true;
      return new Response(JSON.stringify({ items: [{ id: WS_1, is_demo: true }] }), {
        status: 200,
      });
    },
  });
  assert.equal(demoRes.ok, false);
  assert.equal(deleteAttempted, false);
  if (!demoRes.ok) {
    assert.equal(demoRes.status, 502);
    assert.equal(demoRes.code, 'WORKSPACE_CLEANUP_INVALID_RESPONSE');
    assert.equal(demoRes.retryable, false);
  }

  // Rejects invalid/traversal workspace ID without calling DELETE
  deleteAttempted = false;
  const badIdRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (_input, init) => {
      if (init?.method === 'DELETE') deleteAttempted = true;
      return new Response(JSON.stringify({ items: [{ id: '../admin', is_demo: false }] }), {
        status: 200,
      });
    },
  });
  assert.equal(badIdRes.ok, false);
  assert.equal(deleteAttempted, false);
  if (!badIdRes.ok) {
    assert.equal(badIdRes.status, 502);
    assert.equal(badIdRes.code, 'WORKSPACE_CLEANUP_INVALID_RESPONSE');
  }

  // Rejects malformed GET /workspaces JSON envelope cleanly with 502
  const malformedRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async () => new Response(JSON.stringify({ wrong: [] }), { status: 200 }),
  });
  assert.equal(malformedRes.ok, false);
  if (!malformedRes.ok) {
    assert.equal(malformedRes.status, 502);
    assert.equal(malformedRes.code, 'WORKSPACE_CLEANUP_INVALID_RESPONSE');
    assert.equal(malformedRes.retryable, true);
  }

  // Rejects 3xx redirect without leaking bearer token
  let redirectFollowed = false;
  const redirRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (input) => {
      if (String(input).includes('attacker')) redirectFollowed = true;
      return new Response(null, {
        status: 302,
        headers: { location: 'https://attacker.aura.test/collect' },
      });
    },
  });
  assert.equal(redirRes.ok, false);
  assert.equal(redirectFollowed, false);
  if (!redirRes.ok) assert.equal(redirRes.status, 502);

  // Partial failure returns retryable 503 without leaking upstream body or JWT
  const partialRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (input, init) => {
      if (init?.method === 'GET') {
        return new Response(
          JSON.stringify({ items: [{ id: WS_1, is_demo: false }, { id: WS_2, is_demo: false }] }),
          { status: 200 },
        );
      }
      if (String(input).endsWith(WS_1)) return new Response(null, { status: 204 });
      return new Response('sensitive-backend-trace', { status: 503 });
    },
  });
  assert.equal(partialRes.ok, false);
  if (!partialRes.ok) {
    assert.equal(partialRes.status, 503);
    assert.equal(partialRes.retryable, true);
    assert.ok(!partialRes.message.includes('sensitive-backend-trace'));
    assert.ok(!partialRes.message.includes(SYNTHETIC_JWT));
  }

  // 429 preserves numeric Retry-After
  const rateRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async () => new Response(null, { status: 429, headers: { 'retry-after': '42' } }),
  });
  assert.equal(rateRes.ok, false);
  if (!rateRes.ok) {
    assert.equal(rateRes.status, 429);
    assert.equal(rateRes.retryable, true);
    assert.equal(rateRes.retryAfterSeconds, 42);
  }

  // Recheck non-empty fails closed with 409 retryable
  const incompleteRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (_input, init) => {
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({ items: [{ id: WS_1, is_demo: false }] }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(incompleteRes.ok, false);
  if (!incompleteRes.ok) {
    assert.equal(incompleteRes.status, 409);
    assert.equal(incompleteRes.code, 'WORKSPACE_CLEANUP_INCOMPLETE');
    assert.equal(incompleteRes.retryable, true);
  }

  // Bounded fetch timeout aborts hung upstream calls
  const timeoutRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchTimeoutMs: 40,
    totalTimeoutMs: 200,
    fetchFn: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) {
    assert.equal(timeoutRes.status, 503);
    assert.equal(timeoutRes.retryable, true);
  }

  // Owners with >100 spaces are NOT refused arbitrarily
  const manyIds = Array.from(
    { length: 120 },
    (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  );
  const remainingMany = new Set(manyIds);
  const manyRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchFn: async (input, init) => {
      if (init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            items: Array.from(remainingMany, (id) => ({ id, is_demo: false })),
          }),
          { status: 200 },
        );
      }
      const id = String(input).split('/').pop()!;
      remainingMany.delete(id);
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(manyRes.ok, true);
  if (manyRes.ok) {
    assert.equal(manyRes.deletedIds.length, 120);
  }
  assert.equal(remainingMany.size, 0);

  // Total timeout mid-batch (>100 spaces) fails closed and retryably
  let nowTick = 0;
  let deletesBeforeTimeout = 0;
  const batchTimeoutRes = await deleteAllOwnerWorkspaces({
    apiBaseUrl: SYNTHETIC_API_URL,
    bearerToken: SYNTHETIC_JWT,
    fetchTimeoutMs: 1000,
    totalTimeoutMs: 25,
    now: () => nowTick,
    fetchFn: async (_input, init) => {
      if (init?.method === 'GET') {
        return new Response(
          JSON.stringify({ items: manyIds.map((id) => ({ id, is_demo: false })) }),
          { status: 200 },
        );
      }
      deletesBeforeTimeout += 1;
      nowTick += 10;
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(batchTimeoutRes.ok, false);
  assert.equal(deletesBeforeTimeout, 3);
  if (!batchTimeoutRes.ok) {
    assert.equal(batchTimeoutRes.status, 503);
    assert.equal(batchTimeoutRes.code, 'WORKSPACE_CLEANUP_TIMEOUT');
    assert.equal(batchTimeoutRes.retryable, true);
  }
});

test('handleAccountDeletionRequest parses Vercel pre-parsed req.body variants cleanly', async () => {
  const config = loadTestConfig();
  const validSession = {
    session: { id: SYNTHETIC_SESSION_ID, expiresAt: new Date(Date.now() + 60_000) },
    user: { id: SYNTHETIC_USER_ID, email: SYNTHETIC_EMAIL, emailVerified: true },
  };
  for (const variant of [
    { name: 'object-ended', ended: true, body: { email: 'other@aura-rehearsal.org' } },
    { name: 'string-ended', ended: true, body: JSON.stringify({ email: 'other@aura-rehearsal.org' }) },
    { name: 'buffer-ended', ended: true, body: Buffer.from(JSON.stringify({ email: 'other@aura-rehearsal.org' })) },
    { name: 'empty-stream-preparsed', ended: false, body: { email: 'other@aura-rehearsal.org' } },
  ]) {
    const req = Readable.from([]) as unknown as IncomingMessage & {
      method: string;
      url: string;
      headers: Record<string, string>;
      body?: unknown;
      readableEnded: boolean;
    };
    req.method = 'POST';
    req.url = ACCOUNT_DELETION_REQUEST_PATH;
    req.headers = {
      origin: SYNTHETIC_ORIGIN,
      'content-type': 'application/json',
    };
    req.body = variant.body;
    Object.defineProperty(req, 'readableEnded', { value: variant.ended, configurable: true });
    const { res, result } = makeMockRes();
    await handleAccountDeletionRequest({
      req,
      res,
      pathname: ACCOUNT_DELETION_REQUEST_PATH,
      resolvedOrigin: SYNTHETIC_ORIGIN,
      webHeaders: new Headers({ origin: SYNTHETIC_ORIGIN }),
      auth: makeStubAuth(validSession),
      config,
      pool: UNEXPECTED_POOL,
      deps: { env: { VITE_API_BASE_URL: SYNTHETIC_API_URL } },
    });
    assert.equal(result().status, 403, `variant ${variant.name} should parse JSON and hit EMAIL_MISMATCH`);
    assert.equal(JSON.parse(result().body).code, 'EMAIL_MISMATCH');
  }
});

test('buildExpiredSessionCookies clears exact Better Auth cookies and chunks matching TLS mode', () => {
  const httpsCookies = buildExpiredSessionCookies(
    '__Secure-better-auth.session_token=abc; __Secure-better-auth.session_data.0=d0; __Secure-better-auth.session_data.1=d1; unrelated=keep',
    { isHttps: true },
  );
  assert.ok(httpsCookies.some((c) => c.startsWith('__Secure-better-auth.session_token=; ')));
  assert.ok(httpsCookies.some((c) => c.startsWith('__Secure-better-auth.session_data.0=; ')));
  assert.ok(httpsCookies.some((c) => c.startsWith('__Secure-better-auth.session_data.1=; ')));
  assert.ok(httpsCookies.every((c) => !c.startsWith('unrelated=')));
  assert.ok(httpsCookies.every((c) => c.includes('Max-Age=0') && c.includes('HttpOnly') && c.includes('Secure')));

  const httpCookies = buildExpiredSessionCookies('better-auth.session_token=abc', { isHttps: false });
  assert.ok(httpCookies.some((c) => c.startsWith('better-auth.session_token=; ')));
  assert.ok(httpCookies.every((c) => !c.includes('; Secure')));
});

test('api/auth blocks built-in delete-user bypass routes and rejects account-deletion OTP type on generic send endpoint', async () => {
  const savedEnv = { ...process.env };
  try {
    process.env.BETTER_AUTH_SECRET = SYNTHETIC_SECRET;
    process.env.BETTER_AUTH_URL = SYNTHETIC_ORIGIN;
    process.env.AUTH_DATABASE_URL = SYNTHETIC_DB_URL;
    process.env.GOOGLE_CLIENT_ID = '123456789-synthetic.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'GOCSPX-synthetic-unit-secret';
    process.env.AUTH_ENABLE_EMAIL_PASSWORD = 'true';
    process.env.AUTH_EMAIL_TRANSPORT_ENABLED = 'true';
    process.env.AUTH_SMTP_HOST = 'smtp.aura-rehearsal.org';
    process.env.AUTH_SMTP_PORT = '587';
    process.env.AUTH_SMTP_USER = 'smtp-unit-user';
    process.env.AUTH_SMTP_PASS = 'smtp-unit-secret-pass';
    process.env.AUTH_SMTP_FROM = 'AURA Test <noreply@aura-rehearsal.org>';

    for (const url of [
      '/api/auth/delete-user',
      '/api/auth/DELETE-USER',
      '/api/auth/delete-user/callback?token=abc',
      '/api/auth?__aura_auth_path=delete-user',
      '/api/auth?__aura_auth_path=delete-user%2Fcallback',
    ]) {
      const req = makeMockReq('POST', url, { origin: SYNTHETIC_ORIGIN, 'content-type': 'application/json' }, '{}');
      const { res, result } = makeMockRes();
      await handler(req, res);
      assert.equal(result().status, 404, `expected 404 for ${url}`);
      assert.equal(JSON.parse(result().body).code, 'ENDPOINT_NOT_FOUND');
    }

    // Account-deletion path through top-level handler enforces missing Origin -> 403
    const reqNoOrigin = makeMockReq(
      'POST',
      '/api/auth?__aura_auth_path=account-deletion%2Frequest',
      { 'content-type': 'application/json' },
      JSON.stringify({ email: SYNTHETIC_EMAIL }),
    );
    const { res: resNoOrigin, result: resultNoOrigin } = makeMockRes();
    await handler(reqNoOrigin, resNoOrigin);
    assert.equal(resultNoOrigin().status, 403);
    assert.equal(JSON.parse(resultNoOrigin().body).code, 'INVALID_ORIGIN');

    const loaded = getSelfHostedAuth();
    if (loaded.ok) {
      await loaded.pool.end().catch(() => {});
    }
  } finally {
    process.env = savedEnv;
  }
});
