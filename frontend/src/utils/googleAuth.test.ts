import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpAuraApiClient } from '../api/client';
import { OfflineDemoApiClient } from '../api/mockAdapter';
import {
  PENDING_GOOGLE_OAUTH_KEY,
  PENDING_GOOGLE_OAUTH_TTL_MS,
  clearPendingGoogleOAuth,
  consumePendingGoogleOAuth,
  extractSdkHttpError,
  getTrustedOAuthCallbacks,
  inspectOAuthCallback,
  isAccountNotLinkedErrorCode,
  isGoogleSignInEnabled,
  resolveGoogleOAuthRedirectUrl,
  savePendingGoogleOAuth,
  stripOAuthCallbackParams,
  type GoogleAuthDriver,
  type NeonOAuthSdkClient,
} from './googleAuth';
import { createGoogleAuthClient } from './googleAuthSdk';

const API = 'https://api.example.test/api';
const NEON = 'https://auth.example.test/neondb/auth';

function makeJwt(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function makeMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

function withMockWindow(url: string, options?: { browserGlobals?: boolean }) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevHistory = (globalThis as { history?: unknown }).history;
  const historyCalls: string[] = [];
  const fakeWindow = {
    location: {
      href: url,
      assign: (next: string) => { fakeWindow.location.href = next; },
      origin: new URL(url).origin,
      search: new URL(url).search,
    },
    history: {
      state: { preserved: true },
      replaceState: (_state: unknown, _unused: string, nextUrl?: string | URL | null) => {
        if (nextUrl) {
          const str = String(nextUrl);
          historyCalls.push(str);
          fakeWindow.location.href = str;
          fakeWindow.location.search = new URL(str).search;
        }
      },
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  if (options?.browserGlobals) {
    (globalThis as { document?: unknown }).document = {};
    (globalThis as { history?: unknown }).history = fakeWindow.history;
  }
  return {
    fakeWindow,
    historyCalls,
    restore: () => {
      (globalThis as { window?: unknown }).window = prevWindow;
      if (options?.browserGlobals) {
        (globalThis as { document?: unknown }).document = prevDocument;
        (globalThis as { history?: unknown }).history = prevHistory;
      }
    },
  };
}

test('isGoogleSignInEnabled requires explicit opt-in, live mode, API URL, and valid Neon URL', () => {
  const valid = {
    VITE_GOOGLE_SIGN_IN: 'true',
    VITE_OFFLINE_DEMO_MODE: 'false',
    VITE_API_BASE_URL: API,
    VITE_NEON_AUTH_URL: NEON,
  };
  assert.equal(isGoogleSignInEnabled(valid), true);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_GOOGLE_SIGN_IN: 'false' }), false);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_GOOGLE_SIGN_IN: undefined }), false);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_OFFLINE_DEMO_MODE: 'true' }), false);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_API_BASE_URL: '  ' }), false);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_NEON_AUTH_URL: '' }), false);
  assert.equal(isGoogleSignInEnabled({ ...valid, VITE_NEON_AUTH_URL: 'javascript:alert(1)' }), false);
});

test('getTrustedOAuthCallbacks always returns fixed root path on origin', () => {
  assert.deepEqual(getTrustedOAuthCallbacks('https://studywithaura.vercel.app/evil?next=https://bad.test#x'), {
    callbackURL: 'https://studywithaura.vercel.app/',
    errorCallbackURL: 'https://studywithaura.vercel.app/',
  });
  assert.throws(() => getTrustedOAuthCallbacks('javascript:alert(1)'));
});

test('pending tab-local OAuth storage consumes once, rejects stale/invalid data, and tolerates blocked storage', () => {
  const storage = makeMemoryStorage();
  const now = 1_700_000_000_000;

  assert.equal(savePendingGoogleOAuth({ kind: 'new_space', name: '  DBMS  ' }, now, storage), true);
  const raw = storage.getItem(PENDING_GOOGLE_OAUTH_KEY);
  assert.ok(raw);
  assert.doesNotMatch(raw, /token|email|verifier/i);

  const first = consumePendingGoogleOAuth(now + 1000, storage);
  assert.deepEqual(first, { active: true, intent: { kind: 'new_space', name: 'DBMS' } });
  assert.equal(consumePendingGoogleOAuth(now + 1000, storage), null);

  // Stale record is dropped
  savePendingGoogleOAuth({ kind: 'template', name: 'PHYS 401' }, now, storage);
  assert.equal(consumePendingGoogleOAuth(now + PENDING_GOOGLE_OAUTH_TTL_MS + 1, storage), null);
  assert.equal(storage.getItem(PENDING_GOOGLE_OAUTH_KEY), null);

  // Future timestamp is dropped
  savePendingGoogleOAuth({ kind: 'template', name: 'PHYS 401' }, now + 5 * 60_000, storage);
  assert.equal(consumePendingGoogleOAuth(now, storage), null);

  // Malformed JSON and wrong provider are dropped
  storage.setItem(PENDING_GOOGLE_OAUTH_KEY, '{not-json');
  assert.equal(consumePendingGoogleOAuth(now, storage), null);
  storage.setItem(PENDING_GOOGLE_OAUTH_KEY, JSON.stringify({ provider: 'other', createdAt: now }));
  assert.equal(consumePendingGoogleOAuth(now, storage), null);

  // Blocked storage never throws
  const blocked: Storage = {
    get length() {
      return 0;
    },
    clear() {
      throw new Error('Blocked');
    },
    getItem() {
      throw new Error('Blocked');
    },
    key() {
      return null;
    },
    removeItem() {
      throw new Error('Blocked');
    },
    setItem() {
      throw new Error('Blocked');
    },
  };
  assert.equal(savePendingGoogleOAuth({ kind: 'new_space', name: 'X' }, now, blocked), false);
  assert.equal(consumePendingGoogleOAuth(now, blocked), null);
  assert.doesNotThrow(() => clearPendingGoogleOAuth(blocked));
});

test('inspectOAuthCallback classifies without leaking secrets and stripOAuthCallbackParams preserves unrelated params', () => {
  assert.deepEqual(inspectOAuthCallback(''), { kind: 'none' });
  assert.deepEqual(inspectOAuthCallback('?tab=chat'), { kind: 'none' });
  assert.deepEqual(inspectOAuthCallback('?neon_auth_session_verifier=super-secret-value'), { kind: 'verifier' });
  assert.deepEqual(inspectOAuthCallback('?neon_auth_session_verifier='), { kind: 'incomplete' });
  assert.deepEqual(inspectOAuthCallback('?code=abc&state=xyz'), { kind: 'incomplete' });
  assert.deepEqual(inspectOAuthCallback('?error=access_denied&error_description=raw'), {
    kind: 'error',
    cancelled: true,
  });
  assert.deepEqual(inspectOAuthCallback('?error=server_error&error_description=raw'), {
    kind: 'error',
    cancelled: false,
  });

  const env = withMockWindow(
    'https://app.example.test/?keep=1&neon_auth_session_verifier=v&error=x&error_description=y&code=c&state=s#section',
  );
  try {
    assert.equal(stripOAuthCallbackParams(), true);
    assert.equal(env.fakeWindow.location.href, 'https://app.example.test/?keep=1#section');
    assert.equal(stripOAuthCallbackParams(), false);
  } finally {
    env.restore();
  }
});

test('HttpAuraApiClient startGoogleSignIn loads SDK lazily with fixed callbacks and maps errors safely', async (t) => {
  const env = withMockWindow('https://studywithaura.vercel.app/');
  t.after(env.restore);
  let loadCalls = 0;
  let socialInput: unknown = null;
  let socialResult: Awaited<ReturnType<NeonOAuthSdkClient['signIn']['social']>> = {
    data: { url: 'https://accounts.google.com/o/oauth2/auth?x=1', redirect: false },
    error: null,
  };
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => {
      loadCalls += 1;
      return {
        signIn: {
          social: async (input) => {
            socialInput = input;
            return socialResult;
          },
        },
        getSession: async () => ({ data: null, error: null }),
      };
    },
  };

  const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver });
  assert.equal(client.isGoogleSignInEnabled(), true);
  assert.equal(loadCalls, 0);

  const ok = await client.startGoogleSignIn();
  assert.deepEqual(ok, { ok: true });
  assert.equal(loadCalls, 1);
  assert.equal(env.fakeWindow.location.href, socialResult.data?.url);
  const { fetchOptions, ...request } = socialInput as Parameters<NeonOAuthSdkClient['signIn']['social']>[0];
  assert.ok(fetchOptions.signal instanceof AbortSignal);
  assert.deepEqual(request, {
    disableRedirect: true,
    provider: 'google',
    callbackURL: 'https://studywithaura.vercel.app/',
    errorCallbackURL: 'https://studywithaura.vercel.app/',
  });

  socialResult = { data: null, error: { status: 403, code: 'INVALID_ORIGIN', message: 'RAW ORIGIN MSG' } };
  const originErr = await client.startGoogleSignIn();
  assert.equal(originErr.ok, false);
  if (!originErr.ok) {
    assert.equal(originErr.error?.code, 'INVALID_ORIGIN');
    assert.doesNotMatch(originErr.error?.message ?? '', /RAW ORIGIN MSG/);
  }

  socialResult = { data: { url: 'https://accounts.google.com.example.test/', redirect: false }, error: null };
  const noRedirect = await client.startGoogleSignIn();
  assert.equal(noRedirect.ok, false);
});

test('a cancelled or timed out Google request cannot navigate after a late response', async (t) => {
  const origin = 'https://app.example.test/';
  const env = withMockWindow(origin);
  t.after(env.restore);
  const controller = new AbortController();
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => origin,
    loadClient: async () => ({
      signIn: {
        social: async ({ fetchOptions }) => {
          assert.ok(fetchOptions.signal);
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { data: { url: 'https://accounts.google.com/login', redirect: false } };
        },
      },
      getSession: async () => new Promise((resolve) => setTimeout(() => resolve({ data: null }), 20)),
    }),
  };
  const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver, authTimeoutMs: 5 });
  const cancelled = await client.startGoogleSignIn({ signal: controller.signal });
  assert.deepEqual(cancelled, { ok: false, superseded: true });
  const timedOut = await client.startGoogleSignIn();
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.error?.code, 'AUTH_TIMEOUT');
  const expired = await client.authenticate({ kind: 'google_callback' });
  assert.equal(expired.status, 'error');
  if (expired.status === 'error') assert.equal(expired.code, 'AUTH_TIMEOUT');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(env.fakeWindow.location.href, origin);
});

test('HttpAuraApiClient google_callback exchanges verifier, strips history, and overlaps protected reads', async (t) => {
  const env = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-token-123');
  try {
    const jwt = makeJwt('user-google-1');
    const started: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      started.push(url);
      assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${jwt}`);
      if (url === `${API}/auth/session`) {
        return Response.json({ user: { id: 'user-google-1', email: 'g@uni.edu' }, web_search_available: false });
      }
      if (url === `${API}/workspaces`) {
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const driver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: jwt }, user: { id: 'user-google-1', email: 'g@uni.edu' } },
          error: null,
        }),
      }),
    };

    const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver });
    const res = await client.authenticate({ kind: 'google_callback' });
    assert.equal(res.status, 'verified');
    assert.equal(env.fakeWindow.location.search, '');
    assert.deepEqual(started, [`${API}/auth/session`, `${API}/workspaces`]);
    if (res.status === 'verified') {
      assert.equal(res.session.user.id, 'user-google-1');
      assert.deepEqual(await res.spaces, { status: 'ok', items: [] });
    }
  } finally {
    env.restore();
  }
});

test('HttpAuraApiClient google_callback falls back when session.token is opaque and rejects __demo__', async (t) => {
  const env = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-opaque');
  try {
    const jwt = makeJwt('user-google-2');
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === `${NEON}/get-session`) {
        return Response.json({}, { headers: { 'set-auth-jwt': jwt } });
      }
      if (url === `${API}/auth/session`) {
        return Response.json({ user: { id: 'user-google-2', email: 'g2@uni.edu' } });
      }
      if (url === `${API}/workspaces`) {
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const opaqueDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: 'opaque-session-id' } },
          error: null,
        }),
      }),
    };
    const client = new HttpAuraApiClient(API, NEON, { googleAuth: opaqueDriver });
    const res = await client.authenticate({ kind: 'google_callback' });
    assert.equal(res.status, 'verified');
    assert.equal(env.fakeWindow.location.search, '');

    const demoJwt = makeJwt('__demo__');
    const demoDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: demoJwt } },
          error: null,
        }),
      }),
    };
    const demoClient = new HttpAuraApiClient(API, NEON, { googleAuth: demoDriver });
    const blocked = await demoClient.authenticate({ kind: 'google_callback' });
    assert.equal(blocked.status, 'error');
    if (blocked.status === 'error') {
      assert.equal(blocked.code, 'INVALID_AUTH_SUBJECT');
    }
  } finally {
    env.restore();
  }
});

test('opaque Google callback rejects cross-account cookie switch, flags missing subject, and respects callback deadline', async (t) => {
  // 1. Account A callback with opaque token must reject account B JWT from fallback read
  const envSwitch = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-switch');
  try {
    const bobJwt = makeJwt('user-b');
    let protectedCalls = 0;
    const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === `${NEON}/get-session`) {
        return Response.json({}, { headers: { 'set-auth-jwt': bobJwt } });
      }
      protectedCalls += 1;
      throw new Error(`Unexpected protected fetch: ${url}`);
    });

    const aliceDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: 'opaque-alice' }, user: { id: 'user-a' } },
          error: null,
        }),
      }),
    };
    const switchClient = new HttpAuraApiClient(API, NEON, { googleAuth: aliceDriver });
    const switchRes = await switchClient.authenticate({ kind: 'google_callback' });
    assert.equal(switchRes.status, 'error');
    if (switchRes.status === 'error') {
      assert.equal(switchRes.code, 'ACCOUNT_CHANGED');
      assert.equal(switchRes.retryable, false);
    }
    assert.equal(protectedCalls, 0);
    fetchMock.mock.restore();
  } finally {
    envSwitch.restore();
  }

  // 2. Missing callback user ID allows sign-in but disables automatic draft resume
  const envUnbound = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-unbound');
  try {
    const jwt = makeJwt('user-unbound');
    const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url === `${NEON}/get-session`) {
        return Response.json({}, { headers: { 'set-auth-jwt': jwt } });
      }
      if (url === `${API}/auth/session`) {
        return Response.json({ user: { id: 'user-unbound', email: 'u@uni.edu' } });
      }
      if (url === `${API}/workspaces`) {
        return Response.json({ items: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const unboundDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: 'opaque-no-user' } },
          error: null,
        }),
      }),
    };
    const unboundClient = new HttpAuraApiClient(API, NEON, { googleAuth: unboundDriver });
    const unboundRes = await unboundClient.authenticate({ kind: 'google_callback' });
    assert.equal(unboundRes.status, 'verified');
    if (unboundRes.status === 'verified') {
      assert.equal(unboundRes.allowDraftResume, false);
      assert.deepEqual(await unboundRes.spaces, { status: 'ok', items: [] });
    }
    fetchMock.mock.restore();
  } finally {
    envUnbound.restore();
  }

  // 3. Slow cookie fallback exchange is cut off by callbackSignal deadline
  const envTimeout = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-timeout');
  try {
    let sawAbortedSignal = false;
    let protectedCalls = 0;
    const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
      if (url === `${NEON}/get-session`) {
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(Response.json({}, { headers: { 'set-auth-jwt': makeJwt('user-late') } })),
            80,
          );
          options?.signal?.addEventListener('abort', () => {
            sawAbortedSignal = true;
            clearTimeout(timer);
            reject(options.signal?.reason ?? new DOMException('Timed out', 'AbortError'));
          });
        });
      }
      protectedCalls += 1;
      throw new Error(`Unexpected fetch after deadline: ${url}`);
    });

    const slowFallbackDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({
          data: { session: { token: 'opaque-slow' }, user: { id: 'user-late' } },
          error: null,
        }),
      }),
    };
    const timeoutClient = new HttpAuraApiClient(API, NEON, {
      googleAuth: slowFallbackDriver,
      authTimeoutMs: 25,
    });
    const timeoutRes = await timeoutClient.authenticate({ kind: 'google_callback' });
    assert.equal(timeoutRes.status, 'error');
    if (timeoutRes.status === 'error') {
      assert.equal(timeoutRes.code, 'AUTH_TIMEOUT');
    }
    assert.equal(sawAbortedSignal, true);
    assert.equal(protectedCalls, 0);
    fetchMock.mock.restore();
  } finally {
    envTimeout.restore();
  }
});

test('HttpAuraApiClient google_callback handles blocked cookies cleanly and OfflineDemoApiClient stays isolated', async () => {
  const env = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-blocked');
  try {
    const nullDriver: GoogleAuthDriver = {
      enabled: true,
      getOrigin: () => 'https://app.example.test',
      loadClient: async () => ({
        signIn: { social: async () => ({ data: null, error: null }) },
        getSession: async () => ({ data: null, error: null }),
      }),
    };
    const client = new HttpAuraApiClient(API, NEON, { googleAuth: nullDriver });
    const res = await client.authenticate({ kind: 'google_callback' });
    assert.equal(res.status, 'error');
    if (res.status === 'error') {
      assert.equal(res.code, 'SESSION_UNAVAILABLE');
    }
    assert.equal(env.fakeWindow.location.search, '');

    const offline = new OfflineDemoApiClient();
    assert.equal(offline.isGoogleSignInEnabled(), false);
    const offlineStart = await offline.startGoogleSignIn();
    assert.equal(offlineStart.ok, false);
    const offlineCb = await offline.authenticate({ kind: 'google_callback' });
    assert.equal(offlineCb.status, 'error');
  } finally {
    env.restore();
  }
});

test('extractSdkHttpError prefers raw nested error status/code and ignores non-HTTP failures', () => {
  assert.deepEqual(
    extractSdkHttpError({
      status: 401,
      code: 'bad_jwt',
      error: { status: 403, code: 'INVALID_ORIGIN', message: 'RAW' },
    }),
    { status: 403, code: 'INVALID_ORIGIN' },
  );
  assert.deepEqual(
    extractSdkHttpError({ status: 429, code: 'over_request_rate_limit' }),
    { status: 429, code: 'over_request_rate_limit' },
  );
  assert.deepEqual(
    extractSdkHttpError({ status: 503, code: 'feature_not_supported', error: { status: 503 } }),
    { status: 503, code: 'feature_not_supported' },
  );
  assert.equal(extractSdkHttpError(new TypeError('Failed to fetch')), null);
  assert.equal(extractSdkHttpError(new Error('offline')), null);
  assert.equal(extractSdkHttpError({ code: 'ENOENT' }), null);
  assert.equal(extractSdkHttpError({ status: 0, statusText: 'Fetch Error' }), null);
  assert.equal(extractSdkHttpError({ status: 200 }), null);
  assert.equal(extractSdkHttpError(null), null);
});

test('real @neon/auth SDK thrown HTTP errors are normalized in startGoogleSignIn and google_callback', async (t) => {
  const realDriver = (baseUrl: string): GoogleAuthDriver => ({
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => createGoogleAuthClient(baseUrl),
  });

  // 1. startGoogleSignIn with real SDK throwing AuthApiError / AuthError
  const startCases: Array<{
    name: string;
    neonUrl: string;
    status: number;
    body: Record<string, unknown>;
    expectedCode: string;
    expectedRetryable: boolean;
  }> = [
    {
      name: '403 INVALID_ORIGIN',
      neonUrl: 'https://auth-start-403.example.test/neondb/auth',
      status: 403,
      body: { code: 'INVALID_ORIGIN', message: 'RAW START ORIGIN MSG' },
      expectedCode: 'INVALID_ORIGIN',
      expectedRetryable: false,
    },
    {
      name: '429 rate limit',
      neonUrl: 'https://auth-start-429.example.test/neondb/auth',
      status: 429,
      body: { message: 'RAW START RATE MSG' },
      expectedCode: 'AUTH_RATE_LIMITED',
      expectedRetryable: true,
    },
    {
      name: '503 AuthError',
      neonUrl: 'https://auth-start-503.example.test/neondb/auth',
      status: 503,
      body: { message: 'RAW START 503 MSG' },
      expectedCode: 'AUTH_UNAVAILABLE',
      expectedRetryable: true,
    },
  ];

  let nextResponse: () => Promise<Response> = async () => Response.json({}, { status: 500 });
  t.mock.method(globalThis, 'fetch', async () => nextResponse());

  const startEnv = withMockWindow('https://studywithaura.vercel.app/');
  t.after(startEnv.restore);

  for (const tc of startCases) {
    nextResponse = async () => Response.json(tc.body, { status: tc.status });
    const client = new HttpAuraApiClient(API, tc.neonUrl, { googleAuth: realDriver(tc.neonUrl) });
    const res = await client.startGoogleSignIn();
    assert.equal(res.ok, false, tc.name);
    if (!res.ok) {
      assert.equal(res.error?.code, tc.expectedCode, tc.name);
      assert.equal(res.error?.retryable, tc.expectedRetryable, tc.name);
      assert.doesNotMatch(res.error?.message ?? '', /RAW START/, tc.name);
    }
  }

  // Real network failure still maps to AUTH_NETWORK_ERROR
  nextResponse = async () => {
    throw new TypeError('Failed to fetch');
  };
  const netClient = new HttpAuraApiClient(API, 'https://auth-start-net.example.test/neondb/auth', {
    googleAuth: realDriver('https://auth-start-net.example.test/neondb/auth'),
  });
  const netRes = await netClient.startGoogleSignIn();
  assert.equal(netRes.ok, false);
  if (!netRes.ok) {
    assert.equal(netRes.error?.code, 'AUTH_NETWORK_ERROR');
    assert.equal(netRes.error?.retryable, true);
  }
  startEnv.restore();

  // 2. google_callback with real SDK throwing AuthApiError / AuthError
  const cbCases: Array<{
    name: string;
    neonUrl: string;
    status: number;
    body: Record<string, unknown>;
    expectedCode: string;
    expectedRetryable: boolean;
  }> = [
    {
      name: '401 invalid verifier',
      neonUrl: 'https://auth-cb-401.example.test/neondb/auth',
      status: 401,
      body: { code: 'VERIFICATION_NOT_FOUND', message: 'RAW CB 401 MSG' },
      expectedCode: 'OAUTH_CALLBACK_INVALID',
      expectedRetryable: true,
    },
    {
      name: '403 INVALID_ORIGIN',
      neonUrl: 'https://auth-cb-403.example.test/neondb/auth',
      status: 403,
      body: { code: 'INVALID_ORIGIN', message: 'RAW CB 403 MSG' },
      expectedCode: 'INVALID_ORIGIN',
      expectedRetryable: false,
    },
    {
      name: '429 rate limit',
      neonUrl: 'https://auth-cb-429.example.test/neondb/auth',
      status: 429,
      body: { message: 'RAW CB 429 MSG' },
      expectedCode: 'AUTH_RATE_LIMITED',
      expectedRetryable: true,
    },
    {
      name: '500 AuthError',
      neonUrl: 'https://auth-cb-500.example.test/neondb/auth',
      status: 500,
      body: { message: 'RAW CB 500 MSG' },
      expectedCode: 'AUTH_UNAVAILABLE',
      expectedRetryable: true,
    },
  ];

  for (const tc of cbCases) {
    const cbEnv = withMockWindow(
      'https://studywithaura.vercel.app/?neon_auth_session_verifier=v-sdk-err',
      { browserGlobals: true },
    );
    try {
      nextResponse = async () => Response.json(tc.body, { status: tc.status });
      const client = new HttpAuraApiClient(API, tc.neonUrl, { googleAuth: realDriver(tc.neonUrl) });
      const res = await client.authenticate({ kind: 'google_callback' });
      assert.equal(res.status, 'error', tc.name);
      if (res.status === 'error') {
        assert.equal(res.code, tc.expectedCode, tc.name);
        assert.equal(res.httpStatus, tc.status, tc.name);
        assert.equal(res.retryable, tc.expectedRetryable, tc.name);
        assert.doesNotMatch(res.message, /RAW CB/, tc.name);
      }
      assert.equal(cbEnv.fakeWindow.location.search, '', tc.name);
    } finally {
      cbEnv.restore();
    }
  }

  // Real network failure on callback still maps to AUTH_NETWORK_ERROR
  const cbNetEnv = withMockWindow(
    'https://studywithaura.vercel.app/?neon_auth_session_verifier=v-sdk-net',
    { browserGlobals: true },
  );
  try {
    nextResponse = async () => {
      throw new TypeError('Failed to fetch');
    };
    const client = new HttpAuraApiClient(API, 'https://auth-cb-net.example.test/neondb/auth', {
      googleAuth: realDriver('https://auth-cb-net.example.test/neondb/auth'),
    });
    const res = await client.authenticate({ kind: 'google_callback' });
    assert.equal(res.status, 'error');
    if (res.status === 'error') {
      assert.equal(res.code, 'AUTH_NETWORK_ERROR');
      assert.equal(res.retryable, true);
    }
  } finally {
    cbNetEnv.restore();
  }
});

test('real @neon/auth SDK successful google_callback exchanges verifier and overlaps protected reads', async (t) => {
  const neonUrl = 'https://auth-cb-ok.example.test/neondb/auth';
  const jwt = makeJwt('user-real-sdk-1');
  const env = withMockWindow(
    'https://studywithaura.vercel.app/?neon_auth_session_verifier=v-sdk-ok',
    { browserGlobals: true },
  );
  t.after(env.restore);

  const started: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    started.push(url);
    if (url.startsWith(`${neonUrl}/get-session`)) {
      assert.equal(new URL(url).searchParams.get('neon_auth_session_verifier'), 'v-sdk-ok');
      return Response.json(
        { session: { token: 'opaque-id' }, user: { id: 'user-real-sdk-1', email: 'r@uni.edu' } },
        { status: 200, headers: { 'set-auth-jwt': jwt } },
      );
    }
    assert.equal(new Headers(options?.headers).get('Authorization'), `Bearer ${jwt}`);
    if (url === `${API}/auth/session`) {
      return Response.json({ user: { id: 'user-real-sdk-1', email: 'r@uni.edu' }, web_search_available: false });
    }
    if (url === `${API}/workspaces`) {
      return Response.json({ items: [] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, neonUrl, {
    googleAuth: {
      enabled: true,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => createGoogleAuthClient(neonUrl),
    },
  });
  const res = await client.authenticate({ kind: 'google_callback' });
  assert.equal(res.status, 'verified');
  assert.equal(env.fakeWindow.location.search, '');
  if (res.status === 'verified') {
    assert.equal(res.session.user.id, 'user-real-sdk-1');
    assert.deepEqual(await res.spaces, { status: 'ok', items: [] });
  }
  assert.ok(started.some((u) => u.startsWith(`${neonUrl}/get-session`)));
  assert.deepEqual(started.slice(1), [`${API}/auth/session`, `${API}/workspaces`]);
});

test('resolveGoogleOAuthRedirectUrl allows only Google OAuth or exact Neon managed init URL', () => {
  const neon = 'https://ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth';
  const initUrl = `${neon}/sign-in/social/init?state=s-1&nonce=n-2`;
  assert.equal(resolveGoogleOAuthRedirectUrl(initUrl, neon)?.href, initUrl);
  assert.equal(resolveGoogleOAuthRedirectUrl(initUrl, `${neon}/`)?.href, initUrl);
  assert.equal(
    resolveGoogleOAuthRedirectUrl(`${neon}:443/sign-in/social/init?state=s-1`, neon),
    null,
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl(
      'https://ep-frosty.neonauth.us-east-2.aws.neon.tech:443/neondb/auth/sign-in/social/init?state=s-1',
      neon,
    )?.href,
    'https://ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init?state=s-1',
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl(
      'https://auth.example.test/sign-in/social/init?state=root',
      'https://auth.example.test',
    )?.href,
    'https://auth.example.test/sign-in/social/init?state=root',
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=1', neon)?.href,
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=1',
  );

  const rejected: Array<[string | null | undefined, string | null | undefined]> = [
    [undefined, neon],
    ['', neon],
    [` ${initUrl}`, neon],
    [`${initUrl}\n`, neon],
    [`/neondb/auth/sign-in/social/init?state=1`, neon],
    ['//accounts.google.com/o/oauth2/v2/auth', neon],
    [`//ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init`, neon],
    [`http://accounts.google.com/o/oauth2/v2/auth`, neon],
    [`http://ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init`, neon],
    ['javascript:alert(1)', neon],
    ['data:text/html,<script>alert(1)</script>', neon],
    ['https://user:pass@accounts.google.com/o/oauth2/v2/auth', neon],
    ['https://:@accounts.google.com/o/oauth2/v2/auth', neon],
    [`https://user:pass@ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init`, neon],
    [`https://user:@ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init`, neon],
    [`https://:@ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init`, neon],
    ['https://accounts.google.com\\evil', neon],
    ['https://ep-frosty.neonauth.us-east-2.aws.neon.tech\\neondb\\auth\\sign-in\\social\\init', neon],
    ['https://accounts.google.com.example.test/o/oauth2/v2/auth', neon],
    ['https://accounts.google.com:8443/o/oauth2/v2/auth', neon],
    ['https://evil.example.test/neondb/auth/sign-in/social/init', neon],
    ['https://ep-frosty.neonauth.us-east-2.aws.neon.tech.evil.test/neondb/auth/sign-in/social/init', neon],
    ['https://other.neonauth.us-east-2.aws.neon.tech/neondb/auth/sign-in/social/init', neon],
    ['https://ep-frosty.neonauth.us-east-2.aws.neon.tech:8443/neondb/auth/sign-in/social/init', neon],
    [`${neon}/sign-in/social/init/`, neon],
    [`${neon}/sign-in/social/init/extra`, neon],
    [`${neon}/sign-in/social/init-evil`, neon],
    [`${neon}/sign-in/social`, neon],
    [`${neon}/callback/google`, neon],
    [`${neon}/sign-out`, neon],
    ['https://ep-frosty.neonauth.us-east-2.aws.neon.tech/otherdb/auth/sign-in/social/init', neon],
    [`${neon}//sign-in/social/init`, neon],
    [`${neon}/sign-in/social/../social/init`, neon],
    [`${neon}/sign-in%2fsocial/init`, neon],
    [`${neon}/SIGN-IN/SOCIAL/INIT`, neon],
    [initUrl, undefined],
    [initUrl, `http://ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth`],
    [initUrl, `https://user:pass@ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth`],
    [initUrl, `${neon}?x=1`],
    [initUrl, `${neon}#frag`],
  ];
  for (const [candidate, configuredNeon] of rejected) {
    assert.equal(
      resolveGoogleOAuthRedirectUrl(candidate, configuredNeon),
      null,
      `Expected reject for ${String(candidate)} with neon=${String(configuredNeon)}`,
    );
  }
});

test('real @neon/auth SDK startGoogleSignIn follows managed init redirect and rejects untrusted destinations', async (t) => {
  const neonUrl = 'https://auth-managed-init.example.test/neondb/auth';
  const origin = 'https://preview.example.test/';
  const managedInitUrl = `${neonUrl}/sign-in/social/init?state=state-opaque&challenge=c-1`;
  const env = withMockWindow(origin, { browserGlobals: true });
  t.after(env.restore);

  let nextResponseUrl = managedInitUrl;
  const capturedRequests: Array<{ url: string; method?: string; credentials?: RequestCredentials; body?: string }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    capturedRequests.push({
      url,
      method: options?.method,
      credentials: options?.credentials,
      body: typeof options?.body === 'string' ? options.body : undefined,
    });
    return Response.json({ url: nextResponseUrl, redirect: false }, { status: 200 });
  });

  const client = new HttpAuraApiClient(API, neonUrl, {
    googleAuth: {
      enabled: true,
      getOrigin: () => 'https://preview.example.test',
      loadClient: async () => createGoogleAuthClient(neonUrl),
    },
  });

  const ok = await client.startGoogleSignIn();
  assert.deepEqual(ok, { ok: true });
  assert.equal(env.fakeWindow.location.href, managedInitUrl);
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0].url, `${neonUrl}/sign-in/social`);
  assert.equal(capturedRequests[0].method, 'POST');
  assert.equal(capturedRequests[0].credentials, 'include');
  assert.deepEqual(JSON.parse(capturedRequests[0].body ?? '{}'), {
    provider: 'google',
    callbackURL: origin,
    errorCallbackURL: origin,
    disableRedirect: true,
  });

  const badUrls = [
    'https://attacker.example.test/neondb/auth/sign-in/social/init?state=1',
    `${neonUrl}/callback/google?state=1`,
    '/neondb/auth/sign-in/social/init?state=1',
    `http://auth-managed-init.example.test/neondb/auth/sign-in/social/init?state=1`,
    `https://user:pass@auth-managed-init.example.test/neondb/auth/sign-in/social/init?state=1`,
  ];
  for (const badUrl of badUrls) {
    env.fakeWindow.location.href = origin;
    nextResponseUrl = badUrl;
    const blocked = await client.startGoogleSignIn();
    assert.equal(blocked.ok, false, badUrl);
    if (!blocked.ok) {
      assert.equal(blocked.error?.code, 'AUTH_UNAVAILABLE', badUrl);
    }
    assert.equal(env.fakeWindow.location.href, origin, badUrl);
  }
});

test('late managed init redirect cannot navigate after cancel or timeout', async (t) => {
  const origin = 'https://preview.example.test/';
  const env = withMockWindow(origin);
  t.after(env.restore);
  const controller = new AbortController();
  const managedInitUrl = `${NEON}/sign-in/social/init?state=late`;
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => origin,
    loadClient: async () => ({
      signIn: {
        social: async () => {
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { data: { url: managedInitUrl, redirect: false } };
        },
      },
      getSession: async () => ({ data: null }),
    }),
  };
  const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver, authTimeoutMs: 5 });
  const cancelled = await client.startGoogleSignIn({ signal: controller.signal });
  assert.deepEqual(cancelled, { ok: false, superseded: true });
  const timedOut = await client.startGoogleSignIn();
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.error?.code, 'AUTH_TIMEOUT');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(env.fakeWindow.location.href, origin);
});

test('real @neon/auth SDK google_callback falls back to cookie JWT exchange when header is absent', async (t) => {
  const neonUrl = 'https://auth-cb-opaque-real.example.test/neondb/auth';
  const jwt = makeJwt('user-real-opaque-1');
  const env = withMockWindow(
    'https://studywithaura.vercel.app/?neon_auth_session_verifier=v-sdk-opaque',
    { browserGlobals: true },
  );
  t.after(env.restore);

  const calls: Array<{ url: string; credentials?: RequestCredentials; cache?: RequestCache }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, credentials: options?.credentials, cache: options?.cache });
    if (url.startsWith(`${neonUrl}/get-session`)) {
      if (new URL(url).searchParams.get('neon_auth_session_verifier') === 'v-sdk-opaque') {
        return Response.json(
          { session: { token: 'opaque-id' }, user: { id: 'user-real-opaque-1', email: 'o@uni.edu' } },
          { status: 200 },
        );
      }
      return Response.json({}, { status: 200, headers: { 'set-auth-jwt': jwt } });
    }
    assert.equal(new Headers(options?.headers).get('Authorization'), `Bearer ${jwt}`);
    if (url === `${API}/auth/session`) {
      return Response.json({ user: { id: 'user-real-opaque-1', email: 'o@uni.edu' }, web_search_available: false });
    }
    if (url === `${API}/workspaces`) {
      return Response.json({ items: [] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, neonUrl, {
    googleAuth: {
      enabled: true,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => createGoogleAuthClient(neonUrl),
    },
  });
  const res = await client.authenticate({ kind: 'google_callback' });
  assert.equal(res.status, 'verified');
  assert.equal(env.fakeWindow.location.search, '');
  if (res.status === 'verified') {
    assert.equal(res.session.user.id, 'user-real-opaque-1');
    assert.deepEqual(await res.spaces, { status: 'ok', items: [] });
  }
  assert.equal(new URL(calls[0].url).searchParams.get('neon_auth_session_verifier'), 'v-sdk-opaque');
  assert.equal(calls[0].credentials, 'include');
  assert.equal(calls[0].cache, 'no-store');
  assert.equal(calls[1].url, `${neonUrl}/get-session`);
  assert.equal(calls[1].credentials, 'include');
  assert.deepEqual(calls.slice(2).map((c) => c.url), [`${API}/auth/session`, `${API}/workspaces`]);
});

test('account_not_linked is tightly allowlisted across URL inspection and returned/thrown SDK callback errors', async (t) => {
  assert.equal(isAccountNotLinkedErrorCode('account_not_linked'), true);
  assert.equal(isAccountNotLinkedErrorCode('  ACCOUNT_NOT_LINKED  '), true);
  assert.equal(isAccountNotLinkedErrorCode('account_not_linked_extra'), false);
  assert.equal(isAccountNotLinkedErrorCode('account not linked'), false);
  assert.equal(isAccountNotLinkedErrorCode(''), false);
  assert.equal(isAccountNotLinkedErrorCode(null), false);

  assert.deepEqual(
    inspectOAuthCallback('?error=account_not_linked&error_description=alice@example.com&neon_auth_session_verifier=should-ignore'),
    { kind: 'error', cancelled: false, category: 'account_not_linked' },
  );
  assert.deepEqual(
    inspectOAuthCallback('?error=%20ACCOUNT_NOT_LINKED%20&error_description=raw-secret'),
    { kind: 'error', cancelled: false, category: 'account_not_linked' },
  );
  assert.deepEqual(
    inspectOAuthCallback('?error=account_not_linked_extra&error_description=raw'),
    { kind: 'error', cancelled: false },
  );

  // Returned SDK error (with and without HTTP status) and thrown AuthApiError-like error
  const variants: Array<{
    name: string;
    setup: () => NeonOAuthSdkClient['getSession'];
    expectedCode: string;
    expectedRetryable: boolean;
  }> = [
    {
      name: 'returned 403 account_not_linked',
      setup: () => async () => ({
        data: null,
        error: { status: 403, code: 'ACCOUNT_NOT_LINKED', message: 'alice@example.com raw token' },
      }),
      expectedCode: 'ACCOUNT_NOT_LINKED',
      expectedRetryable: false,
    },
    {
      name: 'returned statusless account_not_linked',
      setup: () => async () => ({
        data: null,
        error: { code: 'account_not_linked', message: 'raw secret' },
      }),
      expectedCode: 'ACCOUNT_NOT_LINKED',
      expectedRetryable: false,
    },
    {
      name: 'thrown nested error account_not_linked',
      setup: () => async () => {
        throw Object.assign(new Error('outer raw msg'), {
          status: 400,
          code: 'oauth_error',
          error: { status: 409, code: 'account_not_linked', message: 'secret@example.com' },
        });
      },
      expectedCode: 'ACCOUNT_NOT_LINKED',
      expectedRetryable: false,
    },
    {
      name: 'returned 503 with account_not_linked code stays outage error',
      setup: () => async () => ({
        data: null,
        error: { status: 503, code: 'account_not_linked', message: 'outage detail' },
      }),
      expectedCode: 'AUTH_UNAVAILABLE',
      expectedRetryable: true,
    },
    {
      name: 'returned 429 with account_not_linked code stays rate limited',
      setup: () => async () => ({
        data: null,
        error: { status: 429, code: 'account_not_linked', message: 'rate limit detail' },
      }),
      expectedCode: 'AUTH_RATE_LIMITED',
      expectedRetryable: true,
    },
    {
      name: 'near-miss error code stays generic invalid callback',
      setup: () => async () => ({
        data: null,
        error: { status: 400, code: 'account_not_linked_extra', message: 'raw' },
      }),
      expectedCode: 'OAUTH_CALLBACK_INVALID',
      expectedRetryable: true,
    },
  ];

  for (const variant of variants) {
    const env = withMockWindow('https://app.example.test/?neon_auth_session_verifier=v-link');
    try {
      const client = new HttpAuraApiClient(API, NEON, {
        googleAuth: {
          enabled: true,
          getOrigin: () => 'https://app.example.test',
          loadClient: async () => ({
            signIn: { social: async () => ({ data: null, error: null }) },
            getSession: variant.setup(),
          }),
        },
      });
      const res = await client.authenticate({ kind: 'google_callback' });
      assert.equal(res.status, 'error', variant.name);
      if (res.status === 'error') {
        assert.equal(res.code, variant.expectedCode, variant.name);
        assert.equal(res.retryable, variant.expectedRetryable, variant.name);
        assert.doesNotMatch(res.message, /alice@example\.com|secret@example\.com|raw|account_not_linked|token/i, variant.name);
      }
      assert.equal(env.fakeWindow.location.search, '', variant.name);
    } finally {
      env.restore();
    }
  }
  t.mock.restoreAll();
});
