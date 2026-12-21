import assert from 'node:assert/strict';
import test from 'node:test';
import { quickAnswer } from './quickAnswer';

test('only returns text from the selected page and rejects an unrelated question', () => {
  const pages = new Map([
    [6, 'The scheduler runs 12 parallel worker threads.'],
    [12, 'References from 2018.'],
  ]);
  const result = quickAnswer(pages, 'How many parallel worker threads does the scheduler use?');
  assert.equal(result?.page, 6);
  assert.equal(result?.quote, pages.get(6));
  assert.equal(quickAnswer(pages, 'Which RAID level does the scheduler use?'), null);
});
test('missing quantities and empty text do not become answers', () => {
  assert.equal(
    quickAnswer(new Map([[1, 'The processor has cores.']]), 'How many cores does the processor have?'),
    null,
  );
  assert.equal(quickAnswer(new Map(), 'Cloud storage?'), null);
});

test('pretraining requires the requested model, operation and token quantity', () => {
  const q = 'How many tokens was Llama 3 pretrained on?';
  const pages = new Map([
    [66, '19 In all the evaluations, we used greedy search for Llama 3 token prediction.'],
    [2, 'We pre-train Llama 2 on 1.8T tokens. Llama 3 was pretrained on 400 GPUs.'],
  ]);
  assert.equal(quickAnswer(pages, q), null);
  pages.set(1, 'We pre-train Llama 3 on a corpus of about 15T multilingual tokens.');
  assert.equal(quickAnswer(pages, q)?.page, 1);
  pages.set(1, 'Llama 3 was pretrained on approximately 15 trillion tokens.');
  assert.equal(quickAnswer(pages, q)?.quote, pages.get(1));
});

test('a table heading or a negated aim is not affirmative evidence of purpose', () => {
  const q = 'What is the purpose of the CaMeL defense?';
  const pages = new Map([
    [40, 'Mean Median Std Defense Tokens CaMeL Input 6 .'],
    [5, 'CaMeL does not aim to defend against unrelated attacks.'],
  ]);
  assert.equal(quickAnswer(pages, q), null);
  pages.set(4, 'The primary goal of CaMeL is to stop prompt injection attacks.');
  assert.equal(quickAnswer(pages, q)?.page, 4);
});

test('model versions, page numbers and unrelated units cannot supply the count', () => {
  const pages = new Map([
    [1, 'Llama 3 pretraining tokens are discussed below.'],
    [2, 'Figure 4. Llama 3 was pretrained with 512 GPUs and tokens from many languages.'],
    [3, 'Llama 30 was pretrained on 25 trillion tokens.'],
  ]);
  assert.equal(quickAnswer(pages, 'How many tokens was Llama 3 pretrained on?'), null);
});

test('definition questions reject bare headings and require explanatory text', () => {
  const q = 'What is Recursive Self Improvement?';
  const pages = new Map([
    [30, 'Recursive self-improvement.'],
    [12, 'Recursive self-improvement in modern AI systems.'],
  ]);
  assert.equal(quickAnswer(pages, q), null);
  pages.set(
    1,
    'Recursive self-improvement is the idea that an AI system can improve its own capabilities iteratively.',
  );
  assert.equal(quickAnswer(pages, q)?.page, 1);
});
