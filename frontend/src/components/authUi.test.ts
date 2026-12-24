import { register } from 'node:module';

// Stub static image imports (e.g. .webp) when rendering React components under Node.
register(
  `data:text/javascript,${encodeURIComponent(`
    export async function load(url, context, nextLoad) {
      if (url.endsWith('.webp') || url.endsWith('.png') || url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: 'export default "/stub-asset";' };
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
  assert.match(verifiedPendingHtml, /student@uni\.edu/);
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
    const googlePos = html.indexOf('Continue with Google');
    const emailPos = html.indexOf('aura-auth-email');
    assert.ok(googlePos > -1 && emailPos > googlePos, `Google button must appear above email field in ${mode}`);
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

test('visible UI files contain no provider names, token jargon, or env keys in account copy', () => {
  const root = join(import.meta.dirname, '..');
  const files = [
    'components/AuthModal.tsx',
    'components/AuthModalFallback.tsx',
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
