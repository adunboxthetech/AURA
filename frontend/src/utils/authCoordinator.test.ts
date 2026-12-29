import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiClientError,
  type AuraApiClient,
  type AuthAttemptResult,
  type SpacesLoadResult,
} from '../api/client';
import type { Workspace } from '../types/contracts';
import { AuthCoordinator } from './authCoordinator';
import {
  GOOGLE_OAUTH_POPUP_CHANNEL,
  GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
  PENDING_GOOGLE_OAUTH_KEY,
  PENDING_GOOGLE_OAUTH_TTL_MS,
  hashSubjectForBinding,
  savePendingGoogleLink,
  savePendingGoogleOAuth,
} from './googleAuth';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWs(id: string, name: string, isDemo = false): Workspace {
  return {
    id,
    name,
    is_demo: isDemo,
    source_count: 1,
    storage_used_bytes: 100,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };
}

function createFakeClient(overrides: Partial<AuraApiClient> = {}): AuraApiClient {
  const noop = async () => {
    throw new Error('Unexpected call');
  };
  return {
    isOfflineDemo: false,
    getHealth: noop,
    getDemoSession: async () => ({
      demo: true,
      workspace: { id: 'demo-id', name: 'Demo' },
      read_only: true,
      persistent_chat: false,
    }),
    getWorkspace: async (id: string) => makeWs(id, 'Demo', true),
    getAuthSession: async () => null,
    authenticate: async () => ({ status: 'guest' }),
    isGoogleSignInEnabled: () => false,
    startGoogleSignIn: async () => ({
      ok: false,
      error: {
        code: 'GOOGLE_SIGN_IN_DISABLED',
        message: 'Google sign-in is not available right now.',
        retryable: false,
      },
    }),
    listLinkedAccounts: async () => ({
      status: 'unsupported',
      message: 'Google connection is not available right now.',
    }),
    startGoogleAccountLink: async () => ({
      ok: false,
      error: {
        code: 'GOOGLE_SIGN_IN_DISABLED',
        message: 'Google connection is not available right now.',
        retryable: false,
      },
    }),
    isEmailVerificationEnabled: () => false,
    getEmailVerificationStatus: async () => ({
      status: 'unsupported',
      message: 'Email verification is not available right now.',
    }),
    sendEmailVerificationCode: async () => ({
      ok: false,
      code: 'EMAIL_VERIFICATION_UNSUPPORTED',
      message: 'Email verification is not available right now.',
      retryable: false,
    }),
    verifyEmailCode: async () => ({
      ok: false,
      code: 'EMAIL_VERIFICATION_UNSUPPORTED',
      message: 'Email verification is not available right now.',
      retryable: false,
    }),
    signInWithEmail: noop,
    signUpWithEmail: noop,
    signOut: async () => {},
    listWorkspaces: async () => ({ items: [] }),
    createWorkspace: async (name: string) => makeWs(`created-${name}`, name),
    renameWorkspace: noop,
    deleteWorkspace: async () => {},
    listSources: noop,
    getSource: noop,
    uploadSource: noop,
    retrySource: noop,
    deleteSource: noop,
    getSourceFileData: noop,
    getUserQuotaUsage: async () => ({ sourceCount: 0, storageBytes: 0 }),
    listConversations: noop,
    createConversation: noop,
    deleteConversation: noop,
    listMessages: noop,
    deleteUserMessage: noop,
    streamQuestion: noop,
    listCurriculumAudits: noop,
    getCurriculumAudit: noop,
    createCurriculumAudit: noop,
    ...overrides,
  };
}

test('delayed demo never blocks verified personal cards, and demo 503 stays isolated', async () => {
  const demoGate = deferred<Workspace>();
  const personal = makeWs('p1', 'Algorithms');
  const client = createFakeClient({
    getWorkspace: () => demoGate.promise,
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'u1@test.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [personal] }),
      attemptId: 1,
    }),
  });

  const coord = new AuthCoordinator(client);
  coord.startInitialLoad();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  assert.equal(coord.getSnapshot().demo.status, 'loading');

  // Demo failing with 503 keeps personal cards completely ready
  demoGate.reject(new Error('503'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getSnapshot().demo.status, 'error');
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
});

test('stalled account check never blocks ready demo access', async () => {
  const authGate = deferred<AuthAttemptResult>();
  const client = createFakeClient({
    authenticate: () => authGate.promise,
  });

  const coord = new AuthCoordinator(client);
  coord.startInitialLoad();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(coord.getSnapshot().auth.status, 'checking');
  assert.equal(coord.getSnapshot().demo.status, 'ready');
  authGate.resolve({ status: 'guest' });
});

test('submitCredentials closes modal and shows user immediately before slow list settles', async () => {
  const listGate = deferred<SpacesLoadResult>();
  const client = createFakeClient({
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'alice@test.edu' }, web_search_available: true },
      spaces: listGate.promise,
      attemptId: 1,
    }),
  });

  const coord = new AuthCoordinator(client);
  coord.openAuthModal('signin', 'header');
  const res = await coord.submitCredentials('signin', 'alice@test.edu', 'password123');

  assert.equal(res.ok, true);
  assert.equal(res.modalClosed, true);
  assert.equal(coord.getSnapshot().authModalOpen, false);
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_pending');

  // List fails with 500 -> user remains signed in with scoped list error
  listGate.resolve({
    status: 'error',
    code: 'HTTP_500',
    message: 'Service busy',
    retryable: true,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_error');
});

test('template intent reuses existing space without creating duplicate', async () => {
  const existing = makeWs('tpl-1', 'PHYS 401 · Quantum Mechanics');
  let createCalls = 0;
  let opened: { id: string; onboarding: boolean } | null = null;

  const client = createFakeClient({
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'alice@test.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existing] }),
      attemptId: 1,
    }),
    createWorkspace: async (name) => {
      createCalls += 1;
      return makeWs('dup', name);
    },
  });

  const coord = new AuthCoordinator(client, {
    onOpenWorkspace: (ws, opts) => {
      opened = { id: ws.id, onboarding: opts.onboarding };
    },
  });
  coord.openAuthModal('signup', 'space_intent', {
    kind: 'template',
    name: 'phys 401 · quantum mechanics',
  });
  await coord.submitCredentials('signup', 'alice@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(createCalls, 0);
  assert.deepEqual(opened, { id: 'tpl-1', onboarding: false });
});

test('signOut failure keeps account; signOut success clears private data and invalidates restore', async () => {
  let clearedCount = 0;
  let failSignOut = true;
  const restoreGate = deferred<AuthAttemptResult>();

  const client = createFakeClient({
    authenticate: () => restoreGate.promise,
    signOut: async () => {
      if (failSignOut) throw new Error('Network error');
    },
  });

  const coord = new AuthCoordinator(client, {
    onAccountCleared: () => {
      clearedCount += 1;
    },
  });

  // Seed a verified session via immediate submit
  client.authenticate = async () => ({
    status: 'verified',
    session: { user: { id: 'u1', email: 'alice@test.edu' } },
    spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'One')] }),
    attemptId: 1,
  });
  await coord.submitCredentials('signin', 'alice@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');

  // Failed signOut keeps account
  const failed = await coord.signOut();
  assert.equal(failed, false);
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  assert.ok(coord.getSnapshot().signOutError);
  assert.equal(clearedCount, 0);

  // Successful signOut clears account and invalidates any in-flight restore
  failSignOut = false;
  const ok = await coord.signOut();
  assert.equal(ok, true);
  assert.equal(coord.getSnapshot().auth.status, 'guest');
  assert.equal(clearedCount, 1);

  restoreGate.resolve({
    status: 'verified',
    session: { user: { id: 'u1', email: 'alice@test.edu' } },
    spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'One')] }),
    attemptId: 1,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getSnapshot().auth.status, 'guest');
});

test('account change calls onAccountChanged and discards prior pending intent', async () => {
  let switchedTo: string | null = null;
  let createCalls = 0;
  let callNum = 0;
  const client = createFakeClient({
    authenticate: async () => {
      callNum += 1;
      const id = callNum === 1 ? 'alice' : 'bob';
      return {
        status: 'verified',
        session: { user: { id, email: `${id}@test.edu` } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
        attemptId: callNum,
      };
    },
    createWorkspace: async (name) => {
      createCalls += 1;
      return makeWs('new', name);
    },
  });

  const coord = new AuthCoordinator(client, {
    onAccountChanged: (u) => {
      switchedTo = u.id;
    },
  });
  await coord.submitCredentials('signin', 'alice@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 10));
  coord.openAuthModal('signin', 'space_intent', { kind: 'new_space', name: 'Alice Draft' });
  await coord.submitCredentials('signin', 'bob@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(switchedTo, 'bob');
  assert.equal(createCalls, 0);
});

test('dismissing modal during in-flight POST cancels intent and rechecks session', async () => {
  const submitGate = deferred<AuthAttemptResult>();
  const intents: string[] = [];
  let createCalls = 0;

  const client = createFakeClient({
    authenticate: (intent) => {
      intents.push(intent.kind);
      if (intent.kind === 'signin') return submitGate.promise;
      return Promise.resolve<AuthAttemptResult>({ status: 'guest' });
    },
    createWorkspace: async (name) => {
      createCalls += 1;
      return makeWs('bad', name);
    },
  });

  const coord = new AuthCoordinator(client);
  coord.openAuthModal('signin', 'space_intent', { kind: 'new_space', name: 'Draft' });
  const pendingSubmit = coord.submitCredentials('signin', 'alice@test.edu', 'password123');
  coord.dismissAuthModal();

  submitGate.resolve({
    status: 'verified',
    session: { user: { id: 'alice', email: 'alice@test.edu' } },
    spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
    attemptId: 1,
  });
  await pendingSubmit;
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(intents, ['signin', 'restore']);
  assert.equal(createCalls, 0);
  assert.equal(coord.getSnapshot().pendingIntent, null);
});

test('ambiguous create error marks uncertain and reconciles via list instead of blind retry', async () => {
  let listCalls = 0;
  const created = makeWs('ws-created', 'Bio 101');
  const client = createFakeClient({
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'u1@test.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
      attemptId: 1,
    }),
    createWorkspace: async () => {
      throw new ApiClientError(502, {
        code: 'BAD_GATEWAY',
        message: 'Gateway dropped',
        retryable: true,
        request_id: 'r1',
      });
    },
    listWorkspaces: async () => {
      listCalls += 1;
      return { items: [created] };
    },
  });

  const coord = new AuthCoordinator(client);
  await coord.submitCredentials('signin', 'u1@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 10));

  await assert.rejects(() => coord.createSpace('Bio 101'));
  assert.equal(coord.getSnapshot().createError?.uncertain, true);

  await coord.reconcileAfterCreateError();
  assert.equal(listCalls, 1);
  assert.equal(coord.getSnapshot().createError, null);
  const auth = coord.getSnapshot().auth;
  assert.equal(auth.status, 'verified_ready');
  if (auth.status === 'verified_ready') {
    assert.equal(auth.spaces[0]?.id, 'ws-created');
  }
});

test('stale list response after deleteSpace does not resurrect deleted workspace', async () => {
  const ws1 = makeWs('w1', 'One');
  const ws2 = makeWs('w2', 'Two');
  const listGate = deferred<{ items: Workspace[] }>();

  const client = createFakeClient({
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'u1@test.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [ws1, ws2] }),
      attemptId: 1,
    }),
    listWorkspaces: () => listGate.promise,
  });

  const coord = new AuthCoordinator(client);
  await coord.submitCredentials('signin', 'u1@test.edu', 'password123');
  await new Promise((r) => setTimeout(r, 10));

  const quietRefresh = coord.refreshSpacesQuietly();
  await coord.deleteSpace('w1');
  listGate.resolve({ items: [ws1, ws2] });
  await quietRefresh;

  const auth = coord.getSnapshot().auth;
  assert.equal(auth.status, 'verified_ready');
  if (auth.status === 'verified_ready') {
    assert.deepEqual(auth.spaces.map((w) => w.id), ['w2']);
  }
});

test('explicit sign-in from demo navigates; background restore does not hijack navigation', async () => {
  const firstSpace = makeWs('p1', 'Personal');
  const navigated: string[] = [];
  const client = createFakeClient({
    authenticate: async () => ({
      status: 'verified',
      session: { user: { id: 'u1', email: 'u1@test.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [firstSpace] }),
      attemptId: 1,
    }),
  });

  const coord = new AuthCoordinator(client, {
    onAuthenticatedFromDemo: (ws) => navigated.push(ws.id),
  });

  // Background restore does not call onAuthenticatedFromDemo
  await coord.restoreSession();
  assert.deepEqual(navigated, []);

  // Explicit sign-in from demo DOES navigate
  coord.openAuthModal('signin', 'demo');
  assert.deepEqual(navigated, ['p1']);
});

test('startInitialLoad is idempotent', async () => {
  let demoCalls = 0;
  let authCalls = 0;
  const client = createFakeClient({
    getDemoSession: async () => {
      demoCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        demo: true,
        workspace: { id: 'demo-id', name: 'Demo' },
        read_only: true,
        persistent_chat: false,
      };
    },
    authenticate: async () => {
      authCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { status: 'guest' };
    },
  });

  const coord = new AuthCoordinator(client);
  coord.startInitialLoad();
  coord.startInitialLoad();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(demoCalls, 1);
  assert.equal(authCalls, 1);
});

test('a draft submitted during restoration waits for the full list and preserves existing spaces', async () => {
  const list = deferred<SpacesLoadResult>();
  const session = deferred<AuthAttemptResult>();
  let creates = 0;
  const coord = new AuthCoordinator(createFakeClient({
    authenticate: () => session.promise,
    createWorkspace: async name => { creates++; return makeWs('new', name); },
  }));
  const restore = coord.restoreSession();
  await coord.createSpace('Compilers');
  assert.equal(coord.getSnapshot().authModalOpen, false);
  session.resolve({
    status: 'verified', session: {user: {id: 'owner', email: null}},
    spaces: list.promise, attemptId: 1,
  });
  await Promise.resolve();
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_pending');
  assert.equal(creates, 0);
  list.resolve({status: 'ok', items: [makeWs('old', 'Algorithms')]});
  await restore;
  const auth = coord.getSnapshot().auth;
  assert.equal(auth.status, 'verified_ready');
  assert.deepEqual(auth.spaces.map(w => w.id), ['new', 'old']);
  assert.equal(creates, 1);
});

test('guest resolution prompts for a queued draft and a failed create is separate from sign-in', async () => {
  const coord = new AuthCoordinator(createFakeClient({
    authenticate: async intent => intent.kind === 'restore' ? {status: 'guest'} : {
      status: 'verified', session: {user: {id: 'owner', email: null}},
      spaces: Promise.resolve({status: 'ok', items: []}), attemptId: 2,
    },
    createWorkspace: async () => { throw new TypeError('disconnected'); },
  }));
  const restore = coord.restoreSession();
  await coord.createSpace('Compilers');
  await restore;
  assert.equal(coord.getSnapshot().authModalMode, 'signup');
  assert.equal(coord.getSnapshot().authModalOpen, true);
  const result = await coord.submitCredentials('signup', 'owner@example.test', 'sample-pass');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.ok, true);
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  assert.equal(coord.getSnapshot().createError?.uncertain, true);
});

test('sign-out discards an outstanding list and a pending create intent', async () => {
  const list = deferred<SpacesLoadResult>();
  let opens = 0;
  const coord = new AuthCoordinator(createFakeClient({
    authenticate: async () => ({
      status: 'verified', session: {user: {id: 'owner', email: null}},
      spaces: list.promise, attemptId: 1,
    }),
  }), {onOpenWorkspace: () => { opens++; }});
  await coord.submitCredentials('signin', 'owner@example.test', 'sample-pass');
  await coord.createSpace('Compilers');
  await coord.signOut();
  list.resolve({status: 'ok', items: [makeWs('old', 'Algorithms')]});
  await Promise.resolve();
  assert.equal(coord.getSnapshot().auth.status, 'guest');
  assert.equal(coord.getSnapshot().pendingIntent, null);
  assert.equal(opens, 0);
});

function withFakeBrowser(url: string) {
  const store = new Map<string, string>();
  const historyCalls: string[] = [];
  const prevWindow = (globalThis as { window?: unknown }).window;
  const fakeWindow = {
    location: { href: url, search: new URL(url).search, origin: new URL(url).origin },
    history: {
      state: null,
      replaceState: (_state: unknown, _unused: string, nextUrl?: string | URL | null) => {
        if (nextUrl) {
          const next = String(nextUrl);
          historyCalls.push(next);
          fakeWindow.location.href = next;
          fakeWindow.location.search = new URL(next).search;
        }
      },
    },
    sessionStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  return {
    store,
    historyCalls,
    fakeWindow,
    restore: () => {
      (globalThis as { window?: unknown }).window = prevWindow;
    },
  };
}

test('Google sign-in saves tab-local intent, blocks duplicate/competing submits, and clears intent on failure', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    const startGate = deferred<{ ok: true } | { ok: false; error?: { code: string; message: string; retryable: boolean } }>();
    let googleCalls = 0;
    let emailCalls = 0;

    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      startGoogleSignIn: () => {
        googleCalls += 1;
        return startGate.promise;
      },
      authenticate: async (intent) => {
        if (intent.kind === 'signin') emailCalls += 1;
        return { status: 'guest' };
      },
    });

    const coord = new AuthCoordinator(client);
    coord.openAuthModal('signup', 'space_intent', { kind: 'new_space', name: 'Linear Algebra' });

    const first = coord.startGoogleSignIn();
    const duplicate = await coord.startGoogleSignIn();
    const competingEmail = await coord.submitCredentials('signin', 'a@b.edu', 'password123');

    assert.equal(googleCalls, 1);
    assert.equal(emailCalls, 0);
    assert.equal(duplicate.ok, false);
    assert.equal(competingEmail.ok, false);

    const saved = JSON.parse(env.store.get(PENDING_GOOGLE_OAUTH_KEY) ?? '{}') as {
      provider?: string;
      intent?: { kind: string; name: string };
    };
    assert.equal(saved.provider, 'google');
    assert.deepEqual(saved.intent, { kind: 'new_space', name: 'Linear Algebra' });

    startGate.resolve({
      ok: false,
      error: { code: 'AUTH_UNAVAILABLE', message: 'Unavailable.', retryable: true },
    });
    const res = await first;
    assert.equal(res.ok, false);
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
  } finally {
    env.restore();
  }
});

test('Google verifier callback consumes pending intent once and runs independently of delayed demo', async () => {
  const env = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-secret');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Compilers' }, Date.now(), env.fakeWindow.sessionStorage as unknown as Storage);
    const demoGate = deferred<Workspace>();
    const createdNames: string[] = [];
    const intentsSeen: string[] = [];

    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      getWorkspace: () => demoGate.promise,
      authenticate: async (intent) => {
        intentsSeen.push(intent.kind);
        if (intent.kind === 'google_callback') {
          return {
            status: 'verified',
            session: { user: { id: 'g-1', email: 'g@uni.edu' }, web_search_available: false },
            spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
            attemptId: 1,
          };
        }
        return { status: 'guest' };
      },
      createWorkspace: async (name) => {
        createdNames.push(name);
        return makeWs('ws-compilers', name);
      },
    });

    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(intentsSeen, ['google_callback']);
    assert.deepEqual(createdNames, ['Compilers']);
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    assert.equal(coord.getSnapshot().demo.status, 'loading');

    demoGate.resolve(makeWs('demo-id', 'Demo', true));
  } finally {
    env.restore();
  }
});

test('unsolicited verifier is removed without redeeming it or switching the existing account', async () => {
  const env = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=unsolicited');
  try {
    const calls: string[] = [];
    const coord = new AuthCoordinator(createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async (intent) => {
        calls.push(intent.kind);
        return { status: 'guest' };
      },
    }));
    await coord.restoreSession();
    assert.deepEqual(calls, ['restore']);
    assert.equal(env.fakeWindow.location.search, '');
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'error');
  } finally {
    env.restore();
  }
});

test('an ordinary reload cannot create an abandoned Google draft in a restored account', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Abandoned' });
    const created: string[] = [];
    const coord = new AuthCoordinator(createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'restored', email: 'existing@uni.edu' } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
        attemptId: 1,
      }),
      createWorkspace: async (name) => {
        created.push(name);
        return makeWs('incorrect', name);
      },
    }));
    await coord.restoreSession();
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.deepEqual(created, []);
    assert.equal(env.store.size, 0);
  } finally {
    env.restore();
  }
});

test('blocked tab storage prevents a redirect and keeps email available', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    env.fakeWindow.sessionStorage.setItem = () => { throw new Error('blocked'); };
    const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
    const result = await coord.startGoogleSignIn();
    assert.equal(result.error?.code, 'STORAGE_UNAVAILABLE');
    assert.match(result.error?.message ?? '', /email/);
  } finally {
    env.restore();
  }
});

test('cancelled and failed OAuth callbacks strip params, discard intent, and show safe notice', async () => {
  const cancelEnv = withFakeBrowser('https://app.example.test/?error=access_denied&error_description=RAW_SECRET');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Should Not Create' }, Date.now(), cancelEnv.fakeWindow.sessionStorage as unknown as Storage);
    let created = 0;
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      createWorkspace: async (name) => {
        created += 1;
        return makeWs('ws-bad', name);
      },
    });

    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(created, 0);
    assert.equal(cancelEnv.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(cancelEnv.fakeWindow.location.search, '');
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'cancelled');
    assert.doesNotMatch(coord.getSnapshot().oauthNotice?.message ?? '', /RAW_SECRET/);
    coord.dismissOAuthNotice();
    assert.equal(coord.getSnapshot().oauthNotice, null);
  } finally {
    cancelEnv.restore();
  }

  const failEnv = withFakeBrowser('https://app.example.test/?error=server_error&error_description=SENSITIVE_DETAIL');
  try {
    const client = createFakeClient({ isGoogleSignInEnabled: () => true });
    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(failEnv.fakeWindow.location.search, '');
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'error');
    assert.doesNotMatch(coord.getSnapshot().oauthNotice?.message ?? '', /SENSITIVE_DETAIL/);
  } finally {
    failEnv.restore();
  }
});

test('return without verifier when cookies blocked discards intent and does not auto-open modal', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Blocked Cookies Draft' }, Date.now(), env.fakeWindow.sessionStorage as unknown as Storage);
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async () => ({ status: 'guest' }),
    });

    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(coord.getSnapshot().authModalOpen, false);
    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.match(coord.getSnapshot().oauthNotice?.message ?? '', /cookies/i);
  } finally {
    env.restore();
  }
});

test('disabled mode strips recognized OAuth callback params and pending record without redeeming them', async () => {
  const env = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=ignored&error=access_denied');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Rollback Draft' }, Date.now(), env.fakeWindow.sessionStorage as unknown as Storage);
    const intents: string[] = [];
    const client = createFakeClient({
      isGoogleSignInEnabled: () => false,
      authenticate: async (intent) => {
        intents.push(intent.kind);
        return { status: 'guest' };
      },
    });

    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(intents, ['restore']);
    assert.equal(env.fakeWindow.location.search, '');
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().oauthNotice, null);
  } finally {
    env.restore();
  }

  const errOnlyEnv = withFakeBrowser('https://app.example.test/?error=access_denied&error_description=RAW');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Error Rollback Draft' }, Date.now(), errOnlyEnv.fakeWindow.sessionStorage as unknown as Storage);
    const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => false }));
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(errOnlyEnv.fakeWindow.location.search, '');
    assert.equal(errOnlyEnv.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().oauthNotice, null);
  } finally {
    errOnlyEnv.restore();
  }
});

test('Google callback without bound subject does not auto-create pending draft', async () => {
  const env = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-unbound');
  try {
    savePendingGoogleOAuth({ kind: 'new_space', name: 'Unbound Draft' }, Date.now(), env.fakeWindow.sessionStorage as unknown as Storage);
    const created: string[] = [];
    const coord = new AuthCoordinator(createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'u-1', email: 'u1@uni.edu' } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
        attemptId: 1,
        allowDraftResume: false,
      }),
      createWorkspace: async (name) => {
        created.push(name);
        return makeWs('ws-bad', name);
      },
    }));
    await coord.restoreSession();
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.deepEqual(created, []);
  } finally {
    env.restore();
  }
});

test('resetGoogleSignInPending clears in-memory draft so later email sign-in does not create it', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    const startGate = deferred<{ ok: true }>();
    const created: string[] = [];
    const coord = new AuthCoordinator(createFakeClient({
      isGoogleSignInEnabled: () => true,
      startGoogleSignIn: () => startGate.promise,
      authenticate: async (intent) => {
        if (intent.kind === 'signin') {
          return {
            status: 'verified',
            session: { user: { id: 'u-email', email: 'e@uni.edu' } },
            spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
            attemptId: 2,
          };
        }
        return { status: 'guest' };
      },
      createWorkspace: async (name) => {
        created.push(name);
        return makeWs('ws-bad', name);
      },
    }));
    coord.openAuthModal('signup', 'space_intent', { kind: 'new_space', name: 'Abandoned After Back' });
    const startPromise = coord.startGoogleSignIn();
    coord.resetGoogleSignInPending();
    startGate.resolve({ ok: true });
    await startPromise;

    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);

    await coord.submitCredentials('signin', 'e@uni.edu', 'password123');
    assert.deepEqual(created, []);
  } finally {
    env.restore();
  }
});

test('dismissing modal during Google sign-in cancels attempt and clears pending intent', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    const gate = deferred<{ ok: true }>();
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      startGoogleSignIn: () => gate.promise,
    });

    const coord = new AuthCoordinator(client);
    coord.openAuthModal('signin', 'space_intent', { kind: 'new_space', name: 'Draft' });
    const pending = coord.startGoogleSignIn();
    coord.dismissAuthModal();
    gate.resolve({ ok: true });

    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.equal(coord.getSnapshot().authModalOpen, false);
  } finally {
    env.restore();
  }
});

test('same-tab account_not_linked strips params, drops draft, recovers to original password owner, and resets on refresh', async () => {
  const callbackUrl =
    'https://app.example.test/?error=account_not_linked&error_description=student%40uni.edu+raw+token&keep=1#home';
  const env = withFakeBrowser(callbackUrl);
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Abandoned Draft Space' },
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    const created: string[] = [];
    const existingSpace = makeWs('ws-existing-1', 'Existing DBMS Notes');
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async (intent) => {
        if (intent.kind === 'signin') {
          return {
            status: 'verified',
            session: { user: { id: 'owner-password-1', email: 'student@uni.edu' }, web_search_available: false },
            spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existingSpace] }),
            attemptId: 2,
          };
        }
        return { status: 'guest' };
      },
      createWorkspace: async (name) => {
        created.push(name);
        return makeWs('ws-abandoned', name);
      },
    });

    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(env.fakeWindow.location.href, 'https://app.example.test/?keep=1#home');
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(coord.getSnapshot().pendingIntent, null);
    const notice = coord.getSnapshot().oauthNotice;
    assert.equal(notice?.kind, 'account_not_linked');
    assert.match(notice?.message ?? '', /email and password/i);
    assert.match(notice?.detail ?? '', /private window|browser profile/i);
    assert.doesNotMatch(`${notice?.message ?? ''} ${notice?.detail ?? ''}`, /account_not_linked|student@uni\.edu|token|raw/i);

    // Clicking recovery CTA opens signin in oauth_recovery mode with no pending draft
    coord.openAuthModal('signin', 'oauth_recovery');
    assert.equal(coord.getSnapshot().authModalOpen, true);
    assert.equal(coord.getSnapshot().authModalMode, 'signin');
    assert.equal(coord.getSnapshot().authModalSource, 'oauth_recovery');
    assert.equal(coord.getSnapshot().oauthNotice, null);
    assert.equal(coord.getSnapshot().pendingIntent, null);

    // Submitting password restores original owner and spaces without creating abandoned draft
    const res = await coord.submitCredentials('signin', 'student@uni.edu', 'correct-password');
    assert.equal(res.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    const auth = coord.getSnapshot().auth;
    assert.equal(auth.status, 'verified_ready');
    if (auth.status === 'verified_ready') {
      assert.equal(auth.user.id, 'owner-password-1');
      assert.deepEqual(auth.spaces.map((s) => s.id), ['ws-existing-1']);
    }
    assert.deepEqual(created, []);
    assert.equal(coord.getSnapshot().authModalSource, 'header');
  } finally {
    env.restore();
  }

  // Hard refresh after stripping URL params produces clean guest state with no error notice
  const refreshEnv = withFakeBrowser('https://app.example.test/?keep=1#home');
  try {
    const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(coord.getSnapshot().oauthNotice, null);
    assert.equal(coord.getSnapshot().pendingIntent, null);
  } finally {
    refreshEnv.restore();
  }
});

test('unsolicited or expired account_not_linked falls back to generic notice and never reveals linking context', async () => {
  const cases = [
    {
      name: 'missing pending marker',
      setup: (_s: Storage) => {},
    },
    {
      name: 'expired pending marker',
      setup: (s: Storage) => {
        savePendingGoogleOAuth(
          { kind: 'new_space', name: 'Stale Draft' },
          Date.now() - PENDING_GOOGLE_OAUTH_TTL_MS - 5_000,
          s,
        );
      },
    },
  ];

  for (const c of cases) {
    const env = withFakeBrowser('https://app.example.test/?error=account_not_linked&error_description=LEAK@uni.edu');
    try {
      c.setup(env.fakeWindow.sessionStorage as unknown as Storage);
      const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
      coord.startInitialLoad();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(env.fakeWindow.location.search, '', c.name);
      assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false, c.name);
      assert.equal(coord.getSnapshot().oauthNotice?.kind, 'error', c.name);
      assert.equal(coord.getSnapshot().oauthNotice?.detail, undefined, c.name);
      assert.match(coord.getSnapshot().oauthNotice?.message ?? '', /Google sign-in did not complete/, c.name);
      assert.doesNotMatch(coord.getSnapshot().oauthNotice?.message ?? '', /linked|LEAK@uni\.edu|account_not_linked/i, c.name);
    } finally {
      env.restore();
    }
  }
});

test('existing authenticated session clears account_not_linked notice without dropping session', async () => {
  const env = withFakeBrowser('https://app.example.test/?error=account_not_linked&error_description=raw');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Should Not Create' },
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    const existingSpace = makeWs('ws-signed-in', 'My Existing Course');
    const created: string[] = [];
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        authenticate: async () => ({
          status: 'verified',
          session: { user: { id: 'already-signed-in', email: 'me@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existingSpace] }),
          attemptId: 1,
        }),
        createWorkspace: async (name) => {
          created.push(name);
          return makeWs('ws-wrong', name);
        },
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(env.fakeWindow.location.search, '');
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().oauthNotice, null);
    assert.equal(coord.getSnapshot().pendingIntent, null);
    const auth = coord.getSnapshot().auth;
    assert.equal(auth.status, 'verified_ready');
    if (auth.status === 'verified_ready') {
      assert.equal(auth.user.id, 'already-signed-in');
      assert.deepEqual(auth.spaces.map((s) => s.id), ['ws-signed-in']);
    }
    assert.deepEqual(created, []);
  } finally {
    env.restore();
  }
});

test('SDK ACCOUNT_NOT_LINKED on verifier callback routes to recovery notice and guest state', async () => {
  const env = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-unlinked');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'SDK Unlinked Draft' },
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        authenticate: async () => ({
          status: 'error',
          code: 'ACCOUNT_NOT_LINKED',
          message: 'This Google account could not be linked automatically.',
          retryable: false,
        }),
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(coord.getSnapshot().pendingIntent, null);
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'account_not_linked');
    assert.match(coord.getSnapshot().oauthNotice?.detail ?? '', /private window|browser profile/i);
  } finally {
    env.restore();
  }
});

test('repeat account_not_linked failure recovers cleanly without leaking stale draft or getting stuck', async () => {
  const env1 = withFakeBrowser('https://app.example.test/?error=account_not_linked');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Draft 1' },
      Date.now(),
      env1.fakeWindow.sessionStorage as unknown as Storage,
    );
    const coord1 = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
    coord1.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord1.getSnapshot().oauthNotice?.kind, 'account_not_linked');
    coord1.openAuthModal('signin', 'oauth_recovery');
    coord1.dismissAuthModal();
    assert.equal(coord1.getSnapshot().authModalSource, 'header');
    assert.equal(coord1.getSnapshot().pendingIntent, null);
  } finally {
    env1.restore();
  }

  const env2 = withFakeBrowser('https://app.example.test/?error=account_not_linked');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Draft 2' },
      Date.now(),
      env2.fakeWindow.sessionStorage as unknown as Storage,
    );
    const coord2 = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
    coord2.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord2.getSnapshot().oauthNotice?.kind, 'account_not_linked');
    assert.equal(env2.fakeWindow.location.search, '');
    assert.equal(env2.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord2.getSnapshot().pendingIntent, null);
  } finally {
    env2.restore();
  }
});

test('disabled mode ignores account_not_linked notice while still stripping callback params and pending marker', async () => {
  const env = withFakeBrowser('https://app.example.test/?error=account_not_linked&error_description=RAW');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Disabled Draft' },
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => false }));
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(env.fakeWindow.location.search, '');
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.equal(coord.getSnapshot().oauthNotice, null);
  } finally {
    env.restore();
  }
});

test('full recovery journey: account_not_linked -> password sign-in -> Connect Google -> verified link -> repeat Google sign-in keeps original owner and spaces', async () => {
  const existingSpace = makeWs('ws-orig-1', 'CS781 Project Space');
  const ownerId = 'owner-original-1';
  let linkedProviders = ['credential'];
  let listCalls = 0;

  // Step 1: password recovery sign-in prompts Connect Google without auto-calling listAccounts
  const recoveryEnv = withFakeBrowser('https://app.example.test/?error=account_not_linked');
  try {
    savePendingGoogleOAuth(
      { kind: 'new_space', name: 'Draft Never Created' },
      Date.now(),
      recoveryEnv.fakeWindow.sessionStorage as unknown as Storage,
    );
    const created: string[] = [];
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async (intent) => {
        if (intent.kind === 'signin') {
          return {
            status: 'verified',
            session: { user: { id: ownerId, email: 'student@uni.edu' }, web_search_available: false },
            spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existingSpace] }),
            attemptId: 2,
          };
        }
        return { status: 'guest' };
      },
      listLinkedAccounts: async () => {
        listCalls += 1;
        return { status: 'ok', providers: linkedProviders };
      },
      startGoogleAccountLink: async () => {
        linkedProviders = ['credential', 'google'];
        return { ok: true };
      },
      createWorkspace: async (name) => {
        created.push(name);
        return makeWs('ws-bad', name);
      },
    });
    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'account_not_linked');
    assert.equal(listCalls, 0);

    coord.openAuthModal('signin', 'oauth_recovery');
    const signInRes = await coord.submitCredentials('signin', 'student@uni.edu', 'pw');
    assert.equal(signInRes.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'connect_google_prompt');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(listCalls, 1);
    assert.deepEqual(created, []);

    const linkRes = await coord.startGoogleAccountLink();
    assert.deepEqual(linkRes, { ok: true, redirecting: true });
    const savedRaw = recoveryEnv.store.get(PENDING_GOOGLE_OAUTH_KEY);
    assert.ok(savedRaw);
    assert.doesNotMatch(savedRaw, new RegExp(ownerId));
  } finally {
    recoveryEnv.restore();
  }

  // Step 2: return from Google link callback confirms same owner + google in listAccounts
  const returnEnv = withFakeBrowser('https://app.example.test/?keep=1');
  try {
    const hash = await hashSubjectForBinding(ownerId);
    assert.ok(hash);
    savePendingGoogleLink(hash, Date.now(), returnEnv.fakeWindow.sessionStorage as unknown as Storage);

    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: ownerId, email: 'student@uni.edu' }, web_search_available: false },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existingSpace] }),
        attemptId: 1,
      }),
      listLinkedAccounts: async () => ({ status: 'ok', providers: ['credential', 'google'] }),
    });
    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'google_linked');
    assert.equal(returnEnv.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    const auth = coord.getSnapshot().auth;
    assert.equal(auth.status, 'verified_ready');
    if (auth.status === 'verified_ready') {
      assert.equal(auth.user.id, ownerId);
      assert.deepEqual(auth.spaces.map((s) => s.id), ['ws-orig-1']);
    }
  } finally {
    returnEnv.restore();
  }

  // Step 3: subsequent Google sign-in lands directly on the same original owner and spaces
  const nextSignInEnv = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-next');
  try {
    savePendingGoogleOAuth(null, Date.now(), nextSignInEnv.fakeWindow.sessionStorage as unknown as Storage);
    const client = createFakeClient({
      isGoogleSignInEnabled: () => true,
      authenticate: async (intent) => {
        assert.equal(intent.kind, 'google_callback');
        return {
          status: 'verified',
          session: { user: { id: ownerId, email: 'student@uni.edu' }, web_search_available: false },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [existingSpace] }),
          attemptId: 1,
        };
      },
    });
    const coord = new AuthCoordinator(client);
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 25));
    const auth = coord.getSnapshot().auth;
    assert.equal(auth.status, 'verified_ready');
    if (auth.status === 'verified_ready') {
      assert.equal(auth.user.id, ownerId);
      assert.deepEqual(auth.spaces.map((s) => s.id), ['ws-orig-1']);
    }
    assert.equal(coord.getSnapshot().oauthNotice, null);
  } finally {
    nextSignInEnv.restore();
  }
});

test('link callback errors keep user signed in to original account and strip callback params', async () => {
  const cases = [
    { query: '?error=access_denied', expectedKind: 'link_cancelled', match: /cancelled/i },
    { query: '?error=email_does_not_match&error_description=other@gmail.com', expectedKind: 'link_error', match: /matches your AURA email/i },
    { query: '?error=account_already_linked_to_different_user', expectedKind: 'link_error', match: /different AURA account/i },
    { query: '?error=unable_to_link_account', expectedKind: 'link_error', match: /could not be connected/i },
  ] as const;

  for (const c of cases) {
    const env = withFakeBrowser(`https://app.example.test/${c.query}`);
    try {
      const hash = await hashSubjectForBinding('owner-stay-1');
      assert.ok(hash);
      savePendingGoogleLink(hash, Date.now(), env.fakeWindow.sessionStorage as unknown as Storage);
      const space = makeWs('ws-stay', 'Stay Space');
      const coord = new AuthCoordinator(
        createFakeClient({
          isGoogleSignInEnabled: () => true,
          authenticate: async () => ({
            status: 'verified',
            session: { user: { id: 'owner-stay-1', email: 'me@uni.edu' } },
            spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [space] }),
            attemptId: 1,
          }),
        }),
      );
      coord.startInitialLoad();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(env.fakeWindow.location.search, '', c.query);
      assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false, c.query);
      assert.equal(coord.getSnapshot().oauthNotice?.kind, c.expectedKind, c.query);
      assert.match(coord.getSnapshot().oauthNotice?.message ?? '', c.match, c.query);
      assert.doesNotMatch(coord.getSnapshot().oauthNotice?.message ?? '', /other@gmail\.com|email_does_not_match|account_already_linked|unable_to_link/i, c.query);
      const auth = coord.getSnapshot().auth;
      assert.equal(auth.status, 'verified_ready', c.query);
      if (auth.status === 'verified_ready') {
        assert.equal(auth.user.id, 'owner-stay-1', c.query);
        assert.deepEqual(auth.spaces.map((s) => s.id), ['ws-stay'], c.query);
      }
    } finally {
      env.restore();
    }
  }
});

test('link return rejects subject mismatch and never fakes success when listAccounts omits Google', async () => {
  // 1. Account mismatch during link return clears session with ACCOUNT_CHANGED
  const mismatchEnv = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-mismatch');
  try {
    const hashA = await hashSubjectForBinding('owner-a');
    assert.ok(hashA);
    savePendingGoogleLink(hashA, Date.now(), mismatchEnv.fakeWindow.sessionStorage as unknown as Storage);
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        authenticate: async () => ({
          status: 'verified',
          session: { user: { id: 'owner-b', email: 'bob@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('ws-b', 'Bob Space')] }),
          attemptId: 1,
        }),
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 25));
    const auth = coord.getSnapshot().auth;
    assert.equal(auth.status, 'auth_error');
    if (auth.status === 'auth_error') assert.equal(auth.error.code, 'ACCOUNT_CHANGED');
    assert.notEqual(coord.getSnapshot().oauthNotice?.kind, 'google_linked');
  } finally {
    mismatchEnv.restore();
  }

  // 2. Same owner but listAccounts does not contain google -> honest link_not_confirmed
  const unconfirmedEnv = withFakeBrowser('https://app.example.test/');
  try {
    const hashA = await hashSubjectForBinding('owner-a');
    assert.ok(hashA);
    savePendingGoogleLink(hashA, Date.now(), unconfirmedEnv.fakeWindow.sessionStorage as unknown as Storage);
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        authenticate: async () => ({
          status: 'verified',
          session: { user: { id: 'owner-a', email: 'alice@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('ws-a', 'Alice Space')] }),
          attemptId: 1,
        }),
        listLinkedAccounts: async () => ({ status: 'ok', providers: ['credential'] }),
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'link_not_confirmed');
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  } finally {
    unconfirmedEnv.restore();
  }
});

test('unsolicited link error codes show generic copy and startGoogleAccountLink guards duplicate clicks, unsupported server, and ordinary startup', async () => {
  const unsolicitedEnv = withFakeBrowser('https://app.example.test/?error=email_does_not_match');
  try {
    const coord = new AuthCoordinator(createFakeClient({ isGoogleSignInEnabled: () => true }));
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'error');
    assert.doesNotMatch(coord.getSnapshot().oauthNotice?.message ?? '', /matches your AURA email/i);
  } finally {
    unsolicitedEnv.restore();
  }

  const env = withFakeBrowser('https://app.example.test/');
  try {
    const gate = deferred<{ ok: false; error: { code: string; message: string; retryable: boolean } }>();
    let linkCalls = 0;
    let listCalls = 0;
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        authenticate: async () => ({
          status: 'verified',
          session: { user: { id: 'owner-u1', email: 'u1@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('ws-1', 'My Space')] }),
          attemptId: 1,
        }),
        listLinkedAccounts: async () => {
          listCalls += 1;
          return { status: 'ok', providers: ['credential'] };
        },
        startGoogleAccountLink: () => {
          linkCalls += 1;
          return gate.promise;
        },
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    // Ordinary session restore never calls listLinkedAccounts
    assert.equal(listCalls, 0);

    const p1 = coord.startGoogleAccountLink();
    const p2 = await coord.startGoogleAccountLink();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(linkCalls, 1);
    assert.equal(p2.ok, false);

    gate.resolve({
      ok: false,
      error: {
        code: 'ACCOUNT_LINK_UNSUPPORTED',
        message: 'Connecting Google is not supported by this account service right now. Keep using your email and password.',
        retryable: false,
      },
    });
    const r1 = await p1;
    assert.equal(r1.ok, false);
    assert.equal(coord.getSnapshot().linkedAccounts.status, 'unsupported');
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    assert.equal(env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);

    // Verify resetGoogleSignInPending clears link busy state cleanly on pageshow Back
    coord.resetGoogleSignInPending();
    assert.equal(coord.getSnapshot().googleLinkPending, false);
  } finally {
    env.restore();
  }
});

test('signed-out EMAIL_NOT_VERIFIED enters verification mode without auto-send and completes cleanly via OTP', async () => {
  const sendCalls: string[] = [];
  const verifyCalls: Array<{ email: string; otp: string }> = [];
  let restores = 0;

  const coord = new AuthCoordinator(
    createFakeClient({
      isEmailVerificationEnabled: () => true,
      authenticate: async (intent) => {
        if (intent.kind === 'restore') {
          restores += 1;
          return { status: 'guest' };
        }
        return {
          status: 'verification_required',
          message: 'Your email address is not verified yet.',
        };
      },
      sendEmailVerificationCode: async (email) => {
        sendCalls.push(email);
        return {
          ok: true,
          message: 'If an account matches that email, we sent a verification code.',
        };
      },
      verifyEmailCode: async (email, otp) => {
        verifyCalls.push({ email, otp });
        return {
          ok: true,
          message: 'Your email address is verified.',
          sessionCreated: false,
        };
      },
    }),
  );

  coord.openAuthModal('signin', 'header');
  const submitRes = await coord.submitCredentials('signin', 'student@uni.edu', 'password123');
  assert.equal(submitRes.ok, false);
  assert.equal(coord.getSnapshot().verificationMode, true);
  assert.equal(coord.getSnapshot().auth.status, 'verification_required');
  // Never auto-send on sign-in rejection
  assert.equal(sendCalls.length, 0);

  const sendRes = await coord.sendVerificationCode('student@uni.edu');
  assert.equal(sendRes.ok, true);
  assert.deepEqual(sendCalls, ['student@uni.edu']);
  assert.equal(coord.getSnapshot().verificationNotice?.kind, 'sent');

  const verifyRes = await coord.verifyEmailCode('student@uni.edu', '123456');
  assert.equal(verifyRes.ok, true);
  assert.deepEqual(verifyCalls, [{ email: 'student@uni.edu', otp: '123456' }]);
  assert.equal(coord.getSnapshot().verificationMode, false);
  assert.equal(coord.getSnapshot().authModalMode, 'signin');
  assert.equal(coord.getSnapshot().auth.status, 'guest');
  assert.equal(coord.getSnapshot().verificationNotice?.kind, 'verified');
  assert.equal(restores, 0);
});

test('signed-in account menu checks email verification status, verifies OTP, and clears on sign-out', async () => {
  let verifiedState = false;
  let statusCalls = 0;

  const coord = new AuthCoordinator(
    createFakeClient({
      isEmailVerificationEnabled: () => true,
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'u1', email: 'student@uni.edu' }, web_search_available: false },
        spaces: Promise.resolve({ status: 'ok', items: [makeWs('ws1', 'Notes')] }),
        attemptId: 1,
      }),
      getEmailVerificationStatus: async () => {
        statusCalls += 1;
        return { status: 'ok', emailVerified: verifiedState };
      },
      sendEmailVerificationCode: async () => ({
        ok: true,
        message: 'If an account matches that email, we sent a verification code.',
      }),
      verifyEmailCode: async () => {
        verifiedState = true;
        return { ok: true, message: 'Your email address is verified.' };
      },
    }),
  );

  coord.startInitialLoad();
  await new Promise((r) => setTimeout(r, 20));
  // Never called automatically during normal startup
  assert.equal(statusCalls, 0);

  const initialStatus = await coord.loadEmailVerificationStatus();
  assert.deepEqual(initialStatus, { status: 'unverified', verified: false });
  assert.equal(coord.getSnapshot().emailVerification.status, 'unverified');

  const sendRes = await coord.sendVerificationCode('student@uni.edu');
  assert.equal(sendRes.ok, true);
  const verifyRes = await coord.verifyEmailCode('student@uni.edu', '654321');
  assert.equal(verifyRes.ok, true);
  assert.equal(coord.getSnapshot().emailVerification.status, 'verified');
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');

  await coord.signOut();
  assert.equal(coord.getSnapshot().emailVerification.status, 'idle');
  assert.equal(coord.getSnapshot().verificationNotice, null);
});

test('verification link error callbacks strip params safely even when Google sign-in is disabled', async () => {
  for (const tc of [
    { query: '?error=TOKEN_EXPIRED&token=secret-tok', expectMatch: /expired/i },
    { query: '?error=INVALID_TOKEN', expectMatch: /no longer valid/i },
    { query: '?error=EMAIL_NOT_VERIFIED', expectMatch: /Verify your email/i },
  ]) {
    const env = withFakeBrowser(`https://studywithaura.vercel.app/${tc.query}`);
    try {
      const coord = new AuthCoordinator(
        createFakeClient({
          isGoogleSignInEnabled: () => false,
          isEmailVerificationEnabled: () => true,
        }),
      );
      coord.startInitialLoad();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(env.fakeWindow.location.search, '', tc.query);
      const notice = coord.getSnapshot().oauthNotice;
      assert.equal(notice?.kind, 'verification_error', tc.query);
      assert.match(notice?.message ?? '', tc.expectMatch, tc.query);
      assert.doesNotMatch(notice?.message ?? '', /secret-tok|TOKEN_EXPIRED|INVALID_TOKEN|EMAIL_NOT_VERIFIED/);
    } finally {
      env.restore();
    }
  }
});

test('startGoogleAccountLink returning EMAIL_NOT_VERIFIED updates emailVerification state to unverified', async () => {
  const env = withFakeBrowser('https://studywithaura.vercel.app/');
  try {
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        isEmailVerificationEnabled: () => true,
        authenticate: async () => ({
          status: 'verified',
          session: { user: { id: 'u1', email: 'student@uni.edu' }, web_search_available: false },
          spaces: Promise.resolve({ status: 'ok', items: [makeWs('ws1', 'Notes')] }),
          attemptId: 1,
        }),
        startGoogleAccountLink: async () => ({
          ok: false,
          error: {
            code: 'EMAIL_NOT_VERIFIED',
            message: 'Verify your email address first, then connect Google.',
            retryable: false,
          },
        }),
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    const res = await coord.startGoogleAccountLink();
    assert.equal(res.ok, false);
    assert.equal(coord.getSnapshot().emailVerification.status, 'unverified');
    assert.match(coord.getSnapshot().googleLinkError ?? '', /Verify your email/i);
  } finally {
    env.restore();
  }
});

test('recovery sign-in reconciles verification and linked status: unverified -> OTP -> Connect Google, verified+unlinked skips OTP, linked skips setup', async () => {
  // 1. Unverified + unlinked: prepares status, verifies OTP inline, clears stale link error, advances to Connect Google
  const env1 = withFakeBrowser('https://app.example.test/?error=account_not_linked');
  try {
    savePendingGoogleOAuth(null, Date.now(), env1.fakeWindow.sessionStorage as unknown as Storage);
    let sendCalls = 0;
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        isEmailVerificationEnabled: () => true,
        authenticate: async (intent) => {
          if (intent.kind === 'signin') {
            return {
              status: 'verified',
              session: { user: { id: 'u-unv', email: 'unv@uni.edu' } },
              spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'Notes')] }),
              attemptId: 2,
            };
          }
          return { status: 'guest' };
        },
        listLinkedAccounts: async () => ({ status: 'ok', providers: ['credential'] }),
        getEmailVerificationStatus: async () => ({ status: 'ok', emailVerified: false }),
        sendEmailVerificationCode: async () => {
          sendCalls += 1;
          return { ok: true, message: 'Code sent.' };
        },
        verifyEmailCode: async () => ({ ok: true, message: 'Verified.' }),
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    coord.openAuthModal('signin', 'oauth_recovery');
    await coord.submitCredentials('signin', 'unv@uni.edu', 'pw');
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'connect_google_prompt');
    assert.equal(coord.getSnapshot().emailVerification.status, 'unverified');
    assert.equal(coord.getSnapshot().linkedAccounts.status, 'ready');
    assert.equal(sendCalls, 0); // never auto-send

    await coord.verifyEmailCode('unv@uni.edu', '123456');
    assert.equal(coord.getSnapshot().emailVerification.status, 'verified');
    assert.equal(coord.getSnapshot().googleLinkError, null);
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'connect_google_prompt');
    assert.match(coord.getSnapshot().oauthNotice?.message ?? '', /Email verified/i);
  } finally {
    env1.restore();
  }

  // 2. Verified + already linked: upgrades prompt to google_linked with zero OTP or Connect Google action
  const env2 = withFakeBrowser('https://app.example.test/?error=account_not_linked');
  try {
    savePendingGoogleOAuth(null, Date.now(), env2.fakeWindow.sessionStorage as unknown as Storage);
    let sendCalls = 0;
    const coord = new AuthCoordinator(
      createFakeClient({
        isGoogleSignInEnabled: () => true,
        isEmailVerificationEnabled: () => true,
        authenticate: async (intent) => {
          if (intent.kind === 'signin') {
            return {
              status: 'verified',
              session: { user: { id: 'u-linked', email: 'linked@uni.edu' } },
              spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w2', 'Notes')] }),
              attemptId: 2,
            };
          }
          return { status: 'guest' };
        },
        listLinkedAccounts: async () => ({ status: 'ok', providers: ['credential', 'google'] }),
        getEmailVerificationStatus: async () => ({ status: 'ok', emailVerified: true }),
        sendEmailVerificationCode: async () => {
          sendCalls += 1;
          return { ok: true, message: 'Code sent.' };
        },
      }),
    );
    coord.startInitialLoad();
    await new Promise((r) => setTimeout(r, 20));
    coord.openAuthModal('signin', 'oauth_recovery');
    await coord.submitCredentials('signin', 'linked@uni.edu', 'pw');
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'google_linked');
    assert.match(coord.getSnapshot().oauthNotice?.message ?? '', /already connected/i);
    assert.equal(sendCalls, 0);
  } finally {
    env2.restore();
  }

  // 3. Ordinary password sign-in still makes zero listLinkedAccounts / verification-status requests
  let ordinaryListCalls = 0;
  let ordinaryVerifyCalls = 0;
  const ordinaryCoord = new AuthCoordinator(
    createFakeClient({
      isGoogleSignInEnabled: () => true,
      isEmailVerificationEnabled: () => true,
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'u-ord', email: 'ord@uni.edu' } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
        attemptId: 1,
      }),
      listLinkedAccounts: async () => {
        ordinaryListCalls += 1;
        return { status: 'ok', providers: ['credential', 'google'] };
      },
      getEmailVerificationStatus: async () => {
        ordinaryVerifyCalls += 1;
        return { status: 'ok', emailVerified: true };
      },
    }),
  );
  ordinaryCoord.openAuthModal('signin', 'header');
  await ordinaryCoord.submitCredentials('signin', 'ord@uni.edu', 'pw');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ordinaryListCalls, 0);
  assert.equal(ordinaryVerifyCalls, 0);
});

test('fresh self-hosted cookie callback shows session_pending_verification without exposing private data or identity', async () => {
  const authGate = deferred<AuthAttemptResult>();
  let capturedHook: (() => void) | undefined;
  const statuses: string[] = [];

  const client = createFakeClient({
    getAuthMode: () => 'self_hosted',
    authenticate: (_intent, options) => {
      capturedHook = options?.onFreshCookieSession;
      return authGate.promise;
    },
  });
  const coord = new AuthCoordinator(client);
  coord.subscribe(() => statuses.push(coord.getSnapshot().auth.status));

  const restore = coord.restoreSession();
  assert.equal(coord.getSnapshot().auth.status, 'checking');

  capturedHook?.();
  const pendingSnap = coord.getSnapshot().auth;
  assert.equal(pendingSnap.status, 'session_pending_verification');
  assert.equal('user' in pendingSnap, false);
  assert.equal('spaces' in pendingSnap, false);

  const listGate = deferred<SpacesLoadResult>();
  authGate.resolve({
    status: 'verified',
    session: { user: { id: 'u1', email: 'alice@uni.edu' }, web_search_available: false },
    spaces: listGate.promise,
    attemptId: 1,
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_pending');

  // Stale callback after transition must not regress verified state
  capturedHook?.();
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_pending');

  listGate.resolve({ status: 'ok', items: [makeWs('w1', 'Algorithms')] });
  await restore;
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  assert.deepEqual(statuses, [
    'checking',
    'session_pending_verification',
    'verified_list_pending',
    'verified_ready',
  ]);
});

test('session_pending_verification clears cleanly to guest on unauthenticated result or stale callback after signOut', async () => {
  const authGate = deferred<AuthAttemptResult>();
  let capturedHook: (() => void) | undefined;
  const coord = new AuthCoordinator(
    createFakeClient({
      getAuthMode: () => 'self_hosted',
      authenticate: (_intent, options) => {
        capturedHook = options?.onFreshCookieSession;
        return authGate.promise;
      },
    }),
  );

  const restore = coord.restoreSession();
  capturedHook?.();
  assert.equal(coord.getSnapshot().auth.status, 'session_pending_verification');
  authGate.resolve({ status: 'guest' });
  await restore;
  assert.equal(coord.getSnapshot().auth.status, 'guest');

  // Stale callback after signOut must not flip guest back to session_pending_verification
  const restore2 = coord.restoreSession();
  const hook2 = capturedHook;
  await coord.signOut();
  hook2?.();
  assert.equal(coord.getSnapshot().auth.status, 'guest');
  await restore2;
});

test('restore automatically recovers transient errors while keeping session_pending_verification and respects retry bounds', async () => {
  // 1. Two transient 503s then success on attempt 3 without flashing error or guest
  let calls = 0;
  const statuses: string[] = [];
  const coord1 = new AuthCoordinator(
    createFakeClient({
      getAuthMode: () => 'self_hosted',
      authenticate: async (_intent, options) => {
        calls += 1;
        if (calls === 1) options?.onFreshCookieSession?.();
        if (calls < 3) {
          return {
            status: 'error',
            code: 'AUTH_JWKS_UNAVAILABLE',
            message: 'Temporary key fetch error.',
            retryable: true,
            httpStatus: 503,
          };
        }
        return {
          status: 'verified',
          session: { user: { id: 'u1', email: 'alice@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'OS')] }),
          attemptId: 1,
        };
      },
    }),
    {},
    { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
  );
  coord1.subscribe(() => statuses.push(coord1.getSnapshot().auth.status));
  await coord1.restoreSession();
  assert.equal(calls, 3);
  assert.equal(coord1.getSnapshot().auth.status, 'verified_ready');
  assert.equal(statuses.includes('guest'), false);
  assert.equal(statuses.includes('auth_error'), false);

  // 2. Exhausting fast retries surfaces auth_error after 3 attempts
  let fastCalls = 0;
  const coord2 = new AuthCoordinator(
    createFakeClient({
      authenticate: async () => {
        fastCalls += 1;
        return {
          status: 'error',
          code: 'AUTH_UNAVAILABLE',
          message: 'Unavailable.',
          retryable: true,
          httpStatus: 503,
        };
      },
    }),
    {},
    { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
  );
  await coord2.restoreSession();
  assert.equal(fastCalls, 3);
  assert.equal(coord2.getSnapshot().auth.status, 'auth_error');

  // 3. Timeout retries at most once (2 total attempts)
  let timeoutCalls = 0;
  const coord3 = new AuthCoordinator(
    createFakeClient({
      authenticate: async () => {
        timeoutCalls += 1;
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Timed out.',
          retryable: true,
        };
      },
    }),
    {},
    { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
  );
  await coord3.restoreSession();
  assert.equal(timeoutCalls, 2);
  assert.equal(coord3.getSnapshot().auth.status, 'auth_error');

  // 4. 429, Retry-After > 5s, and non-retryable errors never auto-retry
  for (const err of [
    { status: 'error' as const, code: 'AUTH_RATE_LIMITED', message: 'Limited', retryable: true, httpStatus: 429 },
    { status: 'error' as const, code: 'AUTH_UNAVAILABLE', message: 'Busy', retryable: true, httpStatus: 503, retryAfterSeconds: 30 },
    { status: 'error' as const, code: 'INVALID_AUTH_SUBJECT', message: 'Forbidden', retryable: false },
  ]) {
    let seen = 0;
    const coord = new AuthCoordinator(
      createFakeClient({
        authenticate: async () => {
          seen += 1;
          return err;
        },
      }),
      {},
      { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
    );
    await coord.restoreSession();
    assert.equal(seen, 1, err.code);
    assert.equal(coord.getSnapshot().auth.status, 'auth_error', err.code);
  }

  // 5. signOut during retry backoff cancels subsequent attempt
  let backoffCalls = 0;
  const coord5 = new AuthCoordinator(
    createFakeClient({
      authenticate: async () => {
        backoffCalls += 1;
        return {
          status: 'error',
          code: 'AUTH_UNAVAILABLE',
          message: 'Unavailable.',
          retryable: true,
          httpStatus: 503,
        };
      },
    }),
    {},
    { restoreRetryDelaysMs: [80, 120], restoreTimeoutRetryDelayMs: 80 },
  );
  const pending = coord5.restoreSession();
  await new Promise((r) => setTimeout(r, 10));
  await coord5.signOut();
  await pending;
  assert.equal(backoffCalls, 1);
  assert.equal(coord5.getSnapshot().auth.status, 'guest');
});

test('restore retries transient spaces list failure once while keeping verified_list_pending, and skips 429', async () => {
  let listCalls = 0;
  const statuses: string[] = [];
  const coord = new AuthCoordinator(
    createFakeClient({
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'u1', email: 'alice@uni.edu' } },
        spaces: Promise.resolve<SpacesLoadResult>({
          status: 'error',
          code: 'HTTP_503',
          message: 'Cold start',
          retryable: true,
          httpStatus: 503,
        }),
        attemptId: 1,
      }),
      listWorkspaces: async () => {
        listCalls += 1;
        return { items: [makeWs('w1', 'Networks')] };
      },
    }),
    {},
    { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
  );
  coord.subscribe(() => statuses.push(coord.getSnapshot().auth.status));
  await coord.restoreSession();
  assert.equal(listCalls, 1);
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
  assert.equal(statuses.includes('verified_list_error'), false);

  let rateLimitListCalls = 0;
  const coord429 = new AuthCoordinator(
    createFakeClient({
      authenticate: async () => ({
        status: 'verified',
        session: { user: { id: 'u1', email: 'alice@uni.edu' } },
        spaces: Promise.resolve<SpacesLoadResult>({
          status: 'error',
          code: 'AUTH_RATE_LIMITED',
          message: 'Too many requests',
          retryable: true,
          httpStatus: 429,
        }),
        attemptId: 1,
      }),
      listWorkspaces: async () => {
        rateLimitListCalls += 1;
        return { items: [] };
      },
    }),
    {},
    { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
  );
  await coord429.restoreSession();
  assert.equal(rateLimitListCalls, 0);
  assert.equal(coord429.getSnapshot().auth.status, 'verified_list_error');
});

test('onSessionEnded during in-flight submitCredentials clears lock flags so sign-in can retry', async () => {
  const firstSubmit = deferred<AuthAttemptResult>();
  const retrySpaces = deferred<SpacesLoadResult>();
  let callNum = 0;
  const client = createFakeClient({
    authenticate: async (intent) => {
      callNum += 1;
      if (intent.kind === 'restore') {
        return {
          status: 'verified',
          session: { user: { id: 'u1', email: 'u1@uni.edu' } },
          spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
          attemptId: callNum,
        };
      }
      if (callNum === 2) return firstSubmit.promise;
      return {
        status: 'verified',
        session: { user: { id: 'u2', email: 'u2@uni.edu' } },
        spaces: retrySpaces.promise,
        attemptId: callNum,
      };
    },
  });

  const coord = new AuthCoordinator(client);
  coord.startInitialLoad();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');

  const stalled = coord.submitCredentials('signin', 'u2@uni.edu', 'password123');
  client.onSessionEnded?.();
  assert.equal(coord.getSnapshot().auth.status, 'guest');

  // Must NOT be permanently blocked by stale credentialPostInFlight
  const retryRes = await coord.submitCredentials('signin', 'u2@uni.edu', 'password123');
  assert.equal(retryRes.ok, true);
  assert.equal(coord.getSnapshot().auth.status, 'verified_list_pending');

  firstSubmit.resolve({ status: 'guest' });
  retrySpaces.resolve({ status: 'ok', items: [] });
  await stalled;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
});

test('self_hosted cookie_return enables early signed-in indicator without exposing data or retrying on error', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  try {
    // 1. Shows session_pending_verification before backend settles, then transitions cleanly
    savePendingGoogleOAuth(
      null,
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    const authGate = deferred<AuthAttemptResult>();
    let capturedHook: (() => void) | undefined;
    const statuses: string[] = [];
    const coord = new AuthCoordinator(
      createFakeClient({
        getAuthMode: () => 'self_hosted',
        isGoogleSignInEnabled: () => true,
        authenticate: (intent, options) => {
          assert.equal(intent.kind, 'google_callback');
          capturedHook = options?.onFreshCookieSession;
          return authGate.promise;
        },
      }),
      {},
      { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
    );
    coord.subscribe(() => statuses.push(coord.getSnapshot().auth.status));

    const pending = coord.restoreSession();
    assert.ok(capturedHook, 'cookie_return should supply onFreshCookieSession');
    capturedHook();
    const mid = coord.getSnapshot().auth;
    assert.equal(mid.status, 'session_pending_verification');
    assert.equal('user' in mid, false);
    assert.equal('spaces' in mid, false);

    authGate.resolve({
      status: 'verified',
      session: { user: { id: 'u1', email: 'alice@uni.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'AI')] }),
      attemptId: 1,
    });
    await pending;
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    assert.deepEqual(statuses, [
      'checking',
      'session_pending_verification',
      'verified_list_pending',
      'verified_ready',
    ]);

    // 2. Never retries cookie_return google_callback or its spaces list on transient 503
    savePendingGoogleOAuth(
      null,
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    let callbackCalls = 0;
    const coordErr = new AuthCoordinator(
      createFakeClient({
        getAuthMode: () => 'self_hosted',
        isGoogleSignInEnabled: () => true,
        authenticate: async () => {
          callbackCalls += 1;
          return {
            status: 'error',
            code: 'AUTH_UNAVAILABLE',
            message: 'Unavailable',
            retryable: true,
            httpStatus: 503,
          };
        },
      }),
      {},
      { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
    );
    // Reset oauthCallbackChecked by using a fresh coordinator (already done above)
    await coordErr.restoreSession();
    assert.equal(callbackCalls, 1);
    assert.equal(coordErr.getSnapshot().auth.status, 'auth_error');

    // 3. Managed return (no verifier) does NOT attach early cookie indicator hook
    savePendingGoogleOAuth(
      null,
      Date.now(),
      env.fakeWindow.sessionStorage as unknown as Storage,
    );
    let managedCallbackHookSeen = false;
    const coordManaged = new AuthCoordinator(
      createFakeClient({
        getAuthMode: () => 'managed',
        isGoogleSignInEnabled: () => true,
        authenticate: async (intent, options) => {
          assert.equal(intent.kind, 'restore');
          managedCallbackHookSeen = typeof options?.onFreshCookieSession === 'function';
          return { status: 'guest' };
        },
      }),
    );
    await coordManaged.restoreSession();
    assert.equal(managedCallbackHookSeen, false);

    // 4. Verifier callback never attaches onFreshCookieSession or retries
    const verifierEnv = withFakeBrowser('https://app.example.test/?neon_auth_session_verifier=v-1');
    try {
      savePendingGoogleOAuth(
        null,
        Date.now(),
        verifierEnv.fakeWindow.sessionStorage as unknown as Storage,
      );
      let verifierHook: (() => void) | undefined;
      let verifierCalls = 0;
      const coordVerifier = new AuthCoordinator(
        createFakeClient({
          getAuthMode: () => 'self_hosted',
          isGoogleSignInEnabled: () => true,
          authenticate: async (intent, options) => {
            assert.equal(intent.kind, 'google_callback');
            verifierCalls += 1;
            verifierHook = options?.onFreshCookieSession;
            return {
              status: 'error',
              code: 'AUTH_UNAVAILABLE',
              message: 'Unavailable',
              retryable: true,
              httpStatus: 503,
            };
          },
        }),
        {},
        { restoreRetryDelaysMs: [5, 10], restoreTimeoutRetryDelayMs: 5 },
      );
      await coordVerifier.restoreSession();
      assert.equal(verifierHook, undefined);
      assert.equal(verifierCalls, 1);
    } finally {
      verifierEnv.restore();
    }
  } finally {
    env.restore();
  }
});

test('a cross-tab sign-in hint rechecks cookies once, even if the initial guest result is pending', async () => {
  const env = withFakeBrowser('https://app.example.test/');
  const first = deferred<AuthAttemptResult>();
  let calls = 0;
  let closed = false;
  let receive!: (event: { data: unknown }) => void;
  Object.assign(env.fakeWindow, {
    BroadcastChannel: class {
      set onmessage(listener: typeof receive) { receive = listener; }
      close() { closed = true; }
      postMessage() { assert.fail('a restore must not broadcast a sign-in'); }
    },
  });
  const coord = new AuthCoordinator(createFakeClient({
    getAuthMode: () => 'self_hosted',
    authenticate: async (intent) => {
      assert.equal(intent.kind, 'restore');
      calls++;
      if (calls === 1) return first.promise;
      if (calls === 2) return { status: 'guest' };
      return {
        status: 'verified',
        session: { user: { id: 'owner', email: null } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [] }),
        attemptId: 2,
      };
    },
  }));
  try {
    coord.startInitialLoad();
    receive({ data: 'signed-in' });
    first.resolve({ status: 'guest' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    receive({ data: { user: { id: 'untrusted' } } });
    assert.equal(calls, 2);
    receive({ data: 'signed-in' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    receive({ data: 'signed-in' });
    assert.equal(calls, 3);
  } finally {
    coord.dispose();
    env.restore();
  }
  assert.equal(closed, true);
});

function installPopupBrowserEnv(
  url = 'https://studywithaura.vercel.app/',
  options?: {
    innerWidth?: number;
    userAgent?: string;
    blockPopup?: boolean;
    throwBroadcast?: boolean;
    pointerCoarseOnly?: boolean;
  },
) {
  const env = withFakeBrowser(url);
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const openedPopups: Array<{
    target: string;
    features: string;
    opener: unknown;
    closed: boolean;
    closeCalls: number;
    replacedUrls: string[];
  }> = [];
  const popupChannels: Array<{
    name: string;
    onmessage: ((event: { data: unknown; origin?: string }) => void) | null;
    closed: boolean;
    posted: unknown[];
  }> = [];
  const sessionChannels: Array<{ posted: unknown[]; closed: boolean }> = [];
  const fetchCalls: Array<{ url: string; method?: string; credentials?: string }> = [];

  class FakeBroadcastChannel {
    name: string;
    onmessage: ((event: { data: unknown; origin?: string }) => void) | null = null;
    closed = false;
    posted: unknown[] = [];
    constructor(name: string) {
      if (options?.throwBroadcast && name === GOOGLE_OAUTH_POPUP_CHANNEL) {
        throw new Error('BroadcastChannel blocked');
      }
      this.name = name;
      if (name === GOOGLE_OAUTH_POPUP_CHANNEL) {
        popupChannels.push(this);
      } else {
        sessionChannels.push(this);
      }
    }
    postMessage(data: unknown) {
      this.posted.push(data);
    }
    close() {
      this.closed = true;
    }
  }

  Object.assign(env.fakeWindow, {
    innerWidth: options?.innerWidth ?? 1280,
    outerWidth: options?.innerWidth ?? 1280,
    outerHeight: 900,
    screenX: 0,
    screenY: 0,
    matchMedia: (q: string) => ({
      matches: options?.pointerCoarseOnly
        ? q === '(pointer: coarse)'
        : q === '(any-pointer: fine)',
    }),
    BroadcastChannel: FakeBroadcastChannel,
    open: (_url: string, target: string, features: string) => {
      if (options?.blockPopup) return null;
      const popup = {
        target,
        features,
        opener: env.fakeWindow as unknown,
        closed: false,
        closeCalls: 0,
        replacedUrls: [] as string[],
        location: {
          replace(next: string) {
            popup.replacedUrls.push(next);
          },
        },
        close() {
          popup.closed = true;
          popup.closeCalls += 1;
        },
      };
      openedPopups.push(popup);
      return popup;
    },
  });

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent:
        options?.userAgent ??
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/135.0.0.0 Safari/537.36',
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { visibilityState: 'visible', documentElement: { classList: { contains: () => true } } },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (reqUrl: string, init?: RequestInit) => {
      fetchCalls.push({ url: reqUrl, method: init?.method, credentials: init?.credentials });
      return new Response(null, { status: 200 });
    },
  });

  return {
    env,
    openedPopups,
    popupChannels,
    sessionChannels,
    fetchCalls,
    restore() {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      if (prevFetch) Object.defineProperty(globalThis, 'fetch', prevFetch);
      else Reflect.deleteProperty(globalThis, 'fetch');
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      env.restore();
    },
  };
}

test('self_hosted desktop popup opens synchronously, severs opener, keeps alive with HEAD, rejects untrusted messages, verifies via get-session, and discards unbound draft', async () => {
  const ctx = installPopupBrowserEnv();
  const prepareGate = deferred<{ ok: true; url: string }>();
  const authGate = deferred<AuthAttemptResult>();
  let preparedAttemptId = '';
  let callbackCalls = 0;
  let createCalls = 0;
  let capturedCookieHook: (() => void) | undefined;

  const client = createFakeClient({
    getAuthMode: () => 'self_hosted',
    isGoogleSignInEnabled: () => true,
    prepareGoogleSignInPopup: ({ attemptId }) => {
      preparedAttemptId = attemptId;
      return prepareGate.promise;
    },
    authenticate: async (intent, opts) => {
      if (intent.kind === 'restore') return { status: 'guest' };
      assert.equal(intent.kind, 'google_callback');
      callbackCalls += 1;
      capturedCookieHook = opts?.onFreshCookieSession;
      return authGate.promise;
    },
    createWorkspace: async (name) => {
      createCalls += 1;
      return makeWs('should-not-create', name);
    },
  });

  const coord = new AuthCoordinator(client, {}, { popupKeepaliveIntervalMs: 20, popupMaxWaitMs: 5_000, popupClosedPollIntervalMs: 20 });
  try {
    coord.startInitialLoad();
    coord.openAuthModal('signup', 'space_intent', { kind: 'new_space', name: 'Draft DBMS' });
    const startPromise = coord.startGoogleSignIn();
    // Popup opened synchronously BEFORE prepareGoogleSignInPopup resolves.
    assert.equal(ctx.openedPopups.length, 1);
    assert.equal(ctx.popupChannels.length, 1);
    assert.equal(ctx.env.store.has(PENDING_GOOGLE_OAUTH_KEY), false);
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'waiting', popupClosedHint: false });

    // Duplicate click while waiting is blocked.
    assert.deepEqual(await coord.startGoogleSignIn(), { ok: false });

    // No keepalive HEAD ping fires while prepareGoogleSignInPopup is still pending.
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(ctx.fetchCalls.length, 0);

    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/o/oauth2/v2/auth?prompt=select_account' });
    const startRes = await startPromise;
    assert.deepEqual(startRes, { ok: true, popupWaiting: true });

    const popup = ctx.openedPopups[0];
    assert.equal(popup.opener, null);
    assert.deepEqual(popup.replacedUrls, ['https://accounts.google.com/o/oauth2/v2/auth?prompt=select_account']);

    // Keepalive sends static HEAD / using the same-origin connection pool (never /api/auth/*).
    await new Promise((r) => setTimeout(r, 45));
    assert.ok(ctx.fetchCalls.length >= 1);
    for (const c of ctx.fetchCalls) {
      assert.equal(c.url, '/');
      assert.equal(c.method, 'HEAD');
      assert.equal(c.credentials, 'same-origin');
    }

    // Simulate COOP falsely reporting popup.closed = true: must NOT cancel!
    popup.closed = true;
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'waiting', popupClosedHint: true });
    assert.equal(ctx.popupChannels[0].closed, false);

    // Untrusted messages are ignored completely.
    const channel = ctx.popupChannels[0];
    channel.onmessage?.({ data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: preparedAttemptId, outcome: 'complete' }, origin: 'https://evil.example.test' });
    channel.onmessage?.({ data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: 'deadbeefdeadbeefdeadbeefdeadbeef', outcome: 'complete' }, origin: 'https://studywithaura.vercel.app' });
    channel.onmessage?.({ data: { type: 'wrong', attemptId: preparedAttemptId, outcome: 'complete' }, origin: 'https://studywithaura.vercel.app' });
    channel.onmessage?.({ data: 'signed-in', origin: 'https://studywithaura.vercel.app' });
    assert.equal(callbackCalls, 0);
    assert.equal(channel.closed, false);

    // Valid completion message stops keepalive/channel immediately (child self-closes) and verifies via get-session.
    const headCountBeforeComplete = ctx.fetchCalls.length;
    channel.onmessage?.({
      data: {
        type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE,
        attemptId: preparedAttemptId,
        outcome: 'complete',
        user: { id: 'spoofed' },
        token: 'spoofed',
      },
      origin: 'https://studywithaura.vercel.app',
    });
    assert.equal(channel.closed, true);
    assert.equal(popup.closeCalls, 0);
    assert.equal(callbackCalls, 1);
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'verifying' });
    assert.ok(capturedCookieHook);
    capturedCookieHook();
    assert.equal(coord.getSnapshot().auth.status, 'session_pending_verification');

    // Duplicate message after teardown is ignored.
    channel.onmessage?.({
      data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: preparedAttemptId, outcome: 'complete' },
      origin: 'https://studywithaura.vercel.app',
    });
    assert.equal(callbackCalls, 1);

    // Verified response closes modal, discards draft safely, and broadcasts signed-in hint.
    authGate.resolve({
      status: 'verified',
      session: { user: { id: 'real-owner', email: 'real@uni.edu' } },
      spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'Algorithms')] }),
      attemptId: 1,
    });
    await new Promise((r) => setTimeout(r, 20));
    const snap = coord.getSnapshot();
    assert.equal(snap.auth.status, 'verified_ready');
    assert.equal(snap.authModalOpen, false);
    assert.deepEqual(snap.googlePopup, { status: 'idle' });
    assert.equal(snap.pendingIntent, null);
    assert.equal(snap.oauthNotice?.kind, 'draft_not_created');
    assert.equal(createCalls, 0);
    assert.deepEqual(ctx.sessionChannels[0]?.posted, ['signed-in']);

    // Keepalive never fires again after completion.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ctx.fetchCalls.length, headCountBeforeComplete);
  } finally {
    coord.dispose();
    ctx.restore();
  }
});

test('popup falls back to full-page redirect for managed mode, mobile, blocked popup, and blocked BroadcastChannel', async () => {
  const cases = [
    { name: 'managed', mode: 'managed' as const, envOpts: {} },
    { name: 'mobile UA', mode: 'self_hosted' as const, envOpts: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' } },
    { name: 'narrow viewport', mode: 'self_hosted' as const, envOpts: { innerWidth: 390 } },
    { name: 'touch-only tablet', mode: 'self_hosted' as const, envOpts: { pointerCoarseOnly: true } },
    { name: 'blocked popup', mode: 'self_hosted' as const, envOpts: { blockPopup: true } },
    { name: 'blocked BroadcastChannel', mode: 'self_hosted' as const, envOpts: { throwBroadcast: true } },
  ];

  for (const tc of cases) {
    const ctx = installPopupBrowserEnv('https://studywithaura.vercel.app/', tc.envOpts);
    let fullPageCalls = 0;
    let popupPrepareCalls = 0;
    const coord = new AuthCoordinator(
      createFakeClient({
        getAuthMode: () => tc.mode,
        isGoogleSignInEnabled: () => true,
        prepareGoogleSignInPopup: async () => {
          popupPrepareCalls += 1;
          return { ok: true, url: 'https://accounts.google.com/' };
        },
        startGoogleSignIn: async () => {
          fullPageCalls += 1;
          return { ok: true };
        },
      }),
    );
    try {
      const res = await coord.startGoogleSignIn();
      assert.deepEqual(res, { ok: true, redirecting: true }, tc.name);
      assert.equal(fullPageCalls, 1, tc.name);
      assert.equal(popupPrepareCalls, 0, tc.name);
      assert.equal(ctx.env.store.has(PENDING_GOOGLE_OAUTH_KEY), true, tc.name);
      for (const ch of ctx.popupChannels) {
        assert.equal(ch.closed, true, `${tc.name} must close BroadcastChannel on fallback`);
      }
    } finally {
      coord.dispose();
      ctx.restore();
    }
  }
});

test('popup cancel, retry (replacePopup), modal dismiss, timeout, provider errors, account_not_linked, and dispose clean up completely', async () => {
  const ctx = installPopupBrowserEnv();
  const attemptIds: string[] = [];
  let prepareGate = deferred<{ ok: true; url: string } | { ok: false; error: { code: string; message: string; retryable: boolean } }>();

  const client = createFakeClient({
    getAuthMode: () => 'self_hosted',
    isGoogleSignInEnabled: () => true,
    prepareGoogleSignInPopup: ({ attemptId }) => {
      attemptIds.push(attemptId);
      return prepareGate.promise;
    },
  });

  const coord = new AuthCoordinator(client, {}, { popupKeepaliveIntervalMs: 25, popupMaxWaitMs: 90, popupClosedPollIntervalMs: 500 });
  try {
    // 1. User cancels while waiting; old popup closes and retry works immediately.
    coord.openAuthModal('signin', 'header');
    const p1 = coord.startGoogleSignIn();
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/1' });
    await p1;
    coord.cancelGooglePopupSignIn();
    assert.equal(ctx.openedPopups[0].closeCalls, 1);
    assert.equal(ctx.popupChannels[0].closed, true);
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'idle' });
    assert.equal(coord.getSnapshot().googlePopupNotice?.kind, 'cancelled');
    assert.match(coord.getSnapshot().googlePopupNotice?.message ?? '', /close it before signing in/i);

    // 2. Try again (replacePopup) synchronously replaces waiting attempt and ignores stale attempt message.
    prepareGate = deferred();
    const p2 = coord.startGoogleSignIn();
    assert.equal(coord.getSnapshot().googlePopupNotice, null);
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/2' });
    await p2;
    prepareGate = deferred();
    const p3 = coord.startGoogleSignIn({ replacePopup: true });
    assert.equal(ctx.openedPopups[1].closeCalls, 1);
    assert.equal(ctx.popupChannels[1].closed, true);
    assert.equal(ctx.openedPopups.length, 3);
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/3' });
    await p3;

    // 3. Cancelled outcome from Google surfaces calm notice.
    ctx.popupChannels[2].onmessage?.({
      data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attemptIds[2], outcome: 'cancelled' },
      origin: 'https://studywithaura.vercel.app',
    });
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'idle' });
    assert.equal(coord.getSnapshot().googlePopupNotice?.kind, 'cancelled');

    // 4. account_not_linked closes modal and shows existing recovery notice.
    prepareGate = deferred();
    const p4 = coord.startGoogleSignIn();
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/4' });
    await p4;
    ctx.popupChannels[3].onmessage?.({
      data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId: attemptIds[3], outcome: 'error', category: 'account_not_linked' },
      origin: 'https://studywithaura.vercel.app',
    });
    assert.equal(coord.getSnapshot().authModalOpen, false);
    assert.equal(coord.getSnapshot().oauthNotice?.kind, 'account_not_linked');

    // 5. Dismiss modal during prepareGoogleSignInPopup cancels and never navigates popup.
    coord.openAuthModal('signin', 'header');
    prepareGate = deferred();
    const p5 = coord.startGoogleSignIn();
    coord.dismissAuthModal();
    assert.equal(ctx.openedPopups[4].closeCalls, 1);
    assert.equal(ctx.popupChannels[4].closed, true);
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/5' });
    assert.deepEqual(await p5, { ok: false });
    assert.deepEqual(ctx.openedPopups[4].replacedUrls, []);

    // 6. Timeout closes popup, stops keepalive, and surfaces safe timeout notice.
    coord.openAuthModal('signin', 'header');
    prepareGate = deferred();
    const p6 = coord.startGoogleSignIn();
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/6' });
    await p6;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ctx.openedPopups[5].closeCalls, 1);
    assert.equal(ctx.popupChannels[5].closed, true);
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'idle' });
    assert.equal(coord.getSnapshot().googlePopupNotice?.kind, 'error');
    assert.match(coord.getSnapshot().googlePopupNotice?.message ?? '', /timed out/i);

    // 7. Provider prepare failure (including retryable timeout) closes popup without auto-replay.
    prepareGate = deferred();
    const p7 = coord.startGoogleSignIn();
    prepareGate.resolve({
      ok: false,
      error: {
        code: 'AUTH_TIMEOUT',
        message: 'Google sign-in timed out. Check your connection and try again.',
        retryable: true,
      },
    });
    const p7Res = await p7;
    assert.equal(p7Res.ok, false);
    assert.equal(p7Res.error?.code, 'AUTH_TIMEOUT');
    assert.equal(p7Res.error?.retryable, true);
    assert.equal(attemptIds.length, 7);
    assert.equal(ctx.openedPopups.length, 7, `expected popup 7, got ${ctx.openedPopups.length}, res=${JSON.stringify(p7Res)}`);
    assert.equal(ctx.openedPopups[6].closeCalls, 1);
    assert.equal(ctx.popupChannels[6].closed, true);
    assert.deepEqual(coord.getSnapshot().googlePopup, { status: 'idle' });

    // 8. dispose() closes any active popup & channel.
    prepareGate = deferred();
    const p8 = coord.startGoogleSignIn();
    prepareGate.resolve({ ok: true, url: 'https://accounts.google.com/8' });
    await p8;
    coord.dispose();
    assert.equal(ctx.openedPopups[7].closeCalls, 1);
    assert.equal(ctx.popupChannels[7].closed, true);
  } finally {
    coord.dispose();
    ctx.restore();
  }
});

test('popup verification failure after onFreshCookieSession resets session_pending_verification cleanly', async () => {
  const ctx = installPopupBrowserEnv();
  let attemptId = '';
  const coord = new AuthCoordinator(createFakeClient({
    getAuthMode: () => 'self_hosted',
    isGoogleSignInEnabled: () => true,
    prepareGoogleSignInPopup: async ({ attemptId: id }) => {
      attemptId = id;
      return { ok: true, url: 'https://accounts.google.com/auth' };
    },
    authenticate: async (_intent, opts) => {
      opts?.onFreshCookieSession?.();
      return {
        status: 'error',
        code: 'AUTH_UNAVAILABLE',
        message: 'The account service is temporarily unavailable. Please try again.',
        retryable: true,
      };
    },
  }));
  try {
    coord.openAuthModal('signin', 'header');
    await coord.startGoogleSignIn();
    ctx.popupChannels[0].onmessage?.({
      data: { type: GOOGLE_OAUTH_POPUP_MESSAGE_TYPE, attemptId, outcome: 'complete' },
      origin: 'https://studywithaura.vercel.app',
    });
    await new Promise((r) => setTimeout(r, 20));
    const snap = coord.getSnapshot();
    assert.equal(snap.auth.status, 'guest');
    assert.deepEqual(snap.googlePopup, { status: 'idle' });
    assert.equal(snap.googlePopupNotice?.kind, 'error');
    assert.equal(snap.authModalOpen, true);
  } finally {
    coord.dispose();
    ctx.restore();
  }
});

test('updateDisplayName updates verified user and guards against stale sessions; handleAccountDeleted clears local state and broadcasts signed-out without signOut POST', async () => {
  const ctx = installPopupBrowserEnv();
  const posted: unknown[] = [];
  const origBC = (globalThis.window as unknown as { BroadcastChannel: unknown }).BroadcastChannel;
  const createdChannels: Array<{
    name: string;
    onmessage: ((event: { data: unknown }) => void) | null;
    postMessage: (data: unknown) => void;
    close: () => void;
  }> = [];

  (globalThis.window as unknown as { BroadcastChannel: unknown }).BroadcastChannel = class {
    name: string;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      createdChannels.push(this);
    }
    postMessage(data: unknown) {
      posted.push({ channel: this.name, data });
    }
    close() {}
  };

  let clearedCount = 0;
  let clearLocalCalls = 0;
  let signOutPostCalls = 0;

  const client = createFakeClient({
    getAuthMode: () => 'self_hosted',
    authenticate: async (intent) => {
      if (intent.kind === 'restore') return { status: 'guest' };
      assert.equal(intent.kind, 'signup');
      assert.equal(intent.name, 'Ananya Sen');
      return {
        status: 'verified',
        session: { user: { id: 'u1', email: 'ananya@uni.edu', name: 'Ananya Sen' } },
        spaces: Promise.resolve<SpacesLoadResult>({ status: 'ok', items: [makeWs('w1', 'CS')] }),
        attemptId: 1,
      };
    },
    updateDisplayName: async (name) => ({ ok: true, message: 'Name updated.', name }),
    clearLocalSession: () => {
      clearLocalCalls += 1;
    },
    signOut: async () => {
      signOutPostCalls += 1;
    },
  });

  const coord = new AuthCoordinator(client, {
    onAccountCleared: () => {
      clearedCount += 1;
    },
  });

  try {
    coord.startInitialLoad();
    await coord.submitCredentials('signup', 'ananya@uni.edu', 'password123', 'Ananya Sen');
    await new Promise((r) => setTimeout(r, 15));

    const updated = await coord.updateDisplayName('Dr. Ananya Sen');
    assert.equal(updated.ok, true);
    const afterUpdate = coord.getSnapshot().auth;
    assert.equal(afterUpdate.status, 'verified_ready');
    if (afterUpdate.status === 'verified_ready') {
      assert.equal(afterUpdate.user.name, 'Dr. Ananya Sen');
    }

    // Account deletion clears local state and broadcasts signed-out with zero /sign-out POST.
    coord.handleAccountDeleted();
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(clearedCount, 1);
    assert.equal(clearLocalCalls, 1);
    assert.equal(signOutPostCalls, 0);
    assert.deepEqual(posted, [
      { channel: 'aura:session', data: 'signed-in' },
      { channel: 'aura:session', data: 'signed-out' },
    ]);

    // Sibling tab receiving signed-out also clears local state to guest with zero /sign-out POST.
    await coord.submitCredentials('signup', 'ananya@uni.edu', 'password123', 'Ananya Sen');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(coord.getSnapshot().auth.status, 'verified_ready');
    const sessionCh = createdChannels.find((c) => c.name === 'aura:session');
    assert.ok(sessionCh);
    sessionCh!.onmessage?.({ data: 'signed-out' });
    assert.equal(coord.getSnapshot().auth.status, 'guest');
    assert.equal(clearedCount, 2);
    assert.equal(clearLocalCalls, 2);
    assert.equal(signOutPostCalls, 0);
  } finally {
    coord.dispose();
    (globalThis.window as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC;
    ctx.restore();
  }
});

for (const ready of [true, false]) {
  test(`desktop Google intent consumes one ${ready ? 'ready' : 'in-flight'} URL only on click`, async () => {
    const ctx = installPopupBrowserEnv();
    Object.assign(ctx.env.fakeWindow, { localStorage: ctx.env.fakeWindow.sessionStorage });
    const gate = deferred<{ ok: true; url: string }>();
    const attempts: string[] = [];
    const coord = new AuthCoordinator(createFakeClient({
      getAuthMode: () => 'self_hosted',
      isGoogleSignInEnabled: () => true,
      prepareGoogleSignInPopup: ({ attemptId, background }) => {
        assert.equal(background, true);
        attempts.push(attemptId);
        return gate.promise;
      },
    }));
    try {
      await coord.restoreSession();
      coord.openAuthModal('signin', 'header');
      assert.equal(attempts.length, 0);
      coord.prepareGoogleOnIntent();
      coord.prepareGoogleOnIntent();
      assert.equal(attempts.length, 1);
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?prompt=select_account';
      if (ready) gate.resolve({ ok: true, url });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(ctx.openedPopups.length, 0);
      for (const value of ctx.env.store.values()) assert.match(value, /^[0-9]+$/);
      const pending = coord.startGoogleSignIn();
      const popup = ctx.openedPopups[0];
      assert.ok(popup.target.endsWith(attempts[0]));
      assert.deepEqual(popup.replacedUrls, ready ? [url] : []);
      if (!ready) gate.resolve({ ok: true, url });
      assert.deepEqual(await pending, { ok: true, popupWaiting: true });
      assert.equal(attempts.length, 1);
      assert.deepEqual(popup.replacedUrls, [url]);
      assert.equal(popup.opener, null);
    } finally {
      coord.dispose();
      ctx.restore();
    }
  });
}

test('Google intent respects other tabs, dismissal, expiry, and mobile fallback', async () => {
  const ctx = installPopupBrowserEnv();
  Object.assign(ctx.env.fakeWindow, { localStorage: ctx.env.fakeWindow.sessionStorage });
  const signals: AbortSignal[] = [];
  const client = createFakeClient({
    getAuthMode: () => 'self_hosted',
    isGoogleSignInEnabled: () => true,
    prepareGoogleSignInPopup: async ({ signal }) => {
      signals.push(signal!);
      return { ok: true, url: 'https://accounts.google.com/' };
    },
  });
  const first = new AuthCoordinator(client);
  const second = new AuthCoordinator(client);
  const now = Date.now;
  try {
    await first.restoreSession();
    await second.restoreSession();
    first.openAuthModal('signin', 'header');
    second.openAuthModal('signin', 'header');
    Object.assign(ctx.env.fakeWindow, { innerWidth: 390 });
    first.prepareGoogleOnIntent();
    assert.equal(signals.length, 0);
    Object.assign(ctx.env.fakeWindow, { innerWidth: 1280 });
    first.prepareGoogleOnIntent();
    second.prepareGoogleOnIntent();
    assert.equal(signals.length, 1);
    first.dismissAuthModal();
    assert.ok(signals[0].aborted);
    Date.now = () => now() + 61_000;
    second.prepareGoogleOnIntent();
    assert.equal(signals.length, 2);
    Date.now = () => now() + 90_000;
    await second.startGoogleSignIn();
    assert.ok(signals[1].aborted);
    assert.equal(signals.length, 3);
  } finally {
    Date.now = now;
    first.dispose();
    second.dispose();
    ctx.restore();
  }
});
