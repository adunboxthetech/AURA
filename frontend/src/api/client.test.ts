import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiClientError,
  HttpAuraApiClient,
  extractJwtSub,
  isPartUploadCommitted,
  workspaceUsage,
} from './client';
import { OfflineDemoApiClient } from './mockAdapter';
import {
  clearAuthTimingMarks,
  subscribeAuthTiming,
  type AuthTimingMark,
} from '../utils/authTiming';

const API = 'https://api.example.test/api';
const NEON = 'https://auth.example.test/auth';
const OLD_JWT = 'header.old.signature';
const NEW_JWT = 'header.new.signature';
const SESSION = { user: { id: 'owner', email: 'person@example.test' } };

test('restores a cookie session, refreshes an expired JWT, and signs out of Neon', async (t) => {
  let sessions = 0;
  let signedOut = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      assert.equal(options.credentials, 'include');
      sessions += 1;
      return Response.json({}, {
        headers: { 'set-auth-jwt': sessions === 1 ? OLD_JWT : NEW_JWT },
      });
    }
    if (url === `${NEON}/sign-out`) {
      signedOut = true;
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'include');
      return new Response(null, { status: 204 });
    }
    assert.equal(url, `${API}/auth/session`);
    const token = new Headers(options.headers).get('Authorization');
    assert.equal(token, sessions === 1 ? `Bearer ${OLD_JWT}` : `Bearer ${NEW_JWT}`);
    return sessions === 1 ? new Response(null, { status: 401 }) : Response.json(SESSION);
  });
  const client = new HttpAuraApiClient(API, NEON);
  assert.deepEqual(await client.getAuthSession(), SESSION);
  assert.equal(sessions, 2);
  await client.signOut();
  assert.equal(signedOut, true);
});

test('email signup sends the required name and exchanges an opaque token through Neon', async (t) => {
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    paths.push(url);
    if (url.startsWith(NEON)) assert.equal(options.credentials, 'include');
    if (url === `${NEON}/sign-up/email`) {
      assert.deepEqual(JSON.parse(String(options.body)), {
        email: SESSION.user.email, password: 'fixture-password', name: 'person',
      });
      return Response.json({ token: 'opaque-session-token' });
    }
    if (url === `${NEON}/get-session`) return Response.json({});
    if (url === `${NEON}/token`) return Response.json({ token: NEW_JWT });
    assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${NEW_JWT}`);
    return Response.json(SESSION);
  });
  const client = new HttpAuraApiClient(API, NEON);
  assert.deepEqual(await client.signUpWithEmail(SESSION.user.email, 'fixture-password'), SESSION);
  assert.deepEqual(paths, [
    `${NEON}/sign-up/email`, `${NEON}/get-session`, `${NEON}/token`, `${API}/auth/session`,
  ]);
});

test('stream and file requests replay once with a refreshed bearer', async (t) => {
  const apiCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      return Response.json({}, { headers: { 'set-auth-jwt': NEW_JWT } });
    }
    apiCalls.push(url);
    if (new Headers(options.headers).get('Authorization') === `Bearer ${OLD_JWT}`) {
      return new Response(null, { status: 401 });
    }
    assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${NEW_JWT}`);
    if (url.endsWith('/questions')) {
      assert.equal(JSON.parse(String(options.body)).allow_web_search, true);
      return new Response(
        'event: web_citations\ndata: {"request_id":"request","grounding_mode":"web_fallback","items":[]}\n\n',
      );
    }
    return new Response(new Uint8Array([37, 80, 68, 70]));
  });
  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(OLD_JWT);
  const stream: string[] = [];
  await client.streamQuestion(
    'workspace', { question: 'Question?', conversation_id: null, allow_web_search: true },
    (event) => stream.push(event.event),
  );
  assert.deepEqual(stream, ['web_citations']);
  client.setAccessToken(OLD_JWT);
  assert.deepEqual(await client.getSourceFileData('workspace', 'source'), new Uint8Array([37, 80, 68, 70]));
  assert.deepEqual(apiCalls.map((url) => url.split('/').at(-1)), ['questions', 'questions', 'file', 'file']);
});

test('uploadSource builds a fresh FormData on 401 JWT refresh and retry', async (t) => {
  const bodies: FormData[] = [];
  const authHeaders: Array<string | null> = [];
  const expectedDoc = {
    id: 'src-1',
    workspace_id: 'ws-1',
    filename: 'drive.pdf',
    doc_type: 'notes',
    status: 'pending',
    total_pages: null,
    processed_pages: 0,
    size_bytes: 12,
    extraction_summary: {},
    error_code: null,
    error_message: null,
    retryable: false,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  };

  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      return Response.json({}, { headers: { 'set-auth-jwt': NEW_JWT } });
    }
    assert.equal(url, `${API}/workspaces/ws-1/sources`);
    assert.equal(options.method, 'POST');
    assert.ok(options.body instanceof FormData);
    bodies.push(options.body);
    const auth = new Headers(options.headers).get('Authorization');
    authHeaders.push(auth);
    if (auth === `Bearer ${OLD_JWT}`) {
      return new Response(null, { status: 401 });
    }
    return Response.json(expectedDoc, { status: 202 });
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(OLD_JWT);
  const file = new File([new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55])], 'drive.pdf', {
    type: 'application/pdf',
  });

  const result = await client.uploadSource('ws-1', file, 'notes');
  assert.deepEqual(result, expectedDoc);
  assert.deepEqual(authHeaders, [`Bearer ${OLD_JWT}`, `Bearer ${NEW_JWT}`]);
  assert.equal(bodies.length, 2);
  assert.notEqual(bodies[0], bodies[1]);

  const retriedFile = bodies[1].get('file');
  assert.ok(retriedFile instanceof File);
  assert.equal(retriedFile.name, 'drive.pdf');
  assert.equal(bodies[1].get('doc_type'), 'notes');
});

test('an invalid refreshed JWT produces one final 401', async (t) => {
  let requests = 0;
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/get-session`) {
      refreshes += 1;
      return Response.json({}, { headers: { 'set-auth-jwt': NEW_JWT } });
    }
    requests += 1;
    return new Response(null, { status: 401 });
  });
  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(OLD_JWT);
  await assert.rejects(client.listWorkspaces(), (error) => error instanceof ApiClientError && error.status === 401);
  assert.equal(requests, 2);
  assert.equal(refreshes, 1);
});

function makeJwt(sub: string, jti = '1'): string {
  const encode = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub, jti })}.signature`;
}

test('401 on Alice POST /workspaces is not replayed when Neon refresh returns Bob JWT', async (t) => {
  const aliceJwt = makeJwt('user-alice');
  const bobJwt = makeJwt('user-bob');
  assert.equal(extractJwtSub(aliceJwt), 'user-alice');
  assert.equal(extractJwtSub(bobJwt), 'user-bob');
  assert.equal(extractJwtSub('not-a-jwt'), null);

  const workspacePosts: Array<{ url: string; auth: string | null }> = [];
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      refreshes += 1;
      return Response.json({}, { headers: { 'set-auth-jwt': bobJwt } });
    }
    workspacePosts.push({
      url,
      auth: new Headers(options.headers).get('Authorization'),
    });
    return new Response(null, { status: 401 });
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(aliceJwt);

  await assert.rejects(
    client.createWorkspace('Alice Space'),
    (error) =>
      error instanceof ApiClientError &&
      error.status === 401 &&
      error.code === 'ACCOUNT_CHANGED' &&
      error.retryable === false,
  );
  assert.equal(refreshes, 1);
  assert.deepEqual(workspacePosts, [
    { url: `${API}/workspaces`, auth: `Bearer ${aliceJwt}` },
  ]);
});

test('failed Neon sign-out throws ApiClientError SIGNOUT_FAILED without dropping session', async (t) => {
  const aliceJwt = makeJwt('user-alice');
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/sign-out`) {
      return new Response(null, { status: 500 });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(aliceJwt);

  await assert.rejects(
    client.signOut(),
    (error) =>
      error instanceof ApiClientError &&
      error.status === 500 &&
      error.code === 'SIGNOUT_FAILED' &&
      error.retryable === true,
  );

  // Also verify network errors throw SIGNOUT_FAILED
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Network failure');
  });
  await assert.rejects(
    client.signOut(),
    (error) =>
      error instanceof ApiClientError &&
      error.code === 'SIGNOUT_FAILED' &&
      error.retryable === true,
  );
});

test('transient 500 and network failures on /get-session preserve bearer token for retry', async (t) => {
  const aliceJwt = makeJwt('user-alice', 'old');
  const refreshedAliceJwt = makeJwt('user-alice', 'refreshed');
  let sessionAttempt = 0;
  const authHeadersSeen: Array<string | null> = [];

  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      sessionAttempt += 1;
      if (sessionAttempt === 1) {
        return new Response(null, { status: 500 });
      }
      if (sessionAttempt === 2) {
        throw new TypeError('Temporary network drop');
      }
      if (sessionAttempt === 3) {
        return Response.json({}, { headers: { 'set-auth-jwt': refreshedAliceJwt } });
      }
      return new Response(null, { status: 401 });
    }
    const authHeader = new Headers(options.headers).get('Authorization');
    authHeadersSeen.push(authHeader);
    if (authHeader === `Bearer ${refreshedAliceJwt}`) {
      return Response.json({ items: [] });
    }
    return new Response(null, { status: 401 });
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(aliceJwt);

  // 1st attempt: /get-session returns 500 -> reports a temporary failure, but preserves aliceJwt
  await assert.rejects(
    client.listWorkspaces(),
    (error) => error instanceof ApiClientError && error.retryable && error.status >= 500,
  );

  // 2nd attempt: /get-session throws network error -> still sends aliceJwt & preserves it
  await assert.rejects(
    client.listWorkspaces(),
    (error) => error instanceof ApiClientError && error.retryable && error.status >= 500,
  );

  // 3rd attempt: /get-session recovers -> replays with refreshedAliceJwt and succeeds
  const res = await client.listWorkspaces();
  assert.deepEqual(res, { items: [] });
  assert.deepEqual(authHeadersSeen, [
    `Bearer ${aliceJwt}`,
    `Bearer ${aliceJwt}`,
    `Bearer ${aliceJwt}`,
    `Bearer ${refreshedAliceJwt}`,
  ]);

  // 4th attempt: confirmed 401 from /get-session DOES clear the bearer token
  client.setAccessToken(aliceJwt);
  await assert.rejects(
    client.listWorkspaces(),
    (error) => error instanceof ApiClientError && error.status === 401,
  );
  // Next request has no bearer left and does not call /get-session again
  const sessionsBefore = sessionAttempt;
  await assert.rejects(
    client.listWorkspaces(),
    (error) => error instanceof ApiClientError && error.status === 401,
  );
  assert.equal(sessionAttempt, sessionsBefore);
});

test('untrusted domain errors do not blame the password or echo provider details', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'INVALID_ORIGIN', message: 'internal' }, { status: 403 }),
  );
  const client = new HttpAuraApiClient(API, NEON);
  await assert.rejects(client.signInWithEmail(SESSION.user.email, 'fixture-password'), {
    message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
  });
});

test('quota totals use the existing workspace list and exclude the public demo', () => {
  const ws = {
    id: 'a', name: 'Lab', created_at: '', updated_at: '', is_demo: false,
    source_count: 2, storage_used_bytes: 883,
  };
  const items = [ws, { ...ws, id: 'b', source_count: 1 }, { ...ws, id: 'demo', is_demo: true }];
  assert.deepEqual(workspaceUsage(items), { sourceCount: 3, storageBytes: 1766 });
  assert.deepEqual(workspaceUsage(items.slice(1)), { sourceCount: 1, storageBytes: 883 });
  assert.deepEqual(workspaceUsage([]), { sourceCount: 0, storageBytes: 0 });
});

test('upload reports transfer completion before the server accepts or rejects the PDF', async (t) => {
  class UploadRequest {
    upload = { onload: () => {}, onprogress: (_event: Partial<ProgressEvent>) => {} };
    status = 202;
    statusText = '';
    responseText = '{"id":"source-1"}';
    onload = () => {};
    open(method: string, url: string) {
      assert.equal(method, 'POST');
      assert.equal(url, API + '/workspaces/ws-1/sources');
    }
    setRequestHeader(name: string, value: string) {
      assert.equal(name, 'authorization');
      assert.equal(value, 'Bearer ' + OLD_JWT);
    }
    getResponseHeader() { return '15'; }
    send(body: FormData) {
      assert.equal(body.get('doc_type'), 'notes');
      request = this;
    }
  }
  let request!: UploadRequest;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: UploadRequest });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'XMLHttpRequest', original);
    else Reflect.deleteProperty(globalThis, 'XMLHttpRequest');
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(OLD_JWT);
  const phases: string[] = [];
  const progress: number[] = [];
  const upload = () => client.uploadSource('ws-1', new File(['pdf'], 'notes.pdf'), 'notes', {
    onUploadPhase: (phase, percent) => {
      if (percent === undefined) phases.push(phase);
      else progress.push(percent);
    },
  });
  const pending = upload().then((source) => {
    phases.push('accepted');
    return source;
  });
  assert.deepEqual(phases, ['uploading']);
  request.upload.onprogress({ lengthComputable: false, loaded: 0, total: 0 });
  request.upload.onprogress({ lengthComputable: true, loaded: 10, total: 20 });
  request.upload.onprogress({ lengthComputable: true, loaded: 20, total: 20 });
  assert.deepEqual(progress, [50, 99]);
  request.upload.onload();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(phases, ['uploading', 'processing']);
  request.onload();
  assert.equal((await pending).id, 'source-1');

  const rejected = upload();
  request.upload.onload();
  request.status = 429;
  request.responseText = '{"error":{"code":"RATE_LIMITED","message":"Try later"}}';
  request.onload();
  await assert.rejects(rejected, { status: 429, message: 'Try later', retryAfterSeconds: 15 });
});

test('isPartUploadCommitted accepts 412 only on retry or resumed ticket', () => {
  assert.equal(isPartUploadCommitted(200, 0, false), true);
  assert.equal(isPartUploadCommitted(204, 0, true), true);
  assert.equal(isPartUploadCommitted(412, 0, false), false);
  assert.equal(isPartUploadCommitted(412, 1, false), true);
  assert.equal(isPartUploadCommitted(412, 0, true), true);
  assert.equal(isPartUploadCommitted(403, 1, true), false);
  assert.equal(isPartUploadCommitted(500, 2, true), false);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('authenticate dispatches /auth/session and /workspaces in parallel and returns before slow list finishes', async (t) => {
  const jwt = makeJwt('user-alice');
  const marks: AuthTimingMark[] = [];
  const unsubscribe = subscribeAuthTiming((e) => marks.push(e.mark));
  t.after(() => {
    unsubscribe();
    clearAuthTimingMarks();
  });

  const sessionGate = deferred<Response>();
  const listGate = deferred<Response>();
  const seen: string[] = [];

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    seen.push(url);
    if (url === `${NEON}/get-session`) {
      return Response.json({}, { headers: { 'set-auth-jwt': jwt } });
    }
    if (url === `${API}/auth/session`) return sessionGate.promise;
    if (url === `${API}/workspaces`) return listGate.promise;
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, NEON);
  const authPromise = client.authenticate({ kind: 'restore' });

  // Wait a microtask so /get-session resolves and both protected requests start
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(seen.includes(`${API}/auth/session`), 'session read should have started');
  assert.ok(seen.includes(`${API}/workspaces`), 'workspaces read should have started while session is held');
  assert.ok(!seen.includes(`${NEON}/token`), 'header JWT fast path must skip /token');

  // Resolve session while list is still held
  sessionGate.resolve(Response.json(SESSION));
  const result = await authPromise;
  assert.equal(result.status, 'verified');
  assert.deepEqual(result.session, SESSION);

  // List resolves later with owned workspaces
  listGate.resolve(Response.json({ items: [{ id: 'w1', name: 'Course', is_demo: false, source_count: 1, storage_used_bytes: 10, created_at: '', updated_at: '' }] }));
  const spaces = await result.spaces;
  assert.equal(spaces.status, 'ok');
  if (spaces.status === 'ok') {
    assert.equal(spaces.items.length, 1);
  }
  assert.ok(marks.includes('aura:auth:bearer_ready'));
  assert.ok(marks.includes('aura:auth:session_start'));
  assert.ok(marks.includes('aura:auth:workspaces_start'));
  assert.ok(marks.includes('aura:auth:session_end'));
  assert.ok(marks.includes('aura:auth:workspaces_end'));
});

test('authenticate rejects early when /workspaces returns terminal 401 before /auth/session finishes', async (t) => {
  const jwt = makeJwt('user-alice');
  const sessionGate = deferred<Response>();

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/get-session`) {
      return Response.json(null, { status: 200 });
    }
    if (url === `${API}/auth/session`) return sessionGate.promise;
    if (url === `${API}/workspaces`) return new Response(null, { status: 401 });
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(jwt);
  const authPromise = client.authenticate({ kind: 'restore' });

  await new Promise((r) => setTimeout(r, 10));
  sessionGate.resolve(Response.json(SESSION));
  const result = await authPromise;
  assert.equal(result.status, 'guest');
});

test('authenticate discards early /workspaces data if /auth/session fails with 401', async (t) => {
  const jwt = makeJwt('user-alice');
  let listResolved = false;

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/get-session`) {
      return Response.json(null, { status: 200 });
    }
    if (url === `${API}/workspaces`) {
      listResolved = true;
      return Response.json({ items: [{ id: 'secret-ws' }] });
    }
    if (url === `${API}/auth/session`) {
      await new Promise((r) => setTimeout(r, 15));
      return new Response(null, { status: 401 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(jwt);
  const result = await client.authenticate({ kind: 'restore' });
  assert.equal(listResolved, true);
  assert.equal(result.status, 'guest');
});

test('explicit JSON null and { session: null } from /get-session return guest and skip /token', async (t) => {
  for (const payload of ['null', JSON.stringify({ session: null, user: null })]) {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(url);
      return new Response(payload, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const client = new HttpAuraApiClient(API, NEON);
    const result = await client.authenticate({ kind: 'restore' });
    assert.equal(result.status, 'guest');
    assert.deepEqual(calls, [`${NEON}/get-session`]);
  }
});

test('reserved subject __demo__ is rejected without dispatching protected reads', async (t) => {
  const demoJwt = makeJwt('__demo__');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === `${NEON}/get-session`) {
      return Response.json({}, { headers: { 'set-auth-jwt': demoJwt } });
    }
    throw new Error(`Protected read must not run: ${url}`);
  });

  const client = new HttpAuraApiClient(API, NEON);
  const res = await client.authenticate({ kind: 'restore' });
  assert.equal(res.status, 'error');
  if (res.status === 'error') {
    assert.equal(res.code, 'INVALID_AUTH_SUBJECT');
    assert.equal(res.retryable, false);
  }
  assert.deepEqual(calls, [`${NEON}/get-session`]);
});

test('transient 503, 429 Retry-After, malformed JSON and timeout on /get-session return retryable error, never guest', async (t) => {
  const cases: Array<{ name: string; respond: () => Promise<Response> | Response; expectedRetryAfter?: number }> = [
    { name: '503', respond: () => new Response(null, { status: 503 }) },
    {
      name: '429',
      respond: () => new Response(null, { status: 429, headers: { 'Retry-After': '12' } }),
      expectedRetryAfter: 12,
    },
    { name: 'malformed', respond: () => new Response('{not-json', { status: 200 }) },
    { name: 'network', respond: () => Promise.reject(new TypeError('offline')) },
    { name: 'timeout', respond: () => Promise.reject(new DOMException('timed out', 'TimeoutError')) },
  ];

  for (const tc of cases) {
    t.mock.method(globalThis, 'fetch', async () => tc.respond());
    const client = new HttpAuraApiClient(API, NEON);
    const res = await client.authenticate({ kind: 'restore' });
    assert.equal(res.status, 'error', `${tc.name} should return error`);
    if (res.status === 'error') {
      assert.equal(res.retryable, true, `${tc.name} should be retryable`);
      if (tc.expectedRetryAfter !== undefined) {
        assert.equal(res.retryAfterSeconds, tc.expectedRetryAfter);
      }
    }
  }
});

test('staggered and simultaneous 401 refreshes share one /get-session call and replay once each', async (t) => {
  const oldJwt = makeJwt('user-alice', '1');
  const newJwt = makeJwt('user-alice', '2');
  let refreshes = 0;

  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({}, { headers: { 'set-auth-jwt': newJwt } });
    }
    const auth = new Headers(init.headers).get('Authorization');
    if (auth === `Bearer ${oldJwt}`) return new Response(null, { status: 401 });
    assert.equal(auth, `Bearer ${newJwt}`);
    return Response.json({ items: [] });
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(oldJwt);

  // Simultaneous 401s
  const [r1, r2] = await Promise.all([client.listWorkspaces(), client.listWorkspaces()]);
  assert.deepEqual(r1, { items: [] });
  assert.deepEqual(r2, { items: [] });
  assert.equal(refreshes, 1);

  // Staggered 401 arriving after refresh already updated accessToken
  const r3 = await client.listWorkspaces();
  assert.deepEqual(r3, { items: [] });
  assert.equal(refreshes, 1);
});

test('post-POST /get-session failure sets credentialsAccepted and missing cookies do not imply email verification', async (t) => {
  // Sign-in POST succeeds with opaque token, then /get-session returns 503
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/sign-in/email`) return Response.json({ token: 'opaque' });
    if (url === `${NEON}/get-session`) return new Response(null, { status: 503 });
    throw new Error(`Unexpected: ${url}`);
  });
  const client = new HttpAuraApiClient(API, NEON);
  const signinRes = await client.authenticate({ kind: 'signin', email: 'a@b.test', password: 'pw' });
  assert.equal(signinRes.status, 'error');
  if (signinRes.status === 'error') {
    assert.equal(signinRes.retryable, true);
    assert.equal(signinRes.credentialsAccepted, true);
  }

  // Sign-up POST succeeds without usable JWT, then /get-session returns null
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${NEON}/sign-up/email`) return Response.json({ user: { email: 'a@b.test' } });
    if (url === `${NEON}/get-session`) return new Response('null', { status: 200 });
    throw new Error(`Unexpected: ${url}`);
  });
  const signupRes = await client.authenticate({ kind: 'signup', email: 'a@b.test', password: 'password123' });
  assert.equal(signupRes.status, 'error');
  assert.equal(signupRes.code, 'SESSION_UNAVAILABLE');

  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'EMAIL_NOT_VERIFIED' }, { status: 403 }));
  const unverified = await client.authenticate({ kind: 'signin', email: 'a@b.test', password: 'password123' });
  assert.equal(unverified.status, 'verification_required');

  // Invalid credentials returns generic copy without disclosing account existence
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'User not found' }, { status: 401 }));
  const denied = await client.authenticate({ kind: 'signin', email: 'a@b.test', password: 'wrong' });
  assert.equal(denied.status, 'error');
  if (denied.status === 'error') {
    assert.equal(denied.code, 'INVALID_CREDENTIALS');
    assert.equal(denied.message, 'Check your email and password, or create an account if you’re new.');
  }
});

test('public bodyless GETs omit Authorization and Content-Type headers even when signed in', async (t) => {
  const captured: Array<{ url: string; auth: string | null; contentType: string | null }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    captured.push({ url, auth: h.get('Authorization'), contentType: h.get('Content-Type') });
    if (url === `${API}/demo/session`) {
      return Response.json({ demo: true, workspace: { id: 'demo', name: 'Demo' }, read_only: true, persistent_chat: false });
    }
    return Response.json({ id: 'demo', name: 'Demo', is_demo: true, source_count: 0, storage_used_bytes: 0, created_at: '', updated_at: '' });
  });

  const client = new HttpAuraApiClient(API, NEON);
  client.setAccessToken(makeJwt('user-alice'));
  await client.getDemoSession();
  await client.getWorkspace('demo');

  assert.equal(captured.length, 2);
  for (const req of captured) {
    assert.equal(req.auth, null);
    assert.equal(req.contentType, null);
  }
});

test('a signed-in browser can use the whole demo during an auth-key outage', async (t) => {
  const demoId = '93bc0f19-b473-4c39-95d3-4340edc0cd18';
  const root = `${API}/workspaces/${demoId}`;
  const jwt = makeJwt('owner');
  const protectedCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === `${NEON}/get-session`) {
      return Response.json({}, { headers: { 'set-auth-jwt': jwt } });
    }
    if (new Headers(init.headers).has('Authorization')) {
      protectedCalls.push(url);
      return Response.json({ error: { code: 'AUTH_JWKS_UNAVAILABLE', retryable: true } }, { status: 503 });
    }
    switch (url) {
      case `${API}/demo/session`:
        return Response.json({ demo: true, read_only: true, persistent_chat: false, workspace: { id: demoId, name: 'Demo' } });
      case root: return Response.json({ id: demoId, is_demo: true });
      case `${root}/sources`:
      case `${root}/sources?wait=true`: return Response.json({ items: [{ id: 'notes' }] });
      case `${root}/sources/notes`: return Response.json({ id: 'notes' });
      case `${root}/sources/notes/file`: return new Response('%PDF');
      case `${root}/curriculum-audits`: return Response.json({ items: [{ id: 'audit' }] });
      case `${root}/curriculum-audit/audit`: return Response.json({ status: 'ready' });
      case `${root}/questions`:
        assert.equal(init.method, 'POST');
        assert.equal(JSON.parse(String(init.body)).conversation_id, null);
        return new Response('event: token\ndata: {"request_id":"request","text":"Answer"}\n\n');
      default: throw new Error(`Unexpected request: ${url}`);
    }
  });
  const client = new HttpAuraApiClient(API, NEON);
  const { workspace } = await client.getDemoSession();
  const result = await client.authenticate({ kind: 'restore' });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'AUTH_JWKS_UNAVAILABLE');
  const { id } = await client.getWorkspace(workspace.id);
  const [source] = (await client.listSources(id)).items;
  assert.equal((await client.listSources(id, true)).items[0].id, source.id);
  assert.equal((await client.getSource(id, source.id)).id, 'notes');
  assert.equal(new TextDecoder().decode(await client.getSourceFileData(id, source.id)), '%PDF');
  const [audit] = (await client.listCurriculumAudits(id)).items;
  assert.equal((await client.getCurriculumAudit(id, audit.id)).status, 'ready');
  const events: string[] = [];
  await client.streamQuestion(id, { question: 'What is this?', conversation_id: null }, event => events.push(event.event));
  assert.deepEqual(events, ['token']);
  assert.deepEqual(protectedCalls, [`${API}/auth/session`, `${API}/workspaces`]);
});

test('demo access skips refresh on 401 without changing private requests or protected operations', async (t) => {
  const jwt = makeJwt('owner');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === `${API}/demo/session`) {
      return Response.json({ demo: true, read_only: true, persistent_chat: false, workspace: { id: 'demo', name: 'Demo' } });
    }
    calls.push(url);
    if (url === `${API}/workspaces/demo/sources`) {
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return new Response(null, { status: 401 });
    }
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${jwt}`);
    return Response.json({ items: [] });
  });
  const client = new HttpAuraApiClient(API, NEON);
  await client.getDemoSession();
  client.setAccessToken(jwt);
  await assert.rejects(client.listSources('demo'), { status: 401 });
  assert.deepEqual(calls, [`${API}/workspaces/demo/sources`]);
  await client.getWorkspace('private');
  await client.listSources('demo-private');
  await client.getSource('private', 'notes');
  await client.getSourceFileData('private', 'notes');
  await client.listCurriculumAudits('private');
  await client.getCurriculumAudit('private', 'audit');
  await client.streamQuestion('private', { question: 'Question?', conversation_id: null }, () => {});
  await client.listConversations('demo');
  await client.deleteSource('demo', 'notes');
  await client.createCurriculumAudit('demo', { syllabus_source_id: 'syllabus', comparison_source_ids: ['notes'] });
});

test('OfflineDemoApiClient.authenticate works with zero external fetch calls', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Offline mode must not call fetch');
  });
  const offline = new OfflineDemoApiClient();
  const guest = await offline.authenticate({ kind: 'restore' });
  assert.equal(guest.status, 'guest');

  const signedUp = await offline.authenticate({
    kind: 'signup',
    email: 'student@example.test',
    password: 'demo-password',
  });
  assert.equal(signedUp.status, 'verified');
  if (signedUp.status === 'verified') {
    const spaces = await signedUp.spaces;
    assert.equal(spaces.status, 'ok');
  }
});

test('a protected session timeout or malformed JSON shape cannot publish account data', async t => {
  const client = new HttpAuraApiClient(API, NEON, {authTimeoutMs: 25});
  client.setAccessToken(makeJwt('owner'));
  let stall = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspaces')) return Response.json({ items: [] });
    if (!stall) return Response.json({});
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  });
  const malformed = await client.authenticate({kind: 'restore'});
  assert.equal(malformed.status, 'error');
  assert.equal(malformed.code, 'MALFORMED_RESPONSE');
  stall = true;
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => clearTimeout(keepAlive));
  const timeout = await client.authenticate({kind: 'restore'});
  assert.equal(timeout.status, 'error');
  assert.equal(timeout.code, 'AUTH_TIMEOUT');
});
