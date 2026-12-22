import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inspectPdfScanEstimate,
  formatEta,
  formatSpeed,
  formatUploadProgressLabel,
  isSubstantivePageText,
} from './pdfScanInspect';
import { isSourceSearchable } from './validation';

test('substantive page check ignores short watermarks and headers', () => {
  assert.equal(isSubstantivePageText('Page 1 · CamScanner'), false);
  assert.equal(isSubstantivePageText('   \n\t 12   '), false);
  assert.equal(
    isSubstantivePageText('Gradient descent minimizes differentiable loss functions across mini-batches.'),
    true,
  );
});

test('upload labels keep measured ETA and retries without part or bandwidth noise', () => {
  assert.equal(formatSpeed(25 * 1024), '25 KB/s');
  assert.equal(formatSpeed(2.5 * 1024 * 1024), '2.5 MB/s');
  assert.equal(formatEta(42), '~42s left');
  assert.equal(formatEta(125), '~2m left');
  assert.equal(formatEta(155), '~2m 35s left');

  const label = formatUploadProgressLabel(12, {
    bytesUploaded: 4 * 1024 * 1024,
    totalBytes: 38 * 1024 * 1024,
    bytesPerSec: 32 * 1024,
    etaSeconds: 1080,
    part: 5,
    totalParts: 39,
    retrying: true,
  });
  assert.match(label, /Uploading 12%/);
  assert.doesNotMatch(label, /KB\/s/);
  assert.doesNotMatch(label, /part/);
  assert.match(label, /retrying/);
});

test('isSourceSearchable allows partially indexed processing sources only', () => {
  assert.equal(isSourceSearchable({ status: 'ready', extraction_summary: {} }), true);
  assert.equal(isSourceSearchable({ status: 'parsing', extraction_summary: { indexed_pages: 0 } }), false);
  assert.equal(isSourceSearchable({ status: 'parsing', extraction_summary: { indexed_pages: 3 } }), true);
  assert.equal(isSourceSearchable({ status: 'indexing', extraction_summary: { indexed_pages: 12 } }), true);
  assert.equal(isSourceSearchable({ status: 'failed', extraction_summary: { indexed_pages: 3 } }), false);
});

function documentWithPages(total: number, text: (n: number) => string, y = 400) {
  return {
    numPages: total,
    async getPage(n: number) {
      return { view: [0, 0, 600, 800], async getTextContent() {
        return { items: [{ str: text(n), transform: [1, 0, 0, 1, 30, y], height: 10 }] };
      } };
    },
  } as unknown as import('pdfjs-dist').PDFDocumentProxy;
}

test('long URL watermarks and margin-only text do not make 152 scans searchable', async () => {
  const link = 'https://www.example.com/in/long-profile-watermark-123456789';
  const heading = 'A very long running header across the top of every textbook page';
  for (const doc of [documentWithPages(152, () => link), documentWithPages(152, () => heading, 770)]) {
    const scan = await inspectPdfScanEstimate(doc);
    assert.equal(scan.exceedsOcrLimit, true);
    assert.ok(scan.scannedSampled > 40);
    assert.ok(scan.sampledPages < 152);
  }
});

test('a sample projection cannot reject a mixed PDF at the exact OCR limit', async () => {
  const text = 'Embedded text describing the support vector machine training process in detail.';
  const scan = await inspectPdfScanEstimate(documentWithPages(152, n => n <= 40 ? '' : text));
  assert.equal(scan.exceedsOcrLimit, false);
  assert.equal(scan.scannedSampled, 40);
  assert.equal((await inspectPdfScanEstimate(documentWithPages(152, () => text))).sampledPages, 12);
});

test('a sparse cover does not delay a digital paper for a full text pass', async () => {
  const doc = documentWithPages(152, n => n === 1 ? '' : 'A complete page of searchable engineering concepts and examples.');
  const scan = await inspectPdfScanEstimate(doc);
  assert.equal(scan.sampledPages, 12);
  assert.equal(scan.exceedsOcrLimit, false);
});

test('failed PDF.js reads can be retried and reopening a long PDF reuses its successful inspection', async () => {
  const doc = documentWithPages(152, n => n % 6 === 1 ? '' : 'This is a sufficiently detailed paragraph of searchable material.');
  const original = doc.getPage.bind(doc);
  let calls = 0;
  doc.getPage = async n => {
    if (++calls === 1) throw new Error('interrupted');
    return original(n);
  };
  await assert.rejects(inspectPdfScanEstimate(doc), /interrupted/);
  const result = await inspectPdfScanEstimate(doc);
  assert.equal(result.sampledPages, 152);
  const before = calls;
  assert.deepEqual(await inspectPdfScanEstimate(doc), result);
  assert.equal(calls, before);
  await assert.rejects(inspectPdfScanEstimate(doc, AbortSignal.abort()), { name: 'AbortError' });
});
