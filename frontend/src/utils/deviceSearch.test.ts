import test from 'node:test';
import assert from 'node:assert/strict';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { DeviceSearch, PageIndex } from './deviceSearch';

test('exact phrases outrank repeated single words, including wrapped text and ligatures', () => {
  const idx = new PageIndex();
  idx.add(9, 'Attention attention attention parallel');
  idx.add(5, 'Efﬁcient PARALLEL atten-\ntion with 32,768 pairs');
  assert.equal(idx.find('efficient parallel attention')[0].page, 5);
  assert.equal(idx.find('32768')[0].page, 5);
  assert.deepEqual(idx.find('RAID'), []);
  assert.deepEqual(idx.find('???'), []);
  assert.equal(idx.add(5, 'duplicate'), false);
  assert.equal(idx.add(1, 'x'.repeat(200001)), false);
});

function mockDoc(numPages: number) {
  return { numPages, async getPage(n: number) {
    if (n === 2) throw Error('bad page');
    return { async getTextContent() {
      return {
        items:
          n === 1
            ? []
            : [
                {
                  str: `Operating systems lecture note page ${n} covers scheduling and virtual memory.`,
                  hasEOL: true,
                },
              ],
      };
    } };
  } } as unknown as PDFDocumentProxy;
}

test('missing text and broken pages are excluded without shifting page numbers', async () => {
  const search = new DeviceSearch();
  await search.run(mockDoc(5));
  assert.deepEqual(search.snapshot(), { processed: 5, indexed: 3, scanned: 2, done: true });
  assert.equal(search.index.find('5')[0].page, 5);
});

test('watermark-only pages are classified as scanned instead of searchable', async () => {
  const doc = {
    numPages: 3,
    async getPage(n: number) {
      return {
        async getTextContent() {
          return {
            items: [
              {
                str:
                  n === 2
                    ? 'Gradient descent minimizes a differentiable objective function by stepping opposite to the gradient.'
                    : `Scanned with CamScanner · Page ${n}`,
              },
            ],
          };
        },
      };
    },
  } as unknown as PDFDocumentProxy;
  const search = new DeviceSearch();
  await search.run(doc);
  assert.deepEqual(search.snapshot(), { processed: 3, indexed: 1, scanned: 2, done: true });
  assert.equal(search.index.find('gradient')[0].page, 2);
});

test('cache disposal prevents late work and publication', async () => {
  const search = new DeviceSearch();
  let changes = 0;
  search.subscribe(() => { changes++; });
  const running = search.run(mockDoc(50));
  search.stop();
  await running;
  assert.equal(changes, 0);
  assert.deepEqual(search.index.find('page'), []);
});

test('a stalled page ends local waiting and late text cannot change the result', async () => {
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const doc = { numPages: 1, async getPage() {
    return { async getTextContent() {
      await stalled;
      return { items: [{ str: 'stale result with enough characters to be treated as substantive page text' }] };
    } };
  } } as unknown as PDFDocumentProxy;
  const search = new DeviceSearch(5);
  await search.run(doc);
  assert.deepEqual(search.snapshot(), { processed: 0, indexed: 0, scanned: 0, done: true });
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(search.index.find('stale'), []);
});
