import { HttpAuraApiClient, type AuraApiClient } from './client';

let singletonClient: AuraApiClient | null = null;
let singletonPromise: Promise<AuraApiClient> | null = null;

export function isOfflineDemoConfigured(): boolean {
  const offlineFlag = import.meta.env?.VITE_OFFLINE_DEMO_MODE;
  const apiBaseUrl = import.meta.env?.VITE_API_BASE_URL as string | undefined;
  return offlineFlag !== 'false' || !apiBaseUrl?.trim();
}

/**
 * Synchronously returns the live HTTP client when configured, or null if the
 * offline fixture adapter must be dynamically loaded.
 */
export function getLiveAuraApiClient(): AuraApiClient | null {
  if (isOfflineDemoConfigured()) return null;
  if (!singletonClient) {
    const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string).trim();
    singletonClient = new HttpAuraApiClient(apiBaseUrl);
  }
  return singletonClient;
}

/**
 * Resolves the singleton API client without bundling `mockAdapter`, `samplePdfs`,
 * or `pdf-lib` into the live production entry chunk.
 */
export function loadAuraApiClient(): Promise<AuraApiClient> {
  const live = getLiveAuraApiClient();
  if (live) return Promise.resolve(live);
  if (!singletonPromise) {
    singletonPromise = import('./mockAdapter').then((mod) => {
      if (!singletonClient) {
        singletonClient = new mod.OfflineDemoApiClient();
      }
      return singletonClient;
    });
  }
  return singletonPromise;
}
