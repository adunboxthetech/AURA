import { useEffect, useState } from 'react';

/** Keep retry actions unavailable for the server's Retry-After interval. */
export function useRetryDelay(error?: { retryAfterSeconds?: number } | null) {
  const [elapsed, setElapsed] = useState<typeof error>();
  useEffect(() => {
    if (!error?.retryAfterSeconds) return;
    const timer = setTimeout(() => setElapsed(error), error.retryAfterSeconds * 1000);
    return () => clearTimeout(timer);
  }, [error]);
  return Boolean(error?.retryAfterSeconds && error !== elapsed);
}
