const IDLE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;
export const GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS = 18_000;
export const GOOGLE_POPUP_MAX_WAIT_MS = 6 * 60 * 1000;
let lastAttempt = 0;

// After idle, Ardia can spend seconds replacing a stale HTTP/2 connection.
// Let the static shell absorb that wait while the user chooses a sign-in method.
// Never delay an auth request or send one on the user's behalf.
export function prepareAuthConnection(): void {
  const now = performance.now();
  if (now - lastAttempt < IDLE_MS || document.visibilityState !== 'visible' ||
      typeof AbortSignal.timeout !== 'function') return;
  const cutoff = now - IDLE_MS;
  if (performance.getEntriesByType('resource').some(entry =>
    entry.startTime + entry.duration > cutoff && entry.name.startsWith(location.origin + '/')
  )) return;
  lastAttempt = now;
  void fetch('/', {
    method: 'HEAD',
    mode: 'same-origin',
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => { /* The real sign-in request handles any connection error. */ });
}

export interface AuthConnectionKeepaliveOptions {
  intervalMs?: number;
  maxDurationMs?: number;
  onMaxDuration?: () => void;
}

/**
 * Keeps the original tab's same-origin HTTP/2 connection warm with periodic
 * static HEAD requests strictly while a desktop Google sign-in popup is waiting.
 * Match the callback's connection pool. Ardia uses a separate socket for
 * anonymous requests. Only the same-origin static shell is eligible.
 * Returns an idempotent stop function that clears timers and aborts in-flight requests.
 */
export function startAuthConnectionKeepalive(
  options: AuthConnectionKeepaliveOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS;
  const maxDurationMs = options.maxDurationMs ?? GOOGLE_POPUP_MAX_WAIT_MS;
  let stopped = false;
  let inFlight = false;
  let activeController: AbortController | null = null;
  let activeTimeout: ReturnType<typeof setTimeout> | null = null;

  const clearRequestTimeout = () => {
    if (activeTimeout !== null) {
      clearTimeout(activeTimeout);
      activeTimeout = null;
    }
  };

  const ping = () => {
    if (stopped || inFlight) return;
    // Some browsers open the chooser in a tab, hiding the initiating page.
    if (typeof fetch !== 'function') return;

    const controller = new AbortController();
    activeController = controller;
    inFlight = true;
    activeTimeout = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    Promise.resolve()
      .then(() =>
        fetch('/', {
          method: 'HEAD',
          mode: 'same-origin',
          cache: 'no-store',
          credentials: 'same-origin',
          redirect: 'error',
          signal: controller.signal,
        }),
      )
      .catch(() => {
        /* Best-effort keepalive; real auth calls handle connection errors. */
      })
      .finally(() => {
        if (activeController === controller) {
          clearRequestTimeout();
          activeController = null;
          inFlight = false;
        }
      });
  };

  const intervalId = setInterval(ping, intervalMs);
  let maxTimerId: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(intervalId);
    if (maxTimerId !== null) {
      clearTimeout(maxTimerId);
      maxTimerId = null;
    }
    clearRequestTimeout();
    if (activeController) {
      const controller = activeController;
      activeController = null;
      inFlight = false;
      controller.abort();
    }
  };

  maxTimerId = setTimeout(() => {
    stop();
    options.onMaxDuration?.();
  }, maxDurationMs);

  return stop;
}
