import { extractRange } from './pdfRange';

self.onmessage = async ({ data }: MessageEvent<{ file: File; first: number; last: number }>) => {
  try {
    self.postMessage({ file: await extractRange(data.file, data.first, data.last) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Could not extract these pages.' });
  }
};
