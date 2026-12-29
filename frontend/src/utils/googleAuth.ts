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
export const GOOGLE_OAUTH_POPUP_CHANNEL = 'aura:oauth_popup';
export const GOOGLE_OAUTH_POPUP_MESSAGE_TYPE = 'aura:google-oauth-result';
export const GOOGLE_OAUTH_POPUP_CALLBACK_PATH = '/google-auth-callback.html';
export const POPUP_ATTEMPT_ID_PATTERN = /^[0-9a-f]{32}$/;
const MAX_CLOCK_SKEW_MS = 60 * 1000;
const MOBILE_USER_AGENT_PATTERN =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;
const DESKTOP_POPUP_MIN_WIDTH_PX = 768;
export const NEON_SOCIAL_INIT_PATH_SUFFIX = '/sign-in/social/init';
export const NEON_SOCIAL_LINK_INIT_PATH_SUFFIX = '/link-social/init';
export const ACCOUNT_NOT_LINKED_ERROR_CODE = 'account_not_linked';
export const EMAIL_DOES_NOT_MATCH_ERROR_CODE = 'email_does_not_match';
export const ACCOUNT_ALREADY_LINKED_ERROR_CODE = 'account_already_linked_to_different_user';
export const UNABLE_TO_LINK_ACCOUNT_ERROR_CODE = 'unable_to_link_account';
export const TOKEN_EXPIRED_ERROR_CODE = 'token_expired';
export const INVALID_TOKEN_ERROR_CODE = 'invalid_token';
export const EMAIL_NOT_VERIFIED_ERROR_CODE = 'email_not_verified';

export const OAUTH_CALLBACK_PARAMS = [
  'neon_auth_session_verifier',
  'error',
  'error_description',
  'error_uri',
  'code',
  'state',
  'token',
] as const;

export type GoogleOAuthFlow = 'signin' | 'link';

export interface PendingGoogleSpaceIntent {
  kind: 'new_space' | 'template';
  name: string;
}

export type PendingGoogleOAuthRecord =
  | {
      active: true;
      action: 'signin';
      intent: PendingGoogleSpaceIntent | null;
    }
  | {
      active: true;
      action: 'link';
      subjectHash: string;
      intent: null;
    };

export type OAuthCallbackErrorCategory =
  | 'account_not_linked'
  | 'email_does_not_match'
  | 'account_already_linked_to_different_user'
  | 'unable_to_link_account'
  | 'token_expired'
  | 'invalid_token'
  | 'email_not_verified';

export type OAuthCallbackInspection =
  | { kind: 'none' }
  | { kind: 'verifier' }
  | { kind: 'error'; cancelled: boolean; category?: OAuthCallbackErrorCategory }
  | { kind: 'incomplete' };

export type GooglePopupOutcome =
  | { outcome: 'complete' }
  | { outcome: 'cancelled' }
  | { outcome: 'incomplete' }
  | { outcome: 'error'; category?: OAuthCallbackErrorCategory };

export function generateGoogleOAuthAttemptId(): string | null {
  if (!globalThis.crypto?.getRandomValues) return null;
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

/**
 * Fixed trusted callback destinations on the current app origin for desktop
 * Google sign-in popups. Binds only a random hex attempt identifier; never
 * reads callback URLs from query parameters or untrusted input.
 */
export function getTrustedPopupOAuthCallbacks(
  origin: string,
  attemptId: string,
): { callbackURL: string; errorCallbackURL: string } {
  if (!POPUP_ATTEMPT_ID_PATTERN.test(attemptId)) {
    throw new Error('Invalid OAuth popup attempt identifier.');
  }
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Untrusted origin protocol.');
  }
  const callback = new URL(GOOGLE_OAUTH_POPUP_CALLBACK_PATH, parsed.origin);
  callback.searchParams.set('attempt', attemptId);
  const url = callback.toString();
  return {
    callbackURL: url,
    errorCallbackURL: url,
  };
}

/**
 * Strictly validates a same-origin BroadcastChannel completion message for the
 * active desktop popup attempt. Ignores all extra fields so untrusted data can
 * never supply user identity, tokens, drafts, or raw error strings.
 */
export function parseGooglePopupMessage(
  data: unknown,
  expectedAttemptId: string,
): GooglePopupOutcome | null {
  if (!POPUP_ATTEMPT_ID_PATTERN.test(expectedAttemptId)) return null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const rec = data as {
    type?: unknown;
    attemptId?: unknown;
    outcome?: unknown;
    category?: unknown;
  };
  if (rec.type !== GOOGLE_OAUTH_POPUP_MESSAGE_TYPE) return null;
  if (rec.attemptId !== expectedAttemptId) return null;
  if (rec.outcome === 'complete') return { outcome: 'complete' };
  if (rec.outcome === 'cancelled') return { outcome: 'cancelled' };
  if (rec.outcome === 'incomplete') return { outcome: 'incomplete' };
  if (rec.outcome === 'error') {
    const category = classifyOAuthErrorCategory(rec.category);
    return category ? { outcome: 'error', category } : { outcome: 'error' };
  }
  return null;
}

export interface DesktopPopupSupportEnv {
  windowObj?: {
    open?: unknown;
    BroadcastChannel?: unknown;
    innerWidth?: number;
    matchMedia?: (query: string) => { matches: boolean };
  };
  navigatorObj?: {
    userAgent?: string;
    userAgentData?: { mobile?: boolean };
  };
  cryptoObj?: {
    getRandomValues?: unknown;
  };
}

/**
 * Conservative eligibility check for desktop Google sign-in popups.
 * Returns false on mobile/touch-only/narrow viewports or when BroadcastChannel,
 * window.open, or crypto.getRandomValues are unavailable so callers fall back
 * cleanly to the existing full-page redirect flow.
 */
export function isDesktopGooglePopupSupported(env?: DesktopPopupSupportEnv): boolean {
  const win =
    env?.windowObj ??
    (typeof window !== 'undefined'
      ? (window as DesktopPopupSupportEnv['windowObj'])
      : undefined);
  if (!win) return false;
  if (typeof win.open !== 'function') return false;
  if (typeof win.BroadcastChannel !== 'function') return false;
  const cryptoObj = env?.cryptoObj ?? globalThis.crypto;
  if (typeof cryptoObj?.getRandomValues !== 'function') return false;

  const nav =
    env?.navigatorObj ??
    (typeof navigator !== 'undefined'
      ? (navigator as DesktopPopupSupportEnv['navigatorObj'])
      : undefined);
  if (nav?.userAgentData?.mobile === true) return false;
  if (typeof nav?.userAgent === 'string' && MOBILE_USER_AGENT_PATTERN.test(nav.userAgent)) {
    return false;
  }
  if (typeof win.matchMedia === 'function') {
    try {
      const coarseOnly =
        win.matchMedia('(pointer: coarse)').matches &&
        !win.matchMedia('(any-pointer: fine)').matches;
      if (coarseOnly) return false;
    } catch {
      // Ignore matchMedia errors on restricted environments.
    }
  }
  if (
    typeof win.innerWidth === 'number' &&
    Number.isFinite(win.innerWidth) &&
    win.innerWidth > 0 &&
    win.innerWidth < DESKTOP_POPUP_MIN_WIDTH_PX
  ) {
    return false;
  }
  return true;
}

export function buildGoogleOAuthPopupFeatures(
  win?: { screenX?: number; screenY?: number; outerWidth?: number; outerHeight?: number },
): string {
  const target = win ?? (typeof window !== 'undefined' ? window : {});
  const width = 500;
  const height = 640;
  const screenX = typeof target.screenX === 'number' && Number.isFinite(target.screenX) ? target.screenX : 0;
  const screenY = typeof target.screenY === 'number' && Number.isFinite(target.screenY) ? target.screenY : 0;
  const outerW = typeof target.outerWidth === 'number' && target.outerWidth > 0 ? target.outerWidth : width;
  const outerH = typeof target.outerHeight === 'number' && target.outerHeight > 0 ? target.outerHeight : height;
  const left = Math.max(0, Math.round(screenX + (outerW - width) / 2));
  const top = Math.max(0, Math.round(screenY + (outerH - height) / 2));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`;
}

export function isAccountNotLinkedErrorCode(code: unknown): boolean {
  return (
    typeof code === 'string' &&
    code.trim().toLowerCase() === ACCOUNT_NOT_LINKED_ERROR_CODE
  );
}

export function classifyOAuthErrorCategory(
  code: unknown,
): OAuthCallbackErrorCategory | undefined {
  if (typeof code !== 'string') return undefined;
  const normalized = code.trim().toLowerCase();
  if (normalized === ACCOUNT_NOT_LINKED_ERROR_CODE) return 'account_not_linked';
  if (normalized === EMAIL_DOES_NOT_MATCH_ERROR_CODE) return 'email_does_not_match';
  if (normalized === ACCOUNT_ALREADY_LINKED_ERROR_CODE) {
    return 'account_already_linked_to_different_user';
  }
  if (normalized === UNABLE_TO_LINK_ACCOUNT_ERROR_CODE) return 'unable_to_link_account';
  if (normalized === TOKEN_EXPIRED_ERROR_CODE) return 'token_expired';
  if (normalized === INVALID_TOKEN_ERROR_CODE) return 'invalid_token';
  if (normalized === EMAIL_NOT_VERIFIED_ERROR_CODE) return 'email_not_verified';
  return undefined;
}

const SUBJECT_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Computes a one-way SHA-256 hex digest of an authenticated subject ID so
 * tab-local OAuth link state can verify callback subject binding without
 * storing raw user identifiers in sessionStorage.
 */
export async function hashSubjectForBinding(subject: string): Promise<string | null> {
  if (typeof subject !== 'string') return null;
  const trimmed = subject.trim();
  if (!trimmed) return null;
  if (!globalThis.crypto?.subtle) return null;
  try {
    const encoded = new TextEncoder().encode(trimmed);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  } catch {
    return null;
  }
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
  linkSocial: (input: {
    provider: 'google';
    callbackURL: string;
    errorCallbackURL: string;
    disableRedirect: true;
    fetchOptions: { signal: AbortSignal; credentials: RequestCredentials };
  }) => Promise<NeonOAuthSdkResult<{ url?: string; redirect?: boolean }>>;
  listAccounts: (options?: {
    fetchOptions?: {
      cache?: RequestCache;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
    };
  }) => Promise<
    NeonOAuthSdkResult<
      Array<{
        id?: string;
        providerId?: string;
      }>
    >
  >;
  emailOtp?: {
    sendVerificationOtp: (input: {
      email: string;
      type: 'email-verification';
      fetchOptions?: {
        cache?: RequestCache;
        credentials?: RequestCredentials;
        signal?: AbortSignal;
      };
    }) => Promise<NeonOAuthSdkResult<{ success?: boolean }>>;
    verifyEmail: (input: {
      email: string;
      otp: string;
      fetchOptions?: {
        cache?: RequestCache;
        credentials?: RequestCredentials;
        signal?: AbortSignal;
      };
    }) => Promise<
      NeonOAuthSdkResult<{
        status?: boolean;
        token?: string | null;
        user?: { id?: string; email?: string | null; emailVerified?: boolean } | null;
      }>
    >;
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
      user?: {
        id?: string;
        email?: string | null;
        emailVerified?: boolean;
        name?: string | null;
      } | null;
    }>
  >;
}

export interface GoogleAuthDriver {
  enabled: boolean;
  loadClient: () => Promise<NeonOAuthSdkClient>;
  getOrigin: () => string | null;
}

export type AuthMode = 'managed' | 'self_hosted';

export interface GoogleAuthEnv {
  VITE_AUTH_MODE?: string;
  VITE_EMAIL_PASSWORD_SIGN_IN?: string;
  VITE_GOOGLE_SIGN_IN?: string;
  VITE_OFFLINE_DEMO_MODE?: string;
  VITE_API_BASE_URL?: string;
  VITE_NEON_AUTH_URL?: string;
}

export function getAuthMode(env?: GoogleAuthEnv): AuthMode {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const source: GoogleAuthEnv = env ?? metaEnv ?? {};
  return source.VITE_AUTH_MODE === 'self_hosted' ? 'self_hosted' : 'managed';
}

export function isEmailPasswordEnabled(env?: GoogleAuthEnv): boolean {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const source: GoogleAuthEnv = env ?? metaEnv ?? {};
  return source.VITE_EMAIL_PASSWORD_SIGN_IN !== 'false';
}

export function resolveAuthBaseUrl(
  rawUrl?: string,
  env?: GoogleAuthEnv,
  origin?: string | null,
): string | undefined {
  const trimmed = rawUrl?.trim().replace(/\/+$/, '');
  const mode = getAuthMode(env);
  if (trimmed) {
    if (isValidHttpUrl(trimmed)) return trimmed;
    if (mode === 'self_hosted' && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      const baseOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : null);
      if (baseOrigin && isValidHttpUrl(baseOrigin)) {
        return `${baseOrigin.replace(/\/+$/, '')}${trimmed}`;
      }
    }
    return undefined;
  }
  if (mode === 'self_hosted') {
    const baseOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : null);
    if (baseOrigin && isValidHttpUrl(baseOrigin)) {
      return `${baseOrigin.replace(/\/+$/, '')}/api/auth`;
    }
  }
  return undefined;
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
  const authUrl = resolveAuthBaseUrl(source.VITE_NEON_AUTH_URL, source);
  if (!authUrl || !isValidHttpUrl(authUrl)) return false;
  return true;
}

export function isEmailVerificationEnabled(env?: GoogleAuthEnv): boolean {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const source: GoogleAuthEnv = env ?? metaEnv ?? {};
  if (source.VITE_OFFLINE_DEMO_MODE !== 'false') return false;
  if (source.VITE_EMAIL_PASSWORD_SIGN_IN === 'false') return false;
  if (!source.VITE_API_BASE_URL?.trim()) return false;
  const authUrl = resolveAuthBaseUrl(source.VITE_NEON_AUTH_URL, source);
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
  flow: GoogleOAuthFlow = 'signin',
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
  const allowedPaths =
    flow === 'link'
      ? [
          `${basePath}${NEON_SOCIAL_INIT_PATH_SUFFIX}`,
          `${basePath}${NEON_SOCIAL_LINK_INIT_PATH_SUFFIX}`,
        ]
      : [`${basePath}${NEON_SOCIAL_INIT_PATH_SUFFIX}`];
  if (!allowedPaths.includes(rawPath) || !allowedPaths.includes(destination.pathname)) {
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
      action: 'signin' as const,
      createdAt: now,
      ...(cleanIntent ? { intent: cleanIntent } : {}),
    };
    storage.setItem(PENDING_GOOGLE_OAUTH_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function savePendingGoogleLink(
  subjectHash: string,
  now = Date.now(),
  storage: Storage | null = getSessionStorage(),
): boolean {
  if (!storage || !SUBJECT_HASH_PATTERN.test(subjectHash)) return false;
  try {
    const payload = {
      provider: 'google' as const,
      action: 'link' as const,
      createdAt: now,
      subjectHash,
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
  const rec = parsed as {
    provider?: unknown;
    action?: unknown;
    createdAt?: unknown;
    intent?: unknown;
    subjectHash?: unknown;
  };
  if (rec.provider !== 'google') return null;
  if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) return null;
  if (rec.createdAt > now + MAX_CLOCK_SKEW_MS) return null;
  if (now - rec.createdAt > PENDING_GOOGLE_OAUTH_TTL_MS) return null;

  if (rec.action === 'link') {
    if (typeof rec.subjectHash !== 'string' || !SUBJECT_HASH_PATTERN.test(rec.subjectHash)) {
      return null;
    }
    return {
      active: true,
      action: 'link',
      subjectHash: rec.subjectHash,
      intent: null,
    };
  }
  if (rec.action !== undefined && rec.action !== 'signin') return null;

  return {
    active: true,
    action: 'signin',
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
    const category = classifyOAuthErrorCategory(rawCode);
    if (category) {
      return { kind: 'error', cancelled: false, category };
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

  if (params.has('code') || params.has('state') || params.has('token')) {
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

let sharedSdkUrl: string | null = null;
let sharedSdkPromise: Promise<NeonOAuthSdkClient> | null = null;

function loadSharedNeonAuthSdk(trimmedUrl: string): Promise<NeonOAuthSdkClient> {
  if (!sharedSdkPromise || sharedSdkUrl !== trimmedUrl) {
    sharedSdkUrl = trimmedUrl;
    sharedSdkPromise = import('./googleAuthSdk')
      .then((mod) => mod.createGoogleAuthClient(trimmedUrl))
      .catch((err) => {
        if (sharedSdkUrl === trimmedUrl) {
          sharedSdkPromise = null;
        }
        throw err;
      });
  }
  return sharedSdkPromise;
}

/**
 * Lazily imports the official `@neon/auth` SDK only when Google sign-in is
 * explicitly clicked or a verifier callback is being redeemed.
 */
export function createLazyGoogleAuthDriver(neonUrl?: string): GoogleAuthDriver {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const trimmedUrl = resolveAuthBaseUrl(neonUrl, metaEnv);
  const enabled = Boolean(
    trimmedUrl &&
      isValidHttpUrl(trimmedUrl) &&
      isGoogleSignInEnabled({
        VITE_AUTH_MODE: metaEnv?.VITE_AUTH_MODE,
        VITE_EMAIL_PASSWORD_SIGN_IN: metaEnv?.VITE_EMAIL_PASSWORD_SIGN_IN,
        VITE_GOOGLE_SIGN_IN: metaEnv?.VITE_GOOGLE_SIGN_IN,
        VITE_OFFLINE_DEMO_MODE: metaEnv?.VITE_OFFLINE_DEMO_MODE,
        VITE_API_BASE_URL: metaEnv?.VITE_API_BASE_URL,
        VITE_NEON_AUTH_URL: trimmedUrl,
      }),
  );

  return {
    enabled,
    getOrigin: () => (typeof window !== 'undefined' ? window.location.origin : null),
    loadClient: () => {
      if (!enabled || !trimmedUrl) {
        return Promise.reject(new Error('Google sign-in is disabled.'));
      }
      return loadSharedNeonAuthSdk(trimmedUrl);
    },
  };
}

/**
 * Lazily imports the official `@neon/auth` SDK for user-initiated email
 * verification actions in any live environment (independent of Google OAuth).
 */
export function createLazyEmailAuthDriver(neonUrl?: string): GoogleAuthDriver {
  const metaEnv = import.meta.env as GoogleAuthEnv | undefined;
  const trimmedUrl = resolveAuthBaseUrl(neonUrl, metaEnv);
  const enabled = Boolean(
    trimmedUrl &&
      isValidHttpUrl(trimmedUrl) &&
      isEmailVerificationEnabled({
        VITE_AUTH_MODE: metaEnv?.VITE_AUTH_MODE,
        VITE_EMAIL_PASSWORD_SIGN_IN: metaEnv?.VITE_EMAIL_PASSWORD_SIGN_IN,
        VITE_OFFLINE_DEMO_MODE: metaEnv?.VITE_OFFLINE_DEMO_MODE,
        VITE_API_BASE_URL: metaEnv?.VITE_API_BASE_URL,
        VITE_NEON_AUTH_URL: trimmedUrl,
      }),
  );

  return {
    enabled,
    getOrigin: () => (typeof window !== 'undefined' ? window.location.origin : null),
    loadClient: () => {
      if (!enabled || !trimmedUrl) {
        return Promise.reject(new Error('Email verification is disabled.'));
      }
      return loadSharedNeonAuthSdk(trimmedUrl);
    },
  };
}
