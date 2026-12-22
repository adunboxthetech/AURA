import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { UploadProgress } from '../api/client';
import { UPLOAD_LIMITS } from './validation';

/** Minimum non-whitespace characters before a page is treated as text-bearing locally. */
export const MIN_SEARCHABLE_PAGE_CHARS = 40;

export interface PdfScanEstimate {
  totalPages: number;
  sampledPages: number;
  scannedSampled: number;
  estimatedOcrPages: number;
  isLikelyScanned: boolean;
  exceedsOcrLimit: boolean;
}

export function isSubstantivePageText(raw: string): boolean {
  // A long URL, page number or scanner credit is not an OCR text layer.
  const content = raw.replace(/(?:https?:\/\/|www\.)\S+/gi, '').replace(/\s+/g, '');
  return content.length >= MIN_SEARCHABLE_PAGE_CHARS;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs >= 10 ? `~${mins}m ${secs}s left` : `~${mins}m left`;
}

export function formatUploadProgressLabel(
  percent?: number,
  progress?: UploadProgress,
): string {
  const pct = percent !== undefined ? ` ${percent}%` : '';
  if (!progress) return `Uploading${pct}`;
  const parts: string[] = [`Uploading${pct}`];
  if (progress.etaSeconds && progress.etaSeconds > 0) parts.push(formatEta(progress.etaSeconds));
  if (progress.retrying) {
    parts.push('retrying');
  }
  return parts.join(' · ');
}

// The preflight and local index share the viewer's PDF.js document. Retain only
// a small working set of text promises, never a second copy of the PDF.
const pageReads = new WeakMap<PDFDocumentProxy, Map<number, Promise<string>>>();

export function readPageText(doc: PDFDocumentProxy, n: number): Promise<string> {
  let reads = pageReads.get(doc);
  if (!reads) pageReads.set(doc, reads = new Map());
  const cached = reads.get(n);
  if (cached) return cached;
  const read = (async () => {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const all: string[] = [];
    const body: string[] = [];
    const bounds = page.view;
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const text = item.str + (item.hasEOL ? '\n' : ' ');
      all.push(text);
      const y = bounds && (item.transform[5] + item.height / 2 - bounds[1]) / (bounds[3] - bounds[1]);
      if (y == null || (y >= 0.15 && y <= 0.85)) body.push(text);
    }
    // Ignore isolated running headers and footers. No raster/image decoding.
    if (body.join('').replace(/\s/g, '').length <= 16) return '';
    return all.join('');
  })();
  if (reads.size >= 48) reads.delete(reads.keys().next().value!);
  reads.set(n, read);
  void read.catch(() => {
    if (reads.get(n) === read) reads.delete(n);
  });
  return read;
}

// Reopening the picker for an unchanged PDF never needs a second text pass.
// Only cache successful inspections. An aborted selection can always be retried.
const estimates = new WeakMap<PDFDocumentProxy, PdfScanEstimate>();

export async function inspectPdfScanEstimate(doc: PDFDocumentProxy, signal?: AbortSignal): Promise<PdfScanEstimate> {
  signal?.throwIfAborted();
  const cached = estimates.get(doc);
  if (cached) return cached;
  const totalPages = doc.numPages;
  const count = Math.min(totalPages, 12);
  const sample = new Set(Array.from({ length: count }, (_, i) =>
    1 + Math.round(i * (totalPages - 1) / Math.max(1, count - 1))));
  let scannedSampled = 0;
  let sampledPages = 0;
  async function inspect(numbers: number[]) {
    for (let i = 0; i < numbers.length; i += 4) {
      signal?.throwIfAborted();
      const pages = await Promise.all(numbers.slice(i, i + 4).map(n => readPageText(doc, n)));
      scannedSampled += pages.filter(text => !isSubstantivePageText(text)).length;
      sampledPages += pages.length;
      if (scannedSampled > UPLOAD_LIMITS.MAX_OCR_PAGES) break;
    }
  }
  await inspect([...sample]);
  const estimatedOcrPages = Math.round(scannedSampled * totalPages / count);
  // Never block a full upload on a projection alone. Count at least 41 suspect pages.
  // A single sparse cover page is common in digital papers. Keep the fast
  // path for a lone outlier below the cap. The API checks every page.
  if ((scannedSampled > 1 || estimatedOcrPages >= UPLOAD_LIMITS.MAX_OCR_PAGES) &&
      totalPages > UPLOAD_LIMITS.MAX_OCR_PAGES && totalPages <= UPLOAD_LIMITS.MAX_PDF_PAGES) {
    await inspect(Array.from({ length: totalPages }, (_, i) => i + 1).filter(n => !sample.has(n)));
  }
  signal?.throwIfAborted();
  const estimate = {
    totalPages, sampledPages, scannedSampled,
    estimatedOcrPages: sampledPages === totalPages ? scannedSampled : estimatedOcrPages,
    isLikelyScanned: scannedSampled > 0,
    exceedsOcrLimit: scannedSampled > UPLOAD_LIMITS.MAX_OCR_PAGES,
  };
  estimates.set(doc, estimate);
  return estimate;
}
