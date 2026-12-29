import { RESERVED_DEMO_OWNER_ID } from './constants';
import { persist, reusable, type Job, type Plan } from './resume';
import { markAuthTiming } from '../utils/authTiming';
import {
  createLazyEmailAuthDriver,
  createLazyGoogleAuthDriver,
  extractSdkHttpError,
  getAuthMode,
  getTrustedOAuthCallbacks,
  getTrustedPopupOAuthCallbacks,
  hashSubjectForBinding,
  isAccountNotLinkedErrorCode,
  isEmailPasswordEnabled,
  resolveAuthBaseUrl,
  resolveGoogleOAuthRedirectUrl,
  stripOAuthCallbackParams,
  type AuthMode,
  type GoogleAuthDriver,
  type NeonOAuthSdkClient,
  type NormalizedSdkHttpError,
} from '../utils/googleAuth';
import { MAX_UPLOAD_PARTS, partConcurrency, partCount, transportBody } from './uploadTransport';
import type {
  ApiErrorBody,
  AuditSummary,
  AuthSessionResponse,
  Conversation,
  CreateAuditAccepted,
  CreateAuditRequestBody,
  CurriculumAudit,
  DemoSessionResponse,
  DocType,
  HealthResponse,
  MessagesPageResponse,
  QuestionRequestBody,
  QuestionSseEvent,
  SourceDeleteAccepted,
  SourceDocument,
  Workspace,
} from '../types/contracts';
import {
  normalizeVerifiedDisplayName,
  validateDisplayNameInput,
} from '../utils/displayName';
import { parseSseBuffer } from '../utils/validation';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId: string;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    body: ApiErrorBody,
    retryAfterSeconds?: number,
  ) {
    super(body.message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = body.code;
    this.retryable = body.retryable;
    this.requestId = body.request_id;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = body.details;
  }
}

export type UploadPhase = 'uploading' | 'processing';

/**
 * Treat HTTP 412 (Precondition Failed on `If-None-Match: *`) as committed only
 * after a prior attempt on the same ticket-scoped URL (retry or resumed ticket),
 * since storage already holds that exact key and `/finish` re-verifies bytes + SHA-256.
 */
export function isPartUploadCommitted(
  status: number,
  attempt: number,
  resumed: boolean,
): boolean {
  if (status >= 200 && status < 300) return true;
  return status === 412 && (attempt > 0 || resumed);
}

export interface UploadProgress {
  bytesUploaded?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  etaSeconds?: number;
  part?: number;
  totalParts?: number;
  retrying?: boolean;
}

export interface UploadSourceOptions {
  resume?: Job;
  onUploadPhase?: (phase: UploadPhase, percent?: number, progress?: UploadProgress) => void;
  /** Optional offline demo simulation hint (ignored by live HTTP backend). */
  simulateOcrPages?: number;
  simulateFailure?: boolean;
}

export type SpacesLoadResult =
  | { status: 'ok'; items: Workspace[] }
  | { status: 'unauthenticated'; code?: string; message?: string }
  | {
      status: 'error';
      code: string;
      message: string;
      retryable: boolean;
      retryAfterSeconds?: number;
      httpStatus?: number;
    };

export type AuthIntent =
  | { kind: 'restore' }
  | { kind: 'google_callback' }
  | { kind: 'signin'; email: string; password: string }
  | { kind: 'signup'; email: string; password: string; name?: string };

export type GoogleSignInStartResult =
  | { ok: true }
  | {
      ok: false;
      error?: {
        code: string;
        message: string;
        retryable: boolean;
        retryAfterSeconds?: number;
      };
      superseded?: boolean;
    };

export type GoogleSignInPopupPrepareResult =
  | { ok: true; url: string }
  | Exclude<GoogleSignInStartResult, { ok: true }>;

export type LinkedAccountsResult =
  | { status: 'ok'; providers: string[] }
  | { status: 'unsupported'; message: string }
  | { status: 'unauthenticated'; message: string }
  | {
      status: 'error';
      code: string;
      message: string;
      retryable: boolean;
      retryAfterSeconds?: number;
    };

export type EmailVerificationActionResult =
  | { ok: true; message: string; sessionCreated?: boolean }
  | {
      ok: false;
      code: string;
      message: string;
      retryable: boolean;
      retryAfterSeconds?: number;
      superseded?: boolean;
    };

export type EmailVerificationStatusResult =
  | { status: 'ok'; emailVerified: boolean }
  | { status: 'unsupported'; message: string }
  | { status: 'unauthenticated'; message: string }
  | {
      status: 'error';
      code: string;
      message: string;
      retryable: boolean;
    };

export interface AuthenticateOptions {
  signal?: AbortSignal;
  attemptId?: number;
  /**
   * Called strictly on a fresh self-hosted `/get-session` response confirming a
   * cookie-backed session + matching user ID before backend verification settles.
   * Must not be used to derive user identity or expose private data/actions.
   */
  onFreshCookieSession?: () => void;
}

export type AuthAttemptResult =
  | { status: 'guest' }
  | { status: 'verification_required'; message: string }
  | {
      status: 'error';
      code: string;
      message: string;
      retryable: boolean;
      retryAfterSeconds?: number;
      httpStatus?: number;
      /** True when email/password submission succeeded, so recovery should only re-check session. */
      credentialsAccepted?: boolean;
      superseded?: boolean;
    }
  | {
      status: 'verified';
      session: AuthSessionResponse;
      /** Already-dispatched workspace list promise, settled into SpacesLoadResult immediately. */
      spaces: Promise<SpacesLoadResult>;
      attemptId: number;
      /** False when an opaque Google callback could not verify a bound user subject. */
      allowDraftResume?: boolean;
      /** Optional email verification status read directly from the account service. */
      emailVerified?: boolean | null;
    };

export interface GetWorkspaceOptions {
  signal?: AbortSignal;
}

export interface AuraApiClient {
  readonly isOfflineDemo: boolean;

  onSessionEnded?: () => void;

  /* Health & Sessions */
  getHealth(): Promise<HealthResponse>;
  getDemoSession(signal?: AbortSignal): Promise<DemoSessionResponse>;
  getAuthSession(): Promise<AuthSessionResponse | null>;

  /* Unified parallel auth + spaces operation */
  authenticate(intent: AuthIntent, options?: AuthenticateOptions): Promise<AuthAttemptResult>;

  /* Optional Google OAuth (lazy SDK, opt-in via VITE_GOOGLE_SIGN_IN=true) */
  getAuthMode?(): AuthMode;
  isEmailPasswordEnabled?(): boolean;
  isGoogleSignInEnabled(): boolean;
  startGoogleSignIn(options?: { signal?: AbortSignal }): Promise<GoogleSignInStartResult>;
  prepareGoogleSignInPopup?(options: {
    attemptId: string;
    signal?: AbortSignal;
    background?: boolean;
  }): Promise<GoogleSignInPopupPrepareResult>;
  listLinkedAccounts(options?: { signal?: AbortSignal }): Promise<LinkedAccountsResult>;
  startGoogleAccountLink(options?: { signal?: AbortSignal }): Promise<GoogleSignInStartResult>;

  /* Email verification (lazy SDK, live mode) */
  isEmailVerificationEnabled(): boolean;
  getEmailVerificationStatus(options?: { signal?: AbortSignal }): Promise<EmailVerificationStatusResult>;
  sendEmailVerificationCode(
    email: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult>;
  verifyEmailCode(
    email: string,
    otp: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult>;

  /* Optional self-hosted password recovery (email OTP, zero extra startup requests) */
  requestPasswordResetCode?(
    email: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult>;
  resetPasswordWithCode?(
    email: string,
    otp: string,
    newPassword: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult>;

  /* Account client boundary (retained for direct callers / tests) */
  signInWithEmail(email: string, password: string): Promise<AuthSessionResponse>;
  signUpWithEmail(email: string, password: string, name?: string): Promise<AuthSessionResponse>;
  updateDisplayName?(
    name: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult & { name?: string }>;
  clearLocalSession?(): void;
  signOut(): Promise<void>;

  /* Workspaces */
  listWorkspaces(signal?: AbortSignal): Promise<{ items: Workspace[] }>;
  createWorkspace(name: string): Promise<Workspace>;
  getWorkspace(workspaceId: string, options?: GetWorkspaceOptions): Promise<Workspace>;
  renameWorkspace(workspaceId: string, name: string): Promise<Workspace>;
  deleteWorkspace(workspaceId: string): Promise<void>;

  /* Sources */
  listSources(workspaceId: string, wait?: boolean): Promise<{ items: SourceDocument[] }>;
  getSource(workspaceId: string, sourceId: string): Promise<SourceDocument>;
  uploadSource(
    workspaceId: string,
    file: File,
    docType: DocType,
    options?: UploadSourceOptions,
  ): Promise<SourceDocument>;
  retrySource(workspaceId: string, sourceId: string): Promise<SourceDocument>;
  deleteSource(workspaceId: string, sourceId: string): Promise<SourceDeleteAccepted>;
  getSourceFileData(workspaceId: string, sourceId: string): Promise<Uint8Array>;
  getUserQuotaUsage(): Promise<{ sourceCount: number; storageBytes: number }>;

  /* Conversations & Messages */
  listConversations(workspaceId: string): Promise<{ items: Conversation[] }>;
  createConversation(workspaceId: string, title?: string | null): Promise<Conversation>;
  deleteConversation(workspaceId: string, conversationId: string): Promise<void>;
  listMessages(
    workspaceId: string,
    conversationId: string,
    params?: { limit?: number; before?: string },
  ): Promise<MessagesPageResponse>;
  deleteUserMessage(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void>;

  /* Q&A SSE Stream */
  streamQuestion(
    workspaceId: string,
    body: QuestionRequestBody,
    onEvent: (event: QuestionSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void>;

  /* Curriculum Audit */
  listCurriculumAudits(workspaceId: string): Promise<{ items: AuditSummary[] }>;
  getCurriculumAudit(workspaceId: string, auditId: string): Promise<CurriculumAudit>;
  createCurriculumAudit(
    workspaceId: string,
    body: CreateAuditRequestBody,
  ): Promise<CreateAuditAccepted>;
}

export function workspaceUsage(workspaces: readonly Workspace[]) {
  return workspaces.reduce(
    (usage, workspace) => {
      if (!workspace.is_demo) {
        usage.sourceCount += workspace.source_count;
        usage.storageBytes += workspace.storage_used_bytes;
      }
      return usage;
    },
    { sourceCount: 0, storageBytes: 0 },
  );
}

function isJwt(token: unknown): token is string {
  return typeof token === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);
}

/** Decode the `sub` claim from a JWT's base64url payload without external dependencies. */
export function extractJwtSub(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as { sub?: unknown };
    return typeof payload?.sub === 'string' && payload.sub.length > 0 ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Decode the `exp` claim (milliseconds since epoch) from a JWT payload without external dependencies. */
export function extractJwtExpMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as { exp?: unknown };
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

const JWT_EXPIRY_SKEW_MS = 30_000;

function isJwtExpiredSoon(token: string, nowMs = Date.now()): boolean {
  const expMs = extractJwtExpMs(token);
  // Tokens without an `exp` claim (e.g. opaque test fixtures) defer validation to the backend.
  if (expMs === null) return false;
  return expMs - JWT_EXPIRY_SKEW_MS <= nowMs;
}

const AUTH_FETCH_TIMEOUT_MS = 15_000;
const BACKEND_STARTUP_TIMEOUT_MS = 25_000;

type JwtAcquireOutcome =
  | {
      status: 'ok';
      token: string;
      sessionConfirmed?: boolean;
      sessionUserProfile?: { userId: string; name: string };
    }
  | { status: 'unauthenticated' }
  | { status: 'superseded' }
  | {
      status: 'error';
      code: string;
      message: string;
      retryable: boolean;
      httpStatus?: number;
      retryAfterSeconds?: number;
    };

type FetchApiInit = RequestInit & {
  bodyFactory?: () => BodyInit;
  onUploadPhase?: UploadSourceOptions['onUploadPhase'];
  /** Explicitly skip Authorization header and token refresh for public demo reads. */
  public?: boolean;
  /** Pin this request to a specific bearer + generation (used for parallel auth dispatch). */
  expectedToken?: string;
  expectedGeneration?: number;
  /** Per-attempt timeout (covers headers and body; resets on 401 refresh replay). */
  timeoutMs?: number;
  /** Internal cleanup callback supplied by requestJson to keep timeout active through body read. */
  onAttemptTimeoutCreated?: (timeout: TimeoutController | null) => void;
  /** Optional observer notified when 401 refresh fails transiently instead of unauthenticated. */
  onRefreshError?: (outcome: Extract<JwtAcquireOutcome, { status: 'error' }>) => void;
};

function parseRetryAfterHeader(headers: Headers): number | undefined {
  const raw = headers.get('Retry-After');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function isTimeoutError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'TimeoutError');
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

interface TimeoutController {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

function createTimeoutController(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): TimeoutController {
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort(new DOMException('Request timed out.', 'TimeoutError'));
  }, timeoutMs);

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      controller.abort(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

function hasConfirmedCookieSessionPayload(parsed: unknown, jwtSub: string | null): boolean {
  if (!jwtSub || jwtSub === RESERVED_DEMO_OWNER_ID) return false;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as { session?: unknown; user?: unknown };
  if (!record.session || typeof record.session !== 'object' || Array.isArray(record.session)) {
    return false;
  }
  if (!record.user || typeof record.user !== 'object' || Array.isArray(record.user)) {
    return false;
  }
  const user = record.user as { id?: unknown; emailVerified?: unknown };
  if (typeof user.id !== 'string') return false;
  const userId = user.id.trim();
  if (!userId || userId === RESERVED_DEMO_OWNER_ID || userId !== jwtSub) {
    return false;
  }
  if (user.emailVerified === false) return false;
  return true;
}

function extractVerifiedSessionProfile(
  parsed: unknown,
  expectedUserId: string | null,
): { userId: string; name: string } | null {
  if (!expectedUserId || expectedUserId === RESERVED_DEMO_OWNER_ID) return null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as { user?: unknown };
  if (!record.user || typeof record.user !== 'object' || Array.isArray(record.user)) {
    return null;
  }
  const user = record.user as { id?: unknown; name?: unknown; email?: unknown };
  if (typeof user.id !== 'string') return null;
  const userId = user.id.trim();
  if (!userId || userId === RESERVED_DEMO_OWNER_ID || userId !== expectedUserId) {
    return null;
  }
  const email = typeof user.email === 'string' ? user.email : null;
  const name = normalizeVerifiedDisplayName(user.name, email);
  if (!name) return null;
  return { userId, name };
}

function mergeVerifiedSessionUser(
  session: AuthSessionResponse,
  token: string,
  candidateProfile: { userId: string; name: string } | null,
): AuthSessionResponse {
  const jwtSub = extractJwtSub(token);
  const candidateName =
    candidateProfile &&
    jwtSub &&
    jwtSub !== RESERVED_DEMO_OWNER_ID &&
    candidateProfile.userId === session.user.id &&
    jwtSub === session.user.id
      ? normalizeVerifiedDisplayName(candidateProfile.name, session.user.email)
      : null;
  const backendName = normalizeVerifiedDisplayName(session.user.name, session.user.email);
  const resolvedName = candidateName ?? backendName;
  if (resolvedName) {
    return {
      ...session,
      user: {
        ...session.user,
        name: resolvedName,
      },
    };
  }
  if ('name' in session.user) {
    const { name: _discarded, ...rest } = session.user;
    return { ...session, user: rest };
  }
  return session;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = AUTH_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const timeout = createTimeoutController(init.signal, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: timeout.signal });
  } catch (err) {
    if (timeout.timedOut()) {
      throw new DOMException('Request timed out.', 'TimeoutError');
    }
    throw err;
  } finally {
    timeout.cleanup();
  }
}

function classifyHttpError(
  status: number,
  retryAfterSeconds?: number,
): Extract<JwtAcquireOutcome, { status: 'error' }> {
  if (status === 429) {
    return {
      status: 'error',
      code: 'AUTH_RATE_LIMITED',
      message: 'Too many requests right now. Please wait a moment and try again.',
      retryable: true,
      httpStatus: 429,
      retryAfterSeconds,
    };
  }
  if (status >= 500) {
    return {
      status: 'error',
      code: 'AUTH_UNAVAILABLE',
      message: 'The account service is temporarily unavailable. Please try again.',
      retryable: true,
      httpStatus: status,
      retryAfterSeconds,
    };
  }
  return {
    status: 'error',
    code: 'AUTH_REQUEST_FAILED',
    message: 'Unable to check your account right now. Please try again.',
    retryable: false,
    httpStatus: status,
  };
}

// Fetch only exposes response completion. XHR also reports when the request body is sent.
function sendUpload(
  url: string,
  headers: Headers,
  body: FormData | Blob,
  onPhase: NonNullable<UploadSourceOptions["onUploadPhase"]>,
  onBytes?: (loaded: number, total: number) => void,
) {
  return new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) {
        if (onBytes) onBytes(loaded, total);
        else onPhase('uploading', Math.min(99, Math.floor(100 * loaded / total)));
      }
    };
    xhr.upload.onload = () => {
      if (onBytes) onBytes(body instanceof Blob ? body.size : 0, body instanceof Blob ? body.size : 0);
      else onPhase('processing');
    };
    const direct = !(body instanceof FormData);
    xhr.open(direct ? 'PUT' : 'POST', url);
    if (direct) {
      xhr.timeout = 120000;
      xhr.ontimeout = () => reject(new TypeError('Upload timed out.'));
    }
    headers.forEach((value, name) => xhr.setRequestHeader(name, value));
    xhr.onerror = () => reject(new TypeError('PDF upload failed. Check your connection and try again.'));
    xhr.onabort = () => reject(new DOMException('Upload cancelled.', 'AbortError'));
    xhr.onload = () => {
      const responseHeaders = new Headers();
      const retryAfter = direct ? null : xhr.getResponseHeader('Retry-After');
      if (retryAfter) responseHeaders.set('Retry-After', retryAfter);
      resolve(new Response(xhr.responseText || null, {
        status: xhr.status,
        statusText: xhr.statusText,
        headers: responseHeaders,
      }));
    };
    onPhase('uploading');
    xhr.send(body);
  });
}

/**
 * Production HTTP client implementing CONTRACTS.md REST & SSE paths.
 * Activated when VITE_OFFLINE_DEMO_MODE is false and VITE_API_BASE_URL is set.
 */
export class HttpAuraApiClient implements AuraApiClient {
  readonly isOfflineDemo = false;
  private readonly baseUrl: string;
  private readonly neonUrl?: string;
  private readonly authMode: AuthMode;
  private readonly emailPasswordEnabled: boolean;
  private readonly authTimeoutMs: number;
  private readonly backendReadTimeoutMs: number;
  private readonly googleAuth: GoogleAuthDriver;
  private readonly emailAuth: GoogleAuthDriver;
  private readonly useCustomGoogleDriver: boolean;
  private readonly useCustomEmailDriver: boolean;
  private demoWorkspaceId: string | null = null;
  private accessToken: string | null = null;
  private verifiedSessionProfile: { userId: string; name: string } | null = null;
  private authGeneration = 0;
  private refreshing: Promise<JwtAcquireOutcome> | null = null;
  private signingOut = false;
  onSessionEnded?: () => void;

  private endSession(generation: number): void {
    if (generation !== this.authGeneration) return;
    this.setAccessToken(null);
    this.onSessionEnded?.();
  }

  constructor(
    baseUrl: string,
    neonUrl = import.meta.env?.VITE_NEON_AUTH_URL as string | undefined,
    options?: {
      authTimeoutMs?: number;
      googleAuth?: GoogleAuthDriver;
      emailAuth?: GoogleAuthDriver;
      authMode?: AuthMode;
      emailPasswordEnabled?: boolean;
    },
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authMode = options?.authMode ?? getAuthMode();
    this.emailPasswordEnabled = options?.emailPasswordEnabled ?? isEmailPasswordEnabled();
    const resolvedUrl = resolveAuthBaseUrl(neonUrl, {
      VITE_AUTH_MODE: this.authMode,
      VITE_EMAIL_PASSWORD_SIGN_IN: this.emailPasswordEnabled ? 'true' : 'false',
      VITE_GOOGLE_SIGN_IN: import.meta.env?.VITE_GOOGLE_SIGN_IN,
      VITE_OFFLINE_DEMO_MODE: import.meta.env?.VITE_OFFLINE_DEMO_MODE,
      VITE_API_BASE_URL: import.meta.env?.VITE_API_BASE_URL,
      VITE_NEON_AUTH_URL: neonUrl,
    });
    this.neonUrl = resolvedUrl ?? neonUrl?.trim().replace(/\/+$/, '');
    this.authTimeoutMs = options?.authTimeoutMs ?? AUTH_FETCH_TIMEOUT_MS;
    this.backendReadTimeoutMs = options?.authTimeoutMs ?? BACKEND_STARTUP_TIMEOUT_MS;
    this.useCustomGoogleDriver = Boolean(options?.googleAuth);
    this.useCustomEmailDriver = Boolean(options?.emailAuth);
    this.googleAuth = options?.googleAuth ?? createLazyGoogleAuthDriver(this.neonUrl);
    this.emailAuth = options?.emailAuth ?? createLazyEmailAuthDriver(this.neonUrl);
  }

  private async readHttpErrorCode(res: Response): Promise<string | undefined> {
    const parsed = (await res.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (typeof parsed.code === 'string' && parsed.code.trim()) {
      return parsed.code.trim();
    }
    if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      'code' in parsed.error &&
      typeof (parsed.error as { code?: unknown }).code === 'string' &&
      (parsed.error as { code: string }).code.trim()
    ) {
      return (parsed.error as { code: string }).code.trim();
    }
    return undefined;
  }

  private async loadClientOrClassify(
    driver: GoogleAuthDriver,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; sdk: NeonOAuthSdkClient }
    | { ok: false; code: 'AUTH_CLIENT_LOAD_FAILED'; message: string; retryable: true }
  > {
    try {
      const sdk = await raceWithSignal(driver.loadClient(), signal);
      return { ok: true, sdk };
    } catch (err) {
      if (isAbortError(err) || isTimeoutError(err) || signal.aborted) {
        throw err;
      }
      return {
        ok: false,
        code: 'AUTH_CLIENT_LOAD_FAILED',
        message: 'Could not load the account module. Reload the page and try again.',
        retryable: true,
      };
    }
  }

  getAuthMode(): AuthMode {
    return this.authMode;
  }

  isEmailPasswordEnabled(): boolean {
    return this.emailPasswordEnabled;
  }

  isGoogleSignInEnabled(): boolean {
    return this.googleAuth.enabled;
  }

  isEmailVerificationEnabled(): boolean {
    return this.emailAuth.enabled;
  }

  private mapGoogleStartHttpError(
    httpErr: NormalizedSdkHttpError,
    retryAfterSeconds?: number,
  ): Extract<GoogleSignInStartResult, { ok: false }> {
    const normalizedCode = httpErr.code?.trim().toUpperCase();
    if (httpErr.status === 403 && normalizedCode === 'INVALID_ORIGIN') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ORIGIN',
          message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
          retryable: false,
        },
      };
    }
    if (httpErr.status === 429) {
      return {
        ok: false,
        error: {
          code: 'AUTH_RATE_LIMITED',
          message: 'Too many attempts. Please wait a moment and try again.',
          retryable: true,
          retryAfterSeconds,
        },
      };
    }
    if (httpErr.status === 503 && normalizedCode === 'AUTH_NOT_CONFIGURED') {
      return {
        ok: false,
        error: {
          code: 'AUTH_NOT_CONFIGURED',
          message: 'Sign-in is not configured in this environment. You can still explore the read-only demo.',
          retryable: false,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: 'AUTH_UNAVAILABLE',
        message: 'Could not start Google sign-in. Please try again or use your email and password.',
        retryable: true,
      },
    };
  }

  private mapGoogleLinkHttpError(
    httpErr: NormalizedSdkHttpError,
    retryAfterSeconds?: number,
  ): Extract<GoogleSignInStartResult, { ok: false }> {
    const normalizedCode = httpErr.code?.trim().toUpperCase();
    if (
      httpErr.status === 404 ||
      httpErr.status === 405 ||
      httpErr.status === 501 ||
      normalizedCode === 'PROVIDER_NOT_FOUND' ||
      normalizedCode === 'ENDPOINT_NOT_FOUND'
    ) {
      return {
        ok: false,
        error: {
          code: 'ACCOUNT_LINK_UNSUPPORTED',
          message:
            'Connecting Google is not supported by this account service right now. Keep using your email and password.',
          retryable: false,
        },
      };
    }
    if (httpErr.status === 401 || normalizedCode === 'UNAUTHORIZED') {
      return {
        ok: false,
        error: {
          code: 'LINK_REAUTH_REQUIRED',
          message:
            'Your session needs to be refreshed. Sign in with your email and password again, then connect Google.',
          retryable: false,
        },
      };
    }
    if (httpErr.status === 403 && normalizedCode === 'EMAIL_NOT_VERIFIED') {
      return {
        ok: false,
        error: {
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Verify your email address first, then connect Google.',
          retryable: false,
        },
      };
    }
    if (httpErr.status === 403 && normalizedCode === 'INVALID_ORIGIN') {
      return {
        ok: false,
        error: {
          code: 'INVALID_ORIGIN',
          message:
            'Connecting Google is unavailable on this domain. Keep using your email and password.',
          retryable: false,
        },
      };
    }
    if (httpErr.status === 429) {
      return {
        ok: false,
        error: {
          code: 'AUTH_RATE_LIMITED',
          message: 'Too many attempts. Please wait a moment and try again.',
          retryable: true,
          retryAfterSeconds,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: 'LINK_UNAVAILABLE',
        message: 'Could not start connecting Google right now. Please try again later.',
        retryable: true,
      },
    };
  }

  private mapEmailVerificationHttpError(
    httpErr: NormalizedSdkHttpError,
    action: 'send' | 'verify',
    retryAfterSeconds?: number,
  ): Extract<EmailVerificationActionResult, { ok: false }> {
    const code = httpErr.code?.trim().toUpperCase();
    if (httpErr.status === 429 || code === 'TOO_MANY_ATTEMPTS') {
      return {
        ok: false,
        code: 'AUTH_RATE_LIMITED',
        message:
          action === 'verify'
            ? 'Too many attempts. Wait a moment, then request a new code.'
            : 'Too many verification requests. Please wait a moment and try again.',
        retryable: true,
        retryAfterSeconds: retryAfterSeconds ?? 60,
      };
    }
    if (code === 'INVALID_EMAIL') {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message:
          action === 'verify'
            ? 'Enter a valid email address.'
            : 'Enter a valid email address to send a verification code.',
        retryable: false,
      };
    }
    if (httpErr.status === 403 && code === 'INVALID_ORIGIN') {
      return {
        ok: false,
        code: 'INVALID_ORIGIN',
        message: 'Email verification is unavailable on this domain.',
        retryable: false,
      };
    }
    if (code === 'EMAIL_SENDER_NOT_CONFIGURED') {
      return {
        ok: false,
        code: 'EMAIL_SENDER_NOT_CONFIGURED',
        message: 'Email verification delivery is not configured on this server. Use Google sign-in instead.',
        retryable: false,
      };
    }
    if (code === 'EMAIL_SEND_FAILED') {
      return {
        ok: false,
        code: 'EMAIL_SEND_FAILED',
        message: 'Unable to send email right now. Please try again later.',
        retryable: true,
      };
    }
    if (code === 'EMAIL_DAILY_LIMIT_REACHED') {
      return {
        ok: false,
        code: 'EMAIL_DAILY_LIMIT_REACHED',
        message: 'Daily email sending limit reached. Please try again tomorrow.',
        retryable: true,
        retryAfterSeconds: retryAfterSeconds ?? 3600,
      };
    }
    if (
      httpErr.status === 404 ||
      httpErr.status === 405 ||
      httpErr.status === 501 ||
      code === 'ENDPOINT_NOT_FOUND' ||
      code === 'VERIFICATION_EMAIL_NOT_ENABLED'
    ) {
      return {
        ok: false,
        code: 'EMAIL_VERIFICATION_UNSUPPORTED',
        message: 'Email verification is not available right now. Please try again later.',
        retryable: false,
      };
    }
    if (action === 'verify' && code === 'OTP_EXPIRED') {
      return {
        ok: false,
        code: 'OTP_EXPIRED',
        message: 'That verification code expired. Request a new code and try again.',
        retryable: false,
      };
    }
    if (action === 'verify' && (code === 'INVALID_OTP' || httpErr.status === 400)) {
      return {
        ok: false,
        code: 'INVALID_OTP',
        message: 'That verification code is invalid. Check the code and try again.',
        retryable: false,
      };
    }
    if (httpErr.status !== undefined && httpErr.status >= 500) {
      return {
        ok: false,
        code: 'AUTH_UNAVAILABLE',
        message: 'The account service is temporarily unavailable. Please try again.',
        retryable: true,
      };
    }
    return {
      ok: false,
      code: 'EMAIL_VERIFICATION_FAILED',
      message:
        action === 'verify'
          ? 'Could not verify that code right now. Check the code and try again.'
          : 'Could not send a verification code right now. Please try again later.',
      retryable: true,
    };
  }

  async getEmailVerificationStatus(options?: {
    signal?: AbortSignal;
  }): Promise<EmailVerificationStatusResult> {
    if (!this.emailAuth.enabled || !this.neonUrl) {
      return {
        status: 'unsupported',
        message: 'Email verification is not available in this environment.',
      };
    }
    const token = this.accessToken;
    const ownerSub = token ? extractJwtSub(token) : null;
    if (!token || !ownerSub || ownerSub === RESERVED_DEMO_OWNER_ID) {
      return {
        status: 'unauthenticated',
        message: 'Sign in to check your email verification status.',
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      // Read /get-session directly with cache: 'no-store' because @neon/auth's
      // session wrapper caches getSession() results across calls in memory.
      const res = await fetchWithTimeout(
        `${this.neonUrl}/get-session`,
        {
          credentials: 'include',
          cache: 'no-store',
          signal,
        },
        this.authTimeoutMs,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Verification check was replaced by a newer action.',
          retryable: false,
        };
      }
      if (res.status === 401 || res.status === 204) {
        return {
          status: 'unauthenticated',
          message: 'Sign in again to check your verification status.',
        };
      }
      if (!res.ok) {
        return {
          status: 'error',
          code: 'VERIFICATION_STATUS_UNAVAILABLE',
          message: 'Could not check your email verification status right now.',
          retryable: res.status === 429 || res.status >= 500,
        };
      }
      const parsed = (await res.json().catch(() => null)) as {
        user?: { id?: unknown; emailVerified?: unknown } | null;
      } | null;
      const sessionUser = parsed?.user;
      if (!sessionUser) {
        return {
          status: 'unauthenticated',
          message: 'Sign in again to check your verification status.',
        };
      }
      if (
        typeof sessionUser.id === 'string' &&
        sessionUser.id.trim() &&
        sessionUser.id.trim() !== ownerSub
      ) {
        return {
          status: 'unauthenticated',
          message: 'Your signed-in account changed. Please sign in again.',
        };
      }
      if (typeof sessionUser.emailVerified !== 'boolean') {
        return {
          status: 'unsupported',
          message: 'Email verification status is unavailable right now.',
        };
      }
      return { status: 'ok', emailVerified: sessionUser.emailVerified };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Verification check was cancelled.',
          retryable: false,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Checking verification status timed out. Please try again.',
          retryable: true,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  async sendEmailVerificationCode(
    email: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult> {
    if (!this.emailAuth.enabled) {
      return {
        ok: false,
        code: 'EMAIL_VERIFICATION_UNSUPPORTED',
        message: 'Email verification is not available right now.',
        retryable: false,
      };
    }
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message: 'Enter a valid email address to send a verification code.',
        retryable: false,
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      if (!this.useCustomEmailDriver) {
        if (!this.neonUrl) {
          return {
            ok: false,
            code: 'EMAIL_VERIFICATION_UNSUPPORTED',
            message: 'Email verification is not available right now.',
            retryable: false,
          };
        }
        const rawRes = await fetchWithTimeout(
          `${this.neonUrl}/email-otp/send-verification-otp`,
          {
            method: 'POST',
            credentials: 'include',
            cache: 'no-store',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: normalizedEmail,
              type: 'email-verification',
            }),
          },
          this.authTimeoutMs,
        );
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return {
            ok: false,
            code: 'SUPERSEDED',
            message: 'Verification request was cancelled.',
            retryable: false,
            superseded: true,
          };
        }
        if (!rawRes.ok) {
          const retryAfter = parseRetryAfterHeader(rawRes.headers);
          const code = await this.readHttpErrorCode(rawRes);
          return this.mapEmailVerificationHttpError(
            { status: rawRes.status, code },
            'send',
            retryAfter,
          );
        }
        return {
          ok: true,
          message:
            'If an account matches that email, we sent a verification code. Check your inbox and spam folder. Codes expire after 5 minutes.',
        };
      }

      const loaded = await this.loadClientOrClassify(this.emailAuth, signal);
      if (!loaded.ok) {
        return {
          ok: false,
          code: loaded.code,
          message: loaded.message,
          retryable: loaded.retryable,
        };
      }
      const sdk = loaded.sdk;
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (!sdk.emailOtp?.sendVerificationOtp) {
        return {
          ok: false,
          code: 'EMAIL_VERIFICATION_UNSUPPORTED',
          message: 'Email verification is not available right now.',
          retryable: false,
        };
      }
      const res = await raceWithSignal(
        sdk.emailOtp.sendVerificationOtp({
          email: normalizedEmail,
          type: 'email-verification',
          fetchOptions: {
            cache: 'no-store',
            credentials: 'include',
            signal,
          },
        }),
        signal,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (res?.error) {
        return this.mapEmailVerificationHttpError(
          extractSdkHttpError(res.error) ?? {
            status: res.error.status,
            code: res.error.code,
          },
          'send',
        );
      }
      return {
        ok: true,
        message:
          'If an account matches that email, we sent a verification code. Check your inbox and spam folder. Codes expire after 5 minutes.',
      };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          code: 'AUTH_TIMEOUT',
          message: 'Sending a verification code timed out. Please try again.',
          retryable: true,
        };
      }
      const httpErr = extractSdkHttpError(err);
      if (httpErr) {
        return this.mapEmailVerificationHttpError(httpErr, 'send');
      }
      return {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  async verifyEmailCode(
    email: string,
    otp: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult> {
    if (!this.emailAuth.enabled) {
      return {
        ok: false,
        code: 'EMAIL_VERIFICATION_UNSUPPORTED',
        message: 'Email verification is not available right now.',
        retryable: false,
      };
    }
    const normalizedEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message: 'Enter a valid email address.',
        retryable: false,
      };
    }
    if (!/^[0-9]{4,12}$/.test(cleanOtp)) {
      return {
        ok: false,
        code: 'INVALID_OTP',
        message: 'Enter the numeric verification code from your email.',
        retryable: false,
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      if (!this.useCustomEmailDriver) {
        if (!this.neonUrl) {
          return {
            ok: false,
            code: 'EMAIL_VERIFICATION_UNSUPPORTED',
            message: 'Email verification is not available right now.',
            retryable: false,
          };
        }
        const rawRes = await fetchWithTimeout(
          `${this.neonUrl}/email-otp/verify-email`,
          {
            method: 'POST',
            credentials: 'include',
            cache: 'no-store',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: normalizedEmail,
              otp: cleanOtp,
            }),
          },
          this.authTimeoutMs,
        );
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return {
            ok: false,
            code: 'SUPERSEDED',
            message: 'Verification request was cancelled.',
            retryable: false,
            superseded: true,
          };
        }
        if (!rawRes.ok) {
          const retryAfter = parseRetryAfterHeader(rawRes.headers);
          const code = await this.readHttpErrorCode(rawRes);
          return this.mapEmailVerificationHttpError(
            { status: rawRes.status, code },
            'verify',
            retryAfter,
          );
        }
        const body = (await rawRes.json().catch(() => null)) as {
          status?: unknown;
          token?: unknown;
        } | null;
        const headerJwt = rawRes.headers.get('set-auth-jwt');
        return {
          ok: true,
          message: 'Your email address is verified.',
          sessionCreated: Boolean(body?.token || isJwt(headerJwt)),
        };
      }

      const loaded = await this.loadClientOrClassify(this.emailAuth, signal);
      if (!loaded.ok) {
        return {
          ok: false,
          code: loaded.code,
          message: loaded.message,
          retryable: loaded.retryable,
        };
      }
      const sdk = loaded.sdk;
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (!sdk.emailOtp?.verifyEmail) {
        return {
          ok: false,
          code: 'EMAIL_VERIFICATION_UNSUPPORTED',
          message: 'Email verification is not available right now.',
          retryable: false,
        };
      }
      const res = await raceWithSignal(
        sdk.emailOtp.verifyEmail({
          email: normalizedEmail,
          otp: cleanOtp,
          fetchOptions: {
            cache: 'no-store',
            credentials: 'include',
            signal,
          },
        }),
        signal,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (res?.error) {
        return this.mapEmailVerificationHttpError(
          extractSdkHttpError(res.error) ?? {
            status: res.error.status,
            code: res.error.code,
          },
          'verify',
        );
      }
      return {
        ok: true,
        message: 'Your email address is verified.',
        sessionCreated: Boolean(res?.data?.token),
      };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Verification request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          code: 'AUTH_TIMEOUT',
          message: 'Verifying your code timed out. Please try again.',
          retryable: true,
        };
      }
      const httpErr = extractSdkHttpError(err);
      if (httpErr) {
        return this.mapEmailVerificationHttpError(httpErr, 'verify');
      }
      return {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  private mapPasswordResetHttpError(
    httpErr: NormalizedSdkHttpError,
    action: 'request' | 'reset',
    retryAfterSeconds?: number,
  ): Extract<EmailVerificationActionResult, { ok: false }> {
    const code = httpErr.code?.trim().toUpperCase();
    if (code === 'EMAIL_DAILY_LIMIT_REACHED') {
      return {
        ok: false,
        code: 'EMAIL_DAILY_LIMIT_REACHED',
        message: 'Daily email sending limit reached. Please try again tomorrow.',
        retryable: true,
        retryAfterSeconds: retryAfterSeconds ?? 3600,
      };
    }
    if (httpErr.status === 429 || code === 'TOO_MANY_ATTEMPTS' || code === 'EMAIL_RATE_LIMITED') {
      return {
        ok: false,
        code: 'AUTH_RATE_LIMITED',
        message:
          action === 'reset'
            ? 'Too many attempts. Wait a moment, then request a new code.'
            : 'Please wait before requesting another password reset code.',
        retryable: true,
        retryAfterSeconds: retryAfterSeconds ?? 60,
      };
    }
    if (code === 'EMAIL_SENDER_NOT_CONFIGURED') {
      return {
        ok: false,
        code: 'EMAIL_SENDER_NOT_CONFIGURED',
        message: 'Password reset email delivery is not configured on this server.',
        retryable: false,
      };
    }
    if (code === 'EMAIL_SEND_FAILED') {
      return {
        ok: false,
        code: 'EMAIL_SEND_FAILED',
        message: 'Unable to send a password reset code right now. Please try again later.',
        retryable: true,
      };
    }
    if (code === 'INVALID_EMAIL') {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message: 'Enter a valid email address.',
        retryable: false,
      };
    }
    if (httpErr.status === 403 && code === 'INVALID_ORIGIN') {
      return {
        ok: false,
        code: 'INVALID_ORIGIN',
        message: 'Password reset is unavailable on this domain.',
        retryable: false,
      };
    }
    if (action === 'reset' && code === 'PASSWORD_TOO_SHORT') {
      return {
        ok: false,
        code: 'PASSWORD_TOO_SHORT',
        message: 'Use at least 8 characters for your new password.',
        retryable: false,
      };
    }
    if (action === 'reset' && code === 'PASSWORD_TOO_LONG') {
      return {
        ok: false,
        code: 'PASSWORD_TOO_LONG',
        message: 'Use 128 characters or fewer for your new password.',
        retryable: false,
      };
    }
    if (action === 'reset' && code === 'OTP_EXPIRED') {
      return {
        ok: false,
        code: 'OTP_EXPIRED',
        message: 'That reset code expired. Request a new code and try again.',
        retryable: false,
      };
    }
    if (action === 'reset' && (code === 'INVALID_OTP' || httpErr.status === 400)) {
      return {
        ok: false,
        code: 'INVALID_OTP',
        message: 'That reset code is invalid. Check the code and try again.',
        retryable: false,
      };
    }
    if (
      httpErr.status === 404 ||
      httpErr.status === 405 ||
      httpErr.status === 501 ||
      code === 'ENDPOINT_NOT_FOUND'
    ) {
      return {
        ok: false,
        code: 'PASSWORD_RESET_UNSUPPORTED',
        message: 'Password reset is not available right now.',
        retryable: false,
      };
    }
    if (httpErr.status !== undefined && httpErr.status >= 500) {
      return {
        ok: false,
        code: 'AUTH_UNAVAILABLE',
        message: 'The account service is temporarily unavailable. Please try again.',
        retryable: true,
      };
    }
    return {
      ok: false,
      code: 'PASSWORD_RESET_FAILED',
      message:
        action === 'reset'
          ? 'Could not reset your password right now. Check the code and try again.'
          : 'Could not send a password reset code right now. Please try again later.',
      retryable: true,
    };
  }

  async requestPasswordResetCode(
    email: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult> {
    if (this.authMode !== 'self_hosted' || !this.emailAuth.enabled || !this.neonUrl) {
      return {
        ok: false,
        code: 'PASSWORD_RESET_UNSUPPORTED',
        message: 'Password reset is not available in this environment.',
        retryable: false,
      };
    }
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message: 'Enter a valid email address.',
        retryable: false,
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      const rawRes = await fetchWithTimeout(
        `${this.neonUrl}/email-otp/request-password-reset`,
        {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: normalizedEmail }),
        },
        this.authTimeoutMs,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Password reset request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (!rawRes.ok) {
        const retryAfter = parseRetryAfterHeader(rawRes.headers);
        const code = await this.readHttpErrorCode(rawRes);
        return this.mapPasswordResetHttpError(
          { status: rawRes.status, code },
          'request',
          retryAfter,
        );
      }
      return {
        ok: true,
        message:
          'If an account matches that email, we sent a password reset code. Check your inbox and spam folder. Codes expire after 5 minutes.',
      };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Password reset request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          code: 'AUTH_TIMEOUT',
          message: 'Sending a reset code timed out. Please try again.',
          retryable: true,
        };
      }
      return {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  async resetPasswordWithCode(
    email: string,
    otp: string,
    newPassword: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult> {
    if (this.authMode !== 'self_hosted' || !this.emailAuth.enabled || !this.neonUrl) {
      return {
        ok: false,
        code: 'PASSWORD_RESET_UNSUPPORTED',
        message: 'Password reset is not available in this environment.',
        retryable: false,
      };
    }
    const normalizedEmail = email.trim().toLowerCase();
    const cleanOtp = otp.trim();
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return {
        ok: false,
        code: 'INVALID_EMAIL',
        message: 'Enter a valid email address.',
        retryable: false,
      };
    }
    if (!/^[0-9]{4,12}$/.test(cleanOtp)) {
      return {
        ok: false,
        code: 'INVALID_OTP',
        message: 'Enter the numeric reset code from your email.',
        retryable: false,
      };
    }
    if (newPassword.length < 8) {
      return {
        ok: false,
        code: 'PASSWORD_TOO_SHORT',
        message: 'Use at least 8 characters for your new password.',
        retryable: false,
      };
    }
    if (newPassword.length > 128) {
      return {
        ok: false,
        code: 'PASSWORD_TOO_LONG',
        message: 'Use 128 characters or fewer for your new password.',
        retryable: false,
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      const rawRes = await fetchWithTimeout(
        `${this.neonUrl}/email-otp/reset-password`,
        {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: normalizedEmail,
            otp: cleanOtp,
            password: newPassword,
          }),
        },
        this.authTimeoutMs,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Password reset request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (!rawRes.ok) {
        const retryAfter = parseRetryAfterHeader(rawRes.headers);
        const code = await this.readHttpErrorCode(rawRes);
        return this.mapPasswordResetHttpError(
          { status: rawRes.status, code },
          'reset',
          retryAfter,
        );
      }
      return {
        ok: true,
        message: 'Your password has been updated. Sign in with your new password.',
      };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Password reset request was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          code: 'AUTH_TIMEOUT',
          message: 'Resetting your password timed out. Please try again.',
          retryable: true,
        };
      }
      return {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  async listLinkedAccounts(options?: {
    signal?: AbortSignal;
  }): Promise<LinkedAccountsResult> {
    if (!this.googleAuth.enabled) {
      return {
        status: 'unsupported',
        message: 'Google connection is not available in this environment.',
      };
    }
    const token = this.accessToken;
    if (!token || extractJwtSub(token) === RESERVED_DEMO_OWNER_ID) {
      return {
        status: 'unauthenticated',
        message: 'Sign in with your email and password to manage connected sign-in methods.',
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    try {
      let result: Awaited<ReturnType<NeonOAuthSdkClient['listAccounts']>>;
      let retryAfterSeconds: number | undefined;
      if (!this.useCustomGoogleDriver) {
        if (!this.neonUrl) {
          return {
            status: 'unsupported',
            message: 'Google connection is not available in this environment.',
          };
        }
        const rawRes = await fetchWithTimeout(
          `${this.neonUrl}/list-accounts`,
          {
            credentials: 'include',
            cache: 'no-store',
            signal,
          },
          this.authTimeoutMs,
        );
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account check was replaced by a newer action.',
            retryable: false,
          };
        }
        if (!rawRes.ok) {
          retryAfterSeconds = parseRetryAfterHeader(rawRes.headers);
          const code = await this.readHttpErrorCode(rawRes);
          result = { data: null, error: { status: rawRes.status, code } };
        } else {
          const parsed = (await rawRes.json().catch(() => null)) as
            | Array<{ id?: string; providerId?: string }>
            | null;
          result = { data: parsed, error: null };
        }
      } else {
        const loaded = await this.loadClientOrClassify(this.googleAuth, signal);
        if (!loaded.ok) {
          return {
            status: 'error',
            code: loaded.code,
            message: loaded.message,
            retryable: loaded.retryable,
          };
        }
        const sdk = loaded.sdk;
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account check was replaced by a newer action.',
            retryable: false,
          };
        }

        result = await raceWithSignal(
          sdk.listAccounts({
            fetchOptions: {
              cache: 'no-store',
              credentials: 'include',
              signal,
            },
          }),
          signal,
        );
      }
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Account check was replaced by a newer action.',
          retryable: false,
        };
      }

      if (result?.error) {
        const httpErr = extractSdkHttpError(result.error) ?? {
          status: result.error.status,
          code: result.error.code,
        };
        const code = httpErr.code?.trim().toUpperCase();
        if (
          httpErr.status === 404 ||
          httpErr.status === 405 ||
          httpErr.status === 501 ||
          code === 'ENDPOINT_NOT_FOUND'
        ) {
          return {
            status: 'unsupported',
            message:
              'Connected sign-in methods cannot be checked right now. Keep using your email and password.',
          };
        }
        if (httpErr.status === 401) {
          return {
            status: 'unauthenticated',
            message: 'Sign in again to check your connected sign-in methods.',
          };
        }
        if (httpErr.status === 429) {
          return {
            status: 'error',
            code: 'AUTH_RATE_LIMITED',
            message: 'Too many requests right now. Please wait a moment and try again.',
            retryable: true,
            retryAfterSeconds,
          };
        }
        return {
          status: 'error',
          code: 'ACCOUNTS_UNAVAILABLE',
          message: 'Could not check connected sign-in methods right now.',
          retryable: true,
        };
      }

      if (!Array.isArray(result?.data)) {
        return {
          status: 'error',
          code: 'MALFORMED_RESPONSE',
          message: 'Could not check connected sign-in methods right now.',
          retryable: true,
        };
      }

      const providers = Array.from(
        new Set(
          result.data
            .map((item) =>
              typeof item?.providerId === 'string'
                ? item.providerId.trim().toLowerCase()
                : '',
            )
            .filter(Boolean),
        ),
      );
      return { status: 'ok', providers };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Account check was cancelled.',
          retryable: false,
        };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Checking connected sign-in methods timed out. Please try again.',
          retryable: true,
        };
      }
      const httpErr = extractSdkHttpError(err);
      if (httpErr) {
        const code = httpErr.code?.trim().toUpperCase();
        if (
          httpErr.status === 404 ||
          httpErr.status === 405 ||
          httpErr.status === 501 ||
          code === 'ENDPOINT_NOT_FOUND'
        ) {
          return {
            status: 'unsupported',
            message:
              'Connected sign-in methods cannot be checked right now. Keep using your email and password.',
          };
        }
        if (httpErr.status === 401) {
          return {
            status: 'unauthenticated',
            message: 'Sign in again to check your connected sign-in methods.',
          };
        }
        if (httpErr.status === 429) {
          return {
            status: 'error',
            code: 'AUTH_RATE_LIMITED',
            message: 'Too many requests right now. Please wait a moment and try again.',
            retryable: true,
          };
        }
        return {
          status: 'error',
          code: 'ACCOUNTS_UNAVAILABLE',
          message: 'Could not check connected sign-in methods right now.',
          retryable: true,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }
  }

  async startGoogleAccountLink(options?: {
    signal?: AbortSignal;
  }): Promise<GoogleSignInStartResult> {
    if (!this.googleAuth.enabled) {
      return {
        ok: false,
        error: {
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google sign-in is not available right now.',
          retryable: false,
        },
      };
    }
    const token = this.accessToken;
    const ownerSub = token ? extractJwtSub(token) : null;
    if (!token || !ownerSub || ownerSub === RESERVED_DEMO_OWNER_ID) {
      return {
        ok: false,
        error: {
          code: 'LINK_REAUTH_REQUIRED',
          message: 'Sign in with your email and password first, then connect Google.',
          retryable: false,
        },
      };
    }

    const origin = this.googleAuth.getOrigin();
    let callbacks: { callbackURL: string; errorCallbackURL: string };
    try {
      if (!origin) throw new Error('Missing origin');
      callbacks = getTrustedOAuthCallbacks(origin);
    } catch {
      return {
        ok: false,
        error: {
          code: 'INVALID_ORIGIN',
          message:
            'Connecting Google is unavailable on this domain. Keep using your email and password.',
          retryable: false,
        },
      };
    }

    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const attemptGen = this.authGeneration;
    markAuthTiming('aura:auth:provider_start');

    try {
      let result: Awaited<ReturnType<NeonOAuthSdkClient['linkSocial']>>;
      let retryAfterSeconds: number | undefined;
      if (!this.useCustomGoogleDriver) {
        if (!this.neonUrl) {
          return {
            ok: false,
            error: {
              code: 'GOOGLE_SIGN_IN_DISABLED',
              message: 'Google sign-in is not available right now.',
              retryable: false,
            },
          };
        }
        const rawRes = await fetchWithTimeout(
          `${this.neonUrl}/link-social`,
          {
            method: 'POST',
            credentials: 'include',
            cache: 'no-store',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'google',
              disableRedirect: true,
              callbackURL: callbacks.callbackURL,
              errorCallbackURL: callbacks.errorCallbackURL,
            }),
          },
          this.authTimeoutMs,
        );
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return { ok: false, superseded: true };
        }
        if (!rawRes.ok) {
          retryAfterSeconds = parseRetryAfterHeader(rawRes.headers);
          const code = await this.readHttpErrorCode(rawRes);
          result = { data: null, error: { status: rawRes.status, code } };
        } else {
          const parsed = (await rawRes.json().catch(() => null)) as {
            url?: string;
            redirect?: boolean;
          } | null;
          result = { data: parsed, error: null };
        }
      } else {
        const loaded = await this.loadClientOrClassify(this.googleAuth, signal);
        if (!loaded.ok) {
          return {
            ok: false,
            error: {
              code: loaded.code,
              message: loaded.message,
              retryable: loaded.retryable,
            },
          };
        }
        const sdk = loaded.sdk;
        if (attemptGen !== this.authGeneration || signal.aborted) {
          return { ok: false, superseded: true };
        }

        result = await raceWithSignal(
          sdk.linkSocial({
            provider: 'google',
            disableRedirect: true,
            callbackURL: callbacks.callbackURL,
            errorCallbackURL: callbacks.errorCallbackURL,
            fetchOptions: { signal, credentials: 'include' },
          }),
          signal,
        );
      }
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return { ok: false, superseded: true };
      }

      if (result?.error) {
        return this.mapGoogleLinkHttpError(
          extractSdkHttpError(result.error) ?? {
            status: result.error.status,
            code: result.error.code,
          },
          retryAfterSeconds,
        );
      }

      const destination = resolveGoogleOAuthRedirectUrl(result?.data?.url, this.neonUrl, 'link');
      if (!destination) {
        return {
          ok: false,
          error: {
            code: 'LINK_UNAVAILABLE',
            message: 'Could not start connecting Google right now. Please try again later.',
            retryable: true,
          },
        };
      }

      window.location.assign(destination.href);
      return { ok: true };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return { ok: false, superseded: true };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          error: {
            code: 'AUTH_TIMEOUT',
            message: 'Connecting Google timed out. Check your connection and try again.',
            retryable: true,
          },
        };
      }
      const httpErr = extractSdkHttpError(err);
      if (httpErr) {
        return this.mapGoogleLinkHttpError(httpErr);
      }
      return {
        ok: false,
        error: {
          code: 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        },
      };
    }
  }

  private mapGoogleCallbackHttpError(
    httpErr: NormalizedSdkHttpError,
  ): Extract<AuthAttemptResult, { status: 'error' }> {
    const { status, code } = httpErr;
    if (status === 403 && code === 'INVALID_ORIGIN') {
      return {
        status: 'error',
        code: 'INVALID_ORIGIN',
        message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
        retryable: false,
        httpStatus: 403,
      };
    }
    if (status === 429) {
      return {
        status: 'error',
        code: 'AUTH_RATE_LIMITED',
        message: 'Too many requests right now. Please wait a moment and try again.',
        retryable: true,
        httpStatus: 429,
      };
    }
    if (status === 503 && code?.trim().toUpperCase() === 'AUTH_NOT_CONFIGURED') {
      return {
        status: 'error',
        code: 'AUTH_NOT_CONFIGURED',
        message: 'Sign-in is not configured in this environment. You can still explore the read-only demo.',
        retryable: false,
        httpStatus: 503,
      };
    }
    if (status !== undefined && status >= 500) {
      return {
        status: 'error',
        code: 'AUTH_UNAVAILABLE',
        message: 'The account service is temporarily unavailable. Please try again.',
        retryable: true,
        httpStatus: status,
      };
    }
    if (isAccountNotLinkedErrorCode(code)) {
      return {
        status: 'error',
        code: 'ACCOUNT_NOT_LINKED',
        message:
          'This Google account could not be linked automatically. Sign in with your email and password to keep your existing spaces.',
        retryable: false,
        httpStatus: status,
      };
    }
    return {
      status: 'error',
      code: 'OAUTH_CALLBACK_INVALID',
      message: 'Your Google sign-in attempt expired or was already used. Please try again.',
      retryable: true,
      httpStatus: status,
    };
  }

  private async requestGoogleSignInUrl(
    callbacks: { callbackURL: string; errorCallbackURL: string },
    options?: { signal?: AbortSignal; background?: boolean },
  ): Promise<GoogleSignInPopupPrepareResult> {
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    if (!options?.background) this.setAccessToken(null);
    const attemptGen = this.authGeneration;
    markAuthTiming('aura:auth:provider_start');

    try {
      let result: Awaited<ReturnType<NeonOAuthSdkClient['signIn']['social']>>;
      let retryAfterSeconds: number | undefined;
      if (!this.useCustomGoogleDriver) {
        if (!this.neonUrl) {
          return {
            ok: false,
            error: {
              code: 'GOOGLE_SIGN_IN_DISABLED',
              message: 'Google sign-in is not available right now.',
              retryable: false,
            },
          };
        }
        const rawRes = await fetchWithTimeout(
          `${this.neonUrl}/sign-in/social`,
          {
            method: 'POST',
            ...(options?.background ? { redirect: 'error' as const } : {}),
            credentials: 'include',
            cache: 'no-store',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'google',
              disableRedirect: true,
              callbackURL: callbacks.callbackURL,
              errorCallbackURL: callbacks.errorCallbackURL,
            }),
          },
          this.authTimeoutMs,
        );
        if (attemptGen !== this.authGeneration || signal?.aborted) {
          return { ok: false, superseded: true };
        }
        if (!rawRes.ok) {
          retryAfterSeconds = parseRetryAfterHeader(rawRes.headers);
          const code = await this.readHttpErrorCode(rawRes);
          result = { data: null, error: { status: rawRes.status, code } };
        } else {
          const parsed = (await rawRes.json().catch(() => null)) as {
            url?: string;
            redirect?: boolean;
          } | null;
          result = { data: parsed, error: null };
        }
      } else {
        const loaded = await this.loadClientOrClassify(this.googleAuth, signal);
        if (!loaded.ok) {
          return {
            ok: false,
            error: {
              code: loaded.code,
              message: loaded.message,
              retryable: loaded.retryable,
            },
          };
        }
        const sdk = loaded.sdk;
        if (attemptGen !== this.authGeneration || signal?.aborted) {
          return { ok: false, superseded: true };
        }

        result = await raceWithSignal(
          sdk.signIn.social({
            provider: 'google',
            disableRedirect: true,
            fetchOptions: { signal },
            callbackURL: callbacks.callbackURL,
            errorCallbackURL: callbacks.errorCallbackURL,
          }),
          signal,
        );
      }
      if (attemptGen !== this.authGeneration || signal?.aborted) {
        return { ok: false, superseded: true };
      }

      if (result?.error) {
        return this.mapGoogleStartHttpError(
          extractSdkHttpError(result.error) ?? {
            status: result.error.status,
            code: result.error.code,
          },
          retryAfterSeconds,
        );
      }

      const destination = resolveGoogleOAuthRedirectUrl(result?.data?.url, this.neonUrl);
      if (!destination) {
        return {
          ok: false,
          error: {
            code: 'AUTH_UNAVAILABLE',
            message: 'Could not start Google sign-in. Please try again or use your email and password.',
            retryable: true,
          },
        };
      }

      markAuthTiming('aura:auth:provider_ready');
      return { ok: true, url: destination.href };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return { ok: false, superseded: true };
      }
      if (timeout.aborted || isTimeoutError(err)) {
        return {
          ok: false,
          error: {
            code: 'AUTH_TIMEOUT',
            message: 'Google sign-in timed out. Check your connection and try again.',
            retryable: true,
          },
        };
      }
      const httpErr = extractSdkHttpError(err);
      if (httpErr) {
        return this.mapGoogleStartHttpError(httpErr);
      }
      return {
        ok: false,
        error: {
          code: 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        },
      };
    }
  }

  async prepareGoogleSignInPopup(options: {
    attemptId: string;
    signal?: AbortSignal;
    background?: boolean;
  }): Promise<GoogleSignInPopupPrepareResult> {
    if (!this.googleAuth.enabled) {
      return {
        ok: false,
        error: {
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google sign-in is not available right now.',
          retryable: false,
        },
      };
    }
    if (this.authMode !== 'self_hosted') {
      return {
        ok: false,
        error: {
          code: 'POPUP_UNSUPPORTED',
          message: 'Google sign-in popup is only available in self-hosted mode.',
          retryable: false,
        },
      };
    }

    const origin = this.googleAuth.getOrigin();
    let callbacks: { callbackURL: string; errorCallbackURL: string };
    try {
      if (!origin) throw new Error('Missing origin');
      callbacks = getTrustedPopupOAuthCallbacks(origin, options.attemptId);
    } catch {
      return {
        ok: false,
        error: {
          code: 'INVALID_ORIGIN',
          message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
          retryable: false,
        },
      };
    }

    return this.requestGoogleSignInUrl(callbacks, options);
  }

  async startGoogleSignIn(options?: {
    signal?: AbortSignal;
  }): Promise<GoogleSignInStartResult> {
    if (!this.googleAuth.enabled) {
      return {
        ok: false,
        error: {
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google sign-in is not available right now.',
          retryable: false,
        },
      };
    }

    const origin = this.googleAuth.getOrigin();
    let callbacks: { callbackURL: string; errorCallbackURL: string };
    try {
      if (!origin) throw new Error('Missing origin');
      callbacks = getTrustedOAuthCallbacks(origin);
    } catch {
      return {
        ok: false,
        error: {
          code: 'INVALID_ORIGIN',
          message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
          retryable: false,
        },
      };
    }

    const prepared = await this.requestGoogleSignInUrl(callbacks, options);
    if (!prepared.ok) {
      return prepared;
    }
    window.location.assign(prepared.url);
    return { ok: true };
  }

  setAccessToken(token: string | null): void {
    this.accessToken = token;
    const nextSub = token ? extractJwtSub(token) : null;
    if (!token || !nextSub || this.verifiedSessionProfile?.userId !== nextSub) {
      this.verifiedSessionProfile = null;
    }
    this.authGeneration += 1;
    this.refreshing = null;
  }

  clearLocalSession(): void {
    this.setAccessToken(null);
  }

  async updateDisplayName(
    name: string,
    options?: { signal?: AbortSignal },
  ): Promise<EmailVerificationActionResult & { name?: string }> {
    const checked = validateDisplayNameInput(name, {
      emptyMessage: 'Enter a name to save.',
    });
    if (!checked.ok) {
      return {
        ok: false,
        code: 'INVALID_NAME',
        message: checked.message,
        retryable: false,
      };
    }
    if (!this.neonUrl) {
      return {
        ok: false,
        code: 'AUTH_NOT_CONFIGURED',
        message: 'Account service is not configured in this environment.',
        retryable: false,
      };
    }
    const token = this.accessToken;
    const ownerSub = token ? extractJwtSub(token) : null;
    if (!token || !ownerSub || ownerSub === RESERVED_DEMO_OWNER_ID) {
      return {
        ok: false,
        code: 'UNAUTHENTICATED',
        message: 'Sign in again to update your name.',
        retryable: false,
      };
    }

    const attemptGen = this.authGeneration;
    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const res = await fetchWithTimeout(
        `${this.neonUrl}/update-user`,
        {
          method: 'POST',
          credentials: 'include',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: checked.value }),
        },
        this.authTimeoutMs,
      );
      if (attemptGen !== this.authGeneration || signal.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Name update was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      if (res.status === 401) {
        return {
          ok: false,
          code: 'UNAUTHENTICATED',
          message: 'Sign in again to update your name.',
          retryable: false,
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          code: 'AUTH_RATE_LIMITED',
          message: 'Too many attempts. Please wait a moment and try again.',
          retryable: true,
          retryAfterSeconds: parseRetryAfterHeader(res.headers),
        };
      }
      if (!res.ok) {
        const code = await this.readHttpErrorCode(res);
        return {
          ok: false,
          code: code ?? 'NAME_UPDATE_FAILED',
          message:
            code === 'INVALID_NAME'
              ? 'Enter a valid name (up to 100 characters).'
              : 'Could not save your name right now. Please try again.',
          retryable: res.status >= 500,
        };
      }
      this.verifiedSessionProfile = { userId: ownerSub, name: checked.value };
      return { ok: true, message: 'Name updated.', name: checked.value };
    } catch (err) {
      if (attemptGen !== this.authGeneration || options?.signal?.aborted) {
        return {
          ok: false,
          code: 'SUPERSEDED',
          message: 'Name update was cancelled.',
          retryable: false,
          superseded: true,
        };
      }
      return {
        ok: false,
        code: isTimeoutError(err) ? 'AUTH_TIMEOUT' : 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Please try again.',
        retryable: true,
      };
    }
  }

  private async fetchApi(path: string, init: FetchApiInit = {}): Promise<Response> {
    const {
      bodyFactory,
      onUploadPhase,
      public: isPublic,
      expectedToken,
      expectedGeneration,
      timeoutMs,
      onAttemptTimeoutCreated,
      onRefreshError,
      ...baseInit
    } = init;
    const token = isPublic ? null : (expectedToken ?? this.accessToken);
    const generation = expectedGeneration ?? this.authGeneration;
    const timeoutRef: { current: TimeoutController | null } = { current: null };
    const send = async (bearer: string | null) => {
      timeoutRef.current?.cleanup();
      timeoutRef.current = timeoutMs ? createTimeoutController(baseInit.signal, timeoutMs) : null;
      onAttemptTimeoutCreated?.(timeoutRef.current);
      const headers = new Headers(baseInit.headers);
      if (bearer && !isPublic) headers.set('Authorization', `Bearer ${bearer}`);
      else if (isPublic) headers.delete('Authorization');
      const body = bodyFactory ? bodyFactory() : baseInit.body;
      const url = this.baseUrl + path;
      if (onUploadPhase && body instanceof FormData) {
        return sendUpload(url, headers, body, onUploadPhase);
      }
      try {
        return await fetch(url, {
          ...baseInit,
          headers,
          body,
          signal: timeoutRef.current ? timeoutRef.current.signal : baseInit.signal,
        });
      } catch (err) {
        if (timeoutRef.current?.timedOut()) {
          throw new DOMException('Request timed out.', 'TimeoutError');
        }
        throw err;
      }
    };
    const response = await send(token);
    if (
      isPublic ||
      response.status !== 401 ||
      !token ||
      !this.neonUrl ||
      generation !== this.authGeneration
    ) {
      return response;
    }

    const originalSub = extractJwtSub(token);
    let renewed: string | null = null;
    if (this.accessToken && this.accessToken !== token) {
      renewed = this.accessToken;
    } else {
      // Clear the first attempt's timer while refreshing so refresh + replay each get their own budget.
      timeoutRef.current?.cleanup();
      timeoutRef.current = null;
      onAttemptTimeoutCreated?.(null);
      const refreshOutcome = await raceWithSignal(
        this.refreshAccessToken(originalSub),
        baseInit.signal ?? undefined,
      );
      baseInit.signal?.throwIfAborted();
      if (refreshOutcome.status === 'superseded') {
        return response;
      }
      if (refreshOutcome.status === 'error') {
        if (refreshOutcome.code === 'INVALID_AUTH_SUBJECT') {
          void response.body?.cancel().catch(() => {});
          this.endSession(generation);
          throw new ApiClientError(401, {
            code: 'INVALID_AUTH_SUBJECT',
            message: refreshOutcome.message,
            retryable: false,
            request_id: crypto.randomUUID(),
          });
        }
        if (onRefreshError) {
          onRefreshError(refreshOutcome);
        } else if (path === '/workspaces' && !baseInit.method) {
          throw new ApiClientError(refreshOutcome.httpStatus ?? 503, {
            code: refreshOutcome.code, message: refreshOutcome.message,
            retryable: refreshOutcome.retryable, request_id: 'unknown',
          }, refreshOutcome.retryAfterSeconds);
        }
        return response;
      }
      if (refreshOutcome.status === 'unauthenticated') {
        if (!this.signingOut && expectedGeneration === undefined) this.endSession(generation);
        return response;
      }
      renewed = refreshOutcome.token;
    }

    baseInit.signal?.throwIfAborted();
    if (!renewed) return response;

    const refreshedSub = extractJwtSub(renewed);
    if (refreshedSub === RESERVED_DEMO_OWNER_ID) {
      void response.body?.cancel().catch(() => {});
      this.endSession(generation);
      throw new ApiClientError(401, {
        code: 'INVALID_AUTH_SUBJECT',
        message: 'This account cannot be used with AURA.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    if (originalSub !== refreshedSub) {
      void response.body?.cancel().catch(() => {});
      this.endSession(generation);
      throw new ApiClientError(401, {
        code: 'ACCOUNT_CHANGED',
        message: 'Your session changed in another tab. Reload the page and sign in again.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    if (generation !== this.authGeneration) return response;

    void response.body?.cancel().catch(() => {});
    const replay = await send(renewed);
    if (replay.status === 401 && expectedGeneration === undefined) this.endSession(generation);
    return replay;
  }

  private async requestJson<T>(path: string, init: FetchApiInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (
      init.body !== undefined &&
      !(init.body instanceof FormData) &&
      !init.bodyFactory &&
      !headers.has('Content-Type')
    ) {
      headers.set('Content-Type', 'application/json');
    }
    // Bound account reads independently, including a stalled response body and 401 replay.
    const accountRead = !init.method && (path === '/auth/session' || path === '/workspaces' || init.public);
    const timeoutRef: { current: TimeoutController | null } = { current: null };
    try {
      const response = await this.fetchApi(path, {
        ...init,
        headers,
        timeoutMs: accountRead ? this.backendReadTimeoutMs : init.timeoutMs,
        onAttemptTimeoutCreated: (timeout) => {
          timeoutRef.current = timeout;
        },
      });

      if (response.status === 204) {
        return undefined as T;
      }

      if (!response.ok) {
        const retryAfter = parseRetryAfterHeader(response.headers);
        let errBody: ApiErrorBody = {
          code: `HTTP_${response.status}`,
          message: response.statusText || 'Request failed.',
          retryable: response.status >= 500 || response.status === 429,
          request_id: 'unknown',
        };
        try {
          const parsed = await response.json();
          if (parsed?.error) {
            errBody = parsed.error;
          }
        } catch (parseErr) {
          if (timeoutRef.current?.timedOut()) {
            throw new DOMException('Request timed out.', 'TimeoutError');
          }
          if (isAbortError(parseErr)) throw parseErr;
          // Use default envelope
        }
        throw new ApiClientError(response.status, errBody, retryAfter);
      }

      const data = await response.json();
      if ((path === '/auth/session' && (typeof data?.user?.id !== 'string' || !data.user.id)) ||
          (path === '/workspaces' && !init.method && !Array.isArray(data?.items))) {
        throw new ApiClientError(502, {
          code: 'MALFORMED_RESPONSE', message: 'Could not load your account. Please try again.',
          retryable: true, request_id: 'unknown',
        });
      }
      return data as T;
    } catch (err) {
      if (timeoutRef.current?.timedOut()) {
        throw new DOMException('Request timed out.', 'TimeoutError');
      }
      throw err;
    } finally {
      timeoutRef.current?.cleanup();
    }
  }

  getHealth(): Promise<HealthResponse> {
    return this.requestJson('/health', { public: true });
  }

  async getDemoSession(signal?: AbortSignal): Promise<DemoSessionResponse> {
    const session = await this.requestJson<DemoSessionResponse>('/demo/session', { public: true, signal });
    signal?.throwIfAborted();
    this.demoWorkspaceId = session.workspace.id;
    return session;
  }

  // Only opt in at endpoints that support anonymous demo access, including ephemeral Q&A.
  private demoRead(workspaceId: string) {
    return { public: workspaceId === this.demoWorkspaceId };
  }

  private async acquireJwtFromCookie(signal?: AbortSignal): Promise<JwtAcquireOutcome> {
    if (!this.neonUrl) {
      return {
        status: 'error',
        code: 'AUTH_NOT_CONFIGURED',
        message: 'Account sign-in is not configured in this environment.',
        retryable: false,
      };
    }
    const options: RequestInit = { credentials: 'include', cache: 'no-store', signal };
    const sessionTimeout = createTimeoutController(signal, this.authTimeoutMs);
    let session: Response;
    try {
      session = await fetch(`${this.neonUrl}/get-session`, {
        ...options,
        signal: sessionTimeout.signal,
      });
    } catch (err) {
      sessionTimeout.cleanup();
      if (sessionTimeout.timedOut()) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Checking your account timed out. Please try again.',
          retryable: true,
        };
      }
      if (isAbortError(err)) throw err;
      if (isTimeoutError(err)) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Checking your account timed out. Please try again.',
          retryable: true,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    try {
      const sessionRetryAfter = parseRetryAfterHeader(session.headers);
      if (session.status === 429 || session.status >= 500) {
        return classifyHttpError(session.status, sessionRetryAfter);
      }
      if (session.status === 401 || session.status === 204) {
        return { status: 'unauthenticated' };
      }
      if (session.status === 403) {
        const body = await session.json().catch(() => null);
        if (body?.code === 'INVALID_ORIGIN') {
          return {
            status: 'error',
            code: 'INVALID_ORIGIN',
            message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
            retryable: false,
            httpStatus: 403,
          };
        }
        return classifyHttpError(session.status, sessionRetryAfter);
      }
      if (!session.ok) {
        return classifyHttpError(session.status, sessionRetryAfter);
      }

      const headerJwt = session.headers.get('set-auth-jwt');
      if (isJwt(headerJwt)) {
        const jwtSub = extractJwtSub(headerJwt);
        if (jwtSub === RESERVED_DEMO_OWNER_ID) {
          return {
            status: 'error',
            code: 'INVALID_AUTH_SUBJECT',
            message: 'This account cannot be used with AURA.',
            retryable: false,
          };
        }
        let sessionConfirmed = false;
        let sessionUserProfile: { userId: string; name: string } | undefined;
        try {
          const bodyText = await raceWithSignal(session.text(), sessionTimeout.signal);
          const trimmedBody = bodyText.trim();
          if (trimmedBody.length > 0) {
            const parsedBody = JSON.parse(trimmedBody) as unknown;
            if (this.authMode === 'self_hosted') {
              sessionConfirmed = hasConfirmedCookieSessionPayload(parsedBody, jwtSub);
            }
            const extracted = extractVerifiedSessionProfile(parsedBody, jwtSub);
            if (extracted) {
              sessionUserProfile = extracted;
            }
          }
        } catch (err) {
          if (isAbortError(err) && signal?.aborted) throw err;
          sessionConfirmed = false;
          sessionUserProfile = undefined;
        }
        return {
          status: 'ok',
          token: headerJwt,
          ...(sessionConfirmed ? { sessionConfirmed: true } : {}),
          ...(sessionUserProfile ? { sessionUserProfile } : {}),
        };
      }

      // Read body once when no usable header JWT is present.
      // Skip /token fallback on explicit JSON `null` or `{ session: null }`.
      let rawText = '';
      try {
        rawText = await raceWithSignal(session.text(), sessionTimeout.signal);
      } catch (err) {
        if (sessionTimeout.timedOut() || isTimeoutError(err)) {
          return {
            status: 'error',
            code: 'AUTH_TIMEOUT',
            message: 'Checking your account timed out. Please try again.',
            retryable: true,
          };
        }
        if (isAbortError(err)) throw err;
        return {
          status: 'error',
          code: 'MALFORMED_RESPONSE',
          message: 'Received an unexpected response while checking your account.',
          retryable: true,
        };
      }

      const trimmed = rawText.trim();
      if (trimmed.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return {
            status: 'error',
            code: 'MALFORMED_RESPONSE',
            message: 'Received an unexpected response while checking your account.',
            retryable: true,
          };
        }
        if (parsed === null) {
          return { status: 'unauthenticated' };
        }
        if (typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if ('session' in record && record.session === null) {
            return { status: 'unauthenticated' };
          }
          if (isJwt(record.token)) {
            const recordSub = extractJwtSub(record.token);
            if (recordSub === RESERVED_DEMO_OWNER_ID) {
              return {
                status: 'error',
                code: 'INVALID_AUTH_SUBJECT',
                message: 'This account cannot be used with AURA.',
                retryable: false,
              };
            }
            const extracted = extractVerifiedSessionProfile(parsed, recordSub);
            return {
              status: 'ok',
              token: record.token,
              ...(extracted ? { sessionUserProfile: extracted } : {}),
            };
          }
        }
      }
    } finally {
      sessionTimeout.cleanup();
    }

    // Ambiguous success without a usable JWT header: fall back to /token.
    let tokenResponse: Response;
    try {
      tokenResponse = await fetchWithTimeout(`${this.neonUrl}/token`, options, this.authTimeoutMs);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (isTimeoutError(err)) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'Checking your account timed out. Please try again.',
          retryable: true,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    const tokenRetryAfter = parseRetryAfterHeader(tokenResponse.headers);
    if (tokenResponse.status === 429 || tokenResponse.status >= 500) {
      return classifyHttpError(tokenResponse.status, tokenRetryAfter);
    }
    if (tokenResponse.status === 401 || tokenResponse.status === 204) {
      return { status: 'unauthenticated' };
    }
    if (!tokenResponse.ok) {
      return classifyHttpError(tokenResponse.status, tokenRetryAfter);
    }

    try {
      const data: unknown = await tokenResponse.json();
      if (data === null) return { status: 'unauthenticated' };
      if (typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        if (isJwt(record.token)) {
          if (extractJwtSub(record.token) === RESERVED_DEMO_OWNER_ID) {
            return {
              status: 'error',
              code: 'INVALID_AUTH_SUBJECT',
              message: 'This account cannot be used with AURA.',
              retryable: false,
            };
          }
          return { status: 'ok', token: record.token };
        }
        if (record.token === null) {
          return { status: 'unauthenticated' };
        }
      }
      return {
        status: 'error',
        code: 'MALFORMED_RESPONSE',
        message: 'Received an unexpected response while checking your account.',
        retryable: true,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      return {
        status: 'error',
        code: 'MALFORMED_RESPONSE',
        message: 'Received an unexpected response while checking your account.',
        retryable: true,
      };
    }
  }

  private refreshAccessToken(expectedSub?: string | null): Promise<JwtAcquireOutcome> {
    if (this.signingOut) return Promise.resolve({ status: 'unauthenticated' });
    if (!this.refreshing) {
      const generation = this.authGeneration;
      this.refreshing = this.acquireJwtFromCookie()
        .then((outcome): JwtAcquireOutcome => {
          if (generation !== this.authGeneration) {
            return { status: 'superseded' };
          }
          if (outcome.status === 'error' || outcome.status === 'superseded') {
            return outcome;
          }
          if (outcome.status === 'unauthenticated') {
            this.accessToken = null;
            return outcome;
          }
          const { token } = outcome;
          if (expectedSub !== undefined && extractJwtSub(token) !== expectedSub) {
            return outcome;
          }
          this.accessToken = token;
          const tokenSub = extractJwtSub(token);
          if (
            outcome.sessionUserProfile &&
            tokenSub &&
            outcome.sessionUserProfile.userId === tokenSub
          ) {
            this.verifiedSessionProfile = outcome.sessionUserProfile;
          } else if (!tokenSub || this.verifiedSessionProfile?.userId !== tokenSub) {
            this.verifiedSessionProfile = null;
          }
          return outcome;
        })
        .catch((err): JwtAcquireOutcome => ({
          status: 'error',
          code: isTimeoutError(err) ? 'AUTH_TIMEOUT' : 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        }))
        .finally(() => {
          if (generation === this.authGeneration) this.refreshing = null;
        });
    }
    return this.refreshing;
  }

  private async submitCredentials(
    operation: 'sign-in' | 'sign-up',
    email: string,
    password: string,
    signal?: AbortSignal,
    name?: string,
  ): Promise<
    | {
        status: 'jwt';
        token: string;
        sessionUserProfile?: { userId: string; name: string };
      }
    | { status: 'exchange_needed' }
    | { status: 'verification_required'; message: string }
    | Extract<AuthAttemptResult, { status: 'error' }>
  > {
    if (!this.neonUrl) {
      return {
        status: 'error',
        code: 'AUTH_NOT_CONFIGURED',
        message: 'Account sign-in is not configured in this environment.',
        retryable: false,
      };
    }
    const signup = operation === 'sign-up';
    let validatedName: string | undefined;
    if (signup) {
      const checkedName = validateDisplayNameInput(name ?? '');
      if (!checkedName.ok) {
        return {
          status: 'error',
          code: 'INVALID_NAME',
          message: checkedName.message,
          retryable: false,
        };
      }
      validatedName = checkedName.value;
    }
    let res: Response;
    try {
      res = await fetchWithTimeout(
        `${this.neonUrl}/${operation}/email`,
        {
          method: 'POST',
          credentials: 'include',
          signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: email.trim(),
            password,
            ...(signup ? { name: validatedName } : {}),
          }),
        },
        this.authTimeoutMs,
      );
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (isTimeoutError(err)) {
        return {
          status: 'error',
          code: 'AUTH_TIMEOUT',
          message: 'The request timed out. Check your connection and try again.',
          retryable: true,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (!res.ok) {
      const retryAfterSeconds = parseRetryAfterHeader(res.headers);
      if (res.status === 403) {
        const parsed = await res.json().catch(() => null);
        if (parsed?.code === 'EMAIL_NOT_VERIFIED') {
          return {
            status: 'verification_required',
            message:
              'Your email address is not verified yet. Send a verification code and enter it below to finish signing in.',
          };
        }
        if (parsed?.code === 'INVALID_ORIGIN') {
          return {
            status: 'error',
            code: 'INVALID_ORIGIN',
            message: 'Sign-in is unavailable on this domain. You can still open the read-only demo.',
            retryable: false,
            httpStatus: 403,
          };
        }
      }
      if (res.status === 429) {
        return {
          status: 'error',
          code: 'AUTH_RATE_LIMITED',
          message: 'Too many attempts. Please wait a moment and try again.',
          retryable: true,
          httpStatus: 429,
          retryAfterSeconds,
        };
      }
      if (res.status >= 500) {
        return {
          status: 'error',
          code: 'AUTH_UNAVAILABLE',
          message: 'The account service is temporarily unavailable. Please try again.',
          retryable: true,
          httpStatus: res.status,
          retryAfterSeconds,
        };
      }
      if (signup) {
        return {
          status: 'error',
          code: 'SIGNUP_FAILED',
          message: 'Could not create your account. Check your details and try again.',
          retryable: false,
          httpStatus: res.status,
        };
      }
      return {
        status: 'error',
        code: 'INVALID_CREDENTIALS',
        message: 'Check your email and password, or create an account if you’re new.',
        retryable: false,
        httpStatus: res.status,
      };
    }

    const headerJwt = res.headers.get('set-auth-jwt');
    const rawText = await res.text().catch(() => '');
    const trimmed = rawText.trim();
    let parsedBody: unknown = null;
    if (trimmed.length > 0) {
      try {
        parsedBody = JSON.parse(trimmed);
      } catch {
        parsedBody = null;
      }
    }
    if (isJwt(headerJwt)) {
      const profile = extractVerifiedSessionProfile(parsedBody, extractJwtSub(headerJwt));
      return {
        status: 'jwt',
        token: headerJwt,
        ...(profile ? { sessionUserProfile: profile } : {}),
      };
    }
    if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
      const body = parsedBody as {
        token?: unknown;
        user?: { emailVerified?: unknown } | null;
      };
      if (isJwt(body.token)) {
        const profile = extractVerifiedSessionProfile(parsedBody, extractJwtSub(body.token));
        return {
          status: 'jwt',
          token: body.token,
          ...(profile ? { sessionUserProfile: profile } : {}),
        };
      }
      if (signup && body.token === null && body.user?.emailVerified === false) {
        return {
          status: 'verification_required',
          message:
            'Check your email for a verification code, then enter it below to confirm your account.',
        };
      }
    }
    return { status: 'exchange_needed' };
  }

  async authenticate(
    intent: AuthIntent,
    options?: AuthenticateOptions,
  ): Promise<AuthAttemptResult> {
    const signal = options?.signal;
    const attemptId = options?.attemptId ?? this.authGeneration + 1;
    markAuthTiming('aura:auth:start');

    const isRestore = intent.kind === 'restore';
    const isGoogleCallback = intent.kind === 'google_callback';
    const isSignup = intent.kind === 'signup';
    let attemptGen = this.authGeneration;
    let credentialsAccepted = false;
    let allowDraftResume = true;
    let freshCookieSessionConfirmed = false;
    let token: string | null = null;
    let candidateUserProfile: { userId: string; name: string } | null = null;

    if (isGoogleCallback) {
      if (!this.googleAuth.enabled) {
        return {
          status: 'error',
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google sign-in is not available right now.',
          retryable: false,
        };
      }

      this.setAccessToken(null);
      attemptGen = this.authGeneration;
      markAuthTiming('aura:auth:provider_start');

      const timeout = AbortSignal.timeout(this.authTimeoutMs);
      const callbackSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let callbackAborted = false;
      try {
        let sdkRes: Awaited<ReturnType<NeonOAuthSdkClient['getSession']>>;
        if (!this.useCustomGoogleDriver) {
          if (!this.neonUrl) {
            return {
              status: 'error',
              code: 'AUTH_NOT_CONFIGURED',
              message: 'Account sign-in is not configured in this environment.',
              retryable: false,
            };
          }
          const sessionUrl = new URL(`${this.neonUrl}/get-session`);
          if (typeof window !== 'undefined' && window.location?.search) {
            const verifier = new URLSearchParams(window.location.search).get(
              'neon_auth_session_verifier',
            );
            if (verifier && verifier.trim().length > 0) {
              sessionUrl.searchParams.set('neon_auth_session_verifier', verifier);
            }
          }
          const rawRes = await fetchWithTimeout(
            sessionUrl.toString(),
            {
              credentials: 'include',
              cache: 'no-store',
              signal: callbackSignal,
            },
            this.authTimeoutMs,
          );
          if (attemptGen !== this.authGeneration || signal?.aborted) {
            callbackAborted = true;
            return {
              status: 'error',
              code: 'SUPERSEDED',
              message: 'Account check was replaced by a newer action.',
              retryable: false,
              superseded: true,
            };
          }
          if (!rawRes.ok) {
            const code = await this.readHttpErrorCode(rawRes);
            sdkRes = { data: null, error: { status: rawRes.status, code } };
          } else {
            const parsed = (await rawRes.json().catch(() => null)) as {
              session?: { token?: string | null } | null;
              user?: {
                id?: string;
                email?: string | null;
                emailVerified?: boolean;
                name?: string | null;
              } | null;
            } | null;
            const headerJwt = rawRes.headers.get('set-auth-jwt');
            if (parsed?.session && isJwt(headerJwt)) {
              if (
                this.authMode === 'self_hosted' &&
                !sessionUrl.searchParams.has('neon_auth_session_verifier') &&
                hasConfirmedCookieSessionPayload(parsed, extractJwtSub(headerJwt))
              ) {
                freshCookieSessionConfirmed = true;
              }
              sdkRes = {
                data: {
                  ...parsed,
                  session: { ...parsed.session, token: headerJwt },
                },
                error: null,
              };
            } else {
              sdkRes = { data: parsed, error: null };
            }
          }
        } else {
          const loaded = await this.loadClientOrClassify(this.googleAuth, callbackSignal);
          if (!loaded.ok) {
            return {
              status: 'error',
              code: loaded.code,
              message: loaded.message,
              retryable: loaded.retryable,
            };
          }
          const sdk = loaded.sdk;
          if (attemptGen !== this.authGeneration || signal?.aborted) {
            callbackAborted = true;
            return {
              status: 'error',
              code: 'SUPERSEDED',
              message: 'Account check was replaced by a newer action.',
              retryable: false,
              superseded: true,
            };
          }

          sdkRes = await raceWithSignal(
            sdk.getSession({
              fetchOptions: {
                cache: 'no-store',
                credentials: 'include',
                signal: callbackSignal,
              },
            }),
            callbackSignal,
          );
        }
        if (attemptGen !== this.authGeneration || signal?.aborted) {
          callbackAborted = true;
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account check was replaced by a newer action.',
            retryable: false,
            superseded: true,
          };
        }

        if (sdkRes?.error) {
          return this.mapGoogleCallbackHttpError(
            extractSdkHttpError(sdkRes.error) ?? {
              status: sdkRes.error.status,
              code: sdkRes.error.code,
            },
          );
        }

        const sdkToken = sdkRes?.data?.session?.token;
        if (isJwt(sdkToken)) {
          const rawCallbackUserId = sdkRes?.data?.user?.id;
          const callbackUserId =
            typeof rawCallbackUserId === 'string' && rawCallbackUserId.trim().length > 0
              ? rawCallbackUserId.trim()
              : null;
          if (callbackUserId === RESERVED_DEMO_OWNER_ID) {
            return {
              status: 'error',
              code: 'INVALID_AUTH_SUBJECT',
              message: 'This account cannot be used with AURA.',
              retryable: false,
            };
          }
          if (callbackUserId && extractJwtSub(sdkToken) !== callbackUserId) {
            return {
              status: 'error',
              code: 'ACCOUNT_CHANGED',
              message: 'Your session changed in another tab. Please try signing in again.',
              retryable: false,
            };
          }
          if (!callbackUserId) {
            allowDraftResume = false;
          }
          candidateUserProfile = extractVerifiedSessionProfile(
            sdkRes.data,
            extractJwtSub(sdkToken),
          );
          token = sdkToken;
        } else if (sdkRes?.data?.session) {
          const rawCallbackUserId = sdkRes.data.user?.id;
          const callbackUserId =
            typeof rawCallbackUserId === 'string' && rawCallbackUserId.trim().length > 0
              ? rawCallbackUserId.trim()
              : null;
          if (callbackUserId === RESERVED_DEMO_OWNER_ID) {
            return {
              status: 'error',
              code: 'INVALID_AUTH_SUBJECT',
              message: 'This account cannot be used with AURA.',
              retryable: false,
            };
          }
          const exchange = await raceWithSignal(
            this.acquireJwtFromCookie(callbackSignal),
            callbackSignal,
          );
          if (attemptGen !== this.authGeneration || signal?.aborted) {
            callbackAborted = true;
            return {
              status: 'error',
              code: 'SUPERSEDED',
              message: 'Account check was replaced by a newer action.',
              retryable: false,
              superseded: true,
            };
          }
          if (exchange.status === 'error') {
            return exchange;
          }
          if (exchange.status === 'superseded') {
            callbackAborted = true;
            return {
              status: 'error',
              code: 'SUPERSEDED',
              message: 'Account check was replaced by a newer action.',
              retryable: false,
              superseded: true,
            };
          }
          if (exchange.status === 'unauthenticated') {
            return {
              status: 'error',
              code: 'SESSION_UNAVAILABLE',
              message: 'We couldn’t finish Google sign-in. Check that cookies are allowed and try again.',
              retryable: true,
            };
          }
          if (callbackUserId && extractJwtSub(exchange.token) !== callbackUserId) {
            return {
              status: 'error',
              code: 'ACCOUNT_CHANGED',
              message: 'Your session changed in another tab. Please try signing in again.',
              retryable: false,
            };
          }
          if (!callbackUserId) {
            allowDraftResume = false;
          }
          candidateUserProfile =
            extractVerifiedSessionProfile(sdkRes.data, extractJwtSub(exchange.token)) ??
            exchange.sessionUserProfile ??
            null;
          token = exchange.token;
        } else {
          return {
            status: 'error',
            code: 'SESSION_UNAVAILABLE',
            message: 'We couldn’t finish Google sign-in. Check that cookies are allowed and try again.',
            retryable: true,
          };
        }
      } catch (err) {
        if (signal?.aborted) {
          callbackAborted = true;
          return {
            status: 'error',
            code: 'ABORTED',
            message: 'Account check was cancelled.',
            retryable: false,
            superseded: true,
          };
        }
        if (timeout.aborted || isTimeoutError(err)) {
          return {
            status: 'error',
            code: 'AUTH_TIMEOUT',
            message: 'Checking your account timed out. Please try again.',
            retryable: true,
          };
        }
        const httpErr = extractSdkHttpError(err);
        if (httpErr) {
          return this.mapGoogleCallbackHttpError(httpErr);
        }
        return {
          status: 'error',
          code: 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        };
      } finally {
        if (!callbackAborted) {
          stripOAuthCallbackParams();
        }
      }
    } else if (isRestore) {
      if (this.accessToken && !isJwtExpiredSoon(this.accessToken)) {
        token = this.accessToken;
        const cachedSub = extractJwtSub(token);
        if (cachedSub && this.verifiedSessionProfile?.userId === cachedSub) {
          candidateUserProfile = this.verifiedSessionProfile;
        }
      } else {
        if (this.accessToken) {
          this.accessToken = null;
        }
        markAuthTiming('aura:auth:provider_start');
        let outcome: JwtAcquireOutcome;
        try {
          outcome = await raceWithSignal(this.refreshAccessToken(), signal);
        } catch (err) {
          if (isAbortError(err)) {
            return {
              status: 'error',
              code: 'ABORTED',
              message: 'Account check was cancelled.',
              retryable: false,
              superseded: true,
            };
          }
          return {
            status: 'error',
            code: 'AUTH_NETWORK_ERROR',
            message: 'Could not reach the account service. Check your connection and try again.',
            retryable: true,
          };
        }
        if (attemptGen !== this.authGeneration || outcome.status === 'superseded') {
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account check was replaced by a newer action.',
            retryable: false,
            superseded: true,
          };
        }
        if (outcome.status === 'unauthenticated') return { status: 'guest' };
        if (outcome.status === 'error') return outcome;
        token = outcome.token;
        candidateUserProfile = outcome.sessionUserProfile ?? null;
        if (this.authMode === 'self_hosted' && outcome.sessionConfirmed) {
          freshCookieSessionConfirmed = true;
        }
      }
    } else {
      // Invalidate any prior in-flight restore or auth attempt immediately
      this.setAccessToken(null);
      attemptGen = this.authGeneration;
      markAuthTiming('aura:auth:provider_start');

      let submitRes: Awaited<ReturnType<HttpAuraApiClient['submitCredentials']>>;
      try {
        submitRes = await this.submitCredentials(
          isSignup ? 'sign-up' : 'sign-in',
          intent.email,
          intent.password,
          signal,
          isSignup ? intent.name : undefined,
        );
      } catch (err) {
        if (isAbortError(err)) {
          return {
            status: 'error',
            code: 'ABORTED',
            message: 'Account request was cancelled.',
            retryable: false,
            superseded: true,
          };
        }
        return {
          status: 'error',
          code: 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        };
      }

      if (attemptGen !== this.authGeneration) {
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Account request was replaced by a newer action.',
          retryable: false,
          superseded: true,
        };
      }

      if (submitRes.status === 'error' || submitRes.status === 'verification_required') {
        return submitRes;
      }

      credentialsAccepted = true;
      if (submitRes.status === 'jwt') {
        token = submitRes.token;
        candidateUserProfile = submitRes.sessionUserProfile ?? null;
      } else {
        let exchange: JwtAcquireOutcome;
        try {
          exchange = await this.acquireJwtFromCookie(signal);
        } catch (err) {
          if (isAbortError(err)) {
            return {
              status: 'error',
              code: 'ABORTED',
              message: 'Account check was cancelled.',
              retryable: false,
              credentialsAccepted: true,
              superseded: true,
            };
          }
          return {
            status: 'error',
            code: 'AUTH_NETWORK_ERROR',
            message: 'Could not finish signing you in. Please retry the account check.',
            retryable: true,
            credentialsAccepted: true,
          };
        }
        if (attemptGen !== this.authGeneration) {
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account request was replaced by a newer action.',
            retryable: false,
            superseded: true,
          };
        }
        if (exchange.status === 'error') {
          return { ...exchange, credentialsAccepted: true };
        }
        if (exchange.status === 'superseded') {
          return {
            status: 'error',
            code: 'SUPERSEDED',
            message: 'Account request was replaced by a newer action.',
            retryable: false,
            superseded: true,
          };
        }
        if (exchange.status === 'unauthenticated') {
          return {
            status: 'error',
            code: 'SESSION_UNAVAILABLE',
            message: 'We couldn’t start a session. Check that cookies are allowed, then retry the account check.',
            retryable: true,
            credentialsAccepted: true,
          };
        }
        token = exchange.token;
        candidateUserProfile = exchange.sessionUserProfile ?? null;
      }
    }

    if (!token || extractJwtSub(token) === RESERVED_DEMO_OWNER_ID) {
      if (attemptGen === this.authGeneration) this.setAccessToken(null);
      return {
        status: 'error',
        code: 'INVALID_AUTH_SUBJECT',
        message: 'This account cannot be used with AURA.',
        retryable: false,
      };
    }

    if (signal?.aborted) {
      return {
        status: 'error',
        code: 'ABORTED',
        message: 'Account check was cancelled.',
        retryable: false,
        credentialsAccepted,
        superseded: true,
      };
    }

    this.accessToken = token;
    markAuthTiming('aura:auth:bearer_ready');
    if (
      freshCookieSessionConfirmed &&
      this.authMode === 'self_hosted' &&
      !signal?.aborted &&
      attemptGen === this.authGeneration
    ) {
      options?.onFreshCookieSession?.();
    }

    const parallelState: {
      sessionRefreshError: Extract<JwtAcquireOutcome, { status: 'error' }> | null;
      listRefreshError: Extract<JwtAcquireOutcome, { status: 'error' }> | null;
      listTerminalAuth:
        | { kind: 'guest' }
        | { kind: 'error'; code: string; message: string; retryable: boolean }
        | null;
    } = {
      sessionRefreshError: null,
      listRefreshError: null,
      listTerminalAuth: null,
    };

    markAuthTiming('aura:auth:session_start');
    const sessionPromise = this.requestJson<AuthSessionResponse>('/auth/session', {
      signal,
      expectedToken: token,
      expectedGeneration: attemptGen,
      onRefreshError: (outcome) => {
        parallelState.sessionRefreshError = outcome;
      },
    });

    markAuthTiming('aura:auth:workspaces_start');
    const spaces: Promise<SpacesLoadResult> = this.requestJson<{ items: Workspace[] }>(
      '/workspaces',
      {
        signal,
        expectedToken: token,
        expectedGeneration: attemptGen,
        onRefreshError: (outcome) => {
          parallelState.listRefreshError = outcome;
        },
      },
    ).then(
      (res): SpacesLoadResult => {
        markAuthTiming('aura:auth:workspaces_end');
        return { status: 'ok', items: res.items };
      },
      (err): SpacesLoadResult => {
        markAuthTiming('aura:auth:workspaces_end');
        if (err instanceof ApiClientError) {
          if (err.code === 'ACCOUNT_CHANGED' || err.code === 'INVALID_AUTH_SUBJECT') {
            parallelState.listTerminalAuth = {
              kind: 'error',
              code: err.code,
              message: err.message,
              retryable: false,
            };
            return {
              status: 'unauthenticated',
              code: err.code,
              message: err.message,
            };
          }
          if (err.status === 401 && !parallelState.listRefreshError) {
            if (attemptGen === this.authGeneration) this.accessToken = null;
            parallelState.listTerminalAuth = { kind: 'guest' };
            return {
              status: 'unauthenticated',
              code: err.code,
              message: err.message,
            };
          }
          if (parallelState.listRefreshError) {
            const refreshErr = parallelState.listRefreshError;
            return {
              status: 'error',
              code: refreshErr.code,
              message: refreshErr.message,
              retryable: refreshErr.retryable,
              retryAfterSeconds: refreshErr.retryAfterSeconds,
              httpStatus: refreshErr.httpStatus,
            };
          }
          return {
            status: 'error',
            code: err.code,
            message: err.message,
            retryable: err.retryable,
            retryAfterSeconds: err.retryAfterSeconds,
            httpStatus: err.status,
          };
        }
        return {
          status: 'error',
          code: isTimeoutError(err) ? 'TIMEOUT' : isAbortError(err) ? 'ABORTED' : 'NETWORK_ERROR',
          message: 'Could not load your spaces right now. Please try again.',
          retryable: !isAbortError(err),
        };
      },
    );

    try {
      const session = mergeVerifiedSessionUser(
        await sessionPromise,
        token,
        candidateUserProfile,
      );
      markAuthTiming('aura:auth:session_end');

      if (attemptGen !== this.authGeneration) {
        if (parallelState.listTerminalAuth?.kind === 'error') {
          return { status: 'error', ...parallelState.listTerminalAuth };
        }
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Account check was replaced by a newer action.',
          retryable: false,
          superseded: true,
        };
      }

      if (parallelState.listTerminalAuth) {
        const failure = parallelState.listTerminalAuth;
        if (attemptGen === this.authGeneration) this.setAccessToken(null);
        if (failure.kind === 'error') {
          return {
            status: 'error',
            code: failure.code,
            message: failure.message,
            retryable: failure.retryable,
          };
        }
        if (isRestore) return { status: 'guest' };
        return {
          status: 'error',
          code: 'SESSION_INVALID',
          message: 'Could not verify your session. Please sign in again.',
          retryable: false,
        };
      }

      if (session.user.name) {
        this.verifiedSessionProfile = { userId: session.user.id, name: session.user.name };
      } else if (this.verifiedSessionProfile?.userId !== session.user.id) {
        this.verifiedSessionProfile = null;
      }

      return {
        status: 'verified',
        session,
        spaces,
        attemptId,
        ...(allowDraftResume ? {} : { allowDraftResume: false }),
      };
    } catch (err) {
      markAuthTiming('aura:auth:session_end');
      if (attemptGen !== this.authGeneration) {
        if (parallelState.listTerminalAuth?.kind === 'error') {
          return { status: 'error', ...parallelState.listTerminalAuth };
        }
        return {
          status: 'error',
          code: 'SUPERSEDED',
          message: 'Account check was replaced by a newer action.',
          retryable: false,
          superseded: true,
        };
      }
      if (isAbortError(err)) {
        return {
          status: 'error',
          code: 'ABORTED',
          message: 'Account check was cancelled.',
          retryable: false,
          credentialsAccepted,
          superseded: true,
        };
      }
      if (parallelState.sessionRefreshError) {
        const refreshErr = parallelState.sessionRefreshError;
        return {
          status: 'error',
          code: refreshErr.code,
          message: refreshErr.message,
          retryable: refreshErr.retryable,
          retryAfterSeconds: refreshErr.retryAfterSeconds,
          httpStatus: refreshErr.httpStatus,
          ...(credentialsAccepted ? { credentialsAccepted: true } : {}),
        };
      }
      if (err instanceof ApiClientError) {
        if (err.code === 'ACCOUNT_CHANGED' || err.code === 'INVALID_AUTH_SUBJECT') {
          if (attemptGen === this.authGeneration) this.setAccessToken(null);
          return {
            status: 'error',
            code: err.code,
            message: err.message,
            retryable: false,
          };
        }
        if (err.status === 401) {
          if (attemptGen === this.authGeneration) this.setAccessToken(null);
          if (isRestore) return { status: 'guest' };
          if (isGoogleCallback) {
            return {
              status: 'error',
              code: 'SESSION_INVALID',
              message: 'We couldn’t finish Google sign-in. Please try again.',
              retryable: true,
              httpStatus: 401,
            };
          }
          return {
            status: 'error',
            code: 'SESSION_INVALID',
            message: 'Unable to validate your session. Please try again.',
            retryable: false,
            httpStatus: 401,
          };
        }
        return {
          status: 'error',
          code: err.code,
          message: err.status === 429
            ? 'Too many requests right now. Please wait a moment and try again.'
            : err.status >= 500
              ? 'The account service is temporarily unavailable. Please try again.'
              : err.message,
          retryable: err.retryable || err.status >= 500 || err.status === 429,
          retryAfterSeconds: err.retryAfterSeconds,
          httpStatus: err.status,
          ...(credentialsAccepted ? { credentialsAccepted: true } : {}),
        };
      }
      return {
        status: 'error',
        code: isTimeoutError(err) ? 'AUTH_TIMEOUT' : 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
        ...(credentialsAccepted ? { credentialsAccepted: true } : {}),
      };
    }
  }

  async getAuthSession(): Promise<AuthSessionResponse | null> {
    if (!this.accessToken) {
      const outcome = await this.refreshAccessToken();
      if (outcome.status !== 'ok') return null;
    }
    try {
      return await this.requestJson<AuthSessionResponse>('/auth/session');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) return null;
      throw err;
    }
  }

  private async authenticateEmail(
    operation: 'sign-in' | 'sign-up',
    email: string,
    password: string,
    name?: string,
  ): Promise<AuthSessionResponse> {
    const res = await this.submitCredentials(operation, email, password, undefined, name);
    if (res.status === 'verification_required') {
      throw new ApiClientError(403, {
        code: 'EMAIL_NOT_VERIFIED', message: res.message, retryable: false, request_id: 'unknown',
      });
    }
    if (res.status === 'error') {
      throw new ApiClientError(
        res.httpStatus ?? 503,
        {
          code: res.code,
          message: res.message,
          retryable: res.retryable,
          request_id: crypto.randomUUID(),
        },
        res.retryAfterSeconds,
      );
    }
    this.setAccessToken(res.status === 'jwt' ? res.token : null);
    if (res.status === 'jwt' && res.sessionUserProfile) {
      this.verifiedSessionProfile = res.sessionUserProfile;
    }
    const session = await this.getAuthSession();
    if (!session) {
      throw new ApiClientError(401, {
        code: 'SESSION_INVALID',
        message: 'Unable to validate your session. Please try again.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    if (!this.accessToken) return session;
    return mergeVerifiedSessionUser(session, this.accessToken, this.verifiedSessionProfile);
  }

  signInWithEmail(email: string, password: string): Promise<AuthSessionResponse> {
    return this.authenticateEmail('sign-in', email, password);
  }

  signUpWithEmail(email: string, password: string, name?: string): Promise<AuthSessionResponse> {
    return this.authenticateEmail('sign-up', email, password, name);
  }

  async signOut(): Promise<void> {
    this.signingOut = true;
    try {
      if (this.neonUrl) {
        let res: Response;
        try {
          res = await fetchWithTimeout(
            `${this.neonUrl}/sign-out`,
            { method: 'POST', credentials: 'include' },
            this.authTimeoutMs,
          );
        } catch {
          throw new ApiClientError(502, {
            code: 'SIGNOUT_FAILED',
            message: 'Could not complete sign-out right now. Please try again.',
            retryable: true,
            request_id: crypto.randomUUID(),
          });
        }
        if (!res.ok) {
          throw new ApiClientError(res.status, {
            code: 'SIGNOUT_FAILED',
            message: 'Could not complete sign-out right now. Please try again.',
            retryable: true,
            request_id: crypto.randomUUID(),
          });
        }
      }
      this.setAccessToken(null);
    } finally {
      this.signingOut = false;
    }
  }

  listWorkspaces(signal?: AbortSignal): Promise<{ items: Workspace[] }> {
    return this.requestJson('/workspaces', { signal });
  }

  createWorkspace(name: string): Promise<Workspace> {
    return this.requestJson('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  getWorkspace(workspaceId: string, options?: GetWorkspaceOptions): Promise<Workspace> {
    return this.requestJson(`/workspaces/${workspaceId}`, {
      ...this.demoRead(workspaceId),
      signal: options?.signal,
    });
  }

  renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
    return this.requestJson(`/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  }

  deleteWorkspace(workspaceId: string): Promise<void> {
    return this.requestJson(`/workspaces/${workspaceId}`, { method: 'DELETE' });
  }

  listSources(workspaceId: string, wait?: boolean): Promise<{ items: SourceDocument[] }> {
    return this.requestJson(
      `/workspaces/${workspaceId}/sources${wait ? '?wait=true' : ''}`,
      this.demoRead(workspaceId),
    );
  }

  getSource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}`, this.demoRead(workspaceId));
  }

  async uploadSource(
    workspaceId: string,
    file: File,
    docType: DocType,
    options?: UploadSourceOptions,
  ): Promise<SourceDocument> {
    const root = `/workspaces/${workspaceId}/sources`;
    const job = options?.resume;
    const finishing = async () => {
      if (job) {
        job.finishing = true;
        await persist(job);
        checkSession();
      }
    };
    const phase = options?.onUploadPhase ?? (() => {});
    const generation = this.authGeneration;
    const checkSession = () => {
      if (generation !== this.authGeneration) throw new DOMException('Session changed.', 'AbortError');
    };
    if (import.meta.env?.VITE_DIRECT_UPLOAD === 'true' && file.size >= 256 * 1024
        && file.size <= 40 * 1024 ** 2 && globalThis.crypto?.subtle) {
      phase('uploading');
      const [hash, wire] = await Promise.all([
        file.arrayBuffer().then(bytes => crypto.subtle.digest('SHA-256', bytes)),
        transportBody(file),
      ]);
      const connection = (navigator as Navigator & {connection?: {saveData?: boolean}}).connection;
      const parts = partCount(wire.size, Number(import.meta.env?.VITE_PARALLEL_UPLOAD_MIB ?? 0), connection?.saveData);
      const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      checkSession();
      const previous = job && reusable(job, digest, wire.size, import.meta.env.VITE_RESUME_HOST);
      let plan = previous ?? await this.requestJson<Plan | null>(
        root + '/prepare', { method: 'POST', body: JSON.stringify({ size: file.size, digest, wire_size: wire.size, parts }) },
      );
      checkSession();
      if (plan) {
        const ttlMs = Math.max(150000, ((plan.expires_in_seconds ?? 180) - 60) * 1000);
        let renewAt = previous ? job!.stage!.until - 60000 : Date.now() + ttlMs;
        if (job && !previous) {
          job.stage = { plan, until: Date.now() + ttlMs + 60000, digest, size: wire.size, saved: [] };
          await persist(job);
          checkSession();
        }
        let urls = plan.urls ?? (plan.url ? [plan.url] : []);
        let uploaded = urls.length === 0 && plan.url === null && !plan.urls;
        if (
          urls.length &&
          urls.length <= MAX_UPLOAD_PARTS &&
          urls.every(url => new URL(url).protocol === 'https:')
        ) {
          // Older servers return one URL and expect the original uncompressed file.
          const body = plan.urls ? wire : file;
          const width = Math.ceil(body.size / urls.length);
          const sent = new Array<number>(urls.length).fill(0);
          const complete = new Set<number>(job?.stage?.saved ?? []);
          for (const doneIdx of complete) {
            if (doneIdx >= 0 && doneIdx < urls.length) {
              sent[doneIdx] = Math.min(width, body.size - doneIdx * width);
            }
          }
          const startTime = Date.now();
          const initialBytes = sent.reduce((a, b) => a + b, 0);
          let smoothedSpeed = 0;
          let lastSampleTime = startTime;
          let lastSampleBytes = initialBytes;
          const emitTelemetry = (activePart: number, retrying = false) => {
            if (generation !== this.authGeneration) return;
            const totalSent = Math.min(body.size, sent.reduce((a, b) => a + b, 0));
            const now = Date.now();
            const dt = (now - lastSampleTime) / 1000;
            if (dt >= 0.4) {
              const instant = Math.max(0, totalSent - lastSampleBytes) / dt;
              smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.65 + instant * 0.35 : instant;
              lastSampleTime = now;
              lastSampleBytes = totalSent;
            }
            const remaining = Math.max(0, body.size - totalSent);
            const etaSeconds = smoothedSpeed > 0 ? remaining / smoothedSpeed : undefined;
            if (complete.size === urls.length) {
              phase('processing', 100, {
                bytesUploaded: body.size,
                totalBytes: body.size,
                bytesPerSec: smoothedSpeed || undefined,
                part: urls.length,
                totalParts: urls.length,
              });
            } else {
              phase('uploading', Math.min(99, Math.floor((100 * totalSent) / body.size)), {
                bytesUploaded: totalSent,
                totalBytes: body.size,
                bytesPerSec: smoothedSpeed || undefined,
                etaSeconds,
                part: activePart,
                totalParts: urls.length,
                retrying,
              });
            }
          };

          let renewing: Promise<void> | null = null;
          const ensureFreshUrls = async () => {
            if (Date.now() < renewAt || !plan) return;
            if (!renewing) {
              renewing = (async () => {
                const renewed = await this.requestJson<Plan>(
                  `${root}/prepare/${plan!.ticket}/renew`,
                  { method: 'POST' },
                );
                const freshUrls = renewed.urls ?? (renewed.url ? [renewed.url] : []);
                if (freshUrls.length === urls.length && freshUrls.every(u => new URL(u).protocol === 'https:')) {
                  plan = renewed;
                  urls = freshUrls;
                  const nextTtlMs = Math.max(150000, ((renewed.expires_in_seconds ?? 900) - 60) * 1000);
                  renewAt = Date.now() + nextTtlMs;
                  if (job?.stage) {
                    job.stage.plan = renewed;
                    job.stage.until = Date.now() + nextTtlMs + 60000;
                    await persist(job);
                  }
                }
              })().finally(() => { renewing = null; });
            }
            await renewing;
          };

          const queue = urls.map((_, idx) => idx).filter(idx => !complete.has(idx));
          let aborted: unknown = null;
          let failed: unknown = null;
          let allOk = true;
          const workers = Math.min(partConcurrency(Boolean(connection?.saveData)), Math.max(1, queue.length));
          const runWorker = async () => {
            while (queue.length && !aborted && !failed) {
              const i = queue.shift()!;
              const piece = urls.length === 1 ? body : body.slice(i * width, (i + 1) * width);
              let lastErr: unknown = null;
              let result: Response | null = null;
              let committed = false;
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  checkSession();
                  await ensureFreshUrls();
                  if (attempt > 0) emitTelemetry(complete.size + 1, true);
                  result = await sendUpload(
                    urls[i],
                    new Headers({ 'If-None-Match': '*' }),
                    piece,
                    phase,
                    (loaded) => {
                      sent[i] = Math.min(piece.size, loaded);
                      emitTelemetry(Math.min(urls.length, complete.size + 1), attempt > 0);
                    },
                  );
                  if (isPartUploadCommitted(result.status, attempt, Boolean(previous))) {
                    committed = true;
                    break;
                  }
                  if (result.status < 500 && result.status !== 403 && result.status !== 429) {
                    break;
                  }
                  if (result.status === 403) {
                    renewAt = 0;
                    await ensureFreshUrls().catch(() => {});
                  }
                } catch (err) {
                  if (err instanceof DOMException && err.name === 'AbortError') {
                    aborted = err;
                    return;
                  }
                  lastErr = err;
                  sent[i] = 0;
                }
                if (attempt < 2) {
                  await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
                }
              }
              if (!result) {
                failed = lastErr ?? new TypeError('Transfer interrupted.');
                allOk = false;
                return;
              }
              if (!committed) {
                allOk = false;
                if (job) {
                  failed = new TypeError('Transfer interrupted.');
                }
                return;
              }
              sent[i] = piece.size;
              complete.add(i);
              emitTelemetry(Math.min(urls.length, complete.size + 1));
              if (job?.stage) {
                checkSession();
                if (!job.stage.saved.includes(i)) job.stage.saved.push(i);
                await persist(job);
              }
            }
          };

          await Promise.all(Array.from({ length: workers }, () => runWorker()));
          checkSession();
          if (aborted) throw new DOMException('Upload cancelled.', 'AbortError');
          if (job && failed) throw failed;
          uploaded = allOk && complete.size === urls.length;
        }

        if (uploaded) {
          if (job) await finishing();
          phase('processing');
          try {
            // Never retry a potentially committed finish via the multipart path.
            return await this.requestJson(root + '/finish', {
              method: 'POST',
              body: JSON.stringify({ ticket: plan.ticket, filename: file.name, doc_type: docType }),
            });
          } catch (err) {
            // A 429 from the route limiter is guaranteed uncommitted; keep the job resumable.
            if (job && err instanceof ApiClientError && err.status === 429) {
              job.finishing = false;
              await persist(job);
            }
            throw err;
          }
        }
      }
    }
    if (job) await finishing();
    return this.requestJson(root, {
      method: 'POST',
      onUploadPhase: options?.onUploadPhase,
      bodyFactory: () => {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('doc_type', docType);
        return formData;
      },
    });
  }

  retrySource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}/retry`, {
      method: 'POST',
    });
  }

  deleteSource(workspaceId: string, sourceId: string): Promise<SourceDeleteAccepted> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}`, {
      method: 'DELETE',
    });
  }

  async getSourceFileData(workspaceId: string, sourceId: string): Promise<Uint8Array> {
    const res = await this.fetchApi(
      `/workspaces/${workspaceId}/sources/${sourceId}/file`,
      this.demoRead(workspaceId),
    );
    if (!res.ok) {
      throw new ApiClientError(res.status, {
        code: 'FILE_FETCH_FAILED',
        message: res.status === 503 && (await res.json().catch(() => null))?.error?.code === 'PDF_TRANSFER_LIMIT_REACHED'
          ? 'This server has reached its shared PDF transfer allowance. Your personal storage is unaffected.'
          : 'Could not load PDF file stream.',
        retryable: res.status >= 500,
        request_id: crypto.randomUUID(),
      });
    }
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  async getUserQuotaUsage(): Promise<{ sourceCount: number; storageBytes: number }> {
    const { items } = await this.listWorkspaces();
    return workspaceUsage(items);
  }

  listConversations(workspaceId: string): Promise<{ items: Conversation[] }> {
    return this.requestJson(`/workspaces/${workspaceId}/conversations`);
  }

  createConversation(
    workspaceId: string,
    title?: string | null,
  ): Promise<Conversation> {
    return this.requestJson(`/workspaces/${workspaceId}/conversations`, {
      method: 'POST',
      body: JSON.stringify({ title: title ?? null }),
    });
  }

  deleteConversation(workspaceId: string, conversationId: string): Promise<void> {
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}`,
      { method: 'DELETE' },
    );
  }

  listMessages(
    workspaceId: string,
    conversationId: string,
    params?: { limit?: number; before?: string },
  ): Promise<MessagesPageResponse> {
    const query = new URLSearchParams();
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.before) query.set('before', params.before);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}/messages${qs}`,
    );
  }

  deleteUserMessage(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}/messages/${messageId}`,
      { method: 'DELETE' },
    );
  }

  async streamQuestion(
    workspaceId: string,
    body: QuestionRequestBody,
    onEvent: (event: QuestionSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.fetchApi(`/workspaces/${workspaceId}/questions`, {
      ...this.demoRead(workspaceId),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      let errBody: ApiErrorBody = {
        code: `HTTP_${res.status}`,
        message: 'Failed to submit question.',
        retryable: res.status >= 500 || res.status === 429,
        request_id: crypto.randomUUID(),
      };
      try {
        const parsed = await res.json();
        if (parsed?.error) errBody = parsed.error;
      } catch {
        // Fallback
      }
      throw new ApiClientError(res.status, errBody);
    }

    if (!res.body) {
      throw new ApiClientError(500, {
        code: 'EMPTY_STREAM',
        message: 'Response stream was empty.',
        retryable: true,
        request_id: crypto.randomUUID(),
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, remainder } = parseSseBuffer(buffer);
      buffer = remainder;
      for (const evt of events) {
        onEvent(evt);
      }
    }
  }

  listCurriculumAudits(workspaceId: string): Promise<{ items: AuditSummary[] }> {
    return this.requestJson(`/workspaces/${workspaceId}/curriculum-audits`, this.demoRead(workspaceId));
  }

  getCurriculumAudit(
    workspaceId: string,
    auditId: string,
  ): Promise<CurriculumAudit> {
    return this.requestJson(
      `/workspaces/${workspaceId}/curriculum-audit/${auditId}`,
      this.demoRead(workspaceId),
    );
  }

  createCurriculumAudit(
    workspaceId: string,
    body: CreateAuditRequestBody,
  ): Promise<CreateAuditAccepted> {
    return this.requestJson(`/workspaces/${workspaceId}/curriculum-audit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
}
