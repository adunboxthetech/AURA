import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildThinkingQueue,
  getThinkingPhraseAt,
  THINKING_ROTATION_MS,
} from './thinkingStatus';
import type { SubjectDomain } from './subjectArtwork';

const ALL_DOMAINS: SubjectDomain[] = [
  'computer_science',
  'mathematics',
  'physics_astronomy',
  'biology_medicine',
  'history_humanities',
  'general_atelier',
];

test('rotation cadence is snappier than long agentic tools (<= 1500ms)', () => {
  assert.ok(THINKING_ROTATION_MS >= 900 && THINKING_ROTATION_MS <= 1500);
});

test('every subject domain produces a rich, unique thinking queue', () => {
  for (const domain of ALL_DOMAINS) {
    const queue = buildThinkingQueue(domain, 42);
    assert.ok(queue.length >= 16, `expected >= 16 phrases for ${domain}`);
    assert.equal(new Set(queue).size, queue.length, `duplicate found for ${domain}`);
  }
});

test('computer_science queue includes OS/CS academic quips early', () => {
  const queue = buildThinkingQueue('computer_science', 101);
  const hasCsPhrase = queue.some(
    (line) =>
      line.includes('Belady') ||
      line.includes('TLB') ||
      line.includes('deadlock') ||
      line.includes('recursion'),
  );
  assert.equal(hasCsPhrase, true);
  // Subject phrase must appear within the first 3 beats
  const firstThree = queue.slice(0, 3).join(' ');
  assert.ok(
    /Belady|deadlock|TLB|Paging|recursion|asymptotic/i.test(firstThree),
    `expected CS phrase in first 3 items, got: ${firstThree}`,
  );
});

test('getThinkingPhraseAt wraps cleanly without consecutive repeats', () => {
  const queue = buildThinkingQueue('mathematics', 7);
  for (let step = 0; step < queue.length * 2; step++) {
    const current = getThinkingPhraseAt(queue, step);
    const next = getThinkingPhraseAt(queue, step + 1);
    assert.notEqual(current, next);
  }
  assert.equal(
    getThinkingPhraseAt([], 0),
    'Synthesizing source-grounded response…',
  );
});
