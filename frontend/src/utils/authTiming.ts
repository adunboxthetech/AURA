/**
 * Lightweight, privacy-safe local User Timing instrumentation for account startup
 * and credential submission flows.
 *
 * NEVER pass credentials, tokens, headers, user IDs, emails, workspace names,
 * or response bodies to these helpers.
 */

export type AuthTimingMark =
  | 'aura:auth:start'
  | 'aura:auth:provider_start'
  | 'aura:auth:provider_ready'
  | 'aura:auth:google_click'
  | 'aura:auth:google_navigate'
  | 'aura:auth:bearer_ready'
  | 'aura:auth:cookie_confirmed'
  | 'aura:auth:session_start'
  | 'aura:auth:session_end'
  | 'aura:auth:workspaces_start'
  | 'aura:auth:workspaces_end'
  | 'aura:auth:verified_shown'
  | 'aura:auth:modal_closed'
  | 'aura:auth:spaces_usable'
  | 'aura:demo:start'
  | 'aura:demo:ready';

export interface AuthTimingEvent {
  mark: AuthTimingMark;
  atMs: number;
}

const listeners = new Set<(event: AuthTimingEvent) => void>();

export function subscribeAuthTiming(listener: (event: AuthTimingEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function markAuthTiming(mark: AuthTimingMark): void {
  const perf = globalThis.performance;
  const atMs = perf ? perf.now() : Date.now();
  try {
    perf?.mark?.(mark);
  } catch {
    // Ignore unsupported User Timing implementations
  }
  for (const listener of listeners) {
    try {
      listener({ mark, atMs });
    } catch {
      // Never let telemetry break auth flows
    }
  }
}

export function measureAuthTiming(
  name: string,
  startMark: AuthTimingMark,
  endMark: AuthTimingMark,
): number | null {
  const perf = globalThis.performance;
  if (!perf?.measure) return null;
  try {
    const entry = perf.measure(name, startMark, endMark);
    return entry && typeof entry.duration === 'number' ? entry.duration : null;
  } catch {
    return null;
  }
}

export function clearAuthTimingMarks(): void {
  const perf = globalThis.performance;
  try {
    perf?.clearMarks?.();
    perf?.clearMeasures?.();
  } catch {
    // Ignore
  }
}
