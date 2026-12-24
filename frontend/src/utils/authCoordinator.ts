import {
  ApiClientError,
  type AuraApiClient,
  type SpacesLoadResult,
} from '../api/client';
import type { AuthUser, Workspace } from '../types/contracts';
import { markAuthTiming } from './authTiming';
import {
  clearPendingGoogleOAuth,
  consumePendingGoogleOAuth,
  inspectOAuthCallback,
  savePendingGoogleOAuth,
  stripOAuthCallbackParams,
} from './googleAuth';

export interface AccountErrorState {
  code: string;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  credentialsAccepted?: boolean;
}

export type AuthUiState =
  | { status: 'checking' }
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
  | { status: 'ready'; workspace: Workspace }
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
  kind: 'cancelled' | 'error' | 'account_not_linked';
  message: string;
  detail?: string;
}

const ACCOUNT_NOT_LINKED_NOTICE: OAuthNoticeState = {
  kind: 'account_not_linked',
  message:
    'This Google account could not be linked automatically. Sign in with your email and password to keep your existing spaces.',
  detail:
    'Retrying Google here may reuse the same account. To pick a different Google account, use a private window or another browser profile.',
};

export interface AuthCoordinatorSnapshot {
  auth: AuthUiState;
  demo: DemoUiState;
  pendingIntent: PendingSpaceIntent | null;
  createError: CreateSpaceErrorState | null;
  signOutError: string | null;
  oauthNotice: OAuthNoticeState | null;
  authModalOpen: boolean;
  authModalMode: 'signin' | 'signup';
  authModalSource: AuthModalSource;
}

export interface AuthCoordinatorHooks {
  onAccountCleared?: () => void;
  onAccountChanged?: (nextUser: AuthUser) => void;
  onOpenWorkspace?: (workspace: Workspace, options: { onboarding: boolean }) => void;
  onAuthenticatedFromDemo?: (firstSpace: Workspace) => void;
}

export interface SubmitCredentialsResult {
  ok: boolean;
  modalClosed?: boolean;
  redirecting?: boolean;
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
  private readonly listeners = new Set<() => void>();

  private snapshot: AuthCoordinatorSnapshot = {
    auth: { status: 'checking' },
    demo: { status: 'loading' },
    pendingIntent: null,
    createError: null,
    signOutError: null,
    oauthNotice: null,
    authModalOpen: false,
    authModalMode: 'signin',
    authModalSource: 'header',
  };

  private attemptId = 0;
  private listVersion = 0;
  private demoAttemptId = 0;
  private authController: AbortController | null = null;
  private demoController: AbortController | null = null;
  private authInFlight = false;
  private demoInFlight = false;
  private credentialPostInFlight = false;
  private googleSignInInFlight = false;
  private oauthCallbackChecked = false;
  private pendingOAuthState: {
    kind: 'verifier' | 'return';
    intent: PendingSpaceIntent | null;
  } | null = null;
  private activeUserId: string | null = null;
  private creatingForAttempt: number | null = null;
  private disposed = false;

  constructor(client: AuraApiClient, hooks: AuthCoordinatorHooks = {}) {
    this.client = client;
    this.hooks = hooks;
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
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private beginAuthAttempt(): { id: number; signal: AbortSignal } {
    this.authController?.abort();
    const controller = new AbortController();
    this.authController = controller;
    const id = ++this.attemptId;
    this.authInFlight = true;
    return { id, signal: controller.signal };
  }

  private clearPrivateAccount(nextAuth: AuthUiState, clearIntent = true): void {
    const hadUser = this.activeUserId !== null || isVerifiedAuth(this.snapshot.auth);
    this.activeUserId = null;
    this.listVersion += 1;
    this.googleSignInInFlight = false;
    if (clearIntent) {
      clearPendingGoogleOAuth();
      this.pendingOAuthState = null;
    }
    this.emit({
      auth: nextAuth,
      signOutError: null,
      ...(clearIntent ? { pendingIntent: null, createError: null } : {}),
    });
    if (hadUser) {
      this.hooks.onAccountCleared?.();
    }
  }

  private handleVerifiedUserChange(user: AuthUser): void {
    if (this.activeUserId && this.activeUserId !== user.id) {
      this.listVersion += 1;
      this.emit({ pendingIntent: null, createError: null, signOutError: null });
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
    this.client.onSessionEnded = () => {
      if (!this.activeUserId) return;
      this.attemptId++;
      this.authController?.abort();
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
      this.emit({ demo: { status: 'ready', workspace: demoWs } });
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
      if (this.client.isGoogleSignInEnabled()) {
        const pending = consumePendingGoogleOAuth();
        if (callback.kind === 'verifier' && pending) {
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
          // Back and ordinary reloads can restore a cookie from another account.
          // Only a verifier return may resume a draft automatically.
          this.pendingOAuthState = { kind: 'return', intent: null };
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

    const authIntent =
      activeOAuth?.kind === 'verifier'
        ? { kind: 'google_callback' as const }
        : { kind: 'restore' as const };

    const result = await this.client.authenticate(authIntent, { signal, attemptId: id });
    if (id !== this.attemptId) return;
    this.authInFlight = false;
    this.pendingOAuthState = null;

    if (result.status === 'guest') {
      if (activeOAuth?.kind === 'return') {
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
      if (activeOAuth?.kind === 'verifier' && result.code === 'ACCOUNT_NOT_LINKED') {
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

    // Verified: publish user immediately before spaces list completes
    const { session, spaces } = result;
    const webSearchAvailable = session.web_search_available === true;
    this.handleVerifiedUserChange(session.user);
    const listVer = ++this.listVersion;
    const allowDraftResume = result.allowDraftResume !== false;
    const dropPendingIntent = activeOAuth !== null && !allowDraftResume;
    const restoredIntent =
      allowDraftResume && activeOAuth?.intent && !this.snapshot.pendingIntent
        ? activeOAuth.intent
        : undefined;
    const clearOAuthNotice =
      activeOAuth !== null || this.snapshot.oauthNotice?.kind === 'account_not_linked';
    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: session.user,
        webSearchAvailable,
      },
      signOutError: null,
      ...(clearOAuthNotice ? { oauthNotice: null } : {}),
      ...(dropPendingIntent
        ? { pendingIntent: null }
        : restoredIntent
          ? { pendingIntent: restoredIntent }
          : {}),
    });
    markAuthTiming('aura:auth:verified_shown');

    const spacesOutcome = await spaces;
    if (id !== this.attemptId || listVer !== this.listVersion) return;

    await this.applySpacesResult(
      id,
      session.user,
      webSearchAvailable,
      spacesOutcome,
      preservedSource === 'demo' ? 'header' : preservedSource,
    );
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
  ): void {
    // Already verified users clicking sign-in from demo are directed to personal spaces
    if (isVerifiedAuth(this.snapshot.auth) && source === 'demo') {
      const spaces = this.snapshot.auth.status === 'verified_ready' ? this.snapshot.auth.spaces : [];
      if (spaces.length > 0) {
        this.hooks.onAuthenticatedFromDemo?.(spaces[0]);
      }
      return;
    }
    this.emit({
      authModalOpen: true,
      authModalMode: source === 'oauth_recovery' ? 'signin' : mode,
      authModalSource: source,
      oauthNotice: null,
      ...(source === 'oauth_recovery'
        ? { pendingIntent: null, createError: null }
        : pendingIntent !== undefined
          ? { pendingIntent }
          : {}),
    });
  }

  dismissOAuthNotice(): void {
    if (!this.snapshot.oauthNotice) return;
    this.emit({ oauthNotice: null });
  }

  resetGoogleSignInPending(): void {
    if (!this.googleSignInInFlight) return;
    this.authController?.abort();
    this.attemptId += 1;
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    clearPendingGoogleOAuth();
    this.pendingOAuthState = null;
    this.emit({ pendingIntent: null, createError: null });
  }

  setAuthModalMode(mode: 'signin' | 'signup'): void {
    if (this.snapshot.authModalMode === mode) return;
    this.emit({ authModalMode: mode });
  }

  /**
   * Explicit user cancellation of the auth modal.
   * Invalidates any pending attempt and clears pending space intent.
   * If a provider credential POST was already dispatched and may have set a cookie,
   * triggers a silent background session recheck once dismissed.
   */
  dismissAuthModal(): void {
    const postWasInFlight = this.credentialPostInFlight;
    if ((this.authInFlight || this.googleSignInInFlight) && this.snapshot.authModalOpen) {
      this.attemptId += 1;
      this.authController?.abort();
      this.authController = null;
      this.authInFlight = false;
      this.credentialPostInFlight = false;
      this.googleSignInInFlight = false;
    }
    clearPendingGoogleOAuth();
    this.pendingOAuthState = null;
    this.emit({
      authModalOpen: false,
      authModalSource: 'header',
      pendingIntent: null,
      createError: null,
    });
    if (postWasInFlight) {
      void this.restoreSession();
    }
  }

  async startGoogleSignIn(): Promise<SubmitCredentialsResult> {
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
    if (this.credentialPostInFlight || this.googleSignInInFlight) {
      return { ok: false };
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
    this.emit({ oauthNotice: null });

    let result: Awaited<ReturnType<AuraApiClient['startGoogleSignIn']>>;
    try {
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
    this.emit({ oauthNotice: null });

    let result: Awaited<ReturnType<AuraApiClient['authenticate']>>;
    try {
      result = await this.client.authenticate(
        { kind: mode, email, password },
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

    this.emit({
      auth: {
        status: 'verified_list_pending',
        user: session.user,
        webSearchAvailable,
      },
      authModalOpen: false,
      authModalSource: 'header',
      signOutError: null,
      ...(accountSwitched ? { pendingIntent: null, createError: null } : {}),
    });
    markAuthTiming('aura:auth:verified_shown');
    markAuthTiming('aura:auth:modal_closed');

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

  async signOut(): Promise<boolean> {
    this.emit({ signOutError: null });
    try {
      await this.client.signOut();
      this.attemptId += 1;
      this.listVersion += 1;
      this.authController?.abort();
      this.authController = null;
      this.authInFlight = false;
      this.credentialPostInFlight = false;
      this.googleSignInInFlight = false;
      this.pendingOAuthState = null;
      clearPendingGoogleOAuth();
      this.creatingForAttempt = null;
      this.emit({ authModalOpen: false, oauthNotice: null });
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
    this.client.onSessionEnded = undefined;
    this.attemptId++;
    this.demoAttemptId++;
    this.authController?.abort();
    this.demoController?.abort();
    this.authInFlight = false;
    this.googleSignInInFlight = false;
    this.demoInFlight = false;
    this.listeners.clear();
  }
}
