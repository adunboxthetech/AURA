import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPoolConfig,
  loadSelfHostedAuthConfig,
} from '../../api/_authConfig.ts';
import { buildBetterAuthOptions, RESERVED_DEMO_OWNER_ID } from '../../api/_auth.ts';
import {
  getAuthMode,
  isEmailPasswordEnabled,
  isEmailVerificationEnabled,
  isGoogleSignInEnabled,
  resolveAuthBaseUrl,
} from './googleAuth.ts';
import { HttpAuraApiClient, type AuraApiClient } from '../api/client.ts';
import { AuthCoordinator } from './authCoordinator.ts';
import { savePendingGoogleOAuth } from './googleAuth.ts';

const VALID_ENV = {
  BETTER_AUTH_SECRET: 'a'.repeat(48),
  BETTER_AUTH_URL: 'https://aura-preview.vercel.app',
  AUTH_DATABASE_URL: 'postgresql://user:pass@ep-test-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
  GOOGLE_CLIENT_ID: '123456789-test.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'GOCSPX-test-secret-value-not-real',
};

test('loadSelfHostedAuthConfig fails closed when required vars are missing or weak', () => {
  assert.equal(loadSelfHostedAuthConfig({}).ok, false);
  assert.equal(
    loadSelfHostedAuthConfig({ ...VALID_ENV, BETTER_AUTH_SECRET: 'short-secret' }).ok,
    false,
  );
  assert.equal(
    loadSelfHostedAuthConfig({
      ...VALID_ENV,
      BETTER_AUTH_SECRET: 'replace-me-with-32-plus-random-characters',
    }).ok,
    false,
  );
  assert.equal(
    loadSelfHostedAuthConfig({ ...VALID_ENV, BETTER_AUTH_URL: 'http://aura-preview.vercel.app' }).ok,
    false,
  );
  assert.equal(
    loadSelfHostedAuthConfig({ ...VALID_ENV, AUTH_TRUSTED_ORIGINS: 'https://*.vercel.app' }).ok,
    false,
  );
  assert.equal(
    loadSelfHostedAuthConfig({ ...VALID_ENV, GOOGLE_CLIENT_SECRET: 'replace-me' }).ok,
    false,
  );
  assert.equal(
    loadSelfHostedAuthConfig({ ...VALID_ENV, AUTH_DATABASE_URL: 'mysql://user:pass@host/db' }).ok,
    false,
  );
  const failed = loadSelfHostedAuthConfig({});
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.code, 'AUTH_NOT_CONFIGURED');
    assert.ok(!failed.message.includes('BETTER_AUTH_SECRET'));
  }
});

test('loadSelfHostedAuthConfig allows localhost HTTP and parses defaults strictly', () => {
  const local = loadSelfHostedAuthConfig({
    ...VALID_ENV,
    BETTER_AUTH_URL: 'http://localhost:3000',
    AUTH_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/aura_auth_test',
  });
  assert.equal(local.ok, true);
  if (local.ok) {
    assert.equal(local.config.isHttps, false);
    assert.equal(local.config.databaseIsLocal, true);
    assert.equal(local.config.jwtIssuer, 'http://localhost:3000');
    assert.equal(local.config.jwtAudience, 'http://localhost:3000');
    assert.equal(local.config.emailPasswordEnabled, false);
    assert.equal(createPoolConfig(local.config).ssl, false);
  }

  const prod = loadSelfHostedAuthConfig({
    ...VALID_ENV,
    AUTH_JWT_ISSUER: 'https://issuer.aura.test',
    AUTH_JWT_AUDIENCE: 'aura-preview-api',
    AUTH_TRUSTED_ORIGINS: 'https://extra.aura.test',
  });
  assert.equal(prod.ok, true);
  if (prod.ok) {
    assert.equal(prod.config.isHttps, true);
    assert.equal(prod.config.databaseIsLocal, false);
    assert.equal(prod.config.jwtIssuer, 'https://issuer.aura.test');
    assert.equal(prod.config.jwtAudience, 'aura-preview-api');
    assert.deepEqual(prod.config.trustedOrigins, [
      'https://aura-preview.vercel.app',
      'https://extra.aura.test',
    ]);
    assert.deepEqual(createPoolConfig(prod.config).ssl, { rejectUnauthorized: true });
  }
});

test('buildBetterAuthOptions enforces Google select_account, explicit linking, and fail-closed OTP', async () => {
  const loaded = loadSelfHostedAuthConfig(VALID_ENV);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const opts = buildBetterAuthOptions(loaded.config, {} as never);
  assert.equal(opts.socialProviders.google.prompt, 'select_account');
  assert.equal(opts.account.accountLinking.enabled, true);
  assert.equal(opts.account.accountLinking.disableImplicitLinking, true);
  assert.equal(opts.account.accountLinking.requireLocalEmailVerified, true);
  assert.deepEqual(opts.account.accountLinking.trustedProviders, []);
  assert.equal(opts.emailAndPassword.enabled, false);
  assert.equal(opts.emailAndPassword.requireEmailVerification, true);
  assert.equal(opts.advanced.defaultCookieAttributes.httpOnly, true);
  assert.equal(opts.advanced.defaultCookieAttributes.sameSite, 'lax');
  assert.equal(opts.advanced.defaultCookieAttributes.secure, true);

  await assert.rejects(
    async () => opts.databaseHooks.user.create.before({ id: RESERVED_DEMO_OWNER_ID }),
    (err: unknown) => err instanceof Error && err.message.includes('reserved'),
  );

  const otpPlugin = opts.plugins.find((p) => p.id === 'email-otp') as
    | { options?: { sendVerificationOTP?: (data: {
        email: string;
        otp: string;
        type: 'email-verification';
      }) => Promise<void> } }
    | undefined;
  assert.ok(otpPlugin?.options?.sendVerificationOTP);
  await assert.rejects(
    async () => otpPlugin!.options!.sendVerificationOTP!({
      email: 'synthetic@example.invalid',
      otp: '123456',
      type: 'email-verification',
    }),
    (err: unknown) =>
      typeof err === 'object' &&
      err !== null &&
      'body' in err &&
      (err as { body?: { code?: string } }).body?.code === 'EMAIL_SENDER_NOT_CONFIGURED',
  );
});

test('frontend env helpers preserve managed default and support self_hosted same-origin URL', () => {
  assert.equal(getAuthMode({}), 'managed');
  assert.equal(getAuthMode({ VITE_AUTH_MODE: 'self_hosted' }), 'self_hosted');
  assert.equal(isEmailPasswordEnabled({}), true);
  assert.equal(isEmailPasswordEnabled({ VITE_EMAIL_PASSWORD_SIGN_IN: 'false' }), false);

  assert.equal(
    resolveAuthBaseUrl('/api/auth', { VITE_AUTH_MODE: 'self_hosted' }, 'https://preview.vercel.app'),
    'https://preview.vercel.app/api/auth',
  );
  assert.equal(
    resolveAuthBaseUrl(undefined, { VITE_AUTH_MODE: 'self_hosted' }, 'https://preview.vercel.app'),
    'https://preview.vercel.app/api/auth',
  );
  assert.equal(
    resolveAuthBaseUrl('/api/auth', { VITE_AUTH_MODE: 'managed' }, 'https://preview.vercel.app'),
    undefined,
  );
  assert.equal(
    isEmailVerificationEnabled({
      VITE_OFFLINE_DEMO_MODE: 'false',
      VITE_API_BASE_URL: 'http://localhost:8000/api',
      VITE_AUTH_MODE: 'self_hosted',
      VITE_EMAIL_PASSWORD_SIGN_IN: 'false',
    }),
    false,
  );
  assert.equal(
    isGoogleSignInEnabled({
      VITE_OFFLINE_DEMO_MODE: 'false',
      VITE_API_BASE_URL: 'http://localhost:8000/api',
      VITE_NEON_AUTH_URL: 'https://preview.vercel.app/api/auth',
      VITE_AUTH_MODE: 'self_hosted',
      VITE_GOOGLE_SIGN_IN: 'true',
    }),
    true,
  );
});

test('HttpAuraApiClient maps EMAIL_SENDER_NOT_CONFIGURED cleanly', async () => {
  const client = new HttpAuraApiClient(
    'https://api.example.test/api',
    'https://preview.example.test/api/auth',
    {
      authMode: 'self_hosted',
      emailPasswordEnabled: true,
      emailAuth: {
        enabled: true,
        getOrigin: () => 'https://preview.example.test',
        loadClient: async () =>
          ({
            emailOtp: {
              sendVerificationOtp: async () => ({
                data: null,
                error: { status: 503, code: 'EMAIL_SENDER_NOT_CONFIGURED' },
              }),
            },
          }) as never,
      },
    },
  );
  const res = await client.sendEmailVerificationCode('student@example.test');
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, 'EMAIL_SENDER_NOT_CONFIGURED');
    assert.equal(res.retryable, false);
  }
});

function withFakeSelfHostedWindow(url = 'https://preview.example.test/') {
  const storageMap = new Map<string, string>();
  const fakeStorage = {
    get length() {
      return storageMap.size;
    },
    clear() {
      storageMap.clear();
    },
    getItem(k: string) {
      return storageMap.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(storageMap.keys())[i] ?? null;
    },
    removeItem(k: string) {
      storageMap.delete(k);
    },
    setItem(k: string, v: string) {
      storageMap.set(k, v);
    },
  } as Storage;

  const origWindow = (globalThis as { window?: unknown }).window;
  const parsed = new URL(url);
  (globalThis as { window?: unknown }).window = {
    location: { search: parsed.search, href: parsed.href, origin: parsed.origin },
    sessionStorage: fakeStorage,
    history: { state: null, replaceState: () => {} },
  };
  return {
    storageMap,
    fakeStorage,
    restore() {
      (globalThis as { window?: unknown }).window = origWindow;
    },
  };
}

test('AuthCoordinator treats cookie-only Google return without draft as google_callback and loads spaces with 0 writes', async () => {
  const env = withFakeSelfHostedWindow();
  savePendingGoogleOAuth(null, Date.now(), env.fakeStorage);

  const otherSpace = {
    id: 'ws_existing',
    name: 'Existing Coursework',
    is_demo: false,
    source_count: 0,
    storage_used_bytes: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const receivedIntents: string[] = [];
  const createdNames: string[] = [];
  const stubClient = {
    isOfflineDemo: false,
    getAuthMode: () => 'self_hosted' as const,
    isEmailPasswordEnabled: () => false,
    isGoogleSignInEnabled: () => true,
    isEmailVerificationEnabled: () => false,
    authenticate: async (intent: { kind: string }) => {
      receivedIntents.push(intent.kind);
      return {
        status: 'verified' as const,
        session: { user: { id: 'user_123', email: 'student@example.test' }, web_search_available: false },
        spaces: Promise.resolve({ status: 'ok' as const, items: [otherSpace] }),
        attemptId: 1,
        allowDraftResume: true,
      };
    },
    createWorkspace: async (name: string) => {
      createdNames.push(name);
      return {
        id: 'ws_1',
        name,
        is_demo: false,
        source_count: 0,
        storage_used_bytes: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
  } as unknown as AuraApiClient;

  try {
    const coordinator = new AuthCoordinator(stubClient, {});
    await coordinator.restoreSession();
    const snap = coordinator.getSnapshot();
    assert.deepEqual(receivedIntents, ['google_callback']);
    assert.deepEqual(createdNames, []);
    assert.equal(snap.auth.status, 'verified_ready');
    assert.equal(snap.oauthNotice, null);
    assert.equal(snap.pendingIntent, null);
    assert.equal(env.storageMap.size, 0);
    if (snap.auth.status === 'verified_ready') {
      assert.deepEqual(snap.auth.spaces, [otherSpace]);
    }
  } finally {
    env.restore();
  }
});

test('self_hosted reload with pending draft and another user restored cookie performs 0 writes and guides user', async () => {
  const env = withFakeSelfHostedWindow();
  savePendingGoogleOAuth({ kind: 'new_space', name: 'Private Draft' }, Date.now(), env.fakeStorage);

  const accountBWorkspace = {
    id: 'ws_account_b',
    name: 'Account B Space',
    is_demo: false,
    source_count: 0,
    storage_used_bytes: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const receivedIntents: string[] = [];
  const createdNames: string[] = [];
  const stubClient = {
    isOfflineDemo: false,
    getAuthMode: () => 'self_hosted' as const,
    isEmailPasswordEnabled: () => false,
    isGoogleSignInEnabled: () => true,
    isEmailVerificationEnabled: () => false,
    authenticate: async (intent: { kind: string }) => {
      receivedIntents.push(intent.kind);
      return {
        status: 'verified' as const,
        session: { user: { id: 'user_other_tab', email: 'other@example.test' }, web_search_available: false },
        spaces: Promise.resolve({ status: 'ok' as const, items: [accountBWorkspace] }),
        attemptId: 1,
        allowDraftResume: true,
      };
    },
    createWorkspace: async (name: string) => {
      createdNames.push(name);
      return {
        id: 'ws_should_not_exist',
        name,
        is_demo: false,
        source_count: 0,
        storage_used_bytes: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
  } as unknown as AuraApiClient;

  try {
    const coordinator = new AuthCoordinator(stubClient, {});
    await coordinator.restoreSession();
    const snap = coordinator.getSnapshot();
    assert.deepEqual(receivedIntents, ['google_callback']);
    assert.deepEqual(createdNames, []);
    assert.equal(snap.auth.status, 'verified_ready');
    assert.equal(snap.pendingIntent, null);
    assert.equal(snap.oauthNotice?.kind, 'draft_not_created');
    assert.match(snap.oauthNotice?.message ?? '', /not created automatically/i);
    assert.match(snap.oauthNotice?.message ?? '', /right account/i);
    assert.equal(env.storageMap.size, 0);
    if (snap.auth.status === 'verified_ready') {
      assert.deepEqual(snap.auth.spaces, [accountBWorkspace]);
      assert.equal(snap.auth.spaces.some((w) => w.is_demo), false);
    }
  } finally {
    env.restore();
  }
});

test('self_hosted cookie-only return returning guest clears pending draft and does not auto-open modal', async () => {
  const env = withFakeSelfHostedWindow();
  savePendingGoogleOAuth({ kind: 'new_space', name: 'Abandoned Draft' }, Date.now(), env.fakeStorage);

  const stubClient = {
    isOfflineDemo: false,
    getAuthMode: () => 'self_hosted' as const,
    isEmailPasswordEnabled: () => false,
    isGoogleSignInEnabled: () => true,
    isEmailVerificationEnabled: () => false,
    authenticate: async () => ({ status: 'guest' as const }),
  } as unknown as AuraApiClient;

  try {
    const coordinator = new AuthCoordinator(stubClient, {});
    await coordinator.restoreSession();
    const snap = coordinator.getSnapshot();
    assert.equal(snap.auth.status, 'guest');
    assert.equal(snap.authModalOpen, false);
    assert.equal(snap.pendingIntent, null);
    assert.equal(snap.oauthNotice?.kind, 'error');
    assert.match(snap.oauthNotice?.message ?? '', /cookies/i);
    assert.equal(env.storageMap.size, 0);
  } finally {
    env.restore();
  }
});
