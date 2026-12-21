import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { partCount, transportBody } from './uploadTransport';

test('wire encoding preserves original bytes and skips high entropy data', async () => {
  const data = Buffer.from('engineering text '.repeat(90000));
  const packed = await transportBody(new File([data], 'notes.pdf'));
  assert.ok(packed.size < data.length / 2);
  assert.deepEqual(gunzipSync(Buffer.from(await packed.arrayBuffer())), data);
  const random = new File([randomBytes(1200000)], 'scan.pdf');
  assert.equal(await transportBody(random), random);
});
test('bounded parallelism respects the data saver and opt-out', () => {
  const m = 1024 ** 2;
  assert.deepEqual([1, 4, 12, 40].map(n => partCount(n*m, 4)), [1, 2, 4, 4]);
  assert.equal(partCount(20*m, 4, true), 1);
  assert.equal(partCount(20*m, 0), 1);
});
