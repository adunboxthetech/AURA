import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { SourceDocument } from '../types/contracts';
import { startSourcePolling } from './sourcePolling';

const state = (status: SourceDocument['status']) => ({ status } as SourceDocument);
function setup(t: TestContext, read: () => Promise<SourceDocument[]>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  const results: boolean[] = [];
  const budget = { current: 0 };
  const start = () => startSourcePolling({
    read, offline: false, visibility, budget,
    retryAfter: e => (e as { seconds?: number }).seconds,
    publish: (_, done) => results.push(done),
  });
  const stop = start();
  t.after(stop);
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  }
  return { tick, stop, results, visibility, start };
}

test('one loop follows mixed jobs and stops immediately on terminal results', async t => {
  const queue = [
    [state('ready'), state('parsing')], [state('indexing')], [state('deleting')],
    [state('ready'), state('failed')],
  ];
  const { tick, results } = setup(t, async () => queue.shift()!);
  for (const ms of [90, 180, 450, 1200]) {
    const count = results.length;
    await tick(ms - 1);
    assert.equal(results.length, count);
    await tick(1);
    assert.equal(results.length, count + 1);
  }
  await tick(60000);
  assert.deepEqual(results, [false, false, false, true]);
});

test('a stale response cannot publish after navigation or overlap another poll', async t => {
  let calls = 0;
  let resolve!: (value: SourceDocument[]) => void;
  const pending = new Promise<SourceDocument[]>(done => { resolve = done; });
  const { tick, results, stop } = setup(t, () => { calls++; return pending; });
  await tick(350);
  await tick(60000);
  assert.equal(calls, 1);
  stop();
  resolve([state('ready')]);
  await tick(60000);
  assert.deepEqual(results, []);
});

test('hidden tabs pause and resume immediately without ignoring Retry-After', async t => {
  let calls = 0;
  const { tick, stop, start, visibility, results } = setup(t, async () => {
    if (++calls === 1) throw { seconds: 12 };
    return [];
  });
  visibility.hidden = true;
  visibility.dispatchEvent(new Event('visibilitychange'));
  await tick(10000);
  assert.equal(calls, 0);
  visibility.hidden = false;
  visibility.dispatchEvent(new Event('visibilitychange'));
  await tick(0);
  assert.equal(calls, 1);
  stop();
  const cancel = start();
  await tick(11999);
  assert.equal(calls, 1);
  await tick(1);
  assert.deepEqual(results, [true]);
  cancel();
});

test('long-running jobs back off to one check every six seconds', async t => {
  const { tick, results } = setup(t, async () => [state('parsing')]);
  for (const ms of [90, 180, 450, 1200, 3000, 6000, 6000]) await tick(ms);
  assert.equal(results.length, 7);
  await tick(5999);
  assert.equal(results.length, 7);
});
