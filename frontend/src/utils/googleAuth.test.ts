import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { HttpAuraApiClient } from '../api/client';
import { OfflineDemoApiClient } from '../api/mockAdapter';
import {
  GOOGLE_OAUTH_POPUP_CALLBACK_PATH,
  GOOGLE_OAUTH_POPUP_CHANNEL,
  GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
  PENDING_GOOGLE_OAUTH_KEY,
  PENDING_GOOGLE_OAUTH_TTL_MS,
  POPUP_ATTEMPT_ID_PATTERN,
  buildGoogleOAuthPopupFeatures,
  clearPendingGoogleOAuth,
  consumePendingGoogleOAuth,
  extractSdkHttpError,
  generateGoogleOAuthAttemptId,
  getTrustedOAuthCallbacks,
  getTrustedPopupOAuthCallbacks,
  hashSubjectForBinding,
  inspectOAuthCallback,
  isAccountNotLinkedErrorCode,
  isDesktopGooglePopupSupported,
  isGoogleSignInEnabled,
  parseGooglePopupMessage,
  resolveGoogleOAuthRedirectUrl,
  savePendingGoogleLink,
  savePendingGoogleOAuth,
  stripOAuthCallbackParams,
  type GoogleAuthDriver,
  type NeonOAuthSdkClient,
} from './googleAuth';
import { createGoogleAuthClient } from './googleAuthSdk';

const noopLinkSocial: NeonOAuthSdkClient['linkSocial'] = async () => ({
  data: null,
  error: null,
});
const noopListAccounts: NeonOAuthSdkClient['listAccounts'] = async () => ({
  data: [],
  error: null,
});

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
  assert.deepEqual(first, { active: true, action: 'signin', intent: { kind: 'new_space', name: 'DBMS' } });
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
      linkSocial: noopLinkSocial,
      listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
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
      linkSocial: noopLinkSocial,
      listAccounts: noopListAccounts,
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
            linkSocial: noopLinkSocial,
            listAccounts: noopListAccounts,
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

test('pending link storage binds only SHA-256 subject hash, drops drafts, and rejects malformed/expired entries', async () => {
  const storage = makeMemoryStorage();
  const now = 1_700_000_000_000;
  const hash = await hashSubjectForBinding('owner-uuid-123');
  assert.ok(hash);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, 'owner-uuid-123');
  assert.equal(await hashSubjectForBinding('   '), null);

  assert.equal(savePendingGoogleLink('not-a-hash', now, storage), false);
  assert.equal(savePendingGoogleLink(hash, now, storage), true);
  const raw = storage.getItem(PENDING_GOOGLE_OAUTH_KEY);
  assert.ok(raw);
  assert.doesNotMatch(raw, /owner-uuid-123|intent|token|email|verifier/i);

  assert.deepEqual(consumePendingGoogleOAuth(now + 1000, storage), {
    active: true,
    action: 'link',
    subjectHash: hash,
    intent: null,
  });
  assert.equal(consumePendingGoogleOAuth(now + 1000, storage), null);

  // Malformed link record without subjectHash is dropped
  storage.setItem(
    PENDING_GOOGLE_OAUTH_KEY,
    JSON.stringify({ provider: 'google', action: 'link', createdAt: now }),
  );
  assert.equal(consumePendingGoogleOAuth(now + 100, storage), null);

  // Expired link record is dropped
  savePendingGoogleLink(hash, now, storage);
  assert.equal(consumePendingGoogleOAuth(now + PENDING_GOOGLE_OAUTH_TTL_MS + 1, storage), null);
});

test('resolveGoogleOAuthRedirectUrl allows link-social/init only for link flow and keeps signin strict', () => {
  const neon = 'https://ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth';
  const linkInit = `${neon}/link-social/init?state=s-1`;
  assert.equal(resolveGoogleOAuthRedirectUrl(linkInit, neon, 'signin'), null);
  assert.equal(resolveGoogleOAuthRedirectUrl(linkInit, neon), null);
  assert.equal(resolveGoogleOAuthRedirectUrl(linkInit, neon, 'link')?.href, linkInit);
  assert.equal(
    resolveGoogleOAuthRedirectUrl(`${neon}/sign-in/social/init?state=s-1`, neon, 'link')?.href,
    `${neon}/sign-in/social/init?state=s-1`,
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl('https://evil.example/neondb/auth/link-social/init', neon, 'link'),
    null,
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl(`${neon}/link-social/init/../other`, neon, 'link'),
    null,
  );
  assert.equal(
    resolveGoogleOAuthRedirectUrl('https://user@ep-frosty.neonauth.us-east-2.aws.neon.tech/neondb/auth/link-social/init', neon, 'link'),
    null,
  );
});

test('inspectOAuthCallback classifies link error codes case-insensitively without leaking raw details', () => {
  assert.deepEqual(inspectOAuthCallback('?error=EMAIL_DOES_NOT_MATCH&error_description=a@b.com'), {
    kind: 'error',
    cancelled: false,
    category: 'email_does_not_match',
  });
  assert.deepEqual(
    inspectOAuthCallback('?error=account_already_linked_to_different_user&error_description=raw'),
    {
      kind: 'error',
      cancelled: false,
      category: 'account_already_linked_to_different_user',
    },
  );
  assert.deepEqual(inspectOAuthCallback('?error=unable_to_link_account'), {
    kind: 'error',
    cancelled: false,
    category: 'unable_to_link_account',
  });
});

test('HttpAuraApiClient startGoogleAccountLink keeps active session, sends credentials, validates redirect, and maps errors', async (t) => {
  const origin = 'https://studywithaura.vercel.app/';
  const env = withMockWindow(origin);
  t.after(env.restore);

  let receivedInput: unknown = null;
  let linkResult: Awaited<ReturnType<NeonOAuthSdkClient['linkSocial']>> = {
    data: { url: `${NEON}/link-social/init?state=ok`, redirect: false },
    error: null,
  };
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => ({
      signIn: { social: async () => ({ data: null, error: null }) },
      linkSocial: async (input) => {
        receivedInput = input;
        return linkResult;
      },
      listAccounts: noopListAccounts,
      getSession: async () => ({ data: null, error: null }),
    }),
  };

  const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver });

  // Unauthenticated caller cannot initiate linking
  const unauth = await client.startGoogleAccountLink();
  assert.equal(unauth.ok, false);
  if (!unauth.ok) assert.equal(unauth.error?.code, 'LINK_REAUTH_REQUIRED');

  // Reserved __demo__ subject cannot initiate linking
  client.setAccessToken(makeJwt('__demo__'));
  const demoBlocked = await client.startGoogleAccountLink();
  assert.equal(demoBlocked.ok, false);
  if (!demoBlocked.ok) assert.equal(demoBlocked.error?.code, 'LINK_REAUTH_REQUIRED');

  // Authenticated owner initiates linking with fixed callbacks and credentials: 'include'
  client.setAccessToken(makeJwt('owner-1'));
  const ok = await client.startGoogleAccountLink();
  assert.deepEqual(ok, { ok: true });
  assert.equal(env.fakeWindow.location.href, `${NEON}/link-social/init?state=ok`);
  const req = receivedInput as Parameters<NeonOAuthSdkClient['linkSocial']>[0];
  assert.equal(req.provider, 'google');
  assert.equal(req.disableRedirect, true);
  assert.equal(req.callbackURL, 'https://studywithaura.vercel.app/');
  assert.equal(req.errorCallbackURL, 'https://studywithaura.vercel.app/');
  assert.equal(req.fetchOptions.credentials, 'include');

  // Untrusted redirect is rejected
  env.fakeWindow.location.href = origin;
  linkResult = { data: { url: 'https://evil.example/steal', redirect: false }, error: null };
  const badUrl = await client.startGoogleAccountLink();
  assert.equal(badUrl.ok, false);
  assert.equal(env.fakeWindow.location.href, origin);

  // 404/405/501 map honestly to ACCOUNT_LINK_UNSUPPORTED
  for (const status of [404, 405, 501]) {
    linkResult = { data: null, error: { status, code: 'ENDPOINT_NOT_FOUND', message: 'RAW' } };
    const unsupported = await client.startGoogleAccountLink();
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) {
      assert.equal(unsupported.error?.code, 'ACCOUNT_LINK_UNSUPPORTED');
      assert.equal(unsupported.error?.retryable, false);
      assert.doesNotMatch(unsupported.error?.message ?? '', /RAW/);
    }
  }

  // 401 maps to LINK_REAUTH_REQUIRED, 429 to AUTH_RATE_LIMITED, 403 INVALID_ORIGIN stays non-retryable
  linkResult = { data: null, error: { status: 401, code: 'UNAUTHORIZED', message: 'RAW' } };
  const reauth = await client.startGoogleAccountLink();
  assert.equal(reauth.ok, false);
  if (!reauth.ok) assert.equal(reauth.error?.code, 'LINK_REAUTH_REQUIRED');

  linkResult = { data: null, error: { status: 429, message: 'RAW' } };
  const limited = await client.startGoogleAccountLink();
  assert.equal(limited.ok, false);
  if (!limited.ok) {
    assert.equal(limited.error?.code, 'AUTH_RATE_LIMITED');
    assert.equal(limited.error?.retryable, true);
  }

  linkResult = { data: null, error: { status: 403, code: 'INVALID_ORIGIN', message: 'RAW' } };
  const invalidOrigin = await client.startGoogleAccountLink();
  assert.equal(invalidOrigin.ok, false);
  if (!invalidOrigin.ok) {
    assert.equal(invalidOrigin.error?.code, 'INVALID_ORIGIN');
    assert.equal(invalidOrigin.error?.retryable, false);
  }
});

test('HttpAuraApiClient listLinkedAccounts returns normalized providerIds only and handles unsupported/malformed/offline', async () => {
  let listResult: Awaited<ReturnType<NeonOAuthSdkClient['listAccounts']>> = {
    data: [
      { id: 'secret-acc-1', providerId: 'credential' },
      { id: 'secret-acc-2', providerId: 'Google' },
      { id: 'secret-acc-3', providerId: 'google' },
    ],
    error: null,
  };
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => ({
      signIn: { social: async () => ({ data: null, error: null }) },
      linkSocial: noopLinkSocial,
      listAccounts: async (opts) => {
        assert.equal(opts?.fetchOptions?.credentials, 'include');
        assert.equal(opts?.fetchOptions?.cache, 'no-store');
        return listResult;
      },
      getSession: async () => ({ data: null, error: null }),
    }),
  };

  const client = new HttpAuraApiClient(API, NEON, { googleAuth: driver });
  assert.equal((await client.listLinkedAccounts()).status, 'unauthenticated');

  client.setAccessToken(makeJwt('owner-1'));
  const ok = await client.listLinkedAccounts();
  assert.deepEqual(ok, { status: 'ok', providers: ['credential', 'google'] });
  assert.doesNotMatch(JSON.stringify(ok), /secret-acc/);

  listResult = { data: null, error: { status: 404, code: 'NOT_FOUND', message: 'RAW' } };
  assert.equal((await client.listLinkedAccounts()).status, 'unsupported');

  listResult = { data: null, error: null };
  const malformed = await client.listLinkedAccounts();
  assert.equal(malformed.status, 'error');
  if (malformed.status === 'error') assert.equal(malformed.code, 'MALFORMED_RESPONSE');

  const offline = new OfflineDemoApiClient();
  assert.equal((await offline.listLinkedAccounts()).status, 'unsupported');
  assert.equal((await offline.startGoogleAccountLink()).ok, false);
});

test('real @neon/auth SDK linkSocial and listAccounts work end-to-end against mocked HTTP endpoints', async (t) => {
  const neonUrl = 'https://auth-link-real.example.test/neondb/auth';
  const env = withMockWindow('https://studywithaura.vercel.app/', { browserGlobals: true });
  t.after(env.restore);

  const calls: Array<{ url: string; method: string; credentials?: RequestCredentials }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    calls.push({ url, method, credentials: init?.credentials });
    if (url.endsWith('/list-accounts')) {
      return Response.json([{ id: 'acc-1', providerId: 'credential' }, { id: 'acc-2', providerId: 'google' }]);
    }
    if (url.endsWith('/link-social')) {
      return Response.json({ url: 'https://accounts.google.com/o/oauth2/auth?link=1', redirect: false });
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
  client.setAccessToken(makeJwt('owner-real-1'));

  const accounts = await client.listLinkedAccounts();
  assert.deepEqual(accounts, { status: 'ok', providers: ['credential', 'google'] });

  const started = await client.startGoogleAccountLink();
  assert.deepEqual(started, { ok: true });
  assert.equal(env.fakeWindow.location.href, 'https://accounts.google.com/o/oauth2/auth?link=1');
  assert.ok(calls.some((c) => c.url.endsWith('/list-accounts') && c.method === 'GET'));
  assert.ok(calls.some((c) => c.url.endsWith('/link-social') && c.method === 'POST'));
});

test('HttpAuraApiClient email verification works through real @neon/auth SDK and maps errors safely', async (t) => {
  const neonUrl = 'https://auth-verify-real.example.test/neondb/auth';
  const env = withMockWindow('https://studywithaura.vercel.app/', { browserGlobals: true });
  t.after(env.restore);

  const calls: Array<{ url: string; method: string; body?: string; credentials?: RequestCredentials }> = [];
  let nextSendStatus = 200;
  let nextSendBody: unknown = { success: true };
  let nextVerifyStatus = 200;
  let nextVerifyBody: unknown = { status: true, token: null, user: { id: 'owner-v1', emailVerified: true } };
  let nextSessionUser: { id: string; emailVerified?: boolean } = { id: 'owner-v1', emailVerified: false };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, body, credentials: init?.credentials });
    if (url.endsWith('/email-otp/send-verification-otp')) {
      return Response.json(nextSendBody, { status: nextSendStatus });
    }
    if (url.endsWith('/email-otp/verify-email')) {
      return Response.json(nextVerifyBody, { status: nextVerifyStatus });
    }
    if (url.endsWith('/get-session')) {
      return Response.json({ session: { id: 'sess-1' }, user: nextSessionUser });
    }
    if (url.endsWith('/sign-up/email')) {
      return Response.json({ token: null, user: { id: 'owner-new', email: 'new@uni.edu', emailVerified: false } });
    }
    if (url.endsWith('/sign-in/email')) {
      return Response.json({ code: 'EMAIL_NOT_VERIFIED', message: 'Email not verified' }, { status: 403 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, neonUrl, {
    googleAuth: {
      enabled: false,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => {
        throw new Error('Google driver must not be invoked for email verification');
      },
    },
    emailAuth: {
      enabled: true,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => createGoogleAuthClient(neonUrl),
    },
  });

  assert.equal(client.isGoogleSignInEnabled(), false);
  assert.equal(client.isEmailVerificationEnabled(), true);

  // Signup requiring verification returns verification_required instead of SESSION_UNAVAILABLE
  const signupRes = await client.authenticate({ kind: 'signup', name: 'New Student', email: 'new@uni.edu', password: 'password123' });
  assert.equal(signupRes.status, 'verification_required');

  // Sign-in with unverified email returns verification_required
  const signinRes = await client.authenticate({ kind: 'signin', email: 'old@uni.edu', password: 'password123' });
  assert.equal(signinRes.status, 'verification_required');

  // Send OTP uses exact managed Better Auth route and neutral copy
  const sendRes = await client.sendEmailVerificationCode('Alice@Uni.Edu');
  assert.equal(sendRes.ok, true);
  if (sendRes.ok) {
    assert.match(sendRes.message, /If an account matches that email/i);
  }
  const sendCall = calls.find((c) => c.url.endsWith('/email-otp/send-verification-otp'));
  assert.ok(sendCall);
  assert.equal(sendCall.method, 'POST');
  assert.equal(sendCall.credentials, 'include');
  assert.deepEqual(JSON.parse(sendCall.body ?? '{}'), {
    email: 'alice@uni.edu',
    type: 'email-verification',
  });

  // Safe rate-limit and unsupported error mapping
  nextSendStatus = 429;
  nextSendBody = { code: 'TOO_MANY_ATTEMPTS', message: 'raw secret detail alice@uni.edu' };
  const rlRes = await client.sendEmailVerificationCode('alice@uni.edu');
  assert.equal(rlRes.ok, false);
  if (!rlRes.ok) {
    assert.equal(rlRes.code, 'AUTH_RATE_LIMITED');
    assert.doesNotMatch(rlRes.message, /raw|secret|alice@uni\.edu/i);
  }

  // Local validation rejects non-numeric OTP without network call
  const beforeCalls = calls.length;
  const badOtp = await client.verifyEmailCode('alice@uni.edu', 'abc');
  assert.equal(badOtp.ok, false);
  assert.equal(calls.length, beforeCalls);

  // Expired/invalid OTP error mapping without leaks
  nextVerifyStatus = 400;
  nextVerifyBody = { code: 'OTP_EXPIRED', message: 'OTP expired for alice@uni.edu' };
  const expRes = await client.verifyEmailCode('alice@uni.edu', '111111');
  assert.equal(expRes.ok, false);
  if (!expRes.ok) {
    assert.equal(expRes.code, 'OTP_EXPIRED');
    assert.doesNotMatch(expRes.message, /alice@uni\.edu/i);
  }

  // Successful OTP verification
  nextVerifyStatus = 200;
  nextVerifyBody = { status: true, token: null, user: { id: 'owner-v1', emailVerified: true } };
  const okRes = await client.verifyEmailCode('alice@uni.edu', '246810');
  assert.deepEqual(okRes, {
    ok: true,
    message: 'Your email address is verified.',
    sessionCreated: false,
  });

  // Signed-in verification status check & cross-account switch rejection
  client.setAccessToken(makeJwt('owner-v1'));
  const statusUnverified = await client.getEmailVerificationStatus();
  assert.deepEqual(statusUnverified, { status: 'ok', emailVerified: false });

  nextSessionUser = { id: 'owner-other', emailVerified: true };
  const statusMismatch = await client.getEmailVerificationStatus();
  assert.equal(statusMismatch.status, 'unauthenticated');

  // Offline adapter stays completely disabled
  const offline = new OfflineDemoApiClient();
  assert.equal(offline.isEmailVerificationEnabled(), false);
  assert.equal((await offline.getEmailVerificationStatus()).status, 'unsupported');
  assert.equal((await offline.sendEmailVerificationCode()).ok, false);
  assert.equal((await offline.verifyEmailCode()).ok, false);
});

test('inspectOAuthCallback classifies verification errors and strips stray token params', () => {
  assert.deepEqual(inspectOAuthCallback('?error=TOKEN_EXPIRED'), {
    kind: 'error',
    cancelled: false,
    category: 'token_expired',
  });
  assert.deepEqual(inspectOAuthCallback('?error=INVALID_TOKEN'), {
    kind: 'error',
    cancelled: false,
    category: 'invalid_token',
  });
  assert.deepEqual(inspectOAuthCallback('?error=EMAIL_NOT_VERIFIED'), {
    kind: 'error',
    cancelled: false,
    category: 'email_not_verified',
  });
  assert.deepEqual(inspectOAuthCallback('?token=should-be-stripped'), {
    kind: 'incomplete',
  });
});

test('HttpAuraApiClient direct fetch path handles OTP, listAccounts, linkSocial, signInSocial, and callback without loading SDK chunk', async (t) => {
  const neonUrl = 'https://auth-direct.example.test/neondb/auth';
  const env = withMockWindow('https://studywithaura.vercel.app/?neon_auth_session_verifier=v-direct-1');
  t.after(env.restore);

  const calls: Array<{ url: string; method: string; credentials?: RequestCredentials; cache?: RequestCache; body?: string }> = [];
  let linkStatus = 403;
  let linkBody: unknown = { error: 'Email not verified', code: 'EMAIL_NOT_VERIFIED', message: 'RAW' };
  let sendStatus = 429;
  let sendHeaders: Record<string, string> = { 'Retry-After': '45' };
  let sendBody: unknown = { code: 'TOO_MANY_ATTEMPTS', message: 'RAW' };
  let verifyStatus = 400;
  let verifyBody: unknown = { code: 'INVALID_OTP', message: 'RAW' };
  let sessionJwt = makeJwt('owner-direct-1');
  let sessionUserId = 'owner-direct-1';

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, credentials: init?.credentials, cache: init?.cache, body });

    if (url.endsWith('/email-otp/send-verification-otp')) {
      return Response.json(sendBody, { status: sendStatus, headers: sendHeaders });
    }
    if (url.endsWith('/email-otp/verify-email')) {
      return Response.json(verifyBody, { status: verifyStatus });
    }
    if (url.endsWith('/list-accounts')) {
      return Response.json([{ id: 'acc-1', providerId: 'credential' }]);
    }
    if (url.endsWith('/link-social')) {
      return Response.json(linkBody, { status: linkStatus });
    }
    if (url.endsWith('/sign-in/social')) {
      return Response.json({ url: `${neonUrl}/sign-in/social/init?token=abc`, redirect: false });
    }
    if (url.includes('/get-session')) {
      return Response.json(
        { session: { id: 'sess-direct' }, user: { id: sessionUserId, email: 'alice@uni.edu', emailVerified: false } },
        { status: 200, headers: { 'set-auth-jwt': sessionJwt } },
      );
    }
    if (url.endsWith('/auth/session')) {
      return Response.json({ user: { id: sessionUserId, email: 'alice@uni.edu' }, web_search_available: false });
    }
    if (url.endsWith('/workspaces')) {
      return Response.json({ items: [] });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  // Construct with NO custom drivers (production default path).
  // Enable flags on the driver shells while poisoning loadClient to prove it is never invoked.
  const client = new HttpAuraApiClient(API, neonUrl);
  const forbiddenLoad = async (): Promise<NeonOAuthSdkClient> => {
    throw new Error('Dynamic SDK chunk must never load on direct fetch path');
  };
  (client as unknown as { googleAuth: GoogleAuthDriver }).googleAuth = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: forbiddenLoad,
  };
  (client as unknown as { emailAuth: GoogleAuthDriver }).emailAuth = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: forbiddenLoad,
  };

  // 1. Send OTP honors Retry-After header from direct fetch
  const rl = await client.sendEmailVerificationCode('alice@uni.edu');
  assert.equal(rl.ok, false);
  if (!rl.ok) {
    assert.equal(rl.code, 'AUTH_RATE_LIMITED');
    assert.equal(rl.retryAfterSeconds, 45);
    assert.doesNotMatch(rl.message, /RAW/);
  }
  sendStatus = 200;
  sendHeaders = {};
  sendBody = { success: true };
  const sent = await client.sendEmailVerificationCode('alice@uni.edu');
  assert.equal(sent.ok, true);

  // 2. Verify OTP maps INVALID_OTP and succeeds directly
  const badVerify = await client.verifyEmailCode('alice@uni.edu', '000000');
  assert.equal(badVerify.ok, false);
  if (!badVerify.ok) assert.equal(badVerify.code, 'INVALID_OTP');
  verifyStatus = 200;
  verifyBody = { status: true, token: null };
  const okVerify = await client.verifyEmailCode('alice@uni.edu', '123456');
  assert.equal(okVerify.ok, true);

  // 3. listAccounts succeeds directly without loading SDK chunk
  client.setAccessToken(makeJwt('owner-direct-1'));
  const accounts = await client.listLinkedAccounts();
  assert.deepEqual(accounts, { status: 'ok', providers: ['credential'] });

  // 4. linkSocial maps live 403 EMAIL_NOT_VERIFIED cleanly, then follows valid link-social/init
  const unverifiedLink = await client.startGoogleAccountLink();
  assert.equal(unverifiedLink.ok, false);
  if (!unverifiedLink.ok) {
    assert.equal(unverifiedLink.error?.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(unverifiedLink.error?.retryable, false);
    assert.match(unverifiedLink.error?.message ?? '', /Verify your email/i);
  }
  linkStatus = 200;
  linkBody = { url: `${neonUrl}/link-social/init?state=s1`, redirect: false };
  const okLink = await client.startGoogleAccountLink();
  assert.deepEqual(okLink, { ok: true });
  assert.equal(env.fakeWindow.location.href, `${neonUrl}/link-social/init?state=s1`);

  // 5. signIn.social follows managed init redirect directly
  env.fakeWindow.location.href = 'https://studywithaura.vercel.app/';
  const okStart = await client.startGoogleSignIn();
  assert.deepEqual(okStart, { ok: true });
  assert.equal(env.fakeWindow.location.href, `${neonUrl}/sign-in/social/init?token=abc`);

  // 6. google_callback forwards neon_auth_session_verifier, reads set-auth-jwt, and strips URL
  env.fakeWindow.location.href = 'https://studywithaura.vercel.app/?neon_auth_session_verifier=v-direct-1';
  env.fakeWindow.location.search = '?neon_auth_session_verifier=v-direct-1';
  const cbOk = await client.authenticate({ kind: 'google_callback' });
  assert.equal(cbOk.status, 'verified');
  assert.equal(env.fakeWindow.location.search, '');
  assert.ok(
    calls.some((c) => c.url.includes('/get-session?neon_auth_session_verifier=v-direct-1')),
    'Expected callback to forward neon_auth_session_verifier to /get-session',
  );

  // 7. google_callback rejects __demo__ subject and mismatched user.id even when JWT header is present
  sessionUserId = '__demo__';
  sessionJwt = makeJwt('__demo__');
  const cbDemo = await client.authenticate({ kind: 'google_callback' });
  assert.equal(cbDemo.status, 'error');
  if (cbDemo.status === 'error') assert.equal(cbDemo.code, 'INVALID_AUTH_SUBJECT');

  sessionUserId = 'other-user';
  sessionJwt = makeJwt('owner-direct-1');
  const cbMismatch = await client.authenticate({ kind: 'google_callback' });
  assert.equal(cbMismatch.status, 'error');
  if (cbMismatch.status === 'error') assert.equal(cbMismatch.code, 'ACCOUNT_CHANGED');
});

test('failing injected SDK chunk load maps to AUTH_CLIENT_LOAD_FAILED instead of AUTH_NETWORK_ERROR', async () => {
  const failingDriver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => {
      throw new TypeError('Failed to fetch dynamically imported module');
    },
  };
  const client = new HttpAuraApiClient(API, NEON, {
    googleAuth: failingDriver,
    emailAuth: failingDriver,
  });
  client.setAccessToken(makeJwt('owner-chunk-1'));

  const sendRes = await client.sendEmailVerificationCode('alice@uni.edu');
  assert.equal(sendRes.ok, false);
  if (!sendRes.ok) {
    assert.equal(sendRes.code, 'AUTH_CLIENT_LOAD_FAILED');
    assert.doesNotMatch(sendRes.message, /Could not reach the account service/i);
  }

  const listRes = await client.listLinkedAccounts();
  assert.equal(listRes.status, 'error');
  if (listRes.status === 'error') {
    assert.equal(listRes.code, 'AUTH_CLIENT_LOAD_FAILED');
    assert.doesNotMatch(listRes.message, /Could not reach the account service/i);
  }

  const linkRes = await client.startGoogleAccountLink();
  assert.equal(linkRes.ok, false);
  if (!linkRes.ok) {
    assert.equal(linkRes.error?.code, 'AUTH_CLIENT_LOAD_FAILED');
  }
});

test('popup helpers generate valid attempt IDs, enforce trusted callback URLs, and check desktop support conservatively', () => {
  const attemptId = generateGoogleOAuthAttemptId();
  assert.ok(attemptId && POPUP_ATTEMPT_ID_PATTERN.test(attemptId));
  assert.notEqual(attemptId, generateGoogleOAuthAttemptId());

  const callbacks = getTrustedPopupOAuthCallbacks('https://studywithaura.vercel.app/evil?next=x#y', attemptId!);
  assert.deepEqual(callbacks, {
    callbackURL: `https://studywithaura.vercel.app${GOOGLE_OAUTH_POPUP_CALLBACK_PATH}?attempt=${attemptId}`,
    errorCallbackURL: `https://studywithaura.vercel.app${GOOGLE_OAUTH_POPUP_CALLBACK_PATH}?attempt=${attemptId}`,
  });
  assert.throws(() => getTrustedPopupOAuthCallbacks('https://studywithaura.vercel.app', 'not-hex'));
  assert.throws(() => getTrustedPopupOAuthCallbacks('javascript:alert(1)', attemptId!));

  const features = buildGoogleOAuthPopupFeatures({ screenX: 100, screenY: 50, outerWidth: 1400, outerHeight: 900 });
  assert.match(features, /popup=yes/);
  assert.doesNotMatch(features, /noopener|noreferrer/i);

  const baseDesktop = {
    windowObj: {
      open: () => null,
      BroadcastChannel: class {},
      innerWidth: 1280,
      matchMedia: (q: string) => ({ matches: q === '(any-pointer: fine)' }),
    },
    navigatorObj: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
      userAgentData: { mobile: false },
    },
    cryptoObj: { getRandomValues: (arr: Uint8Array) => arr },
  };
  assert.equal(isDesktopGooglePopupSupported(baseDesktop), true);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, windowObj: { ...baseDesktop.windowObj, open: undefined } }), false);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, windowObj: { ...baseDesktop.windowObj, BroadcastChannel: undefined } }), false);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, cryptoObj: {} }), false);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, windowObj: { ...baseDesktop.windowObj, innerWidth: 390 } }), false);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, navigatorObj: { ...baseDesktop.navigatorObj, userAgentData: { mobile: true } } }), false);
  assert.equal(isDesktopGooglePopupSupported({ ...baseDesktop, navigatorObj: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' } }), false);
  assert.equal(isDesktopGooglePopupSupported({
    ...baseDesktop,
    windowObj: {
      ...baseDesktop.windowObj,
      matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' }),
    },
  }), false);
});

test('parseGooglePopupMessage strictly validates attemptId/type/outcome and strips untrusted fields', () => {
  const attempt = '0123456789abcdef0123456789abcdef';
  assert.deepEqual(
    parseGooglePopupMessage({
      type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
      attemptId: attempt,
      outcome: 'complete',
      user: { id: 'attacker' },
      token: 'forged.jwt.sig',
    }, attempt),
    { outcome: 'complete' },
  );
  assert.deepEqual(
    parseGooglePopupMessage({ type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attempt, outcome: 'cancelled' }, attempt),
    { outcome: 'cancelled' },
  );
  assert.deepEqual(
    parseGooglePopupMessage({ type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attempt, outcome: 'incomplete', code: 'secret' }, attempt),
    { outcome: 'incomplete' },
  );
  assert.deepEqual(
    parseGooglePopupMessage({
      type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
      attemptId: attempt,
      outcome: 'error',
      category: 'account_not_linked',
      message: 'RAW',
    }, attempt),
    { outcome: 'error', category: 'account_not_linked' },
  );
  assert.deepEqual(
    parseGooglePopupMessage({
      type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
      attemptId: attempt,
      outcome: 'error',
      category: 'unknown_provider_error',
    }, attempt),
    { outcome: 'error' },
  );

  assert.equal(parseGooglePopupMessage(null, attempt), null);
  assert.equal(parseGooglePopupMessage('signed-in', attempt), null);
  assert.equal(parseGooglePopupMessage({ type: 'other', attemptId: attempt, outcome: 'complete' }, attempt), null);
  assert.equal(parseGooglePopupMessage({ type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: 'fedcba9876543210fedcba9876543210', outcome: 'complete' }, attempt), null);
  assert.equal(parseGooglePopupMessage({ type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attempt, outcome: 'verified' }, attempt), null);
  assert.equal(parseGooglePopupMessage({ type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attempt, outcome: 'complete' }, 'invalid'), null);
});

test('HttpAuraApiClient prepareGoogleSignInPopup enforces self_hosted mode, fixed popup callbacks, and URL allowlist without navigating', async (t) => {
  const env = withMockWindow('https://studywithaura.vercel.app/');
  t.after(env.restore);
  const attempt = 'abcdef0123456789abcdef0123456789';
  let capturedInput: { callbackURL?: string; errorCallbackURL?: string } | null = null;
  let nextUrl = 'https://accounts.google.com/o/oauth2/v2/auth?prompt=select_account';
  const driver: GoogleAuthDriver = {
    enabled: true,
    getOrigin: () => 'https://studywithaura.vercel.app',
    loadClient: async () => ({
      signIn: {
        social: async (input) => {
          capturedInput = {
            callbackURL: input.callbackURL,
            errorCallbackURL: input.errorCallbackURL,
          };
          return { data: { url: nextUrl, redirect: false }, error: null };
        },
      },
      linkSocial: noopLinkSocial,
      listAccounts: noopListAccounts,
      getSession: async () => ({ data: null, error: null }),
    }),
  };

  const managedClient = new HttpAuraApiClient(API, 'https://studywithaura.vercel.app/api/auth', {
    authMode: 'managed',
    googleAuth: driver,
  });
  const managedRes = await managedClient.prepareGoogleSignInPopup({ attemptId: attempt });
  assert.equal(managedRes.ok, false);
  if (!managedRes.ok) assert.equal(managedRes.error?.code, 'POPUP_UNSUPPORTED');

  const selfHosted = new HttpAuraApiClient(API, 'https://studywithaura.vercel.app/api/auth', {
    authMode: 'self_hosted',
    googleAuth: driver,
  });
  const ok = await selfHosted.prepareGoogleSignInPopup({ attemptId: attempt });
  assert.deepEqual(ok, { ok: true, url: nextUrl });
  assert.equal(env.fakeWindow.location.href, 'https://studywithaura.vercel.app/');
  assert.equal(
    (capturedInput as { callbackURL?: string; errorCallbackURL?: string } | null)?.callbackURL,
    `https://studywithaura.vercel.app${GOOGLE_OAUTH_POPUP_CALLBACK_PATH}?attempt=${attempt}`,
  );
  assert.equal(
    (capturedInput as { callbackURL?: string; errorCallbackURL?: string } | null)?.errorCallbackURL,
    `https://studywithaura.vercel.app${GOOGLE_OAUTH_POPUP_CALLBACK_PATH}?attempt=${attempt}`,
  );

  nextUrl = 'https://evil.example.test/steal';
  const badUrl = await selfHosted.prepareGoogleSignInPopup({ attemptId: attempt });
  assert.equal(badUrl.ok, false);
  if (!badUrl.ok) assert.equal(badUrl.error?.code, 'AUTH_UNAVAILABLE');

  const badAttempt = await selfHosted.prepareGoogleSignInPopup({ attemptId: 'bad' });
  assert.equal(badAttempt.ok, false);
  if (!badAttempt.ok) assert.equal(badAttempt.error?.code, 'INVALID_ORIGIN');
});

test('static google-auth-callback.js posts sanitized attempt-specific message, strips URL, avoids window.opener, and handles errors safely', () => {
  const scriptPath = join(import.meta.dirname, '../../public/google-auth-callback.js');
  const scriptSource = readFileSync(scriptPath, 'utf8');
  const attempt = '0123456789abcdef0123456789abcdef';

  const runCallback = (
    search: string,
    opts?: { throwChannel?: boolean; omitChannel?: boolean },
  ) => {
    const messages: Array<{ channel: string; payload: unknown }> = [];
    const timeouts: Array<{ ms: number; fn: () => void }> = [];
    let closedWindow = 0;
    let closedChannel = 0;
    let replacedUrl: string | null = null;
    let openerRead = false;
    const elements: Record<string, { textContent: string; className: string; onclick: (() => void) | null }> = {
      'status-title': { textContent: '', className: '', onclick: null },
      'status-message': { textContent: '', className: '', onclick: null },
      'close-btn': { textContent: '', className: 'action hidden', onclick: null },
      'home-link': { textContent: '', className: 'action hidden', onclick: null },
    };
    const fakeWindow: Record<string, unknown> = {
      location: {
        href: `https://studywithaura.vercel.app/google-auth-callback.html${search}`,
        search,
      },
      history: {
        replaceState: (_s: unknown, _u: string, next: string) => {
          replacedUrl = next;
          (fakeWindow.location as { href: string; search: string }).href = next;
          (fakeWindow.location as { href: string; search: string }).search = new URL(next).search;
        },
      },
      localStorage: { getItem: () => 'dark' },
      addEventListener: () => {},
      setTimeout: (fn: () => void, ms: number) => {
        timeouts.push({ ms, fn });
        return timeouts.length;
      },
      close: () => {
        closedWindow += 1;
      },
    };
    Object.defineProperty(fakeWindow, 'opener', {
      get() {
        openerRead = true;
        throw new Error('window.opener must not be accessed');
      },
    });
    if (!opts?.omitChannel) {
      fakeWindow.BroadcastChannel = class {
        constructor(private name: string) {
          if (opts?.throwChannel) throw new Error('blocked');
        }
        postMessage(payload: unknown) {
          messages.push({ channel: this.name, payload });
        }
        close() {
          closedChannel += 1;
        }
      };
    }
    const sandbox = {
      window: fakeWindow,
      document: {
        documentElement: { classList: { remove: () => {} } },
        getElementById: (id: string) => elements[id] ?? null,
      },
      URL,
      URLSearchParams,
    };
    vm.runInNewContext(scriptSource, sandbox);
    for (const t of timeouts) t.fn();
    // Normalize cross-realm objects from node:vm before deepStrictEqual.
    return {
      messages: JSON.parse(JSON.stringify(messages)) as Array<{ channel: string; payload: unknown }>,
      closedWindow,
      closedChannel,
      replacedUrl,
      openerRead,
      elements,
    };
  };

  // Success callback
  const ok = runCallback(`?attempt=${attempt}`);
  assert.equal(ok.openerRead, false);
  assert.equal(ok.replacedUrl, 'https://studywithaura.vercel.app/google-auth-callback.html');
  assert.deepEqual(ok.messages, [{
    channel: GOOGLE_OAUTH_POPUP_CHANNEL,
    payload: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attempt, outcome: 'complete' },
  }]);
  assert.equal(ok.closedWindow, 1);
  assert.equal(ok.closedChannel, 1);

  // Cancelled callback drops raw error_description
  const cancelled = runCallback(`?attempt=${attempt}&error=access_denied&error_description=RAW_SECRET`);
  assert.deepEqual(cancelled.messages[0]?.payload, {
    type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
    attemptId: attempt,
    outcome: 'cancelled',
  });
  assert.equal(cancelled.replacedUrl, 'https://studywithaura.vercel.app/google-auth-callback.html');

  // Allowlisted category forwarded without description
  const notLinked = runCallback(`?attempt=${attempt}&error=account_not_linked&error_description=SECRET`);
  assert.deepEqual(notLinked.messages[0]?.payload, {
    type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
    attemptId: attempt,
    outcome: 'error',
    category: 'account_not_linked',
  });

  // Unknown error drops raw code & description
  const unknownErr = runCallback(`?attempt=${attempt}&error=raw_vendor_error&error_description=SECRET`);
  assert.deepEqual(unknownErr.messages[0]?.payload, {
    type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
    attemptId: attempt,
    outcome: 'error',
  });

  // Unexpected code/state/verifier reports incomplete without forwarding values
  const incomplete = runCallback(`?attempt=${attempt}&code=c1&state=s1&neon_auth_session_verifier=v1`);
  assert.deepEqual(incomplete.messages[0]?.payload, {
    type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
    attemptId: attempt,
    outcome: 'incomplete',
  });
  assert.equal(incomplete.replacedUrl, 'https://studywithaura.vercel.app/google-auth-callback.html');

  // Missing/invalid attempt never posts or closes
  const invalid = runCallback('?attempt=bad&error=access_denied');
  assert.equal(invalid.messages.length, 0);
  assert.equal(invalid.closedWindow, 0);
  assert.equal(invalid.elements['home-link'].className, 'action');

  // Blocked BroadcastChannel never auto-closes and shows manual return message
  const blocked = runCallback(`?attempt=${attempt}`, { throwChannel: true });
  assert.equal(blocked.messages.length, 0);
  assert.equal(blocked.closedWindow, 0);
  assert.equal(blocked.elements['home-link'].className, 'action');
  assert.match(blocked.elements['status-message'].textContent, /refresh/i);

  const missing = runCallback(`?attempt=${attempt}`, { omitChannel: true });
  assert.equal(missing.messages.length, 0);
  assert.equal(missing.closedWindow, 0);
  assert.equal(missing.elements['home-link'].className, 'action');

  // Verify callback allowlist stays aligned with googleAuth.ts categories.
  const categories = [
    'account_not_linked',
    'email_does_not_match',
    'account_already_linked_to_different_user',
    'unable_to_link_account',
    'token_expired',
    'invalid_token',
    'email_not_verified',
  ];
  for (const cat of categories) {
    const res = runCallback(`?attempt=${attempt}&error=${cat}&error_description=SECRET`);
    assert.deepEqual(res.messages[0]?.payload, {
      type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
      attemptId: attempt,
      outcome: 'error',
      category: cat,
    });
  }
});

test('prepareGoogleSignInPopup marks provider_ready only on validated URL success', async (t) => {
  const { subscribeAuthTiming } = await import('./authTiming');
  const marks: string[] = [];
  const unsubscribe = subscribeAuthTiming((ev) => marks.push(ev.mark));
  t.after(unsubscribe);

  const attemptId = '0123456789abcdef0123456789abcdef';
  const okClient = new HttpAuraApiClient(API, 'https://studywithaura.vercel.app/api/auth', {
    authMode: 'self_hosted',
    googleAuth: {
      enabled: true,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => ({
        signIn: {
          social: async () => ({
            data: { url: 'https://accounts.google.com/o/oauth2/v2/auth?prompt=select_account' },
            error: null,
          }),
        },
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
        getSession: async () => ({ data: null, error: null }),
      }),
    },
  });
  const ok = await okClient.prepareGoogleSignInPopup({ attemptId });
  assert.equal(ok.ok, true);
  assert.deepEqual(marks, ['aura:auth:provider_start', 'aura:auth:provider_ready']);

  marks.length = 0;
  const timeoutClient = new HttpAuraApiClient(API, 'https://studywithaura.vercel.app/api/auth', {
    authMode: 'self_hosted',
    authTimeoutMs: 25,
    googleAuth: {
      enabled: true,
      getOrigin: () => 'https://studywithaura.vercel.app',
      loadClient: async () => ({
        signIn: {
          social: ({ fetchOptions }) =>
            new Promise((_resolve, reject) => {
              fetchOptions.signal.addEventListener('abort', () => {
                reject(fetchOptions.signal.reason ?? new DOMException('Timed out', 'TimeoutError'));
              });
            }),
        },
        linkSocial: noopLinkSocial,
        listAccounts: noopListAccounts,
        getSession: async () => ({ data: null, error: null }),
      }),
    },
  });
  const timedOut = await timeoutClient.prepareGoogleSignInPopup({ attemptId });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.equal(timedOut.error?.code, 'AUTH_TIMEOUT');
    assert.equal(timedOut.error?.retryable, true);
  }
  assert.deepEqual(marks, ['aura:auth:provider_start']);
});
