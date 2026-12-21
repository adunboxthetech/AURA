import type { SourceDocument } from '../types/contracts';

export function isProcessing(source: Pick<SourceDocument, 'status'>) {
  return ['pending', 'parsing', 'indexing', 'deleting'].includes(source.status);
}

const delays = [90, 180, 450, 1200, 3000, 6000];

interface PollOptions {
  read: () => Promise<SourceDocument[]>;
  publish: (items: SourceDocument[], finished: boolean) => void;
  retryAfter: (error: unknown) => number | undefined;
  budget: { current: number };
  offline: boolean;
  visibility?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
}

/** One non-overlapping loop for the whole space. Keep server cooldowns across restarts. */
export function startSourcePolling({
  read, publish, retryAfter, budget, offline, visibility = document,
}: PollOptions) {
  let step = 0;
  let stopped = false;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const delay = () => offline ? 400 : delays[step];

  function schedule(ms: number) {
    clearTimeout(timer);
    if (stopped || busy || visibility.hidden) return;
    timer = setTimeout(poll, Math.max(ms, budget.current - Date.now()));
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    visibility.removeEventListener('visibilitychange', onVisible);
  }

  async function poll() {
    if (stopped || busy || visibility.hidden) return;
    busy = true;
    let items: SourceDocument[];
    try {
      items = await read();
    } catch (error) {
      busy = false;
      if (stopped) return;
      const seconds = retryAfter(error);
      if (seconds !== undefined) {
        budget.current = Math.max(budget.current, Date.now() + 1000 * seconds);
      }
      schedule(seconds === undefined ? 5000 : delay());
      return;
    }
    busy = false;
    if (stopped) return;
    const finished = !items.some(isProcessing);
    if (finished) stop();
    publish(items, finished);
    if (!finished) {
      step = Math.min(step + 1, delays.length - 1);
      schedule(delay());
    }
  }

  function onVisible() {
    schedule(0);
  }
  visibility.addEventListener('visibilitychange', onVisible);
  schedule(delay());
  return stop;
}
