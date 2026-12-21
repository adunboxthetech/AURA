// Lossless wire encoding only. The selected PDF, including signatures and metadata,
// is restored byte-for-byte on the server before the original digest is checked.
export async function transportBody(file: File): Promise<Blob> {
  if (file.size < 1024 * 1024 || typeof CompressionStream === 'undefined') return file;
  const gzip = (body: Blob) =>
    new Response(body.stream().pipeThrough(new CompressionStream('gzip'))).blob();
  try {
    // Image streams and text streams can be clustered in different regions.
    const sample = new Blob([0.25, 0.5, 0.75].map(fraction => {
      const offset = Math.floor(file.size * fraction);
      return file.slice(offset, offset + 32768);
    }));
    if ((await gzip(sample)).size > sample.size * 0.78) return file;
    const compressed = await gzip(file);
    return compressed.size <= file.size * 0.8 ? compressed : file;
  } catch {
    return file;
  }
}

export const MAX_UPLOAD_PARTS = 40;
export const TARGET_PART_BYTES = 1024 ** 2;

export function partCount(size: number, thresholdMiB: number, saveData = false) {
  if (!Number.isFinite(thresholdMiB) || thresholdMiB <= 0 ||
      size < Math.max(2, thresholdMiB) * 1024 ** 2) return 1;
  // On saveData, still use small retryable parts (run sequentially via partConcurrency)
  // so a flaky mobile drop never discards an entire multi-megabyte transfer.
  const target = saveData ? 1024 ** 2 : TARGET_PART_BYTES;
  return Math.max(2, Math.min(MAX_UPLOAD_PARTS, Math.ceil(size / target)));
}

export function partConcurrency(saveData = false) {
  return saveData ? 1 : 2;
}
