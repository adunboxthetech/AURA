import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingLoads } from './pendingLoads';

test('server acceptance during file read shares one load and publishes under the new ID', async () => {
  const loads = new PendingLoads<string>();
  const local = loads.run('space::local', async (key, signal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    return key();
  });
  await Promise.resolve();
  assert.ok(loads.move('space::local', 'space::accepted'));
  loads.delete('space::local');
  assert.equal(
    loads.run('space::accepted', async () => 'duplicate'),
    local,
  );
  assert.equal(await local, 'space::accepted');
  assert.equal(loads.has('space::accepted'), false);
});

test('logout cancels adopted work without removing a replacement', async () => {
  const loads = new PendingLoads<string>();
  const first = loads.run('local', async (_, signal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    return 'old';
  });
  await Promise.resolve();
  loads.move('local', 'accepted');
  loads.clear();
  const next = loads.run('accepted', async () => 'new');
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(await next, 'new');
});
