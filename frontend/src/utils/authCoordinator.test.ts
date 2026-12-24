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
  PENDING_GOOGLE_OAUTH_KEY,
  PENDING_GOOGLE_OAUTH_TTL_MS,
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
