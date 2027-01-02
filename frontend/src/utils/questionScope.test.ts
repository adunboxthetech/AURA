import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpAuraApiClient } from '../api/client';
import { DEMO_SUGGESTED_QUESTIONS } from '../api/mockAdapter';
import { questionBody } from './questionScope';

test('guest starter uses the public mixed stream and keeps the selected source scope', async t => {
  const question = DEMO_SUGGESTED_QUESTIONS[0].label;
  assert.equal(question, "Compare page replacement policies & explain Belady's Anomaly");
  const body = questionBody(question, 'auto', ['notes'], true, 'other-chat', 'groq');
  assert.ok(body);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).has('Authorization'), false);
    if (url.endsWith('/demo/session')) return Response.json({ workspace: { id: 'guest' } });
    assert.equal(url, 'https://example.test/api/workspaces/guest/questions');
    assert.deepEqual(JSON.parse(String(init.body)), {
      question, conversation_id: null, search_mode: 'auto', selected_source_ids: ['notes'],
    });
    return new Response([
      'event: token\ndata: {"text":"FIFO [1,"}',
      'event: token\ndata: {"text":" 2]."}',
      'event: citations\ndata: {"items":[{"citation_index":2,"page_start":2}]}',
      'event: web_citations\ndata: {"grounding_mode":"mixed","items":[{"citation_index":1,"url":"https://example.edu/os"}]}',
      'event: done\ndata: {"grounding_mode":"mixed","abstained":false}',
    ].join('\n\n') + '\n\n');
  });
  const client = new HttpAuraApiClient('https://example.test/api', '');
  await client.getDemoSession();
  const stream: string[] = [];
  await client.streamQuestion('guest', body, evt => {
    stream.push(evt.event);
    if (evt.event === 'citations') assert.equal(evt.data.items[0].page_start, 2);
    if (evt.event === 'web_citations') assert.equal(evt.data.items[0].citation_index, 1);
    if (evt.event === 'done') assert.equal(evt.data.grounding_mode, 'mixed');
  });
  assert.deepEqual(stream, ['token', 'token', 'citations', 'web_citations', 'done']);
});

test('source filters never widen an explicit empty selection to all workspace PDFs', () => {
  const owned = { question: 'Q', conversation_id: 'chat', preferred_provider: 'default' };
  assert.deepEqual(questionBody('Q', 'local', ['a'], false, 'chat', 'default'),
    { ...owned, search_mode: 'local', selected_source_ids: ['a'] });
  assert.equal(questionBody('Q', 'local', [], false, 'chat', 'default'), null);
  assert.deepEqual(questionBody('Q', 'auto', [], false, 'chat', 'default'),
    { ...owned, search_mode: 'web' });
  assert.deepEqual(questionBody('Q', 'web', ['a'], false, 'chat', 'default'),
    { ...owned, search_mode: 'web' });
  assert.deepEqual(questionBody('Q', 'auto', null, false, 'chat', 'default'),
    { ...owned, search_mode: 'auto' });
});
