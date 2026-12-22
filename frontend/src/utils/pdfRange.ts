import { DIGITAL_SIGNATURE_ERROR_MESSAGE, hasPdfDigitalSignature } from './pdfCompress';
import { UPLOAD_LIMITS } from './validation';

export function validRange(first: number, last: number, total: number) {
  return Number.isInteger(first) && Number.isInteger(last) && first >= 1 && first <= last &&
    last <= total && last - first < UPLOAD_LIMITS.MAX_OCR_PAGES;
}

export async function extractRange(file: File, first: number, last: number) {
  const { PDFDocument, PDFName } = await import('pdf-lib');
  const original = await PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
  if (!validRange(first, last, original.getPageCount())) throw Error('Choose up to 40 consecutive pages.');
  if (await hasPdfDigitalSignature(original)) throw Error(DIGITAL_SIGNATURE_ERROR_MESSAGE);
  const output = await PDFDocument.create();
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  // Link targets and form fields can reference pages outside the selected range.
  // Only modify this worker's in-memory copy. Keep the original image streams.
  for (const i of indices) {
    const page = original.getPage(i);
    for (const key of ['Annots', 'AA', 'B']) page.node.delete(PDFName.of(key));
  }
  for (const page of await output.copyPages(original, indices)) output.addPage(page);
  const bytes = await output.save();
  // Keep the page reference visible even when a long title is truncated in the rail.
  const range = first === last ? `p. ${first}` : `pp. ${first}–${last}`;
  const title = file.name.replace(/\.pdf$/i, '');
  return new File([new Uint8Array(bytes)], `${range} · ${title}.pdf`, { type: 'application/pdf' });
}
