// Only speculate at fit zoom. A single zoomed canvas can exceed the cache budget.
export function nearbyPages(page: number, total: number, zoom: number, compact: boolean) {
  if (zoom > 1.05) return [];
  return [page + 1, page - 1].filter(n => n > 0 && n <= total).slice(0, compact ? 1 : 2);
}

// Map order is LRU. Keep at most 24 bitmaps and cap estimated RGBA bytes,
// without reducing the resolution of the page the student is reading.
export function cacheBitmap<T extends { canvas: { width: number; height: number } }>(
  cache: Map<string, T>, key: string, bitmap: T, compact: boolean,
) {
  const maxPixels = (compact ? 8 : 16) * 1024 ** 2;
  const pixels = (entry: T) => entry.canvas.width * entry.canvas.height;
  cache.delete(key);
  if (pixels(bitmap) > maxPixels) return;
  cache.set(key, bitmap);
  let total = 0;
  for (const entry of cache.values()) total += pixels(entry);
  for (const [oldest, entry] of cache) {
    if (total <= maxPixels && cache.size <= 24) break;
    total -= pixels(entry);
    cache.delete(oldest);
  }
}
