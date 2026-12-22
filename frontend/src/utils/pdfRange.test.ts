import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';
import { extractRange, validRange } from './pdfRange';

test('only whole, inclusive, in-bounds ranges of up to 40 pages are allowed', () => {
  assert.ok(validRange(113, 152, 152));
  for (const [first, last] of [[0, 2], [2, 1], [1, 41], [150, 153], [1.5, 9], [NaN, 2]]) {
    assert.equal(validRange(first, last, 152), false);
  }
});

test('a chapter preserves page order, omits links into unselected pages and leaves the original intact', async () => {
  const doc = await PDFDocument.create();
  const pages = [301, 302, 303, 304].map(width => doc.addPage([width, 450]));
  pages[1].node.set(PDFName.of('Annots'), doc.context.obj([{ Dest: [pages[3].ref] }]));
  const file = new File([new Uint8Array(await doc.save())], 'book.pdf');
  const result = await extractRange(file, 2, 3);
  assert.equal(result.name, 'pp. 2–3 · book.pdf');
  assert.equal((await extractRange(file, 2, 2)).name, 'p. 2 · book.pdf');
  const copy = await PDFDocument.load(await result.arrayBuffer());
  assert.deepEqual(copy.getPages().map(p => p.getWidth()), [302, 303]);
  assert.equal(copy.getPage(0).node.Annots(), undefined);
  assert.equal((await PDFDocument.load(await file.arrayBuffer())).getPageCount(), 4);
  await assert.rejects(extractRange(file, 2, 5), /40 consecutive/);
});
