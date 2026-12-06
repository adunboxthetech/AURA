import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
  UPLOAD_LIMITS,
  chunkStreamTokens,
  computeIngestionPercent,
  findMatchingTextSpanIndices,
  parseSseBuffer,
  resolveSelectedReadySources,
  validatePdfUpload,
} from './validation';
import { detectSubjectDomain } from './subjectDomain';
import type { SourceDocument } from '../types/contracts';

test('validatePdfUpload accepts valid PDF within all limits and quotas', () => {
  const err = validatePdfUpload({
    filename: 'CS701_Notes.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2 * 1024 * 1024,
    pageCount: 24,
    ocrPageCount: 3,
    currentUserSourceCount: 2,
    currentUserStorageBytes: 10 * 1024 * 1024,
  });
  assert.equal(err, null);
});

test('validatePdfUpload rejects files exceeding 40 MB', () => {
  const err = validatePdfUpload({
    filename: 'textbook.pdf',
    mimeType: 'application/pdf',
    sizeBytes: UPLOAD_LIMITS.MAX_UPLOAD_BYTES + 1,
    pageCount: 120,
    ocrPageCount: 0,
    currentUserSourceCount: 0,
    currentUserStorageBytes: 0,
  });
  assert.equal(err?.code, 'FILE_TOO_LARGE');
});

test('validatePdfUpload rejects files exceeding 500 total pages', () => {
  const err = validatePdfUpload({
    filename: 'huge_book.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 15 * 1024 * 1024,
    pageCount: 501,
    ocrPageCount: 0,
    currentUserSourceCount: 0,
    currentUserStorageBytes: 0,
  });
  assert.equal(err?.code, 'PDF_PAGE_LIMIT_EXCEEDED');
});

test('validatePdfUpload rejects files exceeding 40 OCR pages with exact recovery copy', () => {
  const err = validatePdfUpload({
    filename: 'scanned_handout.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 8 * 1024 * 1024,
    pageCount: 65,
    ocrPageCount: 41,
    currentUserSourceCount: 1,
    currentUserStorageBytes: 5 * 1024 * 1024,
  });
  assert.equal(err?.code, 'OCR_PAGE_LIMIT_EXCEEDED');
  assert.equal(err?.message, OCR_PAGE_LIMIT_RECOVERY_MESSAGE);
});

test('validatePdfUpload enforces 10-source and 100 MB user quotas', () => {
  const srcQuotaErr = validatePdfUpload({
    filename: 'extra.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024 * 1024,
    currentUserSourceCount: 10,
    currentUserStorageBytes: 20 * 1024 * 1024,
  });
  assert.equal(srcQuotaErr?.code, 'USER_SOURCE_QUOTA_EXCEEDED');

  const storageQuotaErr = validatePdfUpload({
    filename: 'big.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 25 * 1024 * 1024,
    currentUserSourceCount: 3,
    currentUserStorageBytes: 80 * 1024 * 1024,
  });
  assert.equal(storageQuotaErr?.code, 'USER_STORAGE_QUOTA_EXCEEDED');
});

test('parseSseBuffer parses multiple SSE frames and retains incomplete tail', () => {
  const chunk =
    'event: status\ndata: {"request_id":"req-1","stage":"retrieving","message":"Searching sources"}\n\n' +
    'event: token\ndata: {"request_id":"req-1","text":"Belady"}\n\n' +
    'event: token\ndata: {"request_id":"req-1","text":" partial';

  const { events, remainder } = parseSseBuffer(chunk);
  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'status');
  assert.equal(events[1].event, 'token');
  if (events[1].event === 'token') {
    assert.equal(events[1].data.text, 'Belady');
  }
  assert.ok(remainder.includes('partial'));
});

test('findMatchingTextSpanIndices highlights contiguous spans matching a cited excerpt', () => {
  const spans = [
    'Page 2 - Memory Management',
    'Belady anomaly occurs under FIFO page replacement',
    'when increasing the number of page frames',
    'causes an increase in the total number of page faults.',
    'LRU and Optimal are stack algorithms and never exhibit this.',
  ];
  const indices = findMatchingTextSpanIndices(
    spans,
    'Belady anomaly occurs under FIFO page replacement when increasing the number of page frames',
  );
  assert.deepEqual(indices, [1, 2]);
});

test('resolveSelectedReadySources validates source ownership and readiness', () => {
  const base: SourceDocument = {
    id: 'src-1',
    workspace_id: 'ws-1',
    filename: 'notes.pdf',
    doc_type: 'notes',
    status: 'ready',
    total_pages: 5,
    processed_pages: 5,
    size_bytes: 12000,
    extraction_summary: { embedded_pages: 5, ocr_pages: 0 },
    error_code: null,
    error_message: null,
    retryable: false,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  };
  const parsing: SourceDocument = { ...base, id: 'src-2', status: 'parsing' };

  const allRes = resolveSelectedReadySources([base, parsing]);
  assert.equal(allRes.valid, true);
  if (allRes.valid) {
    assert.equal(allRes.sources.length, 1);
  }

  const badRes = resolveSelectedReadySources([base, parsing], ['src-2']);
  assert.equal(badRes.valid, false);
});

test('computeIngestionPercent clamps processed_pages cleanly', () => {
  assert.equal(computeIngestionPercent(3, 5, 'parsing'), 60);
  assert.equal(computeIngestionPercent(5, 5, 'ready'), 100);
  assert.equal(computeIngestionPercent(0, null, 'pending'), 6);
});

test('chunkStreamTokens preserves double newlines and KaTeX display blocks verbatim', () => {
  const sample = 'Intro line.\n\n$$D = \\sum_{i=1}^{n} \\text{WSS}_i$$\n\n- Bullet 1\n- Bullet 2';
  const tokens = chunkStreamTokens(sample, 15);
  assert.ok(tokens.length > 1);
  assert.equal(tokens.join(''), sample);
});

test('detectSubjectDomain resolves disciplines from workspace titles, filenames, and fallback', () => {
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'CS701 · Operating Systems & Algorithms (Demo)',
      sources: [{ filename: 'CS701_Syllabus_2026.pdf' }],
    }),
    'computer_science',
  );
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'PHYS 401 · Quantum Mechanics',
    }),
    'physics_astronomy',
  );
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'Seminar Notes',
      sources: [{ filename: 'Linear_Algebra_Topology_Week3.pdf' }],
    }),
    'mathematics',
  );
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'BIO 202 · Molecular Genetics & Cell Biology',
    }),
    'biology_medicine',
  );
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'HIST 310 · Renaissance Architecture & Philosophy',
    }),
    'history_humanities',
  );
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'General Reading Notebook',
    }),
    'general_atelier',
  );
});


