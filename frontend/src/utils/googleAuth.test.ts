import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpAuraApiClient } from '../api/client';
import { OfflineDemoApiClient } from '../api/mockAdapter';
import {
  PENDING_GOOGLE_OAUTH_KEY,
  PENDING_GOOGLE_OAUTH_TTL_MS,
  clearPendingGoogleOAuth,
  consumePendingGoogleOAuth,
  getTrustedOAuthCallbacks,
  inspectOAuthCallback,
  isGoogleSignInEnabled,
  savePendingGoogleOAuth,
  stripOAuthCallbackParams,
  type GoogleAuthDriver,
  type NeonOAuthSdkClient,
} from './googleAuth';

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

function withMockWindow(url: string) {
  const prevWindow = (globalThis as { window?: unknown }).window;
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
  return {
    fakeWindow,
    historyCalls,
    restore: () => {
      (globalThis as { window?: unknown }).window = prevWindow;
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
