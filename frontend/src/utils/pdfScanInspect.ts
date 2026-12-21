import type { UploadProgress } from '../api/client';
import { UPLOAD_LIMITS, formatBytes } from './validation';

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
  return raw.replace(/\s+/g, '').length >= MIN_SEARCHABLE_PAGE_CHARS;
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
  if (progress.totalBytes && progress.bytesUploaded !== undefined) {
    parts.push(`${formatBytes(progress.bytesUploaded)}/${formatBytes(progress.totalBytes)}`);
  }
  if (progress.bytesPerSec && progress.bytesPerSec > 0) {
    parts.push(formatSpeed(progress.bytesPerSec));
  }
  if (progress.etaSeconds && progress.etaSeconds > 0) {
    parts.push(formatEta(progress.etaSeconds));
  }
  if (progress.totalParts && progress.totalParts > 1 && progress.part) {
    parts.push(`part ${progress.part}/${progress.totalParts}`);
  }
  if (progress.retrying) {
    parts.push('retrying');
  }
  return parts.join(' · ');
}

/**
 * Sample evenly spaced pages via PDF.js without uploading to detect scanned PDFs
 * (including image scans that carry short watermarks or page numbers).
 */
export async function inspectPdfScanEstimate(file: File): Promise<PdfScanEstimate | null> {
  if (typeof window === 'undefined' || file.size === 0) return null;
  let task: ReturnType<(typeof import('pdfjs-dist'))['getDocument']> | null = null;
  try {
    const pdfjs = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    task = pdfjs.getDocument({ data: bytes });
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const sampleCount = Math.min(totalPages, 12);
    const indices: number[] = [];
    for (let i = 0; i < sampleCount; i++) {
      const pageNum = sampleCount === 1
        ? 1
        : Math.max(1, Math.min(totalPages, Math.round(1 + (i * (totalPages - 1)) / (sampleCount - 1))));
      if (!indices.includes(pageNum)) indices.push(pageNum);
    }

    let scannedSampled = 0;
    for (const pageNum of indices) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ');
      if (!isSubstantivePageText(text)) {
        scannedSampled += 1;
      }
    }
    const ratio = indices.length > 0 ? scannedSampled / indices.length : 0;
    const estimatedOcrPages = Math.round(ratio * totalPages);
    return {
      totalPages,
      sampledPages: indices.length,
      scannedSampled,
      estimatedOcrPages,
      isLikelyScanned: scannedSampled > 0 && ratio >= 0.35,
      exceedsOcrLimit: estimatedOcrPages > UPLOAD_LIMITS.MAX_OCR_PAGES,
    };
  } catch {
    return null;
  } finally {
    if (task) void task.destroy().catch(() => {});
  }
}

export function estimateUploadSeconds(bytes: number, downlinkMbps?: number): number | null {
  if (!Number.isFinite(downlinkMbps) || !downlinkMbps || downlinkMbps <= 0) return null;
  // NetworkInformation.downlink is download throughput; uplink is typically lower on mobile.
  const estimatedUplinkBps = (downlinkMbps * 1_000_000 * 0.25) / 8;
  return estimatedUplinkBps > 0 ? bytes / estimatedUplinkBps : null;
}
