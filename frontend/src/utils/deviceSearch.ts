import { quickAnswer } from './quickAnswer';
import type { PDFDocumentProxy } from 'pdfjs-dist';

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/(\p{L})-\s*\n\s*(?=\p{L})/gu, '$1')
    .replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\s+/g, ' ').trim();
}
const tokens = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];

export class PageIndex {
  private excerpts = new Map<number, string>();
  answer(question: string) { return quickAnswer(this.excerpts, question); }
  private pages = new Map<number, string>();
  private postings = new Map<string, Map<number, number>>();
  private remainingTokens = 120000;
  private chars = 0;

  add(page: number, raw: string) {
    if (!this.remainingTokens || raw.length > 200000) return false;
    const text = normalize(raw);
    if (!text || this.pages.has(page) || text.length + this.chars > 1500000) return false;
    const terms = tokens(text);
    if (!terms.length || terms.length > this.remainingTokens) return false;
    this.remainingTokens -= terms.length;
    this.chars += text.length;
    this.excerpts.set(page, raw.replace(/\s+/g, ' ').trim());
    this.pages.set(page, text);
    for (const token of terms) {
      let hits = this.postings.get(token);
      if (!hits) this.postings.set(token, hits = new Map());
      hits.set(page, (hits.get(page) ?? 0) + 1);
    }
    return true;
  }

  find(input: string) {
    const query = normalize(input.slice(0, 160));
    const words = [...new Set(tokens(query))];
    const scores = new Map<number, number>();
    for (const word of words) {
      const hits = this.postings.get(word);
      if (!hits) continue;
      const weight = Math.log(1 + this.pages.size / hits.size);
      for (const [page, count] of hits) {
        scores.set(page, (scores.get(page) ?? 0) + weight * count / (count + 1));
      }
    }
    return [...scores].map(([page, score]) => {
      const text = this.pages.get(page)!;
      const exact = text.indexOf(query);
      const offset = exact >= 0 ? exact : text.indexOf(words.find(w => text.includes(w))!);
      return { page, score: score + (exact >= 0 ? 10 : 0),
        snippet: text.slice(Math.max(0, offset - 44), offset + 95) };
    }).sort((a, b) => b.score - a.score || a.page - b.page);
  }
}

// Owned by the viewer cache. A server ID change keeps the same PDF.js proxy.
export const deviceIndexes = new WeakMap<PDFDocumentProxy, DeviceSearch>();
export class DeviceSearch {
  readonly index = new PageIndex();
  private listeners = new Set<() => void>();
  private stopped = false;
  private state = { processed: 0, indexed: 0, done: false };
  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  stop() { this.stopped = true; this.listeners.clear(); }

  async run(doc: PDFDocumentProxy) {
    const limit = Math.min(doc.numPages, 500);
    for (let start = 1; start <= limit && !this.stopped; start += 4) {
      const count = Math.min(4, limit - start + 1);
      const results = await Promise.all(Array.from({ length: count }, async (_, i) => {
        try {
          const page = await doc.getPage(start + i);
          if (this.stopped) return false;
          const content = await page.getTextContent();
          if (this.stopped) return false;
          const text = content.items.map(item => 'str' in item
            ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('');
          return this.index.add(start + i, text);
        } catch { return false; } // Cloud extraction/OCR is independent.
      }));
      if (this.stopped) return;
      const processed = start + count - 1;
      this.state = { processed, indexed: this.state.indexed + results.filter(Boolean).length,
        done: processed === limit };
      this.listeners.forEach(fn => fn());
      if (!this.state.done) await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
}
