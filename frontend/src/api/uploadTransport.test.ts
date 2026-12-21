import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { partConcurrency, partCount, transportBody } from './uploadTransport';

test('wire encoding preserves original bytes and skips high entropy data', async () => {
  const data = Buffer.from('engineering text '.repeat(90000));
  const packed = await transportBody(new File([data], 'notes.pdf'));
  assert.ok(packed.size < data.length / 2);
  assert.deepEqual(gunzipSync(Buffer.from(await packed.arrayBuffer())), data);
  const random = new File([randomBytes(1200000)], 'scan.pdf');
  assert.equal(await transportBody(random), random);
});
test('small retryable parts scale to 40 chunks and bound concurrency on saveData', () => {
  const m = 1024 ** 2;
  assert.deepEqual([1, 4, 12, 39, 60].map(n => partCount(n * m, 2)), [1, 4, 12, 39, 40]);
  assert.equal(partCount(39 * m, 2, true), 39);
  assert.equal(partConcurrency(true), 1);
  assert.equal(partConcurrency(false), 2);
  assert.equal(partCount(20 * m, 0), 1);
});
