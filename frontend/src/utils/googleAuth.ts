/**
 * Lazy Google OAuth helpers backed by the official `@neon/auth` browser SDK.
 *
 * Security & privacy rules:
 * - Never import `@neon/auth` at module top level so normal startup, guest demo,
 *   offline mode, and email/password auth load zero OAuth code or scripts.
 * - Never read callback destinations from query params or untrusted input.
 * - Never log, store, or display tokens, verifier values, raw errors, or user identities.
 */

export const PENDING_GOOGLE_OAUTH_KEY = 'aura:oauth_pending';
export const PENDING_GOOGLE_OAUTH_TTL_MS = 10 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 60 * 1000;
export const NEON_SOCIAL_INIT_PATH_SUFFIX = '/sign-in/social/init';
export const ACCOUNT_NOT_LINKED_ERROR_CODE = 'account_not_linked';

export const OAUTH_CALLBACK_PARAMS = [
  'neon_auth_session_verifier',
  'error',
  'error_description',
  'error_uri',
  'code',
  'state',
] as const;

export interface PendingGoogleSpaceIntent {
  kind: 'new_space' | 'template';
  name: string;
}

export interface PendingGoogleOAuthRecord {
  active: true;
  intent: PendingGoogleSpaceIntent | null;
}

export type OAuthCallbackErrorCategory = 'account_not_linked';

export type OAuthCallbackInspection =
  | { kind: 'none' }
  | { kind: 'verifier' }
  | { kind: 'error'; cancelled: boolean; category?: OAuthCallbackErrorCategory }
  | { kind: 'incomplete' };

export function isAccountNotLinkedErrorCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    code.trim().toLowerCase() === ACCOUNT_NOT_LINKED_ERROR_CODE
  );
}

export interface NeonOAuthSdkResult<T> {
  data?: T | null;
  error?: {
    status?: number;
    code?: string;
    message?: string;
  } | null;
}

export interface NormalizedSdkHttpError {
  status?: number;
  code?: string;
}

function asHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 400 && value <= 599
    ? Math.trunc(value)
    : undefined;
}

function asErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Extracts HTTP status and provider error code from either a thrown
 * `@neon/auth` error (`AuthApiError` / `AuthError` carrying raw response fields
 * under `.error`) or a returned `{ error }` object, without exposing raw
 * server messages. Returns null for network or non-HTTP failures.
 */
export function extractSdkHttpError(err: unknown): NormalizedSdkHttpError | null {
  if (!err || typeof err !== 'object' || Array.isArray(err)) return null;
  const record = err as {
    status?: unknown;
    code?: unknown;
    error?: unknown;
  };
  const nested =
    record.error && typeof record.error === 'object' && !Array.isArray(record.error)
      ? (record.error as { status?: unknown; code?: unknown })
      : null;

  // Prefer raw response fields under `.error` attached by `@neon/auth`'s
  // createHttpResponseError over Supabase-normalized top-level fields.
  const status = asHttpStatus(nested?.status) ?? asHttpStatus(record.status);
  const code = asErrorCode(nested?.code) ?? asErrorCode(record.code);
  if (status === undefined) return null;
  return { status, code };
}

export interface NeonOAuthSdkClient {
  signIn: {
    social: (input: {
      provider: 'google';
      callbackURL: string;
      errorCallbackURL: string;
      disableRedirect: true;
      fetchOptions: { signal: AbortSignal };
    }) => Promise<NeonOAuthSdkResult<{ url?: string; redirect?: boolean }>>;
  };
  getSession: (options?: {
    fetchOptions?: {
      cache?: RequestCache;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
    };
  }) => Promise<
    NeonOAuthSdkResult<{
      session?: { token?: string | null } | null;
      user?: { id?: string; email?: string | null } | null;
    }>
  >;
}

export interface GoogleAuthDriver {
  enabled: boolean;
  loadClient: () => Promise<NeonOAuthSdkClient>;
  getOrigin: () => string | null;
}

export interface GoogleAuthEnv {
  VITE_GOOGLE_SIGN_IN?: string;
  VITE_OFFLINE_DEMO_MODE?: string;
  VITE_API_BASE_URL?: string;
  VITE_NEON_AUTH_URL?: string;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isGoogleSignInEnabled(env?: GoogleAuthEnv): boolean {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const source: GoogleAuthEnv = env ?? metaEnv ?? {};
  if (source.VITE_GOOGLE_SIGN_IN !== 'true') return false;
  if (source.VITE_OFFLINE_DEMO_MODE !== 'false') return false;
  if (!source.VITE_API_BASE_URL?.trim()) return false;
  const authUrl = source.VITE_NEON_AUTH_URL?.trim();
  if (!authUrl || !isValidHttpUrl(authUrl)) return false;
  return true;
}

/**
 * Fixed trusted callback destinations on the current app origin at the root path.
 * Never derives URLs from query parameters or user input.
 */
export function getTrustedOAuthCallbacks(origin: string): {
  callbackURL: string;
  errorCallbackURL: string;
} {
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Untrusted origin protocol.');
  }
  const rootUrl = new URL('/', parsed.origin).toString();
  return {
    callbackURL: rootUrl,
    errorCallbackURL: rootUrl,
  };
}

/**
 * Validates the redirect destination returned by Neon Auth's social sign-in
 * initiation endpoint. Permits only:
 * 1. HTTPS URLs on `https://accounts.google.com` (direct Google OAuth hop), or
 * 2. HTTPS URLs on the exact configured Neon Auth origin and exact
 *    `<auth-base-path>/sign-in/social/init` path (managed two-hop flow).
 *
 * Rejects relative URLs, protocol-relative URLs, non-HTTPS schemes, userinfo
 * (including empty `:@`), backslashes, arbitrary origins, mismatched ports,
 * dot-segments, encoded slashes, and unrelated paths.
 */
export function resolveGoogleOAuthRedirectUrl(
  rawUrl: string | undefined | null,
  neonAuthUrl?: string | null,
): URL | null {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl !== rawUrl.trim()) {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return null;
  }
  const structureMatch = /^https:\/\/([^/?#\\]+)([^?#]*)/i.exec(rawUrl);
  if (!structureMatch || structureMatch[1].includes('@')) {
    return null;
  }
  const rawPath = structureMatch[2];
  if (rawPath && !rawPath.startsWith('/')) {
    return null;
  }
  if (!URL.canParse(rawUrl)) {
    return null;
  }

  const destination = new URL(rawUrl);
  if (destination.protocol !== 'https:' || destination.username || destination.password) {
    return null;
  }

  if (destination.origin === 'https://accounts.google.com') {
    return destination;
  }

  const trimmedNeon = neonAuthUrl?.trim().replace(/\/+$/, '');
  if (!trimmedNeon || !URL.canParse(trimmedNeon)) {
    return null;
  }
  const neonBase = new URL(trimmedNeon);
  if (
    neonBase.protocol !== 'https:' ||
    neonBase.username ||
    neonBase.password ||
    neonBase.search ||
    neonBase.hash
  ) {
    return null;
  }
  if (destination.origin !== neonBase.origin) {
    return null;
  }

  const basePath = neonBase.pathname.replace(/\/+$/, '');
  const expectedPath = `${basePath}${NEON_SOCIAL_INIT_PATH_SUFFIX}`;
  if (rawPath !== expectedPath || destination.pathname !== expectedPath) {
    return null;
  }

  return destination;
}

function sanitizeIntent(raw: unknown): PendingGoogleSpaceIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as { kind?: unknown; name?: unknown };
  if (rec.kind !== 'new_space' && rec.kind !== 'template') return null;
  if (typeof rec.name !== 'string') return null;
  const name = rec.name.trim();
  if (!name || name.length > 120) return null;
  return { kind: rec.kind, name };
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function savePendingGoogleOAuth(
  intent?: PendingGoogleSpaceIntent | null,
  now = Date.now(),
  storage: Storage | null = getSessionStorage(),
): boolean {
  if (!storage) return false;
  try {
    const cleanIntent = sanitizeIntent(intent);
    const payload = {
      provider: 'google' as const,
      createdAt: now,
      ...(cleanIntent ? { intent: cleanIntent } : {}),
    };
    storage.setItem(PENDING_GOOGLE_OAUTH_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function clearPendingGoogleOAuth(
  storage: Storage | null = getSessionStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(PENDING_GOOGLE_OAUTH_KEY);
  } catch {
    // Ignore blocked storage
  }
}

/**
 * Reads, validates, and removes the tab-local pending Google OAuth record once.
 * Returns null when absent, blocked, malformed, or expired.
 */
export function consumePendingGoogleOAuth(
  now = Date.now(),
  storage: Storage | null = getSessionStorage(),
): PendingGoogleOAuthRecord | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(PENDING_GOOGLE_OAUTH_KEY);
    if (raw === null) return null;
    storage.removeItem(PENDING_GOOGLE_OAUTH_KEY);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as { provider?: unknown; createdAt?: unknown; intent?: unknown };
  if (rec.provider !== 'google') return null;
  if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) return null;
  if (rec.createdAt > now + MAX_CLOCK_SKEW_MS) return null;
  if (now - rec.createdAt > PENDING_GOOGLE_OAUTH_TTL_MS) return null;

  return {
    active: true,
    intent: sanitizeIntent(rec.intent),
  };
}

/**
 * Inspects URL search params for OAuth callback markers without returning raw
 * verifiers, codes, states, or provider error strings.
 */
export function inspectOAuthCallback(
  search = typeof window !== 'undefined' ? window.location.search : '',
): OAuthCallbackInspection {
  if (!search || search === '?') return { kind: 'none' };
  const params = new URLSearchParams(search);

  if (params.has('error')) {
    const rawCode = (params.get('error') ?? '').trim().toLowerCase();
    const cancelled =
      rawCode === 'access_denied' ||
      rawCode === 'cancelled' ||
      rawCode === 'canceled' ||
      rawCode === 'user_cancelled';
    if (isAccountNotLinkedErrorCode(rawCode)) {
      return { kind: 'error', cancelled: false, category: 'account_not_linked' };
    }
    return { kind: 'error', cancelled };
  }

  if (params.has('neon_auth_session_verifier')) {
    const verifier = (params.get('neon_auth_session_verifier') ?? '').trim();
    if (verifier.length > 0) {
      return { kind: 'verifier' };
    }
    return { kind: 'incomplete' };
  }

  if (params.has('code') || params.has('state')) {
    return { kind: 'incomplete' };
  }

  return { kind: 'none' };
}

/**
 * Strips known OAuth callback query parameters from browser history without
 * navigating away or disturbing unrelated query parameters or hash fragments.
 */
export function stripOAuthCallbackParams(
  win: {
    location: { href: string };
    history: { state: unknown; replaceState: (data: unknown, unused: string, url?: string | URL | null) => void };
  } | null = typeof window !== 'undefined' ? window : null,
): boolean {
  if (!win) return false;
  try {
    const url = new URL(win.location.href);
    let removed = false;
    for (const key of OAUTH_CALLBACK_PARAMS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        removed = true;
      }
    }
    if (!removed) return false;
    win.history.replaceState(win.history.state, '', url.toString());
    return true;
  } catch {
    return false;
  }
}

/**
 * Lazily imports the official `@neon/auth` SDK only when Google sign-in is
 * explicitly clicked or a verifier callback is being redeemed.
 */
export function createLazyGoogleAuthDriver(neonUrl?: string): GoogleAuthDriver {
  const trimmedUrl = neonUrl?.trim().replace(/\/+$/, '');
  const enabled = Boolean(
    trimmedUrl &&
      isValidHttpUrl(trimmedUrl) &&
      isGoogleSignInEnabled({
        VITE_GOOGLE_SIGN_IN: import.meta.env?.VITE_GOOGLE_SIGN_IN,
        VITE_OFFLINE_DEMO_MODE: import.meta.env?.VITE_OFFLINE_DEMO_MODE,
        VITE_API_BASE_URL: import.meta.env?.VITE_API_BASE_URL,
        VITE_NEON_AUTH_URL: trimmedUrl,
      }),
  );

  let clientPromise: Promise<NeonOAuthSdkClient> | null = null;

  return {
    enabled,
    getOrigin: () => (typeof window !== 'undefined' ? window.location.origin : null),
    loadClient: () => {
      if (!enabled || !trimmedUrl) {
        return Promise.reject(new Error('Google sign-in is disabled.'));
      }
      if (!clientPromise) {
        clientPromise = import('./googleAuthSdk')
          .then((mod) => mod.createGoogleAuthClient(trimmedUrl))
          .catch((err) => {
            clientPromise = null;
            throw err;
          });
      }
      return clientPromise;
    },
  };
}
