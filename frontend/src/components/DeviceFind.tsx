import { useMemo, useState, useSyncExternalStore } from 'react';
import type { DeviceSearch } from '../utils/deviceSearch';

export function DeviceFind({ search, total, sync, jump }: {
  search: DeviceSearch; total: number; sync: string; jump: (page: number) => void;
}) {
  const { processed, indexed, done } = useSyncExternalStore(search.subscribe, search.snapshot);
  const [query, setQuery] = useState('');
  const [asked, ask] = useState('');
  const answer = useMemo(() => asked && done ? search.index.answer(asked) : null, [asked, search, done]);
  const results = asked ? [] : search.index.find(query);
  return (
    <div className="relative shrink-0 px-3 py-2 border-b border-current/10 text-xs"
      data-testid="device-find" data-indexed={indexed} data-done={done}>
      <form className="flex gap-1" onSubmit={e => { e.preventDefault(); ask(query.trim()); }}>
      <input type="search" aria-label="Find words in this PDF" maxLength={160}
        className="block min-w-0 w-full bg-transparent text-base px-2 py-1 border border-current/20 rounded-lg"
        placeholder="Find or ask this PDF" value={query}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape') { setQuery(''); ask(''); }
        }}
        onChange={event => { setQuery(event.target.value); ask(''); }} />
      <button type="submit" disabled={!query.trim()} className="px-3 rounded-lg border disabled:opacity-50">Ask</button>
      </form>
      <div className="mt-1 opacity-80">
        {done ? indexed + '/' + total + ' pages on device' : 'Reading ' + processed + '/' + total}
        {' · '}{sync}
        {done && indexed < total && <div>Local search is incomplete. Scans need cloud OCR.</div>}
      </div>
      {query.trim() && <div className="absolute inset-x-0 top-full z-50 max-h-[32dvh] overflow-auto bg-white dark:bg-zinc-950 shadow-lg">
        {asked && <div data-testid="local-answer" className="p-3 text-sm">
          {!done ? 'Checking the PDF…' : answer ?
            <button className="text-left break-words w-full" onClick={() => { jump(answer.page); ask(''); setQuery(''); }}>
              <strong>On-device excerpt · Page {answer.page}</strong>
              <blockquote>{answer.quote}</blockquote>
            </button> : 'No confident local answer. Try cloud chat when ready.'}
        </div>}
        {results.slice(0, 50).map(hit => (
          <button key={hit.page} className="block min-w-0 w-full text-left p-3 border-b border-current/10 hover:bg-zinc-500/10 break-words"
            onClick={() => { jump(hit.page); setQuery(''); }}>
            <strong>Page {hit.page}</strong> …{hit.snippet}…
          </button>
        ))}
        {results.length > 50 && <p className="p-3">Showing the first 50 results. Try a more specific phrase.</p>}
        {!asked && !results.length && <p className="p-3">No matches in indexed text{done ? '.' : ' yet.'}</p>}
      </div>}
    </div>
  );
}
