import { RESERVED_DEMO_OWNER_ID } from './constants';
import { persist, reusable, type Job, type Plan } from './resume';
import { markAuthTiming } from '../utils/authTiming';
import {
  createLazyGoogleAuthDriver,
  extractSdkHttpError,
  getTrustedOAuthCallbacks,
  isAccountNotLinkedErrorCode,
  resolveGoogleOAuthRedirectUrl,
  stripOAuthCallbackParams,
  type GoogleAuthDriver,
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
  | { kind: 'signup'; email: string; password: string };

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

export interface AuthenticateOptions {
  signal?: AbortSignal;
  attemptId?: number;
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
  isGoogleSignInEnabled(): boolean;
  startGoogleSignIn(options?: { signal?: AbortSignal }): Promise<GoogleSignInStartResult>;

  /* Account client boundary (retained for direct callers / tests) */
  signInWithEmail(email: string, password: string): Promise<AuthSessionResponse>;
  signUpWithEmail(email: string, password: string): Promise<AuthSessionResponse>;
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

const AUTH_FETCH_TIMEOUT_MS = 15_000;

type JwtAcquireOutcome =
  | { status: 'ok'; token: string }
  | { status: 'unauthenticated' }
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

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = AUTH_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Request timed out.', 'TimeoutError'));
  }, timeoutMs);

  const callerSignal = init.signal;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new DOMException('Request timed out.', 'TimeoutError');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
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
  private readonly authTimeoutMs: number;
  private readonly googleAuth: GoogleAuthDriver;
  private demoWorkspaceId: string | null = null;
  private accessToken: string | null = null;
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
    options?: { authTimeoutMs?: number; googleAuth?: GoogleAuthDriver },
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.neonUrl = neonUrl?.trim().replace(/\/+$/, '');
    this.authTimeoutMs = options?.authTimeoutMs ?? AUTH_FETCH_TIMEOUT_MS;
    this.googleAuth = options?.googleAuth ?? createLazyGoogleAuthDriver(this.neonUrl);
  }

  isGoogleSignInEnabled(): boolean {
    return this.googleAuth.enabled;
  }

  private mapGoogleStartHttpError(
    httpErr: NormalizedSdkHttpError,
  ): Extract<GoogleSignInStartResult, { ok: false }> {
    if (httpErr.status === 403 && httpErr.code === 'INVALID_ORIGIN') {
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

    const timeout = AbortSignal.timeout(this.authTimeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    this.setAccessToken(null);
    const attemptGen = this.authGeneration;
    markAuthTiming('aura:auth:provider_start');

    try {
      const sdk = await raceWithSignal(this.googleAuth.loadClient(), signal);
      if (attemptGen !== this.authGeneration || signal?.aborted) {
        return { ok: false, superseded: true };
      }

      const result = await raceWithSignal(
        sdk.signIn.social({
          provider: 'google',
          disableRedirect: true,
          fetchOptions: { signal },
          callbackURL: callbacks.callbackURL,
          errorCallbackURL: callbacks.errorCallbackURL,
        }),
        signal,
      );
      if (attemptGen !== this.authGeneration || signal?.aborted) {
        return { ok: false, superseded: true };
      }

      if (result?.error) {
        return this.mapGoogleStartHttpError(
          extractSdkHttpError(result.error) ?? {
            status: result.error.status,
            code: result.error.code,
          },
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

  setAccessToken(token: string | null): void {
    this.accessToken = token;
    this.authGeneration += 1;
    this.refreshing = null;
  }

  private async fetchApi(path: string, init: FetchApiInit = {}): Promise<Response> {
    const {
      bodyFactory,
      onUploadPhase,
      public: isPublic,
      expectedToken,
      expectedGeneration,
      onRefreshError,
      ...baseInit
    } = init;
    const token = isPublic ? null : (expectedToken ?? this.accessToken);
    const generation = expectedGeneration ?? this.authGeneration;
    const send = (bearer: string | null) => {
      const headers = new Headers(baseInit.headers);
      if (bearer && !isPublic) headers.set('Authorization', `Bearer ${bearer}`);
      else if (isPublic) headers.delete('Authorization');
      const body = bodyFactory ? bodyFactory() : baseInit.body;
      const url = this.baseUrl + path;
      if (onUploadPhase && body instanceof FormData) {
        return sendUpload(url, headers, body, onUploadPhase);
      }
      return fetch(url, { ...baseInit, headers, body });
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
      const refreshOutcome = await raceWithSignal(
        this.refreshAccessToken(originalSub),
        baseInit.signal ?? undefined,
      );
      baseInit.signal?.throwIfAborted();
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
    // Bound account reads independently, including a stalled response body.
    const accountRead = !init.method && (path === '/auth/session' || path === '/workspaces' || init.public);
    const signal = accountRead
      ? AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(this.authTimeoutMs)])
      : init.signal;
    const response = await this.fetchApi(path, { ...init, headers, signal });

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
      } catch {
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
    let session: Response;
    try {
      session = await fetchWithTimeout(`${this.neonUrl}/get-session`, options, this.authTimeoutMs);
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
      if (extractJwtSub(headerJwt) === RESERVED_DEMO_OWNER_ID) {
        return {
          status: 'error',
          code: 'INVALID_AUTH_SUBJECT',
          message: 'This account cannot be used with AURA.',
          retryable: false,
        };
      }
      return { status: 'ok', token: headerJwt };
    }

    // Read body once when no usable header JWT is present.
    // Skip /token fallback on explicit JSON `null` or `{ session: null }`.
    let rawText = '';
    try {
      rawText = await session.text();
    } catch (err) {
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
      }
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
            return { status: 'unauthenticated' };
          }
          if (outcome.status === 'error') {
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
  ): Promise<
    | { status: 'jwt'; token: string }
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
            ...(signup ? { name: email.trim().split('@')[0] || 'AURA user' } : {}),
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
          return { status: 'verification_required', message: 'Check your email to confirm your account, then sign in.' };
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
    if (isJwt(headerJwt)) {
      return { status: 'jwt', token: headerJwt };
    }
    const rawText = await res.text().catch(() => '');
    const trimmed = rawText.trim();
    if (trimmed.length > 0) {
      try {
        const body = JSON.parse(trimmed) as { token?: unknown } | null;
        if (isJwt(body?.token)) {
          return { status: 'jwt', token: body.token };
        }
      } catch {
        // Treat unreadable success body as requiring cookie session exchange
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
    let token: string | null = null;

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
        const sdk = await raceWithSignal(this.googleAuth.loadClient(), callbackSignal);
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

        const sdkRes = await raceWithSignal(
          sdk.getSession({
            fetchOptions: {
              cache: 'no-store',
              credentials: 'include',
              signal: callbackSignal,
            },
          }),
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
      if (this.accessToken) {
        token = this.accessToken;
      } else {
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
        if (attemptGen !== this.authGeneration) {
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
      const session = await sessionPromise;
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
  ): Promise<AuthSessionResponse> {
    const res = await this.submitCredentials(operation, email, password);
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
    const session = await this.getAuthSession();
    if (!session) {
      throw new ApiClientError(401, {
        code: 'SESSION_INVALID',
        message: 'Unable to validate your session. Please try again.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    return session;
  }

  signInWithEmail(email: string, password: string): Promise<AuthSessionResponse> {
    return this.authenticateEmail('sign-in', email, password);
  }

  signUpWithEmail(email: string, password: string): Promise<AuthSessionResponse> {
    return this.authenticateEmail('sign-up', email, password);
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
