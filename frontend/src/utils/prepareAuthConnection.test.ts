import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS,
  GOOGLE_POPUP_MAX_WAIT_MS,
  prepareAuthConnection,
  startAuthConnectionKeepalive,
} from './prepareAuthConnection';

test('idle auth intent overlaps a single static HEAD with the dialog, without sending credentials to another origin', async (t) => {
  const doc = { visibilityState: 'visible' };
  const origin = 'https://example.test';
  let now = 1_000;
  let entries: Partial<PerformanceEntry>[] = [];
  const calls: [string, RequestInit][] = [];
  const globals = {
    document: doc,
    location: { origin },
    performance: { now: () => now, getEntriesByType: () => entries },
    fetch: async (url: string, init: RequestInit) => {
      calls.push([url, init]);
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
  prepareAuthConnection();
  now = 40_000;
  entries = [{ startTime: 9000, duration: 3000, name: origin + '/api/auth/get-session' }];
  prepareAuthConnection();
  now = 80_000;
  doc.visibilityState = 'hidden';
  prepareAuthConnection();
  assert.equal(calls.length, 0);
  doc.visibilityState = 'visible';
  entries = [{ startTime: 79_000, duration: 150, name: 'https://example.test.other/' }];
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
  await Promise.resolve();
});

test('popup connection keepalive sends bounded non-overlapping static HEAD pings in the navigation pool without auth polling', async (t) => {
  assert.ok(GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS >= 15_000 && GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS <= 20_000);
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
  const stop = startAuthConnectionKeepalive({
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

  // When the chooser hides the parent, the bounded timer must still work.
  doc.visibilityState = 'hidden';
  release.fn?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(calls.length > 1);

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
