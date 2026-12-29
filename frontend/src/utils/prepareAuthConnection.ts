export const AUTH_CONNECTION_IDLE_MS = 4_000;
export const AUTH_INTENT_WARM_INTERVAL_MS = 4_000;
export const AUTH_GUEST_WARM_MAX_DURATION_MS = 16_000;
export const AUTH_GUEST_WARM_MAX_PINGS = 3;
export const AUTH_MODAL_WARM_MAX_DURATION_MS = 60_000;
export const AUTH_MODAL_WARM_MAX_PINGS = 12;
// Allow enough time for the browser to reconnect after the observed 10s stall.
const REQUEST_TIMEOUT_MS = 12_000;
export const GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS = 4_000;
export const GOOGLE_POPUP_MAX_WAIT_MS = 6 * 60 * 1000;
let lastAttempt = 0;
let activeProbe: AbortController | null = null;

function isSaveDataEnabled(): boolean {
  const nav = globalThis.navigator as { connection?: { saveData?: unknown } } | undefined;
  return nav?.connection?.saveData === true;
}

function getNowMs(): number {
  const perf = globalThis.performance;
  return typeof perf?.now === 'function' ? perf.now() : Date.now();
}

function latestSameOriginActivityMs(now: number): number | null {
  const origin = globalThis.location?.origin;
  const perf = globalThis.performance;
  if (!origin || typeof perf?.getEntriesByType !== 'function') return null;
  const prefix = `${origin}/`;
  let latest: number | null = null;
  for (const entry of perf.getEntriesByType('resource')) {
    if (!entry.name.startsWith(prefix)) continue;
    // Memory/disk cache hits don't establish that the network connection is alive.
    const resource = entry as PerformanceResourceTiming;
    if (resource.transferSize === 0 || resource.responseStatus === 0) continue;
    const endedAt = entry.startTime + entry.duration;
    if (
      Number.isFinite(endedAt) &&
      endedAt <= now + 50 &&
      (latest === null || endedAt > latest)
    ) {
      latest = endedAt;
    }
  }
  return latest;
}

// Hover, dialog and popup timers share one request slot. A probe must never
// block or start OAuth, even if the network stalls while the UI changes.
function probeStaticShell(onResponse?: () => void): AbortController | null {
  if (activeProbe || typeof fetch !== 'function' || typeof AbortController === 'undefined') {
    return null;
  }
  const controller = new AbortController();
  activeProbe = controller;
  lastAttempt = getNowMs();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const release = () => {
    clearTimeout(timer);
    if (activeProbe === controller) activeProbe = null;
  };
  controller.signal.addEventListener('abort', release, { once: true });
  try {
    void fetch('/', {
      method: 'HEAD',
      mode: 'same-origin',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    }).then(() => {
      release();
      if (!controller.signal.aborted) onResponse?.();
    }, release);
  } catch {
    release();
  }
  return controller;
}

export function prepareAuthConnection(): void {
  if (
    activeProbe ||
    typeof document === 'undefined' ||
    document.visibilityState !== 'visible' ||
    isSaveDataEnabled()
  ) return;
  const now = getNowMs();
  if (now - lastAttempt < AUTH_CONNECTION_IDLE_MS) return;
  const latestActivity = latestSameOriginActivityMs(now);
  if (latestActivity !== null && now - latestActivity < AUTH_CONNECTION_IDLE_MS) return;
  probeStaticShell();
}

export interface AuthConnectionKeepaliveOptions {
  intervalMs?: number;
  maxDurationMs?: number;
  maxPings?: number;
  requireVisible?: boolean;
  respectRecentActivityMs?: number;
  skipOnSaveData?: boolean;
  onMaxDuration?: () => void;
  onConnectionSlow?: (slow: boolean) => void;
}

/**
 * Keeps the original tab's same-origin HTTP/2 connection warm with bounded,
 * non-overlapping static HEAD requests during active sign-in intent (guest
 * landing window, open sign-in dialog, or waiting desktop Google popup).
 * Matches the credentialed same-origin connection pool. Only the static shell
 * is eligible; never polls /api/auth/*.
 * Returns an idempotent stop function that clears timers and aborts in-flight requests.
 */
export function startAuthConnectionKeepalive(
  options: AuthConnectionKeepaliveOptions = {},
): () => void {
  if (options.skipOnSaveData && isSaveDataEnabled()) {
    return () => {};
  }
  const intervalMs = options.intervalMs ?? GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS;
  const maxDurationMs = options.maxDurationMs ?? GOOGLE_POPUP_MAX_WAIT_MS;
  const { maxPings, requireVisible, respectRecentActivityMs } = options;
  let pingsSent = 0;
  let ownedProbe: AbortController | null = null;
  let nextTimer: ReturnType<typeof setTimeout>;
  let stopped = false;
  let slow = false;

  function reportSlow(value: boolean) {
    if (!stopped && slow !== value) {
      slow = value;
      options.onConnectionSlow?.(value);
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(nextTimer);
    clearTimeout(deadline);
    if (ownedProbe && activeProbe === ownedProbe) ownedProbe.abort();
  }

  function ping() {
    if (stopped) return;
    // The chooser may hide the original tab. Only pre-click probes need visibility.
    if (activeProbe && activeProbe === ownedProbe) reportSlow(true);
    if (activeProbe || (requireVisible && document.visibilityState !== 'visible')) {
      nextTimer = setTimeout(ping, intervalMs);
      return;
    }
    if (respectRecentActivityMs !== undefined) {
      const now = getNowMs();
      const recent = latestSameOriginActivityMs(now);
      if (recent !== null && now - recent < respectRecentActivityMs) {
        const remaining = intervalMs - (now - recent);
        nextTimer = setTimeout(ping, Math.max(Math.min(250, intervalMs), remaining));
        return;
      }
    }
    ownedProbe = probeStaticShell(() => reportSlow(false));
    if (ownedProbe) pingsSent += 1;
    if (maxPings !== undefined && pingsSent >= maxPings) {
      clearTimeout(deadline);
      return;
    }
    nextTimer = setTimeout(ping, intervalMs);
  }

  const deadline = setTimeout(() => {
    stop();
    options.onMaxDuration?.();
  }, maxDurationMs);
  // A phase change (guest -> dialog -> chooser) must not reset a partly
  // elapsed idle interval. Include the last POST when its URL was prepared early.
  const now = getNowMs();
  const last = latestSameOriginActivityMs(now);
  const delay = last === null || activeProbe
    ? intervalMs
    : Math.min(intervalMs, Math.max(0, intervalMs - (now - last)));
  nextTimer = setTimeout(ping, delay);
  return stop;
}
