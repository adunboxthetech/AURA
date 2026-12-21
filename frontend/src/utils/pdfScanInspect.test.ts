import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateUploadSeconds,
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

test('upload telemetry formats bytes, speed, ETA, part progress, and retries', () => {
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
  assert.match(label, /32 KB\/s/);
  assert.match(label, /part 5\/39/);
  assert.match(label, /retrying/);

  assert.ok((estimateUploadSeconds(10 * 1024 * 1024, 2) ?? 0) > 100);
  assert.equal(estimateUploadSeconds(10 * 1024 * 1024, 0), null);
});

test('isSourceSearchable allows partially indexed processing sources only', () => {
  assert.equal(isSourceSearchable({ status: 'ready', extraction_summary: {} }), true);
  assert.equal(isSourceSearchable({ status: 'parsing', extraction_summary: { indexed_pages: 0 } }), false);
  assert.equal(isSourceSearchable({ status: 'parsing', extraction_summary: { indexed_pages: 3 } }), true);
  assert.equal(isSourceSearchable({ status: 'indexing', extraction_summary: { indexed_pages: 12 } }), true);
  assert.equal(isSourceSearchable({ status: 'failed', extraction_summary: { indexed_pages: 3 } }), false);
});
