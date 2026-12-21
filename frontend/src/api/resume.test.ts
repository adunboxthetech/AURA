import assert from 'node:assert/strict';
import test from 'node:test';
import { reusable, type Job, type Plan } from './resume';

test('resume requires matching digest, wire length, ticket path, expiry and TLS host', () => {
  const plan: Plan = { ticket: 'example-ticket', url: 'https://storage.example/incoming/example-ticket/0' };
  const job = { stage: { plan, digest: 'a', size: 42, saved: [0], until: Date.now()+60000 } } as Job;
  const read = () => reusable(job, 'a', 42, 'storage.example');
  assert.equal(read(), plan);
  assert.equal(reusable(job, 'b', 42, 'storage.example'), undefined);
  assert.equal(reusable(job, 'a', 41, 'storage.example'), undefined);
  for (const url of ['invalid', 'https://storage.example/not-example-ticket', 'https://storage.example.attacker/example-ticket','http://storage.example/example-ticket','https://storage.example/other']) {
    plan.url = url;
    assert.equal(read(), undefined);
  }
  plan.url = 'https://storage.example/example-ticket';
  job.stage!.until = Date.now()-100;
  assert.equal(read(), undefined);

  job.stage!.until = Date.now() + 60000;
  plan.url = null;
  plan.urls = Array.from({ length: 40 }, (_, i) => `https://storage.example/incoming/example-ticket/${i}`);
  assert.equal(read(), plan);
  plan.urls.push('https://storage.example/incoming/example-ticket/40');
  assert.equal(read(), undefined);
});
