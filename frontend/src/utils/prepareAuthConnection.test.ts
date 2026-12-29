import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_CONNECTION_IDLE_MS,
  AUTH_GUEST_WARM_MAX_DURATION_MS,
  AUTH_GUEST_WARM_MAX_PINGS,
  AUTH_INTENT_WARM_INTERVAL_MS,
  AUTH_MODAL_WARM_MAX_DURATION_MS,
  AUTH_MODAL_WARM_MAX_PINGS,
  GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS,
  GOOGLE_POPUP_MAX_WAIT_MS,
  prepareAuthConnection,
  startAuthConnectionKeepalive,
} from './prepareAuthConnection';

test('idle auth intent uses 4s cooldown, prevents overlap, respects saveData, and sends only static credentialed HEAD', async (t) => {
  assert.equal(AUTH_CONNECTION_IDLE_MS, 4_000);
  assert.equal(AUTH_INTENT_WARM_INTERVAL_MS, 4_000);
  assert.ok(AUTH_GUEST_WARM_MAX_PINGS > 0 && AUTH_GUEST_WARM_MAX_PINGS <= 4);
  assert.ok(AUTH_GUEST_WARM_MAX_DURATION_MS <= 20_000);
  assert.ok(AUTH_MODAL_WARM_MAX_PINGS > 0 && AUTH_MODAL_WARM_MAX_PINGS <= 15);
  assert.ok(AUTH_MODAL_WARM_MAX_DURATION_MS <= 90_000);

  const doc = { visibilityState: 'visible' };
  const origin = 'https://example.test';
  let now = 1_000;
  let entries: Partial<PerformanceEntry>[] = [];
  let saveData = false;
  const release: { fn: (() => void) | null } = { fn: null };
  let holdFirst = false;
  const calls: [string, RequestInit][] = [];
  const globals = {
    document: doc,
    location: { origin },
    navigator: { connection: { get saveData() { return saveData; } } },
    performance: { now: () => now, getEntriesByType: () => entries },
    fetch: async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      if (holdFirst) {
        holdFirst = false;
        await new Promise<void>((resolve) => {
          release.fn = resolve;
        });
      }
      throw new Error('offline');
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  // Within initial 4s cooldown: skipped.
  prepareAuthConnection();
  assert.equal(calls.length, 0);

  // Recent same-origin resource within 4s: skipped.
  now = 10_000;
  entries = [{ startTime: 6_500, duration: 200, name: origin + '/api/auth/get-session' }];
  prepareAuthConnection();
  assert.equal(calls.length, 0);

  // Hidden tab: skipped.
  now = 12_000;
  doc.visibilityState = 'hidden';
  prepareAuthConnection();
  assert.equal(calls.length, 0);

  // Save-Data enabled: skipped.
  doc.visibilityState = 'visible';
  saveData = true;
  prepareAuthConnection();
  assert.equal(calls.length, 0);
  saveData = false;

  // Cross-origin activity does not suppress same-origin warm; fires once even if repeated.
  entries = [{ startTime: 11_900, duration: 50, name: 'https://example.test.other/' }];
  holdFirst = true;
  prepareAuthConnection();
  prepareAuthConnection();
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, '/');
  assert.equal(options.method, 'HEAD');
  assert.equal(options.redirect, 'error');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.credentials, 'same-origin');
  assert.ok(options.signal);

  // Even after cooldown expires, a still-in-flight HEAD prevents overlap.
  now = 20_000;
  prepareAuthConnection();
  assert.equal(calls.length, 1);

  const stop = startAuthConnectionKeepalive({ intervalMs: 10, maxDurationMs: 300 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 1, 'opening the dialog must not duplicate a stalled hover probe');
  stop();
  assert.equal(options.signal?.aborted, false, 'the dialog does not own the hover probe');
  release.fn?.();
  await new Promise<void>((resolve) => setImmediate(resolve));

  // After the prior request finishes and cooldown has elapsed, warming works again.
  now = 25_000;
  entries = [{ startTime: 24_900, duration: 1, name: origin + '/cached.js', transferSize: 0 } as Partial<PerformanceResourceTiming>];
  prepareAuthConnection();
  assert.equal(calls.length, 2);
});

test('popup connection keepalive stays well below 9s, non-overlapping, bounded, and active when hidden', async (t) => {
  assert.ok(GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS >= 3_000 && GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS <= 5_000);
  assert.ok(GOOGLE_POPUP_MAX_WAIT_MS >= 5 * 60 * 1000 && GOOGLE_POPUP_MAX_WAIT_MS <= 7 * 60 * 1000);

  const doc = { visibilityState: 'visible' };
  const calls: Array<{ url: string; init: RequestInit; aborted: boolean }> = [];
  const release: { fn: (() => void) | null } = { fn: null };
  let holdFirst = true;

  const globals = {
    document: doc,
    fetch: async (url: string, init: RequestInit) => {
      const record = { url, init, aborted: false };
      calls.push(record);
      init.signal?.addEventListener('abort', () => {
        record.aborted = true;
      });
      if (holdFirst) {
        holdFirst = false;
        await new Promise<void>((resolve) => {
          release.fn = resolve;
        });
      }
      return new Response(null, { status: 200 });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  let maxFired = 0;
  const slowEvents: boolean[] = [];
  const stop = startAuthConnectionKeepalive({
    onConnectionSlow: (value) => slowEvents.push(value),
    intervalMs: 20,
    maxDurationMs: 110,
    onMaxDuration: () => {
      maxFired += 1;
    },
  });

  // First ping fires and stays in flight across the next tick (no overlap).
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/');
  assert.equal(calls[0].init.method, 'HEAD');
  assert.equal(calls[0].init.mode, 'same-origin');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.redirect, 'error');

  assert.deepEqual(slowEvents, [true]);
  // When the chooser hides the parent, the bounded popup timer must still work.
  doc.visibilityState = 'hidden';
  release.fn?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(calls.length > 1);
  assert.deepEqual(slowEvents, [true, false]);

  // Max duration fires once and stops all further pings.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(maxFired, 1);
  const countAtStop = calls.length;
  stop();
  stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, countAtStop);

  // Manual stop aborts an in-flight HEAD immediately.
  holdFirst = true;
  doc.visibilityState = 'visible';
  const stopEarly = startAuthConnectionKeepalive({
    intervalMs: 15,
    maxDurationMs: 500,
    onMaxDuration: () => {
      maxFired += 1;
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  const lastCall = calls[calls.length - 1];
  assert.equal(lastCall.aborted, false);
  stopEarly();
  assert.equal(lastCall.aborted, true);
  release.fn?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(maxFired, 1);
});

test('bounded pre-click warming honors maxPings, requireVisible, saveData, and recent same-origin activity', async (t) => {
  const doc = { visibilityState: 'hidden' };
  const origin = 'https://example.test';
  let saveData = false;
  let now = 50_000;
  let entries: Partial<PerformanceEntry>[] = [];
  let maxFired = 0;
  const calls: Array<{ aborted: boolean }> = [];

  const globals = {
    document: doc,
    location: { origin },
    navigator: { connection: { get saveData() { return saveData; } } },
    performance: { now: () => now, getEntriesByType: () => entries },
    fetch: async (_url: string, init: RequestInit) => {
      const record = { aborted: false };
      calls.push(record);
      init.signal?.addEventListener('abort', () => {
        record.aborted = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      return new Response(null, { status: 200 });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  // skipOnSaveData sends zero pings immediately.
  saveData = true;
  const stopSaveData = startAuthConnectionKeepalive({
    intervalMs: 15,
    maxDurationMs: 100,
    maxPings: 2,
    skipOnSaveData: true,
    onMaxDuration: () => { maxFired += 1; },
  });
  await new Promise((r) => setTimeout(r, 40));
  stopSaveData();
  assert.equal(calls.length, 0);
  saveData = false;

  // requireVisible skips while hidden; recent activity defers without consuming maxPings.
  const stopBounded = startAuthConnectionKeepalive({
    intervalMs: 15,
    maxDurationMs: 400,
    maxPings: 2,
    requireVisible: true,
    respectRecentActivityMs: 100,
    onMaxDuration: () => { maxFired += 1; },
  });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(calls.length, 0);

  doc.visibilityState = 'visible';
  entries = [{ startTime: 49_950, duration: 20, name: `${origin}/api/auth/get-session` }];
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(calls.length, 0);

  // Once activity ages past respectRecentActivityMs, exactly maxPings=2 run and final ping is NOT aborted.
  now = 50_200;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].aborted, false);
  assert.equal(maxFired, 0);
  stopBounded();
});

test('opening the dialog preserves elapsed network idle time across phases', (t) => {
  const origin = 'https://example.test';
  let now = 8_000;
  let calls = 0;
  const globals = {
    location: { origin },
    performance: {
      now: () => now,
      getEntriesByType: () => [
        { name: origin + '/', startTime: 4_940, duration: 60, transferSize: 300, responseStatus: 200 },
        { name: origin + '/', startTime: 7_500, duration: 200, transferSize: 0, responseStatus: 0 },
      ],
    },
    fetch: async () => { calls++; return new Response(null); },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = startAuthConnectionKeepalive({ intervalMs: 4_000, respectRecentActivityMs: 3_500 });
  now += 999;
  t.mock.timers.tick(999);
  assert.equal(calls, 0);
  now++;
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  stop();
});
