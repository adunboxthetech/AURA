import assert from 'node:assert/strict';
import test from 'node:test';
import { quickAnswer } from './quickAnswer';

test('only returns text from the selected page and rejects an unrelated question', () => {
  const pages = new Map([[6, 'The scheduler runs 12 parallel worker threads.'], [12, 'References from 2018.']]);
  const result = quickAnswer(pages,'How many parallel worker threads does the scheduler use?');
  assert.equal(result?.page, 6);
  assert.equal(result?.quote, pages.get(6));
  assert.equal(quickAnswer(pages, 'Which RAID level does the scheduler use?'), null);
});
test('missing quantities and empty text do not become answers', () => {
  assert.equal(quickAnswer(new Map([[1,'The processor has cores.']]), 'How many cores does the processor have?'), null);
  assert.equal(quickAnswer(new Map(), 'Cloud storage?'), null);
});
