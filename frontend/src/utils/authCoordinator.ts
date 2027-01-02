import {
  ApiClientError,
  type AuraApiClient,
  type AuthAttemptResult,
  type SpacesLoadResult,
} from '../api/client';
import type { AuthUser, Workspace } from '../types/contracts';
import { GooglePopupIntent } from './googlePopupIntent';
import { markAuthTiming } from './authTiming';
import {
  GOOGLE_OAUTH_POPUP_CHANNEL,
  buildGoogleOAuthPopupFeatures,
  clearPendingGoogleOAuth,
  consumePendingGoogleOAuth,
  generateGoogleOAuthAttemptId,
  hashSubjectForBinding,
  inspectOAuthCallback,
  isDesktopGooglePopupSupported,
  parseGooglePopupMessage,
  savePendingGoogleLink,
  savePendingGoogleOAuth,
  stripOAuthCallbackParams,
  type OAuthCallbackErrorCategory,
} from './googleAuth';
import {
  GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS,
  GOOGLE_POPUP_MAX_WAIT_MS,
  startAuthConnectionKeepalive,
} from './prepareAuthConnection';

export interface AccountErrorState {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  credentialsAccepted?: boolean;
}

export type AuthUiState =
  | { status: 'checking' }
  | { status: 'session_pending_verification' }
  | { status: 'guest' }
  | { status: 'verification_required'; message: string }
  | { status: 'auth_error'; error: AccountErrorState }
  | { status: 'verified_list_pending'; user: AuthUser; webSearchAvailable: boolean }
  | {
      status: 'verified_ready';
      user: AuthUser;
      webSearchAvailable: boolean;
      spaces: Workspace[];
    }
  | {
      status: 'verified_list_error';
      user: AuthUser;
      webSearchAvailable: boolean;
      error: AccountErrorState;
    };

export type DemoUiState =
  | { status: 'loading' }
  | { status: 'ready'; workspace: Workspace; webSearchAvailable?: boolean }
  | { status: 'error'; message: string };

export interface PendingSpaceIntent {
  kind: 'new_space' | 'template';
  name: string;
}

export interface CreateSpaceErrorState {
  intent: PendingSpaceIntent;
  message: string;
  /** True when network/timeout/5xx left the server outcome ambiguous. */
  uncertain: boolean;
}

export type AuthModalSource =
  | 'header'
  | 'space_intent'
  | 'demo'
  | 'guest_prompt'
  | 'oauth_recovery';

export interface OAuthNoticeState {
  kind:
    | 'cancelled'
    | 'error'
    | 'account_not_linked'
    | 'connect_google_prompt'
    | 'google_linked'
    | 'link_cancelled'
    | 'link_error'
    | 'link_not_confirmed'
    | 'verification_error'
    | 'draft_not_created';
  message: string;
  detail?: string;
}

export type EmailVerificationUiState =
  | { status: 'idle'; verified: boolean | null }
  | { status: 'loading'; verified: boolean | null }
  | { status: 'verified'; verified: true }
  | { status: 'unverified'; verified: false }
  | { status: 'unsupported'; verified: null; message: string }
  | { status: 'error'; verified: boolean | null; message: string };

export interface VerificationNoticeState {
  kind: 'sent' | 'verified' | 'error';
  message: string;
  retryAfterSeconds?: number;
}

export type LinkedAccountsUiState =
  | { status: 'idle'; providers: string[] }
  | { status: 'loading'; providers: string[] }
  | { status: 'ready'; providers: string[] }
  | { status: 'unsupported'; providers: string[]; message: string }
  | { status: 'error'; providers: string[]; message: string };

const ACCOUNT_NOT_LINKED_NOTICE: OAuthNoticeState = {
  kind: 'account_not_linked',
  message:
    'This Google account could not be linked automatically. Sign in with your email and password to open your existing spaces.',
  detail:
    'Once signed in, we’ll guide you through setting up Google sign-in right away. To pick a different Google account, use a private window or another browser profile.',
};

const CONNECT_GOOGLE_PROMPT_NOTICE: OAuthNoticeState = {
  kind: 'connect_google_prompt',
  message: 'Signed in to your existing spaces. Set up Google sign-in once to use it next time.',
  detail:
    'Choose the Google account matching your AURA email address. You can keep using your password anytime.',
};

const GOOGLE_ALREADY_LINKED_NOTICE: OAuthNoticeState = {
  kind: 'google_linked',
  message:
    'Google is already connected to this account. You can use Continue with Google next time you sign in.',
};

const GOOGLE_LINKED_NOTICE: OAuthNoticeState = {
  kind: 'google_linked',
  message: 'Google is now connected. You can use Continue with Google next time you sign in.',
};

const LINK_NOT_CONFIRMED_NOTICE: OAuthNoticeState = {
  kind: 'link_not_confirmed',
  message:
    'Google connection was not completed. You are still signed in with your email and password.',
};

const SELF_HOSTED_DRAFT_DISCARDED_NOTICE: OAuthNoticeState = {
  kind: 'draft_not_created',
  message:
    'Your pending space draft was not created automatically after returning. Confirm you are signed in to the right account, then create it from My Spaces.',
};

function buildLinkErrorNotice(
  cancelled: boolean,
  category?: OAuthCallbackErrorCategory,
): OAuthNoticeState {
  if (cancelled) {
    return {
      kind: 'link_cancelled',
      message:
        'Google connection was cancelled. You are still signed in with your email and password.',
    };
  }
  if (category === 'email_does_not_match') {
    return {
      kind: 'link_error',
      message:
        'Choose the Google account that matches your AURA email address. Different emails cannot be connected automatically.',
      detail:
        'To pick a different Google account, use a private window or another browser profile.',
    };
  }
  if (category === 'account_already_linked_to_different_user') {
    return {
      kind: 'link_error',
      message:
        'That Google account is already connected to a different AURA account. Your spaces were not changed.',
    };
  }
  if (category === 'unable_to_link_account') {
    return {
      kind: 'link_error',
      message:
        'Google could not be connected to this account right now. Keep using your email and password, or check that your account email is verified.',
    };
  }
  return {
    kind: 'link_error',
    message: 'Could not connect Google to this account. Your email and password sign-in is unchanged.',
  };
}

function buildVerificationCallbackNotice(
  category: OAuthCallbackErrorCategory,
): OAuthNoticeState | null {
  if (category === 'token_expired') {
    return {
      kind: 'verification_error',
      message:
        'That verification link expired. Sign in or open your account menu to request a new verification code.',
    };
  }
  if (category === 'invalid_token') {
    return {
      kind: 'verification_error',
      message:
        'That verification link is no longer valid. Sign in or open your account menu to request a new verification code.',
    };
  }
  if (category === 'email_not_verified') {
    return {
      kind: 'verification_error',
      message:
        'Verify your email address to finish signing in. Send a verification code and enter it in the sign-in dialog.',
    };
  }
  return null;
}

export type GooglePopupUiState =
  | { status: 'idle' }
  | { status: 'waiting'; popupClosedHint: boolean; connectionSlow?: boolean }
  | { status: 'verifying' };

export interface GooglePopupNoticeState {
  kind: 'cancelled' | 'error';
  message: string;
}

export interface AuthCoordinatorSnapshot {
  auth: AuthUiState;
  demo: DemoUiState;
  pendingIntent: PendingSpaceIntent | null;
  createError: CreateSpaceErrorState | null;
  signOutError: string | null;
  oauthNotice: OAuthNoticeState | null;
  googlePopup: GooglePopupUiState;
  googlePopupNotice: GooglePopupNoticeState | null;
  linkedAccounts: LinkedAccountsUiState;
  emailVerification: EmailVerificationUiState;
  verificationSending: boolean;
  verificationVerifying: boolean;
  verificationNotice: VerificationNoticeState | null;
  passwordResetMode: boolean;
  passwordResetSending: boolean;
  passwordResetSubmitting: boolean;
  passwordResetNotice: VerificationNoticeState | null;
  googleLinkPending: boolean;
  googleLinkError: string | null;
  authModalOpen: boolean;
  authModalMode: 'signin' | 'signup';
  authModalSource: AuthModalSource;
  verificationMode: boolean;
}

export interface AuthCoordinatorHooks {
  onAccountCleared?: () => void;
  onAccountChanged?: (nextUser: AuthUser) => void;
  onOpenWorkspace?: (workspace: Workspace, options: { onboarding: boolean }) => void;
  onAuthenticatedFromDemo?: (firstSpace: Workspace) => void;
}

export interface AuthCoordinatorOptions {
  restoreRetryDelaysMs?: readonly number[];
  restoreTimeoutRetryDelayMs?: number;
  popupKeepaliveIntervalMs?: number;
  popupMaxWaitMs?: number;
  popupClosedPollIntervalMs?: number;
}

const DEFAULT_RESTORE_RETRY_DELAYS_MS: readonly number[] = [800, 2_000];
const DEFAULT_RESTORE_TIMEOUT_RETRY_DELAY_MS = 1_000;
const DEFAULT_POPUP_CLOSED_POLL_INTERVAL_MS = 1_000;
const RESTORE_MAX_TIMEOUT_RETRIES = 1;
const MAX_AUTO_RETRY_AFTER_SECONDS = 5;

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getRestoreRetryPlan(
  result: Extract<AuthAttemptResult, { status: 'error' }>,
  fastRetriesUsed: number,
  timeoutRetriesUsed: number,
  delays: readonly number[],
  timeoutDelayMs: number,
): { delayMs: number; kind: 'fast' | 'timeout' } | null {
  if (!result.retryable || result.superseded || result.credentialsAccepted) {
    return null;
  }
  if (
    result.code === 'ABORTED' ||
    result.code === 'SUPERSEDED' ||
    result.code === 'ACCOUNT_CHANGED' ||
    result.code === 'INVALID_AUTH_SUBJECT' ||
    result.code === 'INVALID_ORIGIN' ||
    result.code === 'AUTH_NOT_CONFIGURED' ||
    result.code === 'AUTH_RATE_LIMITED' ||
    result.httpStatus === 429
  ) {
    return null;
  }
  if (
    result.retryAfterSeconds !== undefined &&
    result.retryAfterSeconds > MAX_AUTO_RETRY_AFTER_SECONDS
  ) {
    return null;
  }
  const serverFloorMs =
    result.retryAfterSeconds !== undefined
      ? Math.max(0, result.retryAfterSeconds * 1000)
      : 0;
  if (result.code === 'AUTH_TIMEOUT' || result.code === 'TIMEOUT') {
    if (timeoutRetriesUsed >= RESTORE_MAX_TIMEOUT_RETRIES) return null;
    return { delayMs: Math.max(timeoutDelayMs, serverFloorMs), kind: 'timeout' };
  }
  if (fastRetriesUsed >= delays.length) return null;
  return { delayMs: Math.max(delays[fastRetriesUsed], serverFloorMs), kind: 'fast' };
}

function getRestoreSpacesRetryDelayMs(
  outcome: Extract<SpacesLoadResult, { status: 'error' }>,
  delays: readonly number[],
  timeoutDelayMs: number,
): number | null {
  if (!outcome.retryable || delays.length === 0) return null;
  if (
    outcome.code === 'ABORTED' ||
    outcome.code === 'AUTH_RATE_LIMITED' ||
    outcome.httpStatus === 429
  ) {
    return null;
  }
  if (
    outcome.retryAfterSeconds !== undefined &&
    outcome.retryAfterSeconds > MAX_AUTO_RETRY_AFTER_SECONDS
  ) {
    return null;
  }
  const serverFloorMs =
    outcome.retryAfterSeconds !== undefined
      ? Math.max(0, outcome.retryAfterSeconds * 1000)
      : 0;
  if (outcome.code === 'TIMEOUT' || outcome.code === 'AUTH_TIMEOUT') {
    return Math.max(timeoutDelayMs, serverFloorMs);
  }
  return Math.max(delays[0], serverFloorMs);
}

export interface SubmitCredentialsResult {
  ok: boolean;
  modalClosed?: boolean;
  redirecting?: boolean;
  popupWaiting?: boolean;
  error?: AccountErrorState;
  verificationMessage?: string;
}

export function isVerifiedAuth(
  auth: AuthUiState,
): auth is
  | { status: 'verified_list_pending'; user: AuthUser; webSearchAvailable: boolean }
  | {
      status: 'verified_ready';
      user: AuthUser;
      webSearchAvailable: boolean;
      spaces: Workspace[];
    }
  | {
      status: 'verified_list_error';
      user: AuthUser;
      webSearchAvailable: boolean;
      error: AccountErrorState;
    } {
  return (
    auth.status === 'verified_list_pending' ||
    auth.status === 'verified_ready' ||
    auth.status === 'verified_list_error'
  );
}

function isAmbiguousCreateError(err: unknown): boolean {
  if (err instanceof ApiClientError) {
    return err.status >= 500 || err.status === 408 || err.retryable;
  }
  return true;
}

function findMatchingTemplate(spaces: readonly Workspace[], name: string): Workspace | undefined {
  const target = name.trim().toLowerCase();
  return spaces.find((w) => !w.is_demo && w.name.trim().toLowerCase() === target);
}

export class AuthCoordinator {
  private readonly client: AuraApiClient;
  private readonly hooks: AuthCoordinatorHooks;
  private readonly restoreRetryDelaysMs: readonly number[];
  private readonly restoreTimeoutRetryDelayMs: number;
  private readonly popupKeepaliveIntervalMs: number;
  private readonly popupMaxWaitMs: number;
  private readonly popupClosedPollIntervalMs: number;
  private readonly listeners = new Set<() => void>();

  private snapshot: AuthCoordinatorSnapshot = {
    auth: { status: 'checking' },
    demo: { status: 'loading' },
    pendingIntent: null,
    createError: null,
    signOutError: null,
    oauthNotice: null,
    googlePopup: { status: 'idle' },
    googlePopupNotice: null,
    linkedAccounts: { status: 'idle', providers: [] },
    emailVerification: { status: 'idle', verified: null },
    verificationSending: false,
    verificationVerifying: false,
    verificationNotice: null,
    passwordResetMode: false,
    passwordResetSending: false,
    passwordResetSubmitting: false,
    passwordResetNotice: null,
    googleLinkPending: false,
    googleLinkError: null,
    authModalOpen: false,
    authModalMode: 'signin',
    authModalSource: 'header',
    verificationMode: false,
  };

  private attemptId = 0;
  private listVersion = 0;
  private linkedAccountsVersion = 0;
  private emailVerificationVersion = 0;
  private demoAttemptId = 0;
  private authController: AbortController | null = null;
  private linkController: AbortController | null = null;
  private verificationController: AbortController | null = null;
  private demoController: AbortController | null = null;
  private authInFlight = false;
  private demoInFlight = false;
  private credentialPostInFlight = false;
  private googleSignInInFlight = false;
  private googleLinkInFlight = false;
  private verificationSendInFlight = false;
  private verificationVerifyInFlight = false;
  private passwordResetSendInFlight = false;
  private passwordResetSubmitInFlight = false;
  private offerConnectGoogleAfterRecovery = false;
  private oauthCallbackChecked = false;
  private pendingOAuthState:
    | {
        kind: 'verifier' | 'return';
        intent: PendingSpaceIntent | null;
      }
    | {
        kind: 'cookie_return';
        intent: null;
        hadDraftIntent: boolean;
      }
    | {
        kind: 'link_return';
        callbackKind: 'verifier' | 'none';
        subjectHash: string;
        intent: null;
      }
    | null = null;
  private activeUserId: string | null = null;
  private signInChannel: BroadcastChannel | null = null;
  private signInRevision = 0;
  private creatingForAttempt: number | null = null;
  private readonly googleIntent = new GooglePopupIntent();
  private popupSession: {
    attemptId: string;
    hadDraftIntent: boolean;
    source: AuthModalSource;
    popup: Window;
    channel: BroadcastChannel;
    stopKeepalive: () => void;
    closedPollTimer: ReturnType<typeof setInterval> | null;
  } | null = null;
  private disposed = false;

  constructor(
    client: AuraApiClient,
    hooks: AuthCoordinatorHooks = {},
    options: AuthCoordinatorOptions = {},
  ) {
    this.client = client;
    this.hooks = hooks;
    this.restoreRetryDelaysMs = options.restoreRetryDelaysMs ?? DEFAULT_RESTORE_RETRY_DELAYS_MS;
    this.restoreTimeoutRetryDelayMs =
      options.restoreTimeoutRetryDelayMs ?? DEFAULT_RESTORE_TIMEOUT_RETRY_DELAY_MS;
    this.popupKeepaliveIntervalMs =
      options.popupKeepaliveIntervalMs ?? GOOGLE_POPUP_KEEPALIVE_INTERVAL_MS;
    this.popupMaxWaitMs = options.popupMaxWaitMs ?? GOOGLE_POPUP_MAX_WAIT_MS;
    this.popupClosedPollIntervalMs =
      options.popupClosedPollIntervalMs ?? DEFAULT_POPUP_CLOSED_POLL_INTERVAL_MS;
  }

  getSnapshot(): AuthCoordinatorSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(patch: Partial<AuthCoordinatorSnapshot>): void {
    if (this.disposed) return;
    if (patch.authModalOpen === false || patch.auth || patch.passwordResetMode || patch.verificationMode) {
      this.googleIntent.discard();
    }
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private beginAuthAttempt(): { id: number; signal: AbortSignal } {
    this.googleIntent.discard();
    this.authController?.abort();
    const controller = new AbortController();
    this.authController = controller;
    const id = ++this.attemptId;
    this.authInFlight = true;
    return { id, signal: controller.signal };
  }

  private clearPrivateAccount(nextAuth: AuthUiState, clearIntent = true): void {
    const hadUser = this.activeUserId !== null || isVerifiedAuth(this.snapshot.auth);
    this.cleanupGooglePopup({ closeWindow: true });
    this.activeUserId = null;
    this.listVersion += 1;
    this.linkedAccountsVersion += 1;
    this.emailVerificationVersion += 1;
    this.linkController?.abort();
    this.linkController = null;
    this.verificationController?.abort();
    this.verificationController = null;
    this.googleSignInInFlight = false;
    this.googleLinkInFlight = false;
    this.verificationSendInFlight = false;
    this.verificationVerifyInFlight = false;
    this.passwordResetSendInFlight = false;
    this.passwordResetSubmitInFlight = false;
    this.offerConnectGoogleAfterRecovery = false;
    if (clearIntent) {
      clearPendingGoogleOAuth();
      this.pendingOAuthState = null;
    }
    this.emit({
      auth: nextAuth,
      signOutError: null,
      googlePopup: { status: 'idle' },
      googlePopupNotice: null,
      linkedAccounts: { status: 'idle', providers: [] },
      emailVerification: { status: 'idle', verified: null },
      verificationSending: false,
      verificationVerifying: false,
      passwordResetMode: false,
      passwordResetSending: false,
      passwordResetSubmitting: false,
      passwordResetNotice: null,
      ...(nextAuth.status === 'verification_required'
        ? {}
        : { verificationNotice: null, verificationMode: false }),
      googleLinkPending: false,
      googleLinkError: null,
      ...(clearIntent ? { pendingIntent: null, createError: null } : {}),
    });
    if (hadUser) {
      this.hooks.onAccountCleared?.();
    }
  }

  private handleVerifiedUserChange(user: AuthUser): void {
    if (this.activeUserId && this.activeUserId !== user.id) {
      this.listVersion += 1;
      this.linkedAccountsVersion += 1;
      this.emailVerificationVersion += 1;
      this.linkController?.abort();
      this.linkController = null;
      this.verificationController?.abort();
      this.verificationController = null;
      this.googleLinkInFlight = false;
      this.verificationSendInFlight = false;
      this.verificationVerifyInFlight = false;
      this.passwordResetSendInFlight = false;
      this.passwordResetSubmitInFlight = false;
      this.offerConnectGoogleAfterRecovery = false;
      this.emit({
        pendingIntent: null,
        createError: null,
        signOutError: null,
        linkedAccounts: { status: 'idle', providers: [] },
        emailVerification: { status: 'idle', verified: null },
        verificationSending: false,
        verificationVerifying: false,
        verificationNotice: null,
        verificationMode: false,
        passwordResetMode: false,
        passwordResetSending: false,
        passwordResetSubmitting: false,
        passwordResetNotice: null,
        googleLinkPending: false,
        googleLinkError: null,
      });
      this.hooks.onAccountChanged?.(user);
    }
    this.activeUserId = user.id;
  }

  /**
   * Starts demo metadata/detail and account restoration independently and in parallel.
   * Safe to call multiple times (e.g. React StrictMode double-effects).
   */
  startInitialLoad(): void {
    this.disposed = false;
    if (!this.signInChannel && !this.client.isOfflineDemo &&
        this.client.getAuthMode?.() === 'self_hosted' && typeof window !== 'undefined' &&
        typeof window.BroadcastChannel === 'function') {
      try {
        this.signInChannel = new window.BroadcastChannel('aura:session');
        this.signInChannel.onmessage = ({ data }) => {
          // A hint only. The other tab cannot supply an identity, token or draft.
          if (data === 'signed-in' || data === 'signed-out') this.googleIntent.discard();
          if (data === 'signed-out') {
            if (this.disposed) return;
            this.handleExternalSessionCleared();
            return;
          }
          if (data !== 'signed-in' || this.disposed || this.snapshot.authModalOpen ||
              this.snapshot.pendingIntent || this.googleSignInInFlight || this.credentialPostInFlight) return;
          this.signInRevision++;
          if (this.snapshot.auth.status === 'guest' && !this.authInFlight) void this.restoreSession();
        };
      } catch {
        // Privacy settings may disable cross-tab messaging.
      }
    }
    this.client.onSessionEnded = () => {
      if (
        !this.activeUserId &&
        this.snapshot.auth.status !== 'session_pending_verification'
      ) {
        return;
      }
      this.attemptId++;
      this.authController?.abort();
      this.authController = null;
      this.authInFlight = false;
      this.credentialPostInFlight = false;
      this.googleSignInInFlight = false;
      this.clearPrivateAccount({ status: 'guest' });
    };
    if (!this.authInFlight && this.snapshot.auth.status === 'checking') {
      void this.restoreSession();
    }
    if (!this.demoInFlight && this.snapshot.demo.status === 'loading') {
      void this.loadDemo();
    }
  }

  async loadDemo(): Promise<void> {
    this.demoController?.abort();
    const controller = new AbortController();
    this.demoController = controller;
    const myDemoId = ++this.demoAttemptId;
    this.demoInFlight = true;

    if (this.snapshot.demo.status !== 'loading') {
      this.emit({ demo: { status: 'loading' } });
    }
    markAuthTiming('aura:demo:start');

    try {
      const demoSession = await this.client.getDemoSession(controller.signal);
      if (myDemoId !== this.demoAttemptId || controller.signal.aborted) return;

      const demoWs = await this.client.getWorkspace(demoSession.workspace.id, {
        signal: controller.signal,
      });
      if (myDemoId !== this.demoAttemptId || controller.signal.aborted) return;

      markAuthTiming('aura:demo:ready');
      this.emit({ demo: {
        status: 'ready', workspace: demoWs,
        ...(demoSession.web_search_available !== undefined && {
          webSearchAvailable: demoSession.web_search_available,
        }),
      } });
    } catch {
      if (myDemoId !== this.demoAttemptId || controller.signal.aborted) return;
      this.emit({
        demo: {
          status: 'error',
          message: 'Could not load the sample space right now.',
        },
      });
    } finally {
      if (myDemoId === this.demoAttemptId) {
        this.demoInFlight = false;
      }
    }
  }

  async restoreSession(): Promise<void> {
    if (!this.oauthCallbackChecked) {
      this.oauthCallbackChecked = true;
      const callback = inspectOAuthCallback();
      const verificationCallbackNotice =
        callback.kind === 'error' && callback.category
          ? buildVerificationCallbackNotice(callback.category)
          : null;
      if (verificationCallbackNotice) {
        stripOAuthCallbackParams();
        clearPendingGoogleOAuth();
        this.emit({
          oauthNotice: verificationCallbackNotice,
          pendingIntent: null,
          createError: null,
        });
      } else if (this.client.isGoogleSignInEnabled()) {
        const pending = consumePendingGoogleOAuth();
        if (pending?.action === 'link') {
          if (callback.kind !== 'none') {
            stripOAuthCallbackParams();
          }
          if (callback.kind === 'error') {
            this.emit({
              oauthNotice: buildLinkErrorNotice(callback.cancelled, callback.category),
              pendingIntent: null,
              createError: null,
            });
          } else if (callback.kind === 'incomplete') {
            this.emit({
              oauthNotice: LINK_NOT_CONFIRMED_NOTICE,
              pendingIntent: null,
              createError: null,
            });
          } else {
            this.pendingOAuthState = {
              kind: 'link_return',
              callbackKind: callback.kind === 'verifier' ? 'verifier' : 'none',
              subjectHash: pending.subjectHash,
              intent: null,
            };
            this.emit({ pendingIntent: null, createError: null });
          }
        } else if (callback.kind === 'verifier' && pending) {
          this.pendingOAuthState = { kind: 'verifier', intent: pending.intent };
        } else if (callback.kind !== 'none') {
          stripOAuthCallbackParams();
          if (
            callback.kind === 'error' &&
            callback.category === 'account_not_linked' &&
            pending
          ) {
            this.emit({
              oauthNotice: ACCOUNT_NOT_LINKED_NOTICE,
              pendingIntent: null,
              createError: null,
            });
          } else {
            const cancelled = callback.kind === 'error' && callback.cancelled;
            this.emit({
              oauthNotice: {
                kind: cancelled ? 'cancelled' : 'error',
                message: cancelled
                  ? 'Google sign-in was cancelled. You can try again or use your email and password.'
                  : 'Google sign-in did not complete. Please try again or use your email and password.',
              },
              ...(pending ? { pendingIntent: null } : {}),
            });
          }
        } else if (pending) {
          // Managed auth attaches neon_auth_session_verifier on real callbacks;
          // self-hosted Better Auth sets a same-origin HttpOnly session cookie and
          // redirects cleanly with no verifier parameter.
          if (this.client.getAuthMode?.() === 'self_hosted') {
            // Self-hosted Better Auth redirects cleanly with only a same-origin
            // HttpOnly session cookie (no neon_auth_session_verifier). Never
            // auto-create an unbound draft from a cookie-only return, because a
            // Back navigation or reload after an abandoned attempt could restore
            // another tab's cookie and write under the wrong account.
            this.pendingOAuthState = {
              kind: 'cookie_return',
              intent: null,
              hadDraftIntent: pending.intent !== null,
            };
          } else {
            // Back and ordinary reloads can restore a cookie from another account.
            // Only a verifier return may resume a draft automatically.
            this.pendingOAuthState = { kind: 'return', intent: null };
          }
        }
      } else if (callback.kind !== 'none') {
        // A rollout may have been disabled while Google was open.
        // Discard recognized callback params and pending state without redeeming them.
        stripOAuthCallbackParams();
        clearPendingGoogleOAuth();
      }
    }

    const activeOAuth = this.pendingOAuthState;
    const { id, signal } = this.beginAuthAttempt();
    const preservedSource = this.snapshot.authModalSource;
    this.emit({
      auth: { status: 'checking' },
      authModalOpen: false,
      signOutError: null,
    });

    const isVerifierCallback =
      activeOAuth?.kind === 'verifier' ||
      activeOAuth?.kind === 'cookie_return' ||
      (activeOAuth?.kind === 'link_return' && activeOAuth.callbackKind === 'verifier');
    const authIntent = isVerifierCallback
      ? { kind: 'google_callback' as const }
      : { kind: 'restore' as const };

    const allowAutoRetry = authIntent.kind === 'restore';
    const allowEarlyCookieIndicator =
      this.client.getAuthMode?.() === 'self_hosted' &&
      (authIntent.kind === 'restore' || activeOAuth?.kind === 'cookie_return');
    const onFreshCookieSession = allowEarlyCookieIndicator
      ? () => {
          if (
            id !== this.attemptId ||
            signal.aborted ||
            this.snapshot.auth.status !== 'checking'
          ) {
            return;
          }
          this.emit({ auth: { status: 'session_pending_verification' } });
          markAuthTiming('aura:auth:cookie_confirmed');
        }
      : undefined;

    let fastRetriesUsed = 0;
    let timeoutRetriesUsed = 0;
    const signInRevision = this.signInRevision;
    let result = await this.client.authenticate(authIntent, {
      signal,
      attemptId: id,
      ...(onFreshCookieSession ? { onFreshCookieSession } : {}),
    });
    // A different tab might have completed sign-in during this cookie read.
    if (result.status === 'guest' && signInRevision !== this.signInRevision &&
        !activeOAuth && id === this.attemptId && !signal.aborted &&
        !this.snapshot.pendingIntent && !this.snapshot.authModalOpen) {
      result = await this.client.authenticate({ kind: 'restore' }, { signal, attemptId: id, onFreshCookieSession });
    }
    while (allowAutoRetry && result.status === 'error') {
      if (id !== this.attemptId || signal.aborted) return;
      const plan = getRestoreRetryPlan(
        result,
        fastRetriesUsed,
        timeoutRetriesUsed,
        this.restoreRetryDelaysMs,
        this.restoreTimeoutRetryDelayMs,
      );
      if (!plan) break;
      if (plan.kind === 'timeout') timeoutRetriesUsed += 1;
      else fastRetriesUsed += 1;
      const proceed = await waitWithSignal(plan.delayMs, signal);
      if (!proceed || id !== this.attemptId || signal.aborted) return;
      result = await this.client.authenticate(authIntent, {
        signal,
        attemptId: id,
        ...(onFreshCookieSession ? { onFreshCookieSession } : {}),
      });
    }
    if (id !== this.attemptId) return;
    this.authInFlight = false;
    this.pendingOAuthState = null;

    if (result.status === 'guest') {
      if (activeOAuth?.kind === 'link_return') {
        clearPendingGoogleOAuth();
        this.emit({ oauthNotice: LINK_NOT_CONFIRMED_NOTICE });
        this.clearPrivateAccount({ status: 'guest' }, true);
        return;
      }
      if (activeOAuth?.kind === 'return' || activeOAuth?.kind === 'cookie_return') {
        clearPendingGoogleOAuth();
        this.emit({
          oauthNotice: {
            kind: 'error',
            message: 'Google sign-in did not finish. If you didn’t cancel, check that cookies are allowed and try again.',
          },
        });
        this.clearPrivateAccount({ status: 'guest' }, true);
        return;
      }
      this.clearPrivateAccount({ status: 'guest' }, false);
      if (this.snapshot.pendingIntent) this.openAuthModal('signup', 'space_intent');
      return;
    }

    if (result.status === 'verification_required') {
      clearPendingGoogleOAuth();
      this.clearPrivateAccount({
        status: 'verification_required',
        message: result.message,
      }, activeOAuth !== null);
      return;
    }

    if (result.status === 'error') {
      if (activeOAuth) {
        clearPendingGoogleOAuth();
      }
      if (
        (activeOAuth?.kind === 'verifier' || activeOAuth?.kind === 'cookie_return') &&
        result.code === 'ACCOUNT_NOT_LINKED'
      ) {
        this.emit({ oauthNotice: ACCOUNT_NOT_LINKED_NOTICE });
        this.clearPrivateAccount({ status: 'guest' }, true);
        return;
      }
      if (result.code === 'ACCOUNT_CHANGED' || result.code === 'INVALID_AUTH_SUBJECT') {
        this.clearPrivateAccount({
          status: 'auth_error',
          error: {
            code: result.code,
            message: result.message,
            retryable: false,
          },
        }, true);
        return;
      }
      this.emit({
        auth: {
          status: 'auth_error',
          error: {
            code: result.code,
            message: result.message,
            retryable: result.retryable,
            retryAfterSeconds: result.retryAfterSeconds,
            credentialsAccepted: result.credentialsAccepted,
          },
        },
        ...(activeOAuth ? { pendingIntent: null } : {}),
      });
      return;
    }

    // Verified: enforce initiating subject binding before confirming a link return.
    const { session, spaces } = result;
    if (activeOAuth?.kind === 'link_return') {
      const currentHash = await hashSubjectForBinding(session.user.id);
      if (id !== this.attemptId) return;
      if (!currentHash || currentHash !== activeOAuth.subjectHash) {
        this.clearPrivateAccount(
          {
            status: 'auth_error',
            error: {
              code: 'ACCOUNT_CHANGED',
              message:
                'Your signed-in account changed during Google connection. Please sign in again.',
              retryable: false,
            },
          },
          true,
        );
        return;
      }
    }

    const webSearchAvailable = session.web_search_available === true;
    this.handleVerifiedUserChange(session.user);
    const listVer = ++this.listVersion;
    const isLinkReturn = activeOAuth?.kind === 'link_return';
    const isCookieReturn = activeOAuth?.kind === 'cookie_return';
    const allowDraftResume =
      !isLinkReturn && !isCookieReturn && result.allowDraftResume !== false;
    const dropPendingIntent = activeOAuth !== null && !allowDraftResume;
    const restoredIntent =
      allowDraftResume && activeOAuth?.intent && !this.snapshot.pendingIntent
        ? activeOAuth.intent
        : undefined;
    const nextOAuthNotice =
      isCookieReturn && activeOAuth.hadDraftIntent
        ? SELF_HOSTED_DRAFT_DISCARDED_NOTICE
        : !isLinkReturn &&
            (activeOAuth !== null ||
              this.snapshot.oauthNotice?.kind === 'account_not_linked' ||
              this.snapshot.oauthNotice?.kind === 'connect_google_prompt')
          ? null
          : undefined;
    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: session.user,
        webSearchAvailable,
      },
      signOutError: null,
      ...(nextOAuthNotice !== undefined ? { oauthNotice: nextOAuthNotice } : {}),
      ...(dropPendingIntent
        ? { pendingIntent: null }
        : restoredIntent
          ? { pendingIntent: restoredIntent }
          : {}),
    });
    markAuthTiming('aura:auth:verified_shown');
    if (isCookieReturn) this.signInChannel?.postMessage('signed-in');

    const linkConfirmPromise = isLinkReturn
      ? this.confirmGoogleLinkAfterReturn(id, session.user.id)
      : Promise.resolve();

    let spacesOutcome = await spaces;
    if (id !== this.attemptId || listVer !== this.listVersion) return;

    if (allowAutoRetry && spacesOutcome.status === 'error') {
      const retryDelayMs = getRestoreSpacesRetryDelayMs(
        spacesOutcome,
        this.restoreRetryDelaysMs,
        this.restoreTimeoutRetryDelayMs,
      );
      if (retryDelayMs !== null) {
        const proceed = await waitWithSignal(retryDelayMs, signal);
        if (!proceed || id !== this.attemptId || listVer !== this.listVersion) return;
        try {
          const retried = await this.client.listWorkspaces(signal);
          if (id !== this.attemptId || listVer !== this.listVersion) return;
          spacesOutcome = { status: 'ok', items: retried.items };
        } catch (err) {
          if (id !== this.attemptId || listVer !== this.listVersion) return;
          if (err instanceof ApiClientError) {
            if (err.code === 'ACCOUNT_CHANGED' || err.code === 'INVALID_AUTH_SUBJECT' || err.status === 401) {
              spacesOutcome = {
                status: 'unauthenticated',
                code: err.code,
                message: err.message,
              };
            } else {
              spacesOutcome = {
                status: 'error',
                code: err.code,
                message: err.message,
                retryable: err.retryable || err.status >= 500 || err.status === 429,
                retryAfterSeconds: err.retryAfterSeconds,
                httpStatus: err.status,
              };
            }
          } else {
            const name = err && typeof err === 'object' ? (err as { name?: string }).name : undefined;
            spacesOutcome = {
              status: 'error',
              code: name === 'TimeoutError' ? 'TIMEOUT' : name === 'AbortError' ? 'ABORTED' : 'NETWORK_ERROR',
              message: 'Could not load your spaces right now. Please try again.',
              retryable: name !== 'AbortError',
            };
          }
        }
      }
    }

    await this.applySpacesResult(
      id,
      session.user,
      webSearchAvailable,
      spacesOutcome,
      preservedSource === 'demo' ? 'header' : preservedSource,
    );
    await linkConfirmPromise;
  }

  private async confirmGoogleLinkAfterReturn(
    attemptId: number,
    userId: string,
  ): Promise<void> {
    const accounts = await this.loadLinkedAccounts(true);
    if (attemptId !== this.attemptId || userId !== this.activeUserId) return;
    if (accounts?.status === 'ready' && accounts.providers.includes('google')) {
      this.emit({ oauthNotice: GOOGLE_LINKED_NOTICE, googleLinkError: null });
      return;
    }
    if (accounts?.status === 'unsupported') {
      this.emit({
        oauthNotice: {
          kind: 'link_not_confirmed',
          message: accounts.message,
        },
      });
      return;
    }
    this.emit({ oauthNotice: LINK_NOT_CONFIRMED_NOTICE });
  }

  private async applySpacesResult(
    id: number,
    user: AuthUser,
    webSearchAvailable: boolean,
    outcome: SpacesLoadResult,
    source: AuthModalSource,
  ): Promise<void> {
    if (id !== this.attemptId) return;

    if (outcome.status === 'unauthenticated') {
      if (outcome.code === 'ACCOUNT_CHANGED' || outcome.code === 'INVALID_AUTH_SUBJECT') {
        this.clearPrivateAccount({
          status: 'auth_error',
          error: {
            code: outcome.code,
            message: outcome.message ?? 'Your session changed. Please sign in again.',
            retryable: false,
          },
        }, true);
      } else {
        this.clearPrivateAccount({ status: 'guest' }, true);
      }
      return;
    }

    if (outcome.status === 'error') {
      // Keep user verified; show scoped retry inside My Spaces
      this.emit({
        auth: {
          status: 'verified_list_error',
          user,
          webSearchAvailable,
          error: {
            code: outcome.code,
            message: outcome.message,
            retryable: outcome.retryable,
            retryAfterSeconds: outcome.retryAfterSeconds,
          },
        },
      });
      return;
    }

    this.emit({
      auth: {
        status: 'verified_ready',
        user,
        webSearchAvailable,
        spaces: outcome.items,
      },
    });
    markAuthTiming('aura:auth:spaces_usable');

    // A draft may arrive while either the session or the list is pending.
    const intent = this.snapshot.pendingIntent;
    if (intent) {
      this.emit({ pendingIntent: null });
      // createSpace publishes its own recovery state. Never reject a detached auth task.
      await this.createSpace(intent.name, intent.kind).catch(() => {});
    } else if (source === 'demo' && outcome.items.length > 0) {
      this.hooks.onAuthenticatedFromDemo?.(outcome.items[0]);
    }
  }

  openAuthModal(
    mode: 'signin' | 'signup',
    source: AuthModalSource = 'header',
    pendingIntent?: PendingSpaceIntent | null,
    options?: { verificationMode?: boolean },
  ): void {
    // Already verified users clicking sign-in from demo are directed to personal spaces
    if (isVerifiedAuth(this.snapshot.auth) && source === 'demo') {
      const spaces = this.snapshot.auth.status === 'verified_ready' ? this.snapshot.auth.spaces : [];
      if (spaces.length > 0) {
        this.hooks.onAuthenticatedFromDemo?.(spaces[0]);
      }
      return;
    }
    if (source === 'oauth_recovery') {
      this.offerConnectGoogleAfterRecovery = true;
    }
    this.emit({
      authModalOpen: true,
      authModalMode: source === 'oauth_recovery' || options?.verificationMode ? 'signin' : mode,
      authModalSource: source,
      verificationMode: Boolean(options?.verificationMode),
      verificationNotice: null,
      passwordResetMode: false,
      passwordResetNotice: null,
      oauthNotice: null,
      googlePopupNotice: null,
      ...(source === 'oauth_recovery'
        ? { pendingIntent: null, createError: null }
        : pendingIntent !== undefined
          ? { pendingIntent }
          : {}),
    });
  }

  clearVerificationNotice(): void {
    if (!this.snapshot.verificationNotice) return;
    this.emit({ verificationNotice: null });
  }

  setVerificationMode(enabled: boolean): void {
    if (this.snapshot.verificationMode === enabled && !this.snapshot.passwordResetMode) return;
    this.emit({
      verificationMode: enabled,
      verificationNotice: null,
      ...(enabled ? { passwordResetMode: false, passwordResetNotice: null } : {}),
    });
  }

  setPasswordResetMode(enabled: boolean): void {
    if (this.snapshot.passwordResetMode === enabled && !this.snapshot.verificationMode) return;
    this.emit({
      passwordResetMode: enabled,
      passwordResetNotice: null,
      ...(enabled ? { verificationMode: false, verificationNotice: null } : {}),
    });
  }

  async requestPasswordResetCode(email: string): Promise<{
    ok: boolean;
    message?: string;
    retryAfterSeconds?: number;
  }> {
    if (
      this.client.getAuthMode?.() !== 'self_hosted' ||
      !this.client.requestPasswordResetCode ||
      !this.client.isEmailVerificationEnabled()
    ) {
      const message = 'Password reset is not available in this environment.';
      this.emit({ passwordResetNotice: { kind: 'error', message } });
      return { ok: false, message };
    }
    if (this.passwordResetSendInFlight || this.passwordResetSubmitInFlight) {
      return { ok: false };
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    this.passwordResetSendInFlight = true;
    this.verificationController?.abort();
    const controller = new AbortController();
    this.verificationController = controller;
    this.emit({ passwordResetSending: true, passwordResetNotice: null });

    let res: Awaited<ReturnType<NonNullable<AuraApiClient['requestPasswordResetCode']>>>;
    try {
      res = await this.client.requestPasswordResetCode(email, {
        signal: controller.signal,
      });
    } catch {
      res = {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }
    if (this.verificationController === controller) {
      this.verificationController = null;
    }
    this.passwordResetSendInFlight = false;

    if (!res.ok) {
      if (res.superseded) {
        this.emit({ passwordResetSending: false });
        return { ok: false };
      }
      this.emit({
        passwordResetSending: false,
        passwordResetNotice: {
          kind: 'error',
          message: res.message,
          retryAfterSeconds: res.retryAfterSeconds,
        },
      });
      return {
        ok: false,
        message: res.message,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }

    this.emit({
      passwordResetSending: false,
      passwordResetNotice: {
        kind: 'sent',
        message: res.message,
      },
    });
    return { ok: true, message: res.message };
  }

  async resetPasswordWithCode(
    email: string,
    otp: string,
    newPassword: string,
  ): Promise<{
    ok: boolean;
    message?: string;
    retryAfterSeconds?: number;
  }> {
    if (
      this.client.getAuthMode?.() !== 'self_hosted' ||
      !this.client.resetPasswordWithCode ||
      !this.client.isEmailVerificationEnabled()
    ) {
      const message = 'Password reset is not available in this environment.';
      this.emit({ passwordResetNotice: { kind: 'error', message } });
      return { ok: false, message };
    }
    if (this.passwordResetSubmitInFlight || this.passwordResetSendInFlight) {
      return { ok: false };
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    this.passwordResetSubmitInFlight = true;
    this.verificationController?.abort();
    const controller = new AbortController();
    this.verificationController = controller;
    this.emit({ passwordResetSubmitting: true, passwordResetNotice: null });

    let res: Awaited<ReturnType<NonNullable<AuraApiClient['resetPasswordWithCode']>>>;
    try {
      res = await this.client.resetPasswordWithCode(email, otp, newPassword, {
        signal: controller.signal,
      });
    } catch {
      res = {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }
    if (this.verificationController === controller) {
      this.verificationController = null;
    }
    this.passwordResetSubmitInFlight = false;

    if (!res.ok) {
      if (res.superseded) {
        this.emit({ passwordResetSubmitting: false });
        return { ok: false };
      }
      this.emit({
        passwordResetSubmitting: false,
        passwordResetNotice: {
          kind: 'error',
          message: res.message,
          retryAfterSeconds: res.retryAfterSeconds,
        },
      });
      return {
        ok: false,
        message: res.message,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }

    this.emit({
      passwordResetSubmitting: false,
      passwordResetMode: false,
      authModalMode: 'signin',
      passwordResetNotice: {
        kind: 'verified',
        message: res.message,
      },
    });
    return { ok: true, message: res.message };
  }

  async loadEmailVerificationStatus(force = false): Promise<EmailVerificationUiState | null> {
    const auth = this.snapshot.auth;
    if (!isVerifiedAuth(auth) || !this.client.isEmailVerificationEnabled()) return null;
    const current = this.snapshot.emailVerification;
    if (
      !force &&
      (current.status === 'loading' ||
        current.status === 'verified' ||
        current.status === 'unverified' ||
        current.status === 'unsupported')
    ) {
      return current;
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    const reqVer = ++this.emailVerificationVersion;
    this.emit({
      emailVerification: { status: 'loading', verified: current.verified },
    });

    const res = await this.client.getEmailVerificationStatus();
    if (
      myAttempt !== this.attemptId ||
      myUserId !== this.activeUserId ||
      reqVer !== this.emailVerificationVersion
    ) {
      return null;
    }

    if (res.status === 'ok') {
      const next: EmailVerificationUiState = res.emailVerified
        ? { status: 'verified', verified: true }
        : { status: 'unverified', verified: false };
      this.emit({ emailVerification: next });
      return next;
    }
    if (res.status === 'unsupported') {
      const next: EmailVerificationUiState = {
        status: 'unsupported',
        verified: null,
        message: res.message,
      };
      this.emit({ emailVerification: next });
      return next;
    }
    const next: EmailVerificationUiState = {
      status: 'error',
      verified: current.verified,
      message: res.message,
    };
    this.emit({ emailVerification: next });
    return next;
  }

  async sendVerificationCode(email: string): Promise<{
    ok: boolean;
    message?: string;
    retryAfterSeconds?: number;
  }> {
    if (!this.client.isEmailVerificationEnabled()) {
      const message = 'Email verification is not available right now.';
      this.emit({ verificationNotice: { kind: 'error', message } });
      return { ok: false, message };
    }
    if (this.verificationSendInFlight || this.verificationVerifyInFlight) {
      return { ok: false };
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    this.verificationSendInFlight = true;
    this.verificationController?.abort();
    const controller = new AbortController();
    this.verificationController = controller;
    this.emit({ verificationSending: true, verificationNotice: null });

    let res: Awaited<ReturnType<AuraApiClient['sendEmailVerificationCode']>>;
    try {
      res = await this.client.sendEmailVerificationCode(email, {
        signal: controller.signal,
      });
    } catch {
      res = {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }
    if (this.verificationController === controller) {
      this.verificationController = null;
    }
    this.verificationSendInFlight = false;

    if (!res.ok) {
      if (res.superseded) {
        this.emit({ verificationSending: false });
        return { ok: false };
      }
      this.emit({
        verificationSending: false,
        verificationNotice: {
          kind: 'error',
          message: res.message,
          retryAfterSeconds: res.retryAfterSeconds,
        },
      });
      return {
        ok: false,
        message: res.message,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }

    this.emit({
      verificationSending: false,
      verificationNotice: {
        kind: 'sent',
        message: res.message,
      },
    });
    return { ok: true, message: res.message };
  }

  async verifyEmailCode(
    email: string,
    otp: string,
  ): Promise<{
    ok: boolean;
    message?: string;
    retryAfterSeconds?: number;
    sessionCreated?: boolean;
  }> {
    if (!this.client.isEmailVerificationEnabled()) {
      const message = 'Email verification is not available right now.';
      this.emit({ verificationNotice: { kind: 'error', message } });
      return { ok: false, message };
    }
    if (this.verificationVerifyInFlight || this.verificationSendInFlight) {
      return { ok: false };
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    const wasSignedIn = isVerifiedAuth(this.snapshot.auth);
    this.verificationVerifyInFlight = true;
    this.verificationController?.abort();
    const controller = new AbortController();
    this.verificationController = controller;
    this.emit({ verificationVerifying: true, verificationNotice: null });

    let res: Awaited<ReturnType<AuraApiClient['verifyEmailCode']>>;
    try {
      res = await this.client.verifyEmailCode(email, otp, {
        signal: controller.signal,
      });
    } catch {
      res = {
        ok: false,
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }
    if (this.verificationController === controller) {
      this.verificationController = null;
    }
    this.verificationVerifyInFlight = false;

    if (!res.ok) {
      if (res.superseded) {
        this.emit({ verificationVerifying: false });
        return { ok: false };
      }
      this.emit({
        verificationVerifying: false,
        verificationNotice: {
          kind: 'error',
          message: res.message,
          retryAfterSeconds: res.retryAfterSeconds,
        },
      });
      return {
        ok: false,
        message: res.message,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }

    if (wasSignedIn) {
      this.emailVerificationVersion += 1;
      const shouldAdvanceConnectPrompt =
        this.snapshot.oauthNotice?.kind === 'connect_google_prompt' ||
        this.snapshot.oauthNotice?.kind === 'link_error';
      this.emit({
        verificationVerifying: false,
        emailVerification: { status: 'verified', verified: true },
        googleLinkError: null,
        verificationNotice: {
          kind: 'verified',
          message: 'Your email address is verified.',
        },
        ...(shouldAdvanceConnectPrompt
          ? {
              oauthNotice: {
                kind: 'connect_google_prompt',
                message: 'Email verified. Now connect Google to finish setup.',
                detail:
                  'Choose the Google account matching your AURA email address. To pick a different Google account, use a private window or another browser profile.',
              },
            }
          : {}),
      });
      return { ok: true, message: 'Your email address is verified.' };
    }

    const signedOutMessage = res.sessionCreated
      ? 'Your email address is verified. Signing you in…'
      : 'Your email address is verified. Sign in with your password to continue.';
    this.emit({
      verificationVerifying: false,
      verificationMode: false,
      authModalMode: 'signin',
      ...(this.snapshot.auth.status === 'verification_required'
        ? { auth: { status: 'guest' as const } }
        : {}),
      verificationNotice: {
        kind: 'verified',
        message: signedOutMessage,
      },
    });
    if (res.sessionCreated) {
      void this.restoreSession();
    }
    return {
      ok: true,
      message: signedOutMessage,
      sessionCreated: res.sessionCreated,
    };
  }

  dismissOAuthNotice(): void {
    if (!this.snapshot.oauthNotice && !this.snapshot.googleLinkError) return;
    this.emit({ oauthNotice: null, googleLinkError: null });
  }

  private cleanupGooglePopup(options?: { closeWindow?: boolean }): void {
    const session = this.popupSession;
    if (!session) return;
    this.popupSession = null;
    this.googleIntent.finish();
    if (session.closedPollTimer !== null) {
      clearInterval(session.closedPollTimer);
    }
    session.stopKeepalive();
    try {
      session.channel.onmessage = null;
    } catch {
      // Ignore detached handler cleanup failures.
    }
    try {
      session.channel.close();
    } catch {
      // Ignore channel close errors.
    }
    if (options?.closeWindow) {
      try {
        session.popup.close();
      } catch {
        // COOP may sever the popup handle; ignore close failures safely.
      }
    }
  }

  private renderPopupPlaceholder(popup: Window): void {
    try {
      const doc = popup.document;
      if (!doc?.body || !doc.documentElement) return;
      const isDark =
        typeof document !== 'undefined' &&
        document.documentElement?.classList?.contains('dark');
      doc.title = 'Connecting to Google…';
      doc.body.style.margin = '0';
      doc.body.style.height = '100vh';
      doc.body.style.display = 'flex';
      doc.body.style.alignItems = 'center';
      doc.body.style.justifyContent = 'center';
      doc.body.style.fontFamily = 'system-ui, -apple-system, sans-serif';
      doc.body.style.fontSize = '14px';
      doc.body.style.background = isDark ? '#09090B' : '#F3F2EE';
      doc.body.style.color = isDark ? '#F4F4F5' : '#141518';
      const label = doc.createElement('p');
      label.textContent = 'Connecting to Google…';
      label.setAttribute('role', 'status');
      label.style.cssText = 'max-width: 22rem; text-align: center; line-height: 1.5; padding: 1rem';
      doc.body.replaceChildren(label);
      // Owned by the placeholder document, so navigating or closing cancels it.
      popup.setTimeout(() => {
        label.textContent = 'Still connecting to Google. You can wait or return to AURA to try again.';
      }, 3_000);
    } catch {
      // Placeholder is purely cosmetic; ignore restricted environments or stubs.
    }
  }

  private handleGooglePopupTimeout(attemptId: string): void {
    if (this.disposed || this.popupSession?.attemptId !== attemptId) return;
    this.cleanupGooglePopup({ closeWindow: true });
    this.attemptId += 1;
    this.authController?.abort();
    this.authController = null;
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    this.emit({
      googlePopup: { status: 'idle' },
      googlePopupNotice: {
        kind: 'error',
        message: 'Google sign-in timed out. You can try again or use your email and password.',
      },
    });
  }

  private handleGooglePopupMessage(attemptId: string, event: { data: unknown; origin?: string }): void {
    const session = this.popupSession;
    if (this.disposed || !session || session.attemptId !== attemptId) return;
    if (
      typeof event.origin === 'string' &&
      event.origin &&
      typeof window !== 'undefined' &&
      window.location?.origin &&
      event.origin !== window.location.origin
    ) {
      return;
    }
    const parsed = parseGooglePopupMessage(event.data, attemptId);
    if (!parsed) return;

    const { hadDraftIntent, source } = session;
    // Child closes itself and never supplies identity, tokens, or draft intent.
    this.cleanupGooglePopup({ closeWindow: false });

    if (parsed.outcome === 'complete') {
      void this.verifyGooglePopupCompletion(hadDraftIntent, source);
      return;
    }

    this.attemptId += 1;
    this.authController?.abort();
    this.authController = null;
    this.authInFlight = false;
    this.googleSignInInFlight = false;

    if (parsed.outcome === 'cancelled') {
      this.emit({
        googlePopup: { status: 'idle' },
        googlePopupNotice: {
          kind: 'cancelled',
          message: 'Google sign-in was cancelled. You can try again or use your email and password.',
        },
      });
      return;
    }

    if (parsed.outcome === 'error' && parsed.category === 'account_not_linked') {
      this.emit({
        googlePopup: { status: 'idle' },
        googlePopupNotice: null,
        authModalOpen: false,
        authModalSource: 'header',
        pendingIntent: null,
        createError: null,
        oauthNotice: ACCOUNT_NOT_LINKED_NOTICE,
      });
      return;
    }

    this.emit({
      googlePopup: { status: 'idle' },
      googlePopupNotice: {
        kind: 'error',
        message: 'Google sign-in did not complete. Please try again or use your email and password.',
      },
    });
  }

  private async verifyGooglePopupCompletion(
    hadDraftIntent: boolean,
    source: AuthModalSource,
  ): Promise<void> {
    if (this.disposed) return;
    const { id, signal } = this.beginAuthAttempt();
    this.googleSignInInFlight = true;
    this.emit({
      googlePopup: { status: 'verifying' },
      googlePopupNotice: null,
      oauthNotice: null,
    });

    const onFreshCookieSession = () => {
      if (
        id !== this.attemptId ||
        signal.aborted ||
        isVerifiedAuth(this.snapshot.auth)
      ) {
        return;
      }
      this.emit({ auth: { status: 'session_pending_verification' } });
      markAuthTiming('aura:auth:cookie_confirmed');
    };

    let result: AuthAttemptResult;
    try {
      result = await this.client.authenticate(
        { kind: 'google_callback' },
        { signal, attemptId: id, onFreshCookieSession },
      );
    } catch {
      result = {
        status: 'error',
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
    }

    if (id !== this.attemptId || this.disposed) return;
    this.authInFlight = false;
    this.googleSignInInFlight = false;

    if (result.status === 'guest') {
      const resetAuth = this.snapshot.auth.status === 'session_pending_verification';
      this.emit({
        ...(resetAuth ? { auth: { status: 'guest' as const } } : {}),
        googlePopup: { status: 'idle' },
        googlePopupNotice: {
          kind: 'error',
          message:
            'Google sign-in did not finish. If you didn’t cancel, check that cookies are allowed and try again.',
        },
      });
      return;
    }

    if (result.status === 'verification_required') {
      this.emit({
        authModalOpen: false,
        authModalSource: 'header',
        googlePopup: { status: 'idle' },
        googlePopupNotice: null,
      });
      this.clearPrivateAccount(
        { status: 'verification_required', message: result.message },
        true,
      );
      return;
    }

    if (result.status === 'error') {
      if (result.superseded) {
        this.emit({ googlePopup: { status: 'idle' } });
        return;
      }
      if (result.code === 'ACCOUNT_NOT_LINKED') {
        this.emit({
          authModalOpen: false,
          authModalSource: 'header',
          googlePopup: { status: 'idle' },
          googlePopupNotice: null,
          oauthNotice: ACCOUNT_NOT_LINKED_NOTICE,
        });
        this.clearPrivateAccount({ status: 'guest' }, true);
        return;
      }
      if (result.code === 'ACCOUNT_CHANGED' || result.code === 'INVALID_AUTH_SUBJECT') {
        this.emit({
          authModalOpen: false,
          authModalSource: 'header',
          googlePopup: { status: 'idle' },
          googlePopupNotice: null,
        });
        this.clearPrivateAccount(
          {
            status: 'auth_error',
            error: {
              code: result.code,
              message: result.message,
              retryable: false,
            },
          },
          true,
        );
        return;
      }
      const resetAuth = this.snapshot.auth.status === 'session_pending_verification';
      this.emit({
        ...(resetAuth ? { auth: { status: 'guest' as const } } : {}),
        googlePopup: { status: 'idle' },
        googlePopupNotice: {
          kind: 'error',
          message: result.message,
        },
      });
      return;
    }

    const { session, spaces } = result;
    const webSearchAvailable = session.web_search_available === true;
    this.handleVerifiedUserChange(session.user);
    const listVer = ++this.listVersion;
    const discardDraft = hadDraftIntent || this.snapshot.pendingIntent !== null;
    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: session.user,
        webSearchAvailable,
      },
      authModalOpen: false,
      authModalSource: 'header',
      verificationMode: false,
      verificationNotice: null,
      passwordResetMode: false,
      passwordResetNotice: null,
      googlePopup: { status: 'idle' },
      googlePopupNotice: null,
      signOutError: null,
      pendingIntent: null,
      oauthNotice: discardDraft ? SELF_HOSTED_DRAFT_DISCARDED_NOTICE : null,
    });
    markAuthTiming('aura:auth:verified_shown');
    markAuthTiming('aura:auth:modal_closed');
    this.signInChannel?.postMessage('signed-in');

    const spacesOutcome = await spaces;
    if (id !== this.attemptId || listVer !== this.listVersion) return;
    await this.applySpacesResult(
      id,
      session.user,
      webSearchAvailable,
      spacesOutcome,
      source,
    );
  }

  cancelGooglePopupSignIn(): void {
    const hasPopup =
      this.popupSession !== null || this.snapshot.googlePopup.status !== 'idle';
    if (!hasPopup) return;
    this.cleanupGooglePopup({ closeWindow: true });
    this.attemptId += 1;
    this.authController?.abort();
    this.authController = null;
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    this.emit({
      googlePopup: { status: 'idle' },
      googlePopupNotice: {
        kind: 'cancelled',
        message: 'If the Google window is still open, close it before signing in again.',
      },
    });
  }

  resetGoogleSignInPending(): void {
    if (this.googleLinkInFlight) {
      this.linkController?.abort();
      this.linkController = null;
      this.googleLinkInFlight = false;
      clearPendingGoogleOAuth();
      this.emit({ googleLinkPending: false });
    }
    this.cleanupGooglePopup({ closeWindow: true });
    if (!this.googleSignInInFlight && this.snapshot.googlePopup.status === 'idle') return;
    this.authController?.abort();
    this.attemptId += 1;
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    clearPendingGoogleOAuth();
    this.pendingOAuthState = null;
    this.emit({
      googlePopup: { status: 'idle' },
      googlePopupNotice: null,
      pendingIntent: null,
      createError: null,
    });
  }

  async prepareGoogleSetupStatus(force = false): Promise<void> {
    if (!isVerifiedAuth(this.snapshot.auth) || !this.client.isGoogleSignInEnabled()) return;
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    const [accounts] = await Promise.all([
      this.loadLinkedAccounts(force),
      this.client.isEmailVerificationEnabled()
        ? this.loadEmailVerificationStatus(force)
        : Promise.resolve(null),
    ]);
    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) return;
    if (this.snapshot.oauthNotice?.kind !== 'connect_google_prompt') return;
    if (accounts?.status === 'ready' && accounts.providers.includes('google')) {
      this.emit({ oauthNotice: GOOGLE_ALREADY_LINKED_NOTICE, googleLinkError: null });
      return;
    }
    if (accounts?.status === 'unsupported') {
      this.emit({
        oauthNotice: {
          kind: 'link_not_confirmed',
          message: accounts.message,
        },
        googleLinkError: null,
      });
    }
  }

  async loadLinkedAccounts(force = false): Promise<LinkedAccountsUiState | null> {
    const auth = this.snapshot.auth;
    if (!isVerifiedAuth(auth) || !this.client.isGoogleSignInEnabled()) return null;
    const current = this.snapshot.linkedAccounts;
    if (!force && (current.status === 'loading' || current.status === 'ready' || current.status === 'unsupported')) {
      return current;
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    const reqVer = ++this.linkedAccountsVersion;
    this.emit({ linkedAccounts: { status: 'loading', providers: current.providers }, googleLinkError: null });

    const res = await this.client.listLinkedAccounts();
    if (
      myAttempt !== this.attemptId ||
      myUserId !== this.activeUserId ||
      reqVer !== this.linkedAccountsVersion
    ) {
      return null;
    }

    if (res.status === 'ok') {
      const next: LinkedAccountsUiState = { status: 'ready', providers: res.providers };
      this.emit({ linkedAccounts: next });
      return next;
    }
    if (res.status === 'unsupported') {
      const next: LinkedAccountsUiState = {
        status: 'unsupported',
        providers: [],
        message: res.message,
      };
      this.emit({ linkedAccounts: next });
      return next;
    }
    if (res.status === 'unauthenticated') {
      const next: LinkedAccountsUiState = {
        status: 'error',
        providers: [],
        message: res.message,
      };
      this.emit({ linkedAccounts: next });
      return next;
    }
    const next: LinkedAccountsUiState = {
      status: 'error',
      providers: [],
      message: res.message,
    };
    this.emit({ linkedAccounts: next });
    return next;
  }

  async startGoogleAccountLink(): Promise<SubmitCredentialsResult> {
    const auth = this.snapshot.auth;
    if (!this.client.isGoogleSignInEnabled()) {
      return {
        ok: false,
        error: {
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google connection is not available right now.',
          retryable: false,
        },
      };
    }
    if (!isVerifiedAuth(auth)) {
      return {
        ok: false,
        error: {
          code: 'LINK_REAUTH_REQUIRED',
          message: 'Sign in with your email and password first, then connect Google.',
          retryable: false,
        },
      };
    }
    if (this.credentialPostInFlight || this.googleSignInInFlight || this.googleLinkInFlight) {
      return { ok: false };
    }

    const myAttempt = this.attemptId;
    const myUserId = auth.user.id;
    this.googleLinkInFlight = true;
    this.linkController?.abort();
    const controller = new AbortController();
    this.linkController = controller;
    this.emit({ googleLinkPending: true, googleLinkError: null });

    const subjectHash = await hashSubjectForBinding(myUserId);
    if (
      myAttempt !== this.attemptId ||
      myUserId !== this.activeUserId ||
      controller.signal.aborted
    ) {
      if (this.linkController === controller) {
        this.linkController = null;
        this.googleLinkInFlight = false;
        this.emit({ googleLinkPending: false });
      }
      return { ok: false };
    }
    if (!subjectHash) {
      this.linkController = null;
      this.googleLinkInFlight = false;
      const error: AccountErrorState = {
        code: 'CRYPTO_UNAVAILABLE',
        message: 'Could not start connecting Google securely in this browser.',
        retryable: false,
      };
      this.emit({ googleLinkPending: false, googleLinkError: error.message });
      return { ok: false, error };
    }

    if (!savePendingGoogleLink(subjectHash)) {
      this.linkController = null;
      this.googleLinkInFlight = false;
      const error: AccountErrorState = {
        code: 'STORAGE_UNAVAILABLE',
        message: 'Allow site storage to connect Google, or keep using your email and password.',
        retryable: true,
      };
      this.emit({ googleLinkPending: false, googleLinkError: error.message });
      return { ok: false, error };
    }

    let result: Awaited<ReturnType<AuraApiClient['startGoogleAccountLink']>>;
    try {
      if (this.client.getAuthMode?.() === 'self_hosted') this.googleIntent.start();
      result = await this.client.startGoogleAccountLink({ signal: controller.signal });
    } catch {
      if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
        return { ok: false };
      }
      this.linkController = null;
      this.googleLinkInFlight = false;
      clearPendingGoogleOAuth();
      const error: AccountErrorState = {
        code: 'AUTH_NETWORK_ERROR',
        message: 'Could not reach the account service. Check your connection and try again.',
        retryable: true,
      };
      this.emit({ googleLinkPending: false, googleLinkError: error.message });
      return { ok: false, error };
    }

    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }

    if (!result.ok) {
      this.linkController = null;
      this.googleLinkInFlight = false;
      clearPendingGoogleOAuth();
      if (result.superseded || !result.error) {
        this.emit({ googleLinkPending: false });
        return { ok: false };
      }
      this.emit({
        googleLinkPending: false,
        googleLinkError: result.error.message,
        ...(result.error.code === 'EMAIL_NOT_VERIFIED'
          ? {
              emailVerification: { status: 'unverified', verified: false },
            }
          : {}),
        ...(result.error.code === 'ACCOUNT_LINK_UNSUPPORTED'
          ? {
              linkedAccounts: {
                status: 'unsupported',
                providers: this.snapshot.linkedAccounts.providers,
                message: result.error.message,
              },
            }
          : {}),
      });
      return { ok: false, error: result.error };
    }

    return { ok: true, redirecting: true };
  }

  setAuthModalMode(mode: 'signin' | 'signup'): void {
    if (this.snapshot.authModalMode === mode) return;
    this.emit({ authModalMode: mode, googlePopupNotice: null });
  }

  /**
   * Explicit user cancellation of the auth modal.
   * Invalidates any pending attempt and clears pending space intent.
   * If a provider credential POST was already dispatched and may have set a cookie,
   * triggers a silent background session recheck once dismissed.
   */
  dismissAuthModal(): void {
    const postWasInFlight = this.credentialPostInFlight;
    const hadPopup =
      this.popupSession !== null || this.snapshot.googlePopup.status !== 'idle';
    this.cleanupGooglePopup({ closeWindow: true });
    if (
      (this.authInFlight || this.googleSignInInFlight || hadPopup) &&
      this.snapshot.authModalOpen
    ) {
      this.attemptId += 1;
      this.authController?.abort();
      this.authController = null;
      this.authInFlight = false;
      this.credentialPostInFlight = false;
      this.googleSignInInFlight = false;
    }
    clearPendingGoogleOAuth();
    this.pendingOAuthState = null;
    this.offerConnectGoogleAfterRecovery = false;
    this.emit({
      authModalOpen: false,
      authModalSource: 'header',
      verificationMode: false,
      verificationNotice: null,
      passwordResetMode: false,
      passwordResetNotice: null,
      googlePopup: { status: 'idle' },
      googlePopupNotice: null,
      pendingIntent: null,
      createError: null,
    });
    if (postWasInFlight) {
      void this.restoreSession();
    }
  }

  prepareGoogleOnIntent(): void {
    if (
      this.disposed || this.authInFlight || this.credentialPostInFlight ||
      this.googleSignInInFlight || this.googleLinkInFlight ||
      this.snapshot.auth.status !== 'guest' || !this.snapshot.authModalOpen ||
      this.snapshot.googlePopup.status !== 'idle' || this.snapshot.verificationMode ||
      this.snapshot.passwordResetMode || this.snapshot.authModalSource === 'oauth_recovery' ||
      this.client.isOfflineDemo || this.client.getAuthMode?.() !== 'self_hosted' ||
      !this.client.isGoogleSignInEnabled() || !isDesktopGooglePopupSupported() ||
      document.visibilityState !== 'visible' ||
      (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData
    ) return;
    this.googleIntent.prepare(this.client);
  }

  async startGoogleSignIn(options?: {
    replacePopup?: boolean;
  }): Promise<SubmitCredentialsResult> {
    if (!this.client.isGoogleSignInEnabled()) {
      return {
        ok: false,
        error: {
          code: 'GOOGLE_SIGN_IN_DISABLED',
          message: 'Google sign-in is not available right now.',
          retryable: false,
        },
      };
    }
    // Synchronously cancel an existing waiting popup so Try again opens a fresh
    // popup inside the same user activation gesture even when Window.closed lies.
    if (
      options?.replacePopup &&
      (this.popupSession !== null || this.snapshot.googlePopup.status === 'waiting')
    ) {
      this.cancelGooglePopupSignIn();
    }
    if (this.credentialPostInFlight || this.googleSignInInFlight) {
      return { ok: false };
    }

    const canAttemptPopup =
      this.client.getAuthMode?.() === 'self_hosted' &&
      !this.client.isOfflineDemo &&
      typeof this.client.prepareGoogleSignInPopup === 'function' &&
      isDesktopGooglePopupSupported();

    if (canAttemptPopup && this.client.prepareGoogleSignInPopup) {
      markAuthTiming('aura:auth:google_click');
      const early = options?.replacePopup ? null : this.googleIntent.take();
      const attemptId = early?.attemptId ?? generateGoogleOAuthAttemptId();
      if (attemptId) {
        let channel: BroadcastChannel | null = null;
        let popup: Window | null = null;
        try {
          channel = new window.BroadcastChannel(GOOGLE_OAUTH_POPUP_CHANNEL);
        } catch {
          channel = null;
        }
        if (channel) {
          try {
            // Open synchronously from user gesture; avoid noopener only so we can
            // assign popup.location.replace() once the validated URL returns, and
            // explicitly clear popup.opener = null before navigating to Google.
            popup = window.open(
              'about:blank',
              `aura_google_oauth_${attemptId}`,
              buildGoogleOAuthPopupFeatures(),
            );
            if (popup && Boolean(popup.closed)) {
              popup = null;
            }
          } catch {
            popup = null;
          }
          if (!popup) {
            try {
              channel.close();
            } catch {
              // Ignore close errors.
            }
            channel = null;
          }
        }

        if (channel && popup) {
          this.googleIntent.start();
          if (!early?.ready) this.renderPopupPlaceholder(popup);
          const hadDraftIntent = this.snapshot.pendingIntent !== null;
          const capturedSource = this.snapshot.authModalSource;
          channel.onmessage = (event: MessageEvent) => {
            this.handleGooglePopupMessage(attemptId, event);
          };
          const popupOpenedAtMs = Date.now();
          let initialMaxWaitTimer: ReturnType<typeof setTimeout> | null = setTimeout(
            () => this.handleGooglePopupTimeout(attemptId),
            this.popupMaxWaitMs,
          );
          const stopInitialWait = () => {
            if (initialMaxWaitTimer !== null) {
              clearTimeout(initialMaxWaitTimer);
              initialMaxWaitTimer = null;
            }
          };
          // Never auto-cancel on popup.closed === true because COOP can falsely
          // sever/mark it closed while the user is actively picking an account.
          let closedPollTimer: ReturnType<typeof setInterval> | null = null;
          closedPollTimer = setInterval(() => {
            const active = this.popupSession;
            if (!active || active.attemptId !== attemptId) {
              if (closedPollTimer !== null) clearInterval(closedPollTimer);
              return;
            }
            let isClosed = false;
            try {
              isClosed = Boolean(active.popup.closed);
            } catch {
              isClosed = false;
            }
            if (isClosed) {
              if (closedPollTimer !== null) {
                clearInterval(closedPollTimer);
                closedPollTimer = null;
              }
              active.closedPollTimer = null;
              if (this.snapshot.googlePopup.status === 'waiting') {
                this.emit({
                  googlePopup: { ...this.snapshot.googlePopup, popupClosedHint: true },
                });
              }
            }
          }, this.popupClosedPollIntervalMs);

          this.popupSession = {
            attemptId,
            hadDraftIntent,
            source: capturedSource,
            popup,
            channel,
            stopKeepalive: stopInitialWait,
            closedPollTimer,
          };

          const { id, signal } = this.beginAuthAttempt();
          this.googleSignInInFlight = true;
          this.emit({
            oauthNotice: null,
            googlePopupNotice: null,
            googlePopup: { status: 'waiting', popupClosedHint: false },
          });

          let prepared: Awaited<
            ReturnType<NonNullable<AuraApiClient['prepareGoogleSignInPopup']>>
          >;
          try {
            if (early) {
              if (early.ready) {
                prepared = early.ready;
              } else {
                const abort = () => early.controller.abort();
                signal.addEventListener('abort', abort, { once: true });
                try {
                  prepared = await early.result;
                } finally {
                  signal.removeEventListener('abort', abort);
                }
              }
            } else {
              prepared = await this.client.prepareGoogleSignInPopup({ attemptId, signal });
            }
          } catch {
            if (id !== this.attemptId || this.popupSession?.attemptId !== attemptId) {
              return { ok: false };
            }
            this.cleanupGooglePopup({ closeWindow: true });
            this.googleSignInInFlight = false;
            this.authInFlight = false;
            this.emit({ googlePopup: { status: 'idle' } });
            return {
              ok: false,
              error: {
                code: 'AUTH_NETWORK_ERROR',
                message: 'Could not reach the account service. Check your connection and try again.',
                retryable: true,
              },
            };
          }

          if (id !== this.attemptId || this.popupSession?.attemptId !== attemptId) {
            return { ok: false };
          }
          this.authInFlight = false;

          if (!prepared.ok) {
            this.cleanupGooglePopup({ closeWindow: true });
            this.googleSignInInFlight = false;
            this.emit({ googlePopup: { status: 'idle' } });
            if (prepared.superseded || !prepared.error) {
              return { ok: false };
            }
            return { ok: false, error: prepared.error };
          }

          try {
            try {
              popup.opener = null;
            } catch {
              // Ignore if assigning opener is disallowed.
            }
            popup.location.replace(prepared.url);
            markAuthTiming('aura:auth:google_navigate');
          } catch {
            this.cleanupGooglePopup({ closeWindow: true });
            this.googleSignInInFlight = false;
            this.emit({ googlePopup: { status: 'idle' } });
            return {
              ok: false,
              error: {
                code: 'POPUP_CLOSED',
                message:
                  'The Google sign-in window closed before opening. Please try again or use your email and password.',
                retryable: true,
              },
            };
          }

          // Start static HEAD keepalives only after the Google navigation starts;
          // A prepared URL has already consumed part of the state cookie lifetime.
          const activeSession = this.popupSession;
          if (activeSession?.attemptId === attemptId) {
            stopInitialWait();
            const remainingMaxWaitMs = Math.max(
              1,
              this.popupMaxWaitMs - (Date.now() - (early?.started ?? popupOpenedAtMs)),
            );
            activeSession.stopKeepalive = startAuthConnectionKeepalive({
              intervalMs: this.popupKeepaliveIntervalMs,
              maxDurationMs: remainingMaxWaitMs,
              onConnectionSlow: (connectionSlow) => {
                const state = this.snapshot.googlePopup;
                if (this.popupSession === activeSession && state.status === 'waiting') {
                  this.emit({ googlePopup: { ...state, connectionSlow } });
                }
              },
              onMaxDuration: () => this.handleGooglePopupTimeout(attemptId),
            });
          }

          return { ok: true, popupWaiting: true };
        }
      }
      // Popup blocked. Its callback cannot be used for full-page sign-in.
      early?.controller.abort();
    }

    if (!savePendingGoogleOAuth(this.snapshot.pendingIntent)) {
      return {
        ok: false,
        error: {
          code: 'STORAGE_UNAVAILABLE',
          message: 'Allow site storage to continue with Google, or sign in with email and password.',
          retryable: true,
        },
      };
    }
    const { id, signal } = this.beginAuthAttempt();
    this.googleSignInInFlight = true;
    this.emit({ oauthNotice: null, googlePopupNotice: null });

    let result: Awaited<ReturnType<AuraApiClient['startGoogleSignIn']>>;
    try {
      if (this.client.getAuthMode?.() === 'self_hosted') this.googleIntent.start();
      result = await this.client.startGoogleSignIn({ signal });
    } catch {
      if (id !== this.attemptId) return { ok: false };
      this.googleSignInInFlight = false;
      this.authInFlight = false;
      clearPendingGoogleOAuth();
      return {
        ok: false,
        error: {
          code: 'AUTH_NETWORK_ERROR',
          message: 'Could not reach the account service. Check your connection and try again.',
          retryable: true,
        },
      };
    }

    if (id !== this.attemptId) return { ok: false };

    this.authInFlight = false;
    if (!result.ok) {
      this.googleSignInInFlight = false;
      clearPendingGoogleOAuth();
      if (result.superseded || !result.error) {
        return { ok: false };
      }
      return {
        ok: false,
        error: result.error,
      };
    }

    return { ok: true, redirecting: true };
  }

  async submitCredentials(
    mode: 'signin' | 'signup',
    email: string,
    password: string,
    name?: string,
  ): Promise<SubmitCredentialsResult> {
    if (this.credentialPostInFlight || this.googleSignInInFlight) {
      return { ok: false };
    }
    const { id, signal } = this.beginAuthAttempt();
    const capturedSource = this.snapshot.authModalSource;
    const prevUserId = this.activeUserId;
    this.credentialPostInFlight = true;
    clearPendingGoogleOAuth();
    this.pendingOAuthState = null;
    this.emit({ oauthNotice: null, googlePopupNotice: null });

    let result: Awaited<ReturnType<AuraApiClient['authenticate']>>;
    try {
      result = await this.client.authenticate(
        mode === 'signup'
          ? { kind: 'signup', email, password, ...(name !== undefined ? { name } : {}) }
          : { kind: 'signin', email, password },
        { signal, attemptId: id },
      );
    } finally {
      if (id === this.attemptId) {
        this.credentialPostInFlight = false;
        this.authInFlight = false;
      }
    }

    if (id !== this.attemptId) {
      return { ok: false };
    }

    if (result.status === 'verification_required') {
      this.emit({
        auth: {
          status: 'verification_required',
          message: result.message,
        },
        verificationMode: true,
      });
      return {
        ok: false,
        verificationMessage: result.message,
      };
    }

    if (result.status === 'guest') {
      return {
        ok: false,
        error: {
          code: 'SESSION_UNAVAILABLE',
          message: 'Could not start your session. Please try again.',
          retryable: true,
        },
      };
    }

    if (result.status === 'error') {
      if (result.superseded) return { ok: false };
      const errorState: AccountErrorState = {
        code: result.code,
        message: result.message,
        retryable: result.retryable,
        retryAfterSeconds: result.retryAfterSeconds,
        credentialsAccepted: result.credentialsAccepted,
      };
      if (result.credentialsAccepted) {
        this.emit({
          auth: {
            status: 'auth_error',
            error: errorState,
          },
        });
      }
      return { ok: false, error: errorState };
    }

    // Verified: publish user immediately and dismiss modal BEFORE awaiting spaces list!
    const { session, spaces } = result;
    const webSearchAvailable = session.web_search_available === true;
    const accountSwitched = Boolean(prevUserId && prevUserId !== session.user.id);
    if (accountSwitched) {
      this.hooks.onAccountChanged?.(session.user);
    }
    this.activeUserId = session.user.id;
    const listVer = ++this.listVersion;

    const shouldOfferConnectGoogle =
      mode === 'signin' &&
      this.offerConnectGoogleAfterRecovery &&
      this.client.isGoogleSignInEnabled();
    this.offerConnectGoogleAfterRecovery = false;
    this.linkController?.abort();
    this.linkController = null;
    this.verificationController?.abort();
    this.verificationController = null;
    this.googleLinkInFlight = false;
    this.verificationSendInFlight = false;
    this.verificationVerifyInFlight = false;
    this.passwordResetSendInFlight = false;
    this.passwordResetSubmitInFlight = false;
    this.linkedAccountsVersion += 1;
    this.emailVerificationVersion += 1;
    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: session.user,
        webSearchAvailable,
      },
      authModalOpen: false,
      authModalSource: 'header',
      verificationMode: false,
      verificationNotice: null,
      verificationSending: false,
      verificationVerifying: false,
      passwordResetMode: false,
      passwordResetNotice: null,
      passwordResetSending: false,
      passwordResetSubmitting: false,
      signOutError: null,
      linkedAccounts: { status: 'idle', providers: [] },
      emailVerification: { status: 'idle', verified: null },
      googleLinkPending: false,
      googleLinkError: null,
      ...(shouldOfferConnectGoogle ? { oauthNotice: CONNECT_GOOGLE_PROMPT_NOTICE } : {}),
      ...(accountSwitched ? { pendingIntent: null, createError: null } : {}),
    });
    markAuthTiming('aura:auth:verified_shown');
    markAuthTiming('aura:auth:modal_closed');
    this.signInChannel?.postMessage('signed-in');

    // Await already-running list asynchronously so submitCredentials resolves immediately
    void spaces.then(async (spacesOutcome) => {
      if (id !== this.attemptId || listVer !== this.listVersion) return;
      await this.applySpacesResult(
        id,
        session.user,
        webSearchAvailable,
        spacesOutcome,
        capturedSource,
      );
      if (shouldOfferConnectGoogle && id === this.attemptId && this.activeUserId === session.user.id) {
        await this.prepareGoogleSetupStatus();
      }
    });

    return { ok: true, modalClosed: true };
  }

  async retrySpacesList(): Promise<void> {
    const auth = this.snapshot.auth;
    if (!isVerifiedAuth(auth)) return;
    const myAttempt = this.attemptId;
    const listVer = ++this.listVersion;

    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: auth.user,
        webSearchAvailable: auth.webSearchAvailable,
      },
    });

    try {
      const { items } = await this.client.listWorkspaces();
      if (myAttempt !== this.attemptId || listVer !== this.listVersion) return;
      await this.applySpacesResult(
        myAttempt,
        auth.user,
        auth.webSearchAvailable,
        { status: 'ok', items },
        'header',
      );
    } catch (err) {
      if (myAttempt !== this.attemptId || listVer !== this.listVersion) return;
      if (err instanceof ApiClientError) {
        if (err.code === 'ACCOUNT_CHANGED' || err.code === 'INVALID_AUTH_SUBJECT') {
          this.clearPrivateAccount({
            status: 'auth_error',
            error: {
              code: err.code,
              message: err.message,
              retryable: false,
            },
          }, true);
          return;
        }
        if (err.status === 401) {
          this.clearPrivateAccount({ status: 'guest' }, true);
          return;
        }
        this.emit({
          auth: {
            status: 'verified_list_error',
            user: auth.user,
            webSearchAvailable: auth.webSearchAvailable,
            error: {
              code: err.code,
              message: err.message,
              retryable: err.retryable || err.status >= 500 || err.status === 429,
              retryAfterSeconds: err.retryAfterSeconds,
            },
          },
        });
        return;
      }
      this.emit({
        auth: {
          status: 'verified_list_error',
          user: auth.user,
          webSearchAvailable: auth.webSearchAvailable,
          error: {
            code: 'NETWORK_ERROR',
            message: 'Could not load your spaces right now. Please try again.',
            retryable: true,
          },
        },
      });
    }
  }

  async createSpace(
    name: string,
    kind: 'new_space' | 'template' = 'new_space',
  ): Promise<Workspace | null> {
    const trimmed = name.trim();
    if (!trimmed) return null;

    const auth = this.snapshot.auth;
    if (auth.status !== 'verified_ready') {
      const pendingIntent = { kind, name: trimmed };
      if (auth.status === 'guest' || auth.status === 'verification_required') {
        this.openAuthModal('signup', 'space_intent', pendingIntent);
      } else {
        this.emit({ pendingIntent });
      }
      return null;
    }
    if (this.creatingForAttempt === this.attemptId) return null;

    if (kind === 'template') {
      const existing = findMatchingTemplate(auth.spaces, trimmed);
      if (existing) {
        this.emit({ pendingIntent: null, createError: null });
        this.hooks.onOpenWorkspace?.(existing, { onboarding: false });
        return existing;
      }
    }

    const myAttempt = this.attemptId;
    this.creatingForAttempt = myAttempt;
    this.listVersion += 1;
    try {
      const created = await this.client.createWorkspace(trimmed);
      if (myAttempt !== this.attemptId) return null;
      this.listVersion += 1;
      const latestAuth = this.snapshot.auth;
      if (latestAuth.status === 'verified_ready') {
        const nextSpaces = [created, ...latestAuth.spaces.filter((w) => w.id !== created.id)];
        this.emit({
          auth: { ...latestAuth, spaces: nextSpaces },
          pendingIntent: null,
          createError: null,
        });
      } else if (isVerifiedAuth(latestAuth)) {
        this.emit({
          auth: {
            status: 'verified_ready',
            user: latestAuth.user,
            webSearchAvailable: latestAuth.webSearchAvailable,
            spaces: [created],
          },
          pendingIntent: null,
          createError: null,
        });
      }
      this.hooks.onOpenWorkspace?.(created, { onboarding: true });
      return created;
    } catch (err) {
      if (myAttempt !== this.attemptId) return null;
      const uncertain = isAmbiguousCreateError(err);
      this.emit({
        pendingIntent: null,
        createError: {
          intent: { kind, name: trimmed },
          message: uncertain
            ? 'We could not confirm whether your space was created. Refresh your spaces before trying again.'
            : err instanceof Error
              ? err.message
              : 'Could not create your space. Please try again.',
          uncertain,
        },
      });
      throw err;
    } finally {
      if (this.creatingForAttempt === myAttempt) this.creatingForAttempt = null;
    }
  }

  async reconcileAfterCreateError(): Promise<void> {
    this.emit({ createError: null });
    await this.retrySpacesList();
  }

  clearCreateError(): void {
    this.emit({ createError: null });
  }

  async deleteSpace(workspaceId: string): Promise<void> {
    const myAttempt = this.attemptId;
    this.listVersion += 1;
    await this.client.deleteWorkspace(workspaceId);
    if (myAttempt !== this.attemptId) return;
    this.listVersion += 1;
    const auth = this.snapshot.auth;
    if (auth.status === 'verified_ready') {
      this.emit({
        auth: {
          ...auth,
          spaces: auth.spaces.filter((w) => w.id !== workspaceId),
        },
      });
    }
  }

  patchSpace(workspaceId: string, updater: (ws: Workspace) => Workspace): void {
    const auth = this.snapshot.auth;
    if (auth.status !== 'verified_ready') return;
    let changed = false;
    const next = auth.spaces.map((ws) => {
      if (ws.id !== workspaceId) return ws;
      changed = true;
      return updater(ws);
    });
    if (changed) {
      this.emit({ auth: { ...auth, spaces: next } });
    }
  }

  async refreshSpacesQuietly(): Promise<Workspace[] | null> {
    const auth = this.snapshot.auth;
    if (!isVerifiedAuth(auth)) return null;
    const myAttempt = this.attemptId;
    const listVer = ++this.listVersion;
    try {
      const { items } = await this.client.listWorkspaces();
      if (myAttempt !== this.attemptId || listVer !== this.listVersion) return null;
      const latest = this.snapshot.auth;
      if (latest.status === 'verified_ready') {
        this.emit({ auth: { ...latest, spaces: items } });
      }
      return items;
    } catch {
      return null;
    }
  }

  async updateDisplayName(
    name: string,
  ): Promise<{ ok: boolean; message?: string }> {
    const auth = this.snapshot.auth;
    if (!isVerifiedAuth(auth) || !this.client.updateDisplayName) {
      return { ok: false, message: 'Name updates are unavailable right now.' };
    }
    const myAttempt = this.attemptId;
    const myUserId = this.activeUserId;
    const res = await this.client.updateDisplayName(name);
    if (myAttempt !== this.attemptId || myUserId !== this.activeUserId) {
      return { ok: false };
    }
    if (!res.ok) {
      return { ok: false, message: res.message };
    }
    const latest = this.snapshot.auth;
    if (isVerifiedAuth(latest) && latest.user.id === myUserId && res.name) {
      this.emit({
        auth: {
          ...latest,
          user: { ...latest.user, name: res.name },
        },
      });
    }
    return { ok: true, message: res.message };
  }

  private handleExternalSessionCleared(): void {
    this.attemptId += 1;
    this.listVersion += 1;
    this.linkedAccountsVersion += 1;
    this.emailVerificationVersion += 1;
    this.authController?.abort();
    this.authController = null;
    this.linkController?.abort();
    this.linkController = null;
    this.verificationController?.abort();
    this.verificationController = null;
    this.authInFlight = false;
    this.credentialPostInFlight = false;
    this.googleSignInInFlight = false;
    this.googleLinkInFlight = false;
    this.verificationSendInFlight = false;
    this.verificationVerifyInFlight = false;
    this.passwordResetSendInFlight = false;
    this.passwordResetSubmitInFlight = false;
    this.offerConnectGoogleAfterRecovery = false;
    this.pendingOAuthState = null;
    clearPendingGoogleOAuth();
    this.creatingForAttempt = null;
    this.client.clearLocalSession?.();
    this.emit({
      authModalOpen: false,
      oauthNotice: null,
      signOutError: null,
    });
    this.clearPrivateAccount({ status: 'guest' }, true);
  }

  /**
   * Clears all local auth/cache state and broadcasts session termination to
   * sibling tabs after server-side account deletion (no `/sign-out` POST).
   */
  handleAccountDeleted(): void {
    this.handleExternalSessionCleared();
    try {
      this.signInChannel?.postMessage('signed-out');
    } catch {
      // Ignore BroadcastChannel errors on restricted browsers.
    }
  }

  async signOut(): Promise<boolean> {
    this.emit({ signOutError: null });
    try {
      await this.client.signOut();
      this.attemptId += 1;
      this.listVersion += 1;
      this.linkedAccountsVersion += 1;
      this.emailVerificationVersion += 1;
      this.authController?.abort();
      this.authController = null;
      this.linkController?.abort();
      this.linkController = null;
      this.verificationController?.abort();
      this.verificationController = null;
      this.authInFlight = false;
      this.credentialPostInFlight = false;
      this.googleSignInInFlight = false;
      this.googleLinkInFlight = false;
      this.verificationSendInFlight = false;
      this.verificationVerifyInFlight = false;
      this.passwordResetSendInFlight = false;
      this.passwordResetSubmitInFlight = false;
      this.offerConnectGoogleAfterRecovery = false;
      this.pendingOAuthState = null;
      clearPendingGoogleOAuth();
      this.creatingForAttempt = null;
      this.emit({
        authModalOpen: false,
        verificationMode: false,
        verificationNotice: null,
        verificationSending: false,
        verificationVerifying: false,
        passwordResetMode: false,
        passwordResetNotice: null,
        passwordResetSending: false,
        passwordResetSubmitting: false,
        oauthNotice: null,
        linkedAccounts: { status: 'idle', providers: [] },
        emailVerification: { status: 'idle', verified: null },
        googleLinkPending: false,
        googleLinkError: null,
      });
      this.clearPrivateAccount({ status: 'guest' }, true);
      return true;
    } catch (err) {
      this.emit({
        signOutError:
          err instanceof Error
            ? err.message
            : 'Could not complete sign-out right now. Please try again.',
      });
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.googleIntent.discard();
    this.cleanupGooglePopup({ closeWindow: true });
    this.signInChannel?.close();
    this.signInChannel = null;
    this.client.onSessionEnded = undefined;
    this.attemptId++;
    this.demoAttemptId++;
    this.linkedAccountsVersion++;
    this.emailVerificationVersion++;
    this.authController?.abort();
    this.linkController?.abort();
    this.verificationController?.abort();
    this.demoController?.abort();
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    this.googleLinkInFlight = false;
    this.verificationSendInFlight = false;
    this.verificationVerifyInFlight = false;
    this.passwordResetSendInFlight = false;
    this.passwordResetSubmitInFlight = false;
    this.demoInFlight = false;
    this.listeners.clear();
  }
}
