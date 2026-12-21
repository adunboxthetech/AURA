import { useEffect, useRef, useMemo, useState, useSyncExternalStore } from 'react';
import type { DeviceSearch } from '../utils/deviceSearch';

export function DeviceFind({
  search,
  total,
  sync,
  jump,
  cloud,
  failed,
}: {
  cloud?: (question: string) => void;
  failed: boolean;
  search: DeviceSearch;
  total: number;
  sync: string;
  jump: (page: number) => void;
}) {
  const { processed, indexed, scanned, done } = useSyncExternalStore(
    search.subscribe,
    search.snapshot,
  );
  const [query, setQuery] = useState('');
  const [asked, ask] = useState('');
  const answer = useMemo(
    () => (asked && done && processed === total ? search.index.answer(asked) : null),
    [asked, search, done, processed, total],
  );
  const [allowCloud, setAllowCloud] = useState(false);
  const sent = useRef(false);
  useEffect(() => {
    if (!asked || !done || answer || !allowCloud || !cloud || failed || sent.current) return;
    sent.current = true;
    cloud(asked);
    ask('');
    setQuery('');
  }, [asked, done, answer, allowCloud, cloud, failed]);
  const results = asked ? [] : search.index.find(query);
  return (
    <div
      className="relative shrink-0 px-3 py-2 border-b border-current/10 text-xs"
      data-testid="device-find"
      data-indexed={indexed}
      data-done={done}
    >
      <form
        className="flex gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          sent.current = false;
          ask(query.trim());
        }}
      >
        <input
          type="search"
          aria-label="Find words in this PDF"
          maxLength={160}
          className="block min-w-0 w-full bg-transparent text-base px-2 py-1 border border-current/20 rounded-lg"
          placeholder="Find or ask this PDF"
          value={query}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Escape') {
              setQuery('');
              ask('');
            }
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            ask('');
          }}
        />
        <button
          type="submit"
          disabled={!query.trim()}
          className="px-3 rounded-lg border disabled:opacity-50"
        >
          Ask
        </button>
      </form>
      {!failed && (
        <label className="mt-1 flex gap-1 items-center">
          <input
            type="checkbox"
            checked={allowCloud}
            onChange={(e) => setAllowCloud(e.target.checked)}
          />
          Ask cloud chat about this PDF if no local excerpt matches
        </label>
      )}
      <div className="mt-1 opacity-80">
        {done
          ? scanned > 0
            ? `${indexed}/${total} searchable · ${scanned} scanned (OCR needed)`
            : `${indexed}/${total} pages on device`
          : `Reading ${processed}/${total}${scanned > 0 ? ` · ${scanned} scanned` : ''}`}
        {' · '}
        {sync}
        {done && scanned > 0 && (
          <div>
            {indexed === 0
              ? 'No embedded text found. Upload must finish so cloud OCR can extract text, or turn on Web Search in Chat.'
              : 'Some pages look scanned. Cloud OCR will extract those pages in the background.'}
          </div>
        )}
        {done && scanned === 0 && indexed < total && (
          <div>Local search is incomplete. Cloud chat can check the full PDF.</div>
        )}
      </div>
      {query.trim() && (
        <div className="absolute inset-x-0 top-full z-50 max-h-[32dvh] overflow-auto bg-white dark:bg-zinc-950 shadow-lg">
          {asked && (
            <div data-testid="local-answer" className="p-3 text-sm">
              {!done ? (
                'Checking the PDF…'
              ) : answer ? (
                <button
                  className="text-left break-words w-full"
                  onClick={() => {
                    jump(answer.page);
                    ask('');
                    setQuery('');
                  }}
                >
                  <strong>On-device excerpt · Page {answer.page}</strong>
                  <blockquote>{answer.quote}</blockquote>
                </button>
              ) : failed ? (
                'No confident excerpt. Cloud processing failed.'
              ) : allowCloud ? (
                'No confident excerpt. Waiting for cloud chat…'
              ) : (
                'No confident excerpt. Enable cloud chat above to continue.'
              )}
            </div>
          )}
          {results.slice(0, 50).map((hit) => (
            <button
              key={hit.page}
              className="block min-w-0 w-full text-left p-3 border-b border-current/10 hover:bg-zinc-500/10 break-words"
              onClick={() => {
                jump(hit.page);
                setQuery('');
              }}
            >
              <strong>Page {hit.page}</strong> …{hit.snippet}…
            </button>
          ))}
          {results.length > 50 && (
            <p className="p-3">Showing the first 50 results. Try a more specific phrase.</p>
          )}
          {!asked && !results.length && (
            <p className="p-3">No matches in indexed text{done ? '.' : ' yet.'}</p>
          )}
        </div>
      )}
    </div>
  );
}
