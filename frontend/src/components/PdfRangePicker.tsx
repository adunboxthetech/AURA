import { useEffect, useRef } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { UPLOAD_LIMITS } from '../utils/validation';
import { validRange } from '../utils/pdfRange';

const limit = UPLOAD_LIMITS.MAX_OCR_PAGES;

// Render only the boundaries. A new selection cancels pending PDF.js work.
function PageSample({ doc, page }: { doc: PDFDocumentProxy; page: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !Number.isInteger(page) || page < 1 || page > doc.numPages) return;
    let stopped = false;
    let task: RenderTask | undefined;
    const timer = setTimeout(async () => {
      try {
        const source = await doc.getPage(page);
        if (stopped) return;
        const base = source.getViewport({ scale: 1 });
        const viewport = source.getViewport({ scale: Math.min(120 / base.width, 156 / base.height) });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        task = source.render({ canvas, viewport });
        await task.promise;
        if (!stopped) canvas.style.visibility = 'visible';
      } catch { /* Preview is optional. The numeric range remains available. */ }
    }, 180);
    return () => {
      stopped = true;
      clearTimeout(timer);
      task?.cancel();
    };
  }, [doc, page]);
  return <canvas ref={ref} aria-label={`Preview of page ${page}`} style={{ visibility: 'hidden' }}
    className="w-full h-full object-contain" />;
}

interface Props {
  doc: PDFDocumentProxy;
  first: string;
  last: string;
  setFirst: (page: string) => void;
  setLast: (page: string) => void;
  disabled: boolean;
}

export function PdfRangePicker({ doc, first, last, setFirst, setLast, disabled }: Props) {
  const start = Number(first);
  const end = Number(last);
  const total = doc.numPages;
  const valid = validRange(start, end, total);
  const startValid = Number.isInteger(start) && start >= 1 && start <= total;
  const count = end - start + 1;
  const sizes = [...new Set([1, 10, limit].map(n => Math.min(n, total - start + 1)))];
  return (
    <fieldset disabled={disabled} className="space-y-2.5">
      <legend className="sr-only">Choose up to {limit} consecutive pages</legend>
      <div className="grid grid-cols-2 gap-3">
        {([['From page', first, setFirst], ['To page', last, setLast]] as const).map(([label, value, change], i) => (
          <div key={label} className="flex items-center gap-2 min-w-0">
            <div className="w-11 sm:w-14 h-16 sm:h-20 shrink-0 overflow-hidden rounded-md bg-current/5">
              {!disabled && (i === 0 || start !== end)
                ? <PageSample key={value} doc={doc} page={Number(value)} />
                : <span aria-hidden className="grid place-items-center h-full opacity-50">→</span>}
            </div>
            <label className="min-w-0 flex-1 text-xs font-medium">{label}
              <input type="number" inputMode="numeric" min={1} max={total} required value={value}
                onFocus={e => e.currentTarget.select()} onChange={e => change(e.target.value)}
                className="block w-full rounded-lg bg-transparent border border-current/25 px-2 py-1.5 text-base mt-1" />
            </label>
          </div>
        ))}
      </div>
      {startValid && <div className="flex gap-2">
        {sizes.map(n => <button key={n} type="button" aria-pressed={count === n}
          className="rounded-lg flex-1 text-xs py-2 font-medium border border-current/15 aria-pressed:bg-amber-500/15 aria-pressed:text-amber-900 dark:aria-pressed:text-amber-200 aria-pressed:border-amber-500/50"
          onClick={() => setLast(String(start + n - 1))}>{n === 1 ? '1 page' : n + ' pages'}</button>)}
      </div>}
      <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed" role="status">
        {valid ? (start === 1 ? 'Page numbers stay the same.' : `Citations start at page 1 (original page ${start}).`)
          : !startValid || !Number.isInteger(end) || end < 1 || end > total ? `Enter page numbers from 1 to ${total}.`
          : end < start ? 'Choose an end page at or after the start page.'
          : `Select up to ${limit} pages. From page ${start}, the last page can be ${start + limit - 1}.`}
        {valid && (start !== 1 || end !== total) && ' Links and annotations are omitted.'}
      </p>
    </fieldset>
  );
}
