import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheBitmap, nearbyPages } from './pdfRenderBudget';

test('speculative renders stay adjacent and stop when zoomed', () => {
  assert.deepEqual(nearbyPages(75, 152, 1, true), [76]);
  assert.deepEqual(nearbyPages(152, 152, 1, true), [151]);
  assert.deepEqual(nearbyPages(75, 152, 1, false), [76, 74]);
  assert.deepEqual(nearbyPages(1, 1, 1, false), []);
  assert.deepEqual(nearbyPages(5, 152, 2, false), []);
});

test('mobile bitmap cache evicts oldest, accounts for replacement and skips oversized entries', () => {
  const cache = new Map();
  const page = { canvas: { width: 2048, height: 2048 } };
  for (const id of ['a', 'b', 'a', 'c']) cacheBitmap(cache, id, page, true);
  assert.deepEqual([...cache.keys()], ['a', 'c']);
  cacheBitmap(cache, 'd', { canvas: { width: 4096, height: 4096 } }, true);
  assert.deepEqual([...cache.keys()], ['a', 'c']);
});

test('compact budget still evicts desktop cache entries when rejecting an oversized bitmap', () => {
  const cache = new Map();
  const page = { canvas: { width: 2048, height: 2048 } }; // 4 Mi pixels each
  for (const id of ['p1', 'p2', 'p3', 'p4']) cacheBitmap(cache, id, page, false); // 16 Mi pixels
  assert.deepEqual([...cache.keys()], ['p1', 'p2', 'p3', 'p4']);
  const oversized = { canvas: { width: 4096, height: 4096 } }; // 16 Mi pixels > 8 Mi compact cap
  cacheBitmap(cache, 'zoomed', oversized, true);
  assert.deepEqual([...cache.keys()], ['p3', 'p4']);
  assert.equal(oversized.canvas.width, 4096);
  assert.equal(oversized.canvas.height, 4096);
});
