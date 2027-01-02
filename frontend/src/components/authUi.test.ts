import { register } from 'node:module';

// Stub static image imports (e.g. .webp) when rendering React components under Node.
register(
  `data:text/javascript,${encodeURIComponent(`
    export async function load(url, context, nextLoad) {
      if (url.includes('?url')) {
        return { format: 'module', shortCircuit: true, source: 'export default "/stub-worker.mjs";' };
      }
      if (url.endsWith('.webp') || url.endsWith('.png') || url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: 'export default "/stub-asset";' };
      }
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {};' };
      }
      return nextLoad(url, context);
    }
  `)}`,
  import.meta.url,
);

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Workspace } from '../types/contracts';

const { AuthModal } = await import('./AuthModal');
const { ChatPanel } = await import('./ChatPanel');
const { CurriculumAuditPanel } = await import('./CurriculumAuditPanel');
const { PdfViewerPane } = await import('./PdfViewerPane');
const { SourcesPanel } = await import('./SourcesPanel');
const { SpacesHome } = await import('./SpacesHome');
const { TopBar } = await import('./TopBar');

const DEMO_WS: Workspace = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'CS701 Demo',
  is_demo: true,
  source_count: 2,
  storage_used_bytes: 1024,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
};

const noop = () => {};
const asyncNoop = async () => {};

test('TopBar checking state announces account check and hides guest actions', () => {
  const html = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'checking',
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(html, /Checking your account…/);
  assert.doesNotMatch(html, />Create account</);
  assert.doesNotMatch(html, />Sign in</);
});

test('TopBar session_pending_verification shows Signed in indicator without guest buttons, email, account menu, or sign-out', () => {
  const html = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      googleSignInEnabled: true,
      emailVerificationEnabled: true,
      onConnectGoogle: async () => ({}),
      onSendVerificationCode: async () => ({ ok: true }),
      onVerifyEmailCode: async () => ({ ok: true }),
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'session_pending_verification',
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(html, /Signed in · Loading spaces…/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.doesNotMatch(html, />Create account</);
  assert.doesNotMatch(html, />Sign in</);
  assert.doesNotMatch(html, />Sign out</);
  assert.doesNotMatch(html, /aria-label="Account menu"/);
});

test('SpacesHome session_pending_verification hides count and guest prompt while keeping demo visible', () => {
  const html = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'session_pending_verification' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.doesNotMatch(html, /My Spaces \(0\)/);
  assert.doesNotMatch(html, /Save your personal study spaces/);
  assert.match(html, /My Spaces/);
  assert.match(html, /CS701 Demo/);
});

test('TopBar guest state shows both Sign in and Create account; verified pending shows user immediately', () => {
  const guestHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      theme: 'light',
      onToggleTheme: noop,
      authStatus: 'guest',
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(guestHtml, /Sign in/);
  assert.match(guestHtml, /Create account/);

  const verifiedPendingHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'verified_list_pending',
      user: { id: 'u1', email: 'student@uni.edu', name: 'Ananya Sen' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(verifiedPendingHtml, /Ananya Sen/);
  assert.doesNotMatch(verifiedPendingHtml, /student@uni\.edu/);
  assert.match(verifiedPendingHtml, /Sign out/);
});

test('SpacesHome hides numeric My Spaces count while checking or pending, and shows scoped retries', () => {
  const baseProps = {
    user: null,
    demoWorkspace: DEMO_WS,
    ownedWorkspaces: [],
    onOpenSpace: noop,
    onCreateSpace: asyncNoop,
    onDeleteSpace: asyncNoop,
    onRequestAuthForSpace: noop,
    onOpenAuthModal: noop,
  };

  const checkingHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      auth: { status: 'checking' },
      demo: { status: 'ready', workspace: DEMO_WS },
    }),
  );
  assert.doesNotMatch(checkingHtml, /My Spaces \(0\)/);
  assert.match(checkingHtml, /My Spaces/);

  const listErrorHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      user: { id: 'u1', email: 'alice@uni.edu' },
      auth: {
        status: 'verified_list_error',
        user: { id: 'u1', email: 'alice@uni.edu' },
        webSearchAvailable: false,
        error: { code: 'HTTP_503', message: 'Temporarily busy.', retryable: true },
      },
      demo: { status: 'error', message: 'Sample space unavailable.' },
      onRetrySpacesList: noop,
      onRetryDemo: noop,
    }),
  );
  assert.doesNotMatch(listErrorHtml, /My Spaces \(0\)/);
  assert.match(listErrorHtml, /Retry loading spaces/);
  assert.match(listErrorHtml, /still signed in/);
  assert.match(listErrorHtml, /Retry sample space/);

  const authErrorHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      auth: {
        status: 'auth_error',
        error: { code: 'AUTH_UNAVAILABLE', message: 'Account service unavailable.', retryable: true },
      },
      demo: { status: 'ready', workspace: DEMO_WS },
      onRetryAuthCheck: noop,
    }),
  );
  assert.match(authErrorHtml, /Retry account check/);
  assert.match(authErrorHtml, /Open demo/);
});

test('AuthModal shows Welcome to AURA, equal mode toggle above inputs, and no provider/token jargon', () => {
  const signupHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signup',
      onModeChange: noop,
      isOfflineDemo: false,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(signupHtml, /Welcome to AURA/);
  assert.match(signupHtml, /aria-label="Account mode"/);
  assert.match(signupHtml, /autoComplete="username"/i);
  assert.match(signupHtml, /autoComplete="new-password"/i);
  assert.match(signupHtml, /At least 8 characters/);
  assert.match(signupHtml, /Show password/);
  assert.doesNotMatch(signupHtml, /Neon Auth/i);
  assert.doesNotMatch(signupHtml, /JWKS/i);
  assert.doesNotMatch(signupHtml, /Need an account\?/);

  const offlineHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: true,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(offlineHtml, /OFFLINE_DEMO_MODE/);
  assert.match(offlineHtml, /Do not enter a real password/);
  assert.doesNotMatch(offlineHtml, /Continue with Google/);
});

test('AuthModal shows Continue with Google in both modes only when enabled and live', () => {
  for (const mode of ['signin', 'signup'] as const) {
    const html = renderToStaticMarkup(
      createElement(AuthModal, {
        isOpen: true,
        mode,
        onModeChange: noop,
        isOfflineDemo: false,
        googleSignInEnabled: true,
        onClose: noop,
        onSubmit: async () => ({ ok: true }),
        onGoogleSignIn: async () => ({ ok: true, redirecting: true }),
      }),
    );
    assert.match(html, /Continue with Google/);
    assert.match(html, /Use another Google account/);
    assert.match(html, /private window or another browser profile/);
    const googlePos = html.indexOf('Continue with Google');
    const switchPos = html.indexOf('Use another Google account');
    const emailPos = html.indexOf('aura-auth-email');
    assert.ok(googlePos > -1 && switchPos > googlePos && emailPos > switchPos, `Google button and account-switch disclosure must appear above email field in ${mode}`);
  }

  const disabledHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      googleSignInEnabled: false,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.doesNotMatch(disabledHtml, /Continue with Google/);

  const offlineEnabledFlagHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: true,
      googleSignInEnabled: true,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
      onGoogleSignIn: async () => ({ ok: true, redirecting: true }),
    }),
  );
  assert.doesNotMatch(offlineEnabledFlagHtml, /Continue with Google/);
});

test('SpacesHome renders dismissible oauthNotice without hiding guest or demo controls', () => {
  const html = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'guest' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      oauthNotice: {
        kind: 'cancelled',
        message: 'Google sign-in was cancelled. You can try again or use your email and password.',
      },
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
      onDismissOAuthNotice: noop,
    }),
  );
  assert.match(html, /Google sign-in was cancelled/);
  assert.match(html, /Dismiss sign-in notice/);
  assert.match(html, /CS701 Demo/);
});

test('TopBar renders Account menu trigger with display name or generic Account and never exposes email when closed', () => {
  const enabledHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      onConnectGoogle: async () => ({}),
      onAccountDeleted: noop,
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'verified_ready',
      user: { id: 'u1', email: 'student@uni.edu', name: 'Ananya Sen' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(enabledHtml, /aria-label="Account menu"/);
  assert.match(enabledHtml, /Ananya Sen/);
  assert.match(enabledHtml, /sm:hidden">Ananya<\/span>/);
  assert.doesNotMatch(enabledHtml, /student@uni\.edu/);
  assert.doesNotMatch(enabledHtml, /student@uni/);

  // Legacy email-prefix name falls back to generic Account with zero leak.
  const legacyPrefixHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      authMode: 'self_hosted',
      onAccountDeleted: noop,
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'verified_ready',
      user: { id: 'u1', email: 'hidden.prefix@uni.edu', name: 'hidden.prefix' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(legacyPrefixHtml, /aria-label="Account menu"/);
  assert.match(legacyPrefixHtml, />Account</);
  assert.doesNotMatch(legacyPrefixHtml, /hidden\.prefix/);
  assert.doesNotMatch(legacyPrefixHtml, /hidden\.prefix@uni\.edu/);

  const offlineHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: true,
      googleSignInEnabled: true,
      onConnectGoogle: async () => ({}),
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'verified_ready',
      user: { id: 'u1', email: 'student@uni.edu' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.doesNotMatch(offlineHtml, /aria-label="Account menu"/);
  assert.doesNotMatch(offlineHtml, /student@uni\.edu/);
  assert.match(offlineHtml, />Account</);

  const verifyOnlyHtml = renderToStaticMarkup(
    createElement(TopBar, {
      view: 'home',
      isOfflineDemo: false,
      googleSignInEnabled: false,
      emailVerificationEnabled: true,
      onSendVerificationCode: async () => ({ ok: true }),
      onVerifyEmailCode: async () => ({ ok: true }),
      theme: 'dark',
      onToggleTheme: noop,
      authStatus: 'verified_ready',
      user: { id: 'u1', email: 'student@uni.edu' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      activeWorkspace: null,
      privacyDismissed: false,
      onGoHome: noop,
      onSelectWorkspace: noop,
      onCreateWorkspace: asyncNoop,
      onDeleteWorkspace: asyncNoop,
      onOpenAuthModal: noop,
      onSignOut: asyncNoop,
      onShowPrivacy: noop,
    }),
  );
  assert.match(verifyOnlyHtml, /aria-label="Account menu"/);
  assert.doesNotMatch(verifyOnlyHtml, /student@uni\.edu/);
  assert.match(verifyOnlyHtml, />Account</);
});

test('AuthModal requires name input on manual signup only and hides it on signin', () => {
  const signupHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signup',
      onModeChange: noop,
      isOfflineDemo: false,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(signupHtml, /id="aura-auth-name"/);
  assert.match(signupHtml, /Your name/);
  assert.match(signupHtml, /autoComplete="name"/i);
  assert.match(signupHtml, /required/);

  const signinHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.doesNotMatch(signinHtml, /id="aura-auth-name"/);
});

test('SpacesHome and empty ChatPanel render tasteful personalized first-name greetings only when verified and never in demo', () => {
  const namedHomeHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: {
        status: 'verified_ready',
        user: { id: 'u1', email: 'as@uni.edu', name: 'Dr. অনন্যা সেন' },
        webSearchAvailable: false,
        spaces: [],
      },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: { id: 'u1', email: 'as@uni.edu', name: 'Dr. অনন্যা সেন' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.match(namedHomeHtml, /Welcome back,/);
  assert.match(namedHomeHtml, /অনন্যা/);
  assert.doesNotMatch(namedHomeHtml, /as@uni\.edu/);

  const legacyHomeHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: {
        status: 'verified_ready',
        user: { id: 'u1', email: 'ananya.das@uni.edu', name: 'ananya.das' },
        webSearchAvailable: false,
        spaces: [],
      },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: { id: 'u1', email: 'ananya.das@uni.edu', name: 'ananya.das' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.doesNotMatch(legacyHomeHtml, /Welcome back,/);
  assert.match(legacyHomeHtml, /Your study/);

  const baseChatProps = {
    showSearchModes: false,
    pendingUpload: false,
    previewOnly: false,
    loadingSources: false,
    onAddPdf: noop,
    onChoosePages: noop,
    workspaceId: 'ws-1',
    theme: 'dark' as const,
    workspaceName: 'CS701',
    sources: [],
    selectedSourceIds: null,
    conversations: [],
    activeConversationId: null,
    messages: [],
    isStreaming: false,
    streamStatus: null,
    streamError: null,
    onSelectConversation: noop,
    onNewConversation: noop,
    onDeleteConversation: asyncNoop,
    onDeleteUserMessage: asyncNoop,
    onSendQuestion: asyncNoop,
    preferredProvider: 'default' as const,
    searchMode: 'local' as const,
    onChangePreferredProvider: noop,
    onSearchModeChange: noop,
    onRetryWithWebSearch: asyncNoop,
    onStopStreaming: noop,
    onCitationClick: noop,
  };

  const personalChatHtml = renderToStaticMarkup(
    createElement(ChatPanel, {
      ...baseChatProps,
      isDemoWorkspace: false,
      userFirstName: 'Ananya',
    }),
  );
  assert.match(personalChatHtml, /Ready to study,/);
  assert.match(personalChatHtml, /aria-label="New Chat"/);
  assert.match(personalChatHtml, /Ananya/);
  assert.doesNotMatch(personalChatHtml, /Welcome back/);

  const demoChatHtml = renderToStaticMarkup(
    createElement(ChatPanel, {
      ...baseChatProps,
      isDemoWorkspace: true,
      userFirstName: 'Ananya',
    }),
  );
  assert.doesNotMatch(demoChatHtml, /Ananya/);
  assert.doesNotMatch(demoChatHtml, /Ready to study/);
});

test('TopBar lazy-loads DeleteAccountDialog on open outside the conditionally open account menu and gates it to verified self_hosted non-demo users', () => {
  const root = join(import.meta.dirname, '..');
  const topBarSource = readFileSync(join(root, 'components/TopBar.tsx'), 'utf8');
  assert.match(
    topBarSource,
    /import\('\.\/DeleteAccountDialog'\)\.then\(\(m\)\s*=>\s*\(\{\s*default:\s*m\.DeleteAccountDialog\s*\}\)\)/,
  );
  assert.doesNotMatch(
    topBarSource,
    /^import\s+.*DeleteAccountDialog/m,
    'DeleteAccountDialog must not be statically imported at module top level',
  );
  assert.match(topBarSource, /authMode\s*===\s*'self_hosted'/);
  assert.match(topBarSource, /user\.id\s*!==\s*'__demo__'/);
  assert.match(topBarSource, /canDeleteAccount\s*&&\s*user\s*&&\s*deleteDialogOpen/);
  const portalCloseIdx = topBarSource.lastIndexOf('document.body,');
  const dialogRenderIdx = topBarSource.indexOf('<LazyDeleteAccountDialog');
  assert.ok(portalCloseIdx > -1 && dialogRenderIdx > portalCloseIdx, 'LazyDeleteAccountDialog must render outside the conditionally open account menu portal');
});

test('AuthModal renders email verification OTP UI cleanly and hides Google button during verification', () => {
  const verifyHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      googleSignInEnabled: true,
      emailVerificationEnabled: true,
      verificationMode: true,
      onSendVerificationCode: async () => ({ ok: true }),
      onVerifyEmailCode: async () => ({ ok: true }),
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
      onGoogleSignIn: async () => ({ ok: true, redirecting: true }),
    }),
  );
  assert.match(verifyHtml, /Send verification code/);
  assert.match(verifyHtml, /Enter 6-digit code/);
  assert.match(verifyHtml, /Back to sign in/);
  assert.doesNotMatch(verifyHtml, /Continue with Google/);
  assert.doesNotMatch(verifyHtml, /aura-auth-password/);

  const liveSigninHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      emailVerificationEnabled: true,
      onSendVerificationCode: async () => ({ ok: true }),
      onVerifyEmailCode: async () => ({ ok: true }),
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(liveSigninHtml, /Need to verify your email\?/);

  const offlineSigninHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: true,
      emailVerificationEnabled: true,
      onSendVerificationCode: async () => ({ ok: true }),
      onVerifyEmailCode: async () => ({ ok: true }),
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.doesNotMatch(offlineSigninHtml, /Need to verify your email\?/);
});

test('SpacesHome renders Enter verification code and verification_error actions cleanly', () => {
  const reqHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'verification_required', message: 'Your email address is not verified yet.' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      emailVerificationEnabled: true,
      isOfflineDemo: false,
      onOpenVerifyEmail: noop,
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.match(reqHtml, /Enter verification code/);

  const errNoticeHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'guest' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      oauthNotice: {
        kind: 'verification_error',
        message: 'That verification link expired. Request a new verification code.',
      },
      emailVerificationEnabled: true,
      isOfflineDemo: false,
      onOpenVerifyEmail: noop,
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
      onDismissOAuthNotice: noop,
    }),
  );
  assert.match(errNoticeHtml, /Verify email/);
  assert.match(errNoticeHtml, /expired/);
});

test('SpacesHome renders connect_google_prompt, google_linked, and link_error safely without raw codes or provider jargon', () => {
  const baseProps = {
    auth: {
      status: 'verified_ready' as const,
      user: { id: 'u1', email: 'student@uni.edu' },
      webSearchAvailable: false,
      spaces: [],
    },
    demo: { status: 'ready' as const, workspace: DEMO_WS },
    user: { id: 'u1', email: 'student@uni.edu' },
    demoWorkspace: DEMO_WS,
    ownedWorkspaces: [],
    googleSignInEnabled: true,
    isOfflineDemo: false,
    onConnectGoogle: async () => ({}),
    onOpenSpace: noop,
    onCreateSpace: asyncNoop,
    onDeleteSpace: asyncNoop,
    onRequestAuthForSpace: noop,
    onOpenAuthModal: noop,
    onDismissOAuthNotice: noop,
  };

  const promptHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Signed in to your existing spaces. Connect Google once to sign in with it next time.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential'] },
    }),
  );
  assert.match(promptHtml, /Connect Google/);
  assert.doesNotMatch(promptHtml, />Sign in</);

  const unsupportedHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Signed in to your existing spaces.',
      },
      linkedAccounts: { status: 'unsupported', providers: [], message: 'Unsupported' },
    }),
  );
  assert.doesNotMatch(unsupportedHtml, /Connect Google/);

  const linkedHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'google_linked',
        message: 'Google is now connected. You can use Continue with Google next time you sign in.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential', 'google'] },
    }),
  );
  assert.match(linkedHtml, /Google is now connected/);
  assert.doesNotMatch(linkedHtml, /Connect Google/);
  assert.doesNotMatch(linkedHtml, />Sign in</);

  const linkErrHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'link_error',
        message: 'Choose the Google account that matches your AURA email address. Different emails cannot be connected automatically.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential'] },
    }),
  );
  assert.match(linkErrHtml, /matches your AURA email/);
  assert.match(linkErrHtml, /Connect Google/);
  assert.doesNotMatch(linkErrHtml, /email_does_not_match/);
});

test('SpacesHome renders account_not_linked recovery notice with Sign in with email and different-account guidance', () => {
  const html = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'guest' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      oauthNotice: {
        kind: 'account_not_linked',
        message:
          'This Google account could not be linked automatically. Sign in with your email and password to keep your existing spaces.',
        detail:
          'Retrying Google here may reuse the same account. To pick a different Google account, use a private window or another browser profile.',
      },
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
      onDismissOAuthNotice: noop,
    }),
  );
  assert.match(html, /could not be linked automatically/);
  assert.match(html, /private window or another browser profile/);
  assert.match(html, /Sign in with email/);
  assert.doesNotMatch(html, /Continue with Google/);
  assert.doesNotMatch(html, /account_not_linked/);
  assert.match(html, /CS701 Demo/);
});

test('SpacesHome renders draft_not_created notice with status role and without Sign in button for signed-in users', () => {
  const html = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: {
        status: 'verified_ready',
        user: { id: 'u1', email: 'student@uni.edu' },
        webSearchAvailable: false,
        spaces: [],
      },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: { id: 'u1', email: 'student@uni.edu' },
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      oauthNotice: {
        kind: 'draft_not_created',
        message:
          'Your pending space draft was not created automatically after returning. Confirm you are signed in to the right account, then create it from My Spaces.',
      },
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
      onDismissOAuthNotice: noop,
    }),
  );
  assert.match(html, /role="status"/);
  assert.match(html, /not created automatically/);
  assert.match(html, /Confirm you are signed in to the right account/);
  assert.doesNotMatch(html, />Sign in</);
});

test('AuthModal suppresses Google retry button and shows recovery guidance when preferEmailSignIn is true', () => {
  const recoveryHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      googleSignInEnabled: true,
      preferEmailSignIn: true,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
      onGoogleSignIn: async () => ({ ok: true, redirecting: true }),
    }),
  );
  assert.doesNotMatch(recoveryHtml, /Continue with Google/);
  assert.match(recoveryHtml, /Use your email and password to sign in to your existing spaces/);
  assert.match(recoveryHtml, /private window or another browser profile/);
  assert.match(recoveryHtml, /aura-auth-email/);
});

test('SpacesHome renders guided Set up Google sign-in card cleanly across loading, unverified, verified, and already-linked states', () => {
  const baseProps = {
    auth: {
      status: 'verified_ready' as const,
      user: { id: 'u1', email: 'student@uni.edu' },
      webSearchAvailable: false,
      spaces: [],
    },
    demo: { status: 'ready' as const, workspace: DEMO_WS },
    user: { id: 'u1', email: 'student@uni.edu' },
    demoWorkspace: DEMO_WS,
    ownedWorkspaces: [],
    googleSignInEnabled: true,
    emailVerificationEnabled: true,
    isOfflineDemo: false,
    onConnectGoogle: async () => ({}),
    onSendVerificationCode: async () => ({ ok: true }),
    onVerifyEmailCode: async () => ({ ok: true }),
    onOpenSpace: noop,
    onCreateSpace: asyncNoop,
    onDeleteSpace: asyncNoop,
    onRequestAuthForSpace: noop,
    onOpenAuthModal: noop,
    onDismissOAuthNotice: noop,
  };

  const loadingHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Signed in to your existing spaces. Set up Google sign-in once to use it next time.',
      },
      linkedAccounts: { status: 'loading', providers: [] },
      emailVerification: { status: 'loading', verified: null },
    }),
  );
  assert.match(loadingHtml, /Checking your email verification and sign-in setup/);
  assert.doesNotMatch(loadingHtml, />Connect Google</);

  const unverifiedHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Signed in to your existing spaces. Set up Google sign-in once to use it next time.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential'] },
      emailVerification: { status: 'unverified', verified: false },
    }),
  );
  assert.match(unverifiedHtml, /Set up Google sign-in/);
  assert.match(unverifiedHtml, /Step 1 of 2 — Verify your email once/);
  assert.match(unverifiedHtml, /Send verification code/);
  assert.match(unverifiedHtml, /Step 2 of 2 — Connect Google/);
  assert.doesNotMatch(unverifiedHtml, />Connect Google</);
  assert.doesNotMatch(unverifiedHtml, /Open your account menu/i);

  const verifiedUnlinkedHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Email verified. Now connect Google to finish setup.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential'] },
      emailVerification: { status: 'verified', verified: true },
    }),
  );
  assert.match(verifiedUnlinkedHtml, /Email verified — ready to connect Google/);
  assert.match(verifiedUnlinkedHtml, />Connect Google</);
  assert.doesNotMatch(verifiedUnlinkedHtml, /Send verification code/);

  const alreadyLinkedHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      ...baseProps,
      oauthNotice: {
        kind: 'connect_google_prompt',
        message: 'Signed in to your existing spaces.',
      },
      linkedAccounts: { status: 'ready', providers: ['credential', 'google'] },
      emailVerification: { status: 'verified', verified: true },
    }),
  );
  assert.match(alreadyLinkedHtml, /Google is already connected to this account/);
  assert.doesNotMatch(alreadyLinkedHtml, />Connect Google</);
  assert.doesNotMatch(alreadyLinkedHtml, /Send verification code/);
});

test('AuthModal renders desktop Google popup waiting, closed hint, verifying, and safe notice states without jargon', () => {
  const waitingHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      googlePopupState: { status: 'waiting', popupClosedHint: false },
      onGoogleSignIn: async () => ({ ok: true, popupWaiting: true }),
      onCancelGoogleSignIn: noop,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(waitingHtml, /Waiting for Google sign-in/);
  assert.match(waitingHtml, /Complete sign-in in the Google window/);
  assert.match(waitingHtml, /Try again/);
  assert.match(waitingHtml, /Cancel/);
  assert.doesNotMatch(waitingHtml, /COOP|BroadcastChannel|opener|Better Auth/i);

  const slowHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      googlePopupState: { status: 'waiting', popupClosedHint: false, connectionSlow: true },
      onGoogleSignIn: async () => ({ ok: true, popupWaiting: true }),
      onCancelGoogleSignIn: noop,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(slowHtml, /AURA is slow to respond/);
  assert.match(slowHtml, /Cancel/);

  const hintHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      googlePopupState: { status: 'waiting', popupClosedHint: true },
      onGoogleSignIn: async () => ({ ok: true, popupWaiting: true }),
      onCancelGoogleSignIn: noop,
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(hintHtml, /Closed the Google window\?/);
  assert.match(hintHtml, /Try again/);
  assert.match(hintHtml, /Cancel/);

  const verifyingHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      googlePopupState: { status: 'verifying' },
      onGoogleSignIn: async () => ({ ok: true, popupWaiting: true }),
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(verifyingHtml, /Completing sign-in/);
  assert.match(verifyingHtml, /Verifying your account/);

  const cancelledNoticeHtml = renderToStaticMarkup(
    createElement(AuthModal, {
      isOpen: true,
      mode: 'signin',
      onModeChange: noop,
      isOfflineDemo: false,
      authMode: 'self_hosted',
      googleSignInEnabled: true,
      googlePopupState: { status: 'idle' },
      googlePopupNotice: {
        kind: 'cancelled',
        message: 'Google sign-in was cancelled. You can try again or use your email and password.',
      },
      onGoogleSignIn: async () => ({ ok: true, popupWaiting: true }),
      onClose: noop,
      onSubmit: async () => ({ ok: true }),
    }),
  );
  assert.match(cancelledNoticeHtml, /Google sign-in was cancelled/);
  assert.match(cancelledNoticeHtml, /role="status"/);
});

test('isolated auth preview keeps true zero counts and shows honest disabled copy across card and workspace', () => {
  const emptyPreviewDemo: Workspace = {
    ...DEMO_WS,
    name: 'CS701 · Auth & Spaces Preview (Read-only Demo)',
    source_count: 0,
    storage_used_bytes: 0,
  };
  const emptyPersonal: Workspace = {
    id: '00000000-0000-4000-8000-000000000099',
    name: 'Algorithms',
    is_demo: false,
    source_count: 0,
    storage_used_bytes: 0,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };

  // SpacesHome cards in isolated auth preview
  const previewHomeHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: {
        status: 'verified_ready',
        user: { id: 'u1', email: 'student@uni.edu' },
        webSearchAvailable: false,
        spaces: [emptyPersonal],
      },
      demo: { status: 'ready', workspace: emptyPreviewDemo },
      user: { id: 'u1', email: 'student@uni.edu' },
      demoWorkspace: emptyPreviewDemo,
      ownedWorkspaces: [emptyPersonal],
      isAuthPreview: true,
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.match(previewHomeHtml, /Isolated auth preview\./);
  assert.match(previewHomeHtml, /0 sources/);
  assert.match(previewHomeHtml, /No sample PDFs · Q&amp;A &amp; audits disabled/);
  assert.match(previewHomeHtml, /Personal test space · Uploads, Q&amp;A &amp; audits disabled/);
  assert.doesNotMatch(previewHomeHtml, /Pre-seeded coursework with Q&amp;A &amp; Curriculum Audit/);
  assert.doesNotMatch(previewHomeHtml, /Open to upload your syllabus, notes, or PYQs/);
  assert.doesNotMatch(previewHomeHtml, />Add sources</);

  // Real/non-preview demo card copy remains intact
  const normalHomeHtml = renderToStaticMarkup(
    createElement(SpacesHome, {
      auth: { status: 'guest' },
      demo: { status: 'ready', workspace: DEMO_WS },
      user: null,
      demoWorkspace: DEMO_WS,
      ownedWorkspaces: [],
      onOpenSpace: noop,
      onCreateSpace: asyncNoop,
      onDeleteSpace: asyncNoop,
      onRequestAuthForSpace: noop,
      onOpenAuthModal: noop,
    }),
  );
  assert.match(normalHomeHtml, /Pre-seeded coursework with Q&amp;A &amp; Curriculum Audit/);
  assert.match(normalHomeHtml, /2 sources/);
  assert.doesNotMatch(normalHomeHtml, /Isolated auth preview\./);

  // SourcesPanel in preview (demo & personal) vs normal demo
  const baseSourcesProps = {
    previews: [],
    loading: false,
    onChoosePages: noop,
    onClosePreview: noop,
    sources: [],
    selectedSourceIds: null,
    activeViewerSourceId: null,
    quotaUsage: { sourceCount: 0, storageBytes: 0 },
    onToggleSelectSource: noop,
    onSelectAllReady: noop,
    onOpenSourceInViewer: noop,
    onOpenUploadModal: noop,
    onQuickDropUpload: asyncNoop,
    onRetrySource: asyncNoop,
    onDeleteSource: asyncNoop,
    demoAccountAction: 'Sign in',
    onPromptSignIn: noop,
  };
  const previewDemoSourcesHtml = renderToStaticMarkup(
    createElement(SourcesPanel, {
      ...baseSourcesProps,
      isDemoWorkspace: true,
      isAuthPreview: true,
    }),
  );
  assert.match(previewDemoSourcesHtml, /Read-only preview/);
  assert.match(previewDemoSourcesHtml, /PDF uploads, OCR, Q&amp;A, and audits are disabled in this preview\./);
  assert.match(previewDemoSourcesHtml, /No sample PDFs in this preview\./);
  assert.match(previewDemoSourcesHtml, />Sign in</);
  assert.doesNotMatch(previewDemoSourcesHtml, /Use a personal space to upload PDFs/);
  assert.doesNotMatch(previewDemoSourcesHtml, /No PDFs in this space yet/);

  const previewPersonalSourcesHtml = renderToStaticMarkup(
    createElement(SourcesPanel, {
      ...baseSourcesProps,
      isDemoWorkspace: false,
      isAuthPreview: true,
    }),
  );
  assert.match(previewPersonalSourcesHtml, /Preview space/);
  assert.match(previewPersonalSourcesHtml, /No PDFs in this preview\./);
  assert.doesNotMatch(previewPersonalSourcesHtml, />Upload PDF</);
  assert.doesNotMatch(previewPersonalSourcesHtml, /0\/10 files/);

  const normalDemoSourcesHtml = renderToStaticMarkup(
    createElement(SourcesPanel, {
      ...baseSourcesProps,
      isDemoWorkspace: true,
    }),
  );
  assert.match(normalDemoSourcesHtml, /Read-only demo notebook/);
  assert.match(normalDemoSourcesHtml, /Use a personal space to upload PDFs/);

  // ChatPanel in preview (demo & personal) vs normal empty state
  const baseChatProps = {
    showSearchModes: false,
    pendingUpload: false,
    previewOnly: false,
    loadingSources: false,
    onAddPdf: noop,
    onChoosePages: noop,
    workspaceId: emptyPreviewDemo.id,
    theme: 'dark' as const,
    workspaceName: emptyPreviewDemo.name,
    sources: [],
    selectedSourceIds: null,
    conversations: [],
    activeConversationId: null,
    messages: [],
    isStreaming: false,
    streamStatus: null,
    streamError: null,
    onSelectConversation: noop,
    onNewConversation: noop,
    onDeleteConversation: asyncNoop,
    onDeleteUserMessage: asyncNoop,
    onSendQuestion: asyncNoop,
    preferredProvider: 'default' as const,
    searchMode: 'local' as const,
    onChangePreferredProvider: noop,
    onSearchModeChange: noop,
    onRetryWithWebSearch: asyncNoop,
    onStopStreaming: noop,
    onCitationClick: noop,
  };
  const previewDemoChatHtml = renderToStaticMarkup(
    createElement(ChatPanel, {
      ...baseChatProps,
      isDemoWorkspace: true,
      isAuthPreview: true,
    }),
  );
  assert.match(previewDemoChatHtml, /Q&amp;A unavailable in preview/);
  assert.match(previewDemoChatHtml, /No sample PDFs are loaded\. Uploads, Q&amp;A, and audits are disabled\./);
  assert.match(previewDemoChatHtml, /placeholder="Q&amp;A is disabled in this preview"/);
  assert.match(previewDemoChatHtml, /<textarea[^>]*disabled=""/);
  assert.match(previewDemoChatHtml, /aria-label="New Chat"[^>]*disabled=""/);
  assert.doesNotMatch(previewDemoChatHtml, /Add a PDF to start/);
  assert.doesNotMatch(previewDemoChatHtml, /Add a PDF to chat/);

  const previewPersonalChatHtml = renderToStaticMarkup(
    createElement(ChatPanel, {
      ...baseChatProps,
      isDemoWorkspace: false,
      isAuthPreview: true,
    }),
  );
  assert.match(previewPersonalChatHtml, /Q&amp;A unavailable in preview/);
  assert.match(previewPersonalChatHtml, /Use this space to test sign-in\. Uploads, Q&amp;A, and audits are disabled\./);
  assert.doesNotMatch(previewPersonalChatHtml, />Add PDF</);
  assert.doesNotMatch(previewPersonalChatHtml, /Add a PDF to start/);

  const normalEmptyChatHtml = renderToStaticMarkup(
    createElement(ChatPanel, {
      ...baseChatProps,
      isDemoWorkspace: true,
    }),
  );
  assert.match(normalEmptyChatHtml, /Add a PDF to start/);
  assert.match(normalEmptyChatHtml, /Add a PDF to chat…/);

  // CurriculumAuditPanel in preview (demo & personal) vs normal demo
  const baseAuditProps = {
    sources: [],
    activeAudit: null,
    loadingAudit: false,
    runningAudit: false,
    auditError: null,
    onRunAudit: asyncNoop,
    onCitationClick: noop,
    demoAccountAction: 'Sign in',
    onPromptSignIn: noop,
  };
  const previewDemoAuditHtml = renderToStaticMarkup(
    createElement(CurriculumAuditPanel, {
      ...baseAuditProps,
      isDemoWorkspace: true,
      isAuthPreview: true,
    }),
  );
  assert.match(previewDemoAuditHtml, /Curriculum Audit unavailable in preview/);
  assert.match(previewDemoAuditHtml, /No pre-seeded audit or sample PDFs are loaded/);
  assert.match(previewDemoAuditHtml, /Run Audit \(Disabled\)/);
  assert.match(previewDemoAuditHtml, />Sign in</);
  assert.doesNotMatch(previewDemoAuditHtml, /CS701_Syllabus_2026\.pdf/);

  const previewPersonalAuditHtml = renderToStaticMarkup(
    createElement(CurriculumAuditPanel, {
      ...baseAuditProps,
      isDemoWorkspace: false,
      isAuthPreview: true,
    }),
  );
  assert.match(previewPersonalAuditHtml, /Curriculum Audit unavailable in preview/);
  assert.doesNotMatch(previewPersonalAuditHtml, /Upload a ready PDF tagged/);
  assert.doesNotMatch(previewPersonalAuditHtml, /Ready to map your syllabus/);

  const normalDemoAuditHtml = renderToStaticMarkup(
    createElement(CurriculumAuditPanel, {
      ...baseAuditProps,
      isDemoWorkspace: true,
    }),
  );
  assert.match(normalDemoAuditHtml, /Pre-seeded Read-Only Curriculum Audit/);
  assert.match(normalDemoAuditHtml, /CS701_Syllabus_2026\.pdf/);

  // PdfViewerPane empty state in preview vs normal
  const baseViewerProps = {
    apiClient: {} as never,
    workspaceId: emptyPreviewDemo.id,
    sources: [],
    onChoosePages: noop,
    onOpenChat: noop,
    activeSourceId: null,
    activePage: 1,
    activeCitation: null,
    onSelectSource: noop,
    onPageChange: noop,
    onClearCitation: noop,
  };
  const previewViewerHtml = renderToStaticMarkup(
    createElement(PdfViewerPane, {
      ...baseViewerProps,
      isAuthPreview: true,
    }),
  );
  assert.match(previewViewerHtml, /No PDFs in this preview/);
  assert.match(previewViewerHtml, /PDF uploads, citations, and sample documents are disabled in this preview\./);
  assert.doesNotMatch(previewViewerHtml, /Select a source from the left rail/);

  const normalViewerHtml = renderToStaticMarkup(
    createElement(PdfViewerPane, baseViewerProps),
  );
  assert.match(normalViewerHtml, /No PDF document open/);
  assert.match(normalViewerHtml, /Select a source from the left rail/);
});

test('visible UI files contain no provider names, token jargon, or env keys in account copy', () => {
  const root = join(import.meta.dirname, '..');
  const files = [
    'components/AuthModal.tsx',
    'components/AuthModalFallback.tsx',
    'components/EmailVerificationOtpSection.tsx',
    'components/TopBar.tsx',
    'components/SpacesHome.tsx',
    'components/SourcesPanel.tsx',
    'components/CurriculumAuditPanel.tsx',
    'components/ChatPanel.tsx',
    'utils/authCoordinator.ts',
  ];
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf8');
    assert.doesNotMatch(content, /Neon Auth/i, `${rel} must not mention Neon Auth`);
    assert.doesNotMatch(content, /JWKS/i, `${rel} must not mention JWKS`);
    assert.doesNotMatch(content, /bearer token/i, `${rel} must not mention bearer token`);
    assert.doesNotMatch(content, /VITE_NEON_AUTH_URL/, `${rel} must not expose VITE_NEON_AUTH_URL`);
    assert.doesNotMatch(content, /VITE_GOOGLE_SIGN_IN/, `${rel} must not expose VITE_GOOGLE_SIGN_IN`);
  }
});
