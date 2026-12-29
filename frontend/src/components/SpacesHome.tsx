import { useRetryDelay } from '../utils/useRetryDelay';
import { memo, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { AuthUser, Workspace } from '../types/contracts';
import type {
  AuthModalSource,
  AuthUiState,
  CreateSpaceErrorState,
  DemoUiState,
  EmailVerificationUiState,
  LinkedAccountsUiState,
  OAuthNoticeState,
  PendingSpaceIntent,
  VerificationNoticeState,
} from '../utils/authCoordinator';
import { detectSubjectArtwork } from '../utils/subjectArtwork';
import { getFirstName } from '../utils/displayName';
import { EmailVerificationOtpSection } from './EmailVerificationOtpSection';
import { Squircle } from './Squircle';
import {
  DraggableSegmentedControl,
  type SegmentedItem,
} from './DraggableSegmentedControl';

interface SpacesHomeProps {
  auth: AuthUiState;
  demo: DemoUiState;
  user: AuthUser | null;
  demoWorkspace: Workspace | null;
  ownedWorkspaces: Workspace[];
  createError?: CreateSpaceErrorState | null;
  oauthNotice?: OAuthNoticeState | null;
  googleSignInEnabled?: boolean;
  emailVerificationEnabled?: boolean;
  emailVerification?: EmailVerificationUiState;
  verificationSending?: boolean;
  verificationVerifying?: boolean;
  verificationNotice?: VerificationNoticeState | null;
  isOfflineDemo?: boolean;
  isAuthPreview?: boolean;
  linkedAccounts?: LinkedAccountsUiState;
  googleLinkPending?: boolean;
  googleLinkError?: string | null;
  onConnectGoogle?: () => Promise<unknown>;
  onSendVerificationCode?: (email: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onVerifyEmailCode?: (email: string, otp: string) => Promise<{ ok: boolean; retryAfterSeconds?: number }>;
  onOpenVerifyEmail?: () => void;
  onOpenSpace: (workspace: Workspace) => void;
  onPrefetchSpace?: (workspace: Workspace) => void;
  onCreateSpace: (name: string, kind?: 'new_space' | 'template') => Promise<unknown>;
  onDeleteSpace: (workspaceId: string) => Promise<void>;
  onRequestAuthForSpace: (intent: PendingSpaceIntent) => void;
  onOpenAuthModal: (mode?: 'signin' | 'signup', source?: AuthModalSource) => void;
  onPreloadAuthModal?: () => void;
  onRetryAuthCheck?: () => void;
  onRetrySpacesList?: () => void;
  onRetryDemo?: () => void;
  onReconcileCreateError?: () => void;
  onDismissCreateError?: () => void;
  onDismissOAuthNotice?: () => void;
}

type HomeFilter = 'all' | 'personal' | 'demo';

const SUBJECT_TEMPLATES = [
  {
    name: 'PHYS 401 · Quantum Mechanics',
    hint: 'Wavefunctions, operators & lecture notes',
  },
  {
    name: 'MATH 312 · Linear Algebra & Topology',
    hint: 'Proofs, problem sets & syllabus coverage',
  },
  {
    name: 'BIO 204 · Molecular Genetics',
    hint: 'Lab handouts, diagrams & scanned OCR slides',
  },
  {
    name: 'HIST 310 · Classical Philosophy & Architecture',
    hint: 'Primary texts, essays & reading lists',
  },
] as const;

function formatShortDate(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

export const SpacesHome = memo(function SpacesHome({
  auth,
  demo,
  user,
  demoWorkspace,
  ownedWorkspaces,
  createError: externalCreateError,
  oauthNotice,
  googleSignInEnabled = false,
  emailVerificationEnabled = false,
  emailVerification,
  verificationSending = false,
  verificationVerifying = false,
  verificationNotice = null,
  isOfflineDemo = false,
  isAuthPreview = false,
  linkedAccounts,
  googleLinkPending = false,
  googleLinkError = null,
  onConnectGoogle,
  onSendVerificationCode,
  onVerifyEmailCode,
  onOpenVerifyEmail,
  onOpenSpace,
  onPrefetchSpace,
  onCreateSpace,
  onDeleteSpace,
  onRequestAuthForSpace,
  onOpenAuthModal,
  onPreloadAuthModal,
  onRetryAuthCheck,
  onRetrySpacesList,
  onRetryDemo,
  onReconcileCreateError,
  onDismissCreateError,
  onDismissOAuthNotice,
}: SpacesHomeProps) {
  const [filter, setFilter] = useState<HomeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const isCheckingAuth = auth.status === 'checking';
  const isSessionPending = auth.status === 'session_pending_verification';
  const isListPending = auth.status === 'verified_list_pending';
  const isListError = auth.status === 'verified_list_error';
  const isListReady = auth.status === 'verified_ready';
  const isGuestConfirmed = auth.status === 'guest';
  const isAuthUnavailable = auth.status === 'auth_error';
  const isVerificationRequired = auth.status === 'verification_required';
  const retryDelayed = useRetryDelay(isAuthUnavailable || isListError ? auth.error : null);
  const showPersonalLoading = isCheckingAuth || isSessionPending || isListPending;
  const welcomeFirstName = user ? getFirstName(user) : null;

  // Never show a false zero count while checking or loading personal spaces.
  const filterOptions = useMemo<readonly SegmentedItem<HomeFilter>[]>(
    () => [
      { value: 'all', label: 'All Spaces' },
      {
        value: 'personal',
        label: isListReady ? `My Spaces (${ownedWorkspaces.length})` : 'My Spaces',
      },
      { value: 'demo', label: 'Demo' },
    ],
    [isListReady, ownedWorkspaces.length],
  );

  useEffect(() => {
    if (!createOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCreateOpen(false);
        setCreateError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createOpen]);

  const allSpaces = useMemo(() => {
    const list: Workspace[] = [];
    if (filter !== 'demo') {
      list.push(...ownedWorkspaces);
    }
    if (filter !== 'personal' && demoWorkspace) {
      list.push(demoWorkspace);
    }
    const q = searchQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter((ws) => ws.name.toLowerCase().includes(q));
  }, [demoWorkspace, ownedWorkspaces, filter, searchQuery]);

  const draftPreviewArtwork = useMemo(
    () => detectSubjectArtwork({ workspaceName: draftName }),
    [draftName],
  );

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftName.trim();
    if (!trimmed) {
      setCreateError('Enter a subject, course, or project name.');
      return;
    }

    if (!user) {
      setCreateOpen(false);
      setDraftName('');
      onRequestAuthForSpace({ kind: 'new_space', name: trimmed });
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      await onCreateSpace(trimmed, 'new_space');
      setDraftName('');
      setCreateOpen(false);
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : 'Unable to create space.',
      );
    } finally {
      setCreating(false);
    }
  };

  const handleTemplateClick = async (templateName: string) => {
    if (!user) {
      onRequestAuthForSpace({ kind: 'template', name: templateName });
      return;
    }
    const existing = ownedWorkspaces.find(
      (w) => w.name.toLowerCase() === templateName.toLowerCase(),
    );
    if (existing) {
      onOpenSpace(existing);
      return;
    }
    await onCreateSpace(templateName, 'template').catch(() => {});
  };

  return (
    <main className="flex-1 overflow-y-auto px-5 sm:px-8 lg:px-12 py-8 sm:py-10">
      <div className="max-w-6xl mx-auto space-y-10 pb-12">
        {/* Editorial Studio Overview Header */}
        <section className="flex flex-col md:flex-row md:items-end justify-between gap-6">
          <div className="space-y-2.5 max-w-2xl">
            <div className="text-xs font-medium text-[#8F5B12] dark:text-[#E2A44D]/90 tracking-wide">
              Academic Spaces
            </div>
            <h1 className="font-serif text-3xl sm:text-[42px] leading-[1.1] font-medium tracking-tight text-[#141518] dark:text-[#FAFAFA] text-balance min-w-0">
              {welcomeFirstName ? (
                <>
                  Welcome back,{' '}
                  <span className="italic font-normal text-[#996010] dark:text-[#E2A44D] inline-block max-w-full truncate align-bottom">
                    {welcomeFirstName}
                  </span>
                  .
                </>
              ) : (
                <>
                  Your study{' '}
                  <span className="italic font-normal text-[#996010] dark:text-[#E2A44D]">
                    spaces
                  </span>
                  .
                </>
              )}
            </h1>
            <p className="text-sm text-[#52525B] dark:text-[#9CA3AF] leading-relaxed max-w-xl">
              {isAuthPreview
                ? 'Select a subject space to inspect it, or create a personal space to test sign-in and space management.'
                : 'Select a subject space to open its grounded Q&A studio, curriculum audit, and PDF reader—or create a new space and upload your coursework PDFs to begin.'}
            </p>
            {isAuthPreview && (
              <div
                role="status"
                aria-label="Isolated auth preview limits"
                className="inline-flex items-start gap-2 rounded-xl border border-[#D4943A]/35 bg-[#D4943A]/10 px-3 py-2 text-xs leading-relaxed text-[#6E440B] dark:text-[#FDE6C4]"
              >
                <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                <span>
                  <strong>Isolated auth preview.</strong> Google sign-in and personal spaces
                  use the isolated test database. PDF uploads, OCR, Q&amp;A, conversations,
                  and curriculum audits are disabled in this $0 preview.
                </span>
              </div>
            )}
          </div>

          <div className="relative flex items-center gap-2.5 shrink-0">
            <Squircle
              as="button"
              radius={12}
              surface="solid"
              type="button"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white dark:text-black bg-[#141518] dark:bg-[#F4F4F5] hover:bg-[#27272A] dark:hover:bg-white active:translate-y-[0.5px] transition-all whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              New Space
            </Squircle>
          </div>
        </section>

        {/* Quiet Filter Tabs & Search Strip */}
        <section
          aria-label="Filter study spaces"
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-black/[0.06] dark:border-white/[0.08]"
        >
          <div className="self-start">
            <DraggableSegmentedControl
              value={filter}
              options={filterOptions}
              onChange={setFilter}
              role="tablist"
              ariaLabel="Space category filter"
              radius={13}
              wellClassName="inline-flex items-center p-1 bg-[#E8E6DF] dark:bg-[#09090B]"
              pillClassName="rounded-[9px] aura-brushed-trim"
              buttonClassName="px-3 py-1.5 rounded-[9px] text-xs font-medium transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
              activeTextClassName="text-[#141518] dark:text-white"
              inactiveTextClassName="text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white"
              renderContent={(tab) => <span>{tab.label}</span>}
            />
          </div>

          <div className="relative w-full sm:w-64">
            <Squircle
              radius={12}
              surface="well"
              className="relative flex items-center bg-[#F4F2EC] dark:bg-[#08080A]"
            >
              <Search
                className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <label htmlFor="spaces-search-input" className="sr-only">
                Filter spaces by name
              </label>
              <input
                id="spaces-search-input"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter spaces…"
                className="w-full pl-8 pr-3 py-2 text-xs bg-transparent text-[#141518] dark:text-[#F4F4F5] placeholder:text-[#8E92A4] focus:outline-none"
              />
            </Squircle>
          </div>
        </section>

        {/* Scoped account / create recovery alerts */}
        {(isAuthUnavailable || isVerificationRequired || oauthNotice || externalCreateError) && (
          <section className="space-y-2.5">
            {oauthNotice && (() => {
              const isRecovery = oauthNotice.kind === 'account_not_linked';
              const isConnectPrompt = oauthNotice.kind === 'connect_google_prompt';
              const isLinkedSuccess = oauthNotice.kind === 'google_linked';
              const isDraftNotCreated = oauthNotice.kind === 'draft_not_created';
              const isLinkIssue =
                oauthNotice.kind === 'link_cancelled' ||
                oauthNotice.kind === 'link_error' ||
                oauthNotice.kind === 'link_not_confirmed';
              const isGoogleAlreadyLinked =
                linkedAccounts?.status === 'ready' &&
                linkedAccounts.providers.includes('google');
              const isLinkUnsupported = linkedAccounts?.status === 'unsupported';
              const isGuidedSetup =
                (isConnectPrompt || isLinkIssue) &&
                Boolean(
                  user &&
                    googleSignInEnabled &&
                    !isOfflineDemo &&
                    onConnectGoogle &&
                    !isGoogleAlreadyLinked &&
                    !isLinkUnsupported,
                );
              const isSetupLoading =
                isGuidedSetup &&
                (linkedAccounts?.status === 'loading' ||
                  (emailVerificationEnabled && emailVerification?.status === 'loading'));
              const needsEmailVerification = Boolean(
                isGuidedSetup &&
                  emailVerificationEnabled &&
                  emailVerification?.status === 'unverified' &&
                  onSendVerificationCode &&
                  onVerifyEmailCode,
              );
              const isEmailVerified = emailVerification?.status === 'verified';
              const showLinkedSuccess = isLinkedSuccess || (isConnectPrompt && isGoogleAlreadyLinked);
              const surface = showLinkedSuccess
                ? 'card'
                : isRecovery || isConnectPrompt || needsEmailVerification
                  ? 'accent'
                  : 'card';
              const toneClass = showLinkedSuccess
                ? 'bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
                : isRecovery || isConnectPrompt || needsEmailVerification
                  ? 'bg-[#E2A44D]/12 text-[#3F2A0A] dark:text-[#F6DFB7]'
                  : 'bg-white dark:bg-[#09090B] text-[#3F3F46] dark:text-[#D4D4D8]';

              return (
                <div className="relative">
                  <Squircle
                    radius={16}
                    surface={surface}
                    role={showLinkedSuccess || isConnectPrompt || isDraftNotCreated ? 'status' : 'alert'}
                    className={`px-4 py-3.5 text-xs ${toneClass} space-y-3`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0 max-w-2xl">
                        {showLinkedSuccess ? (
                          <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                        ) : (
                          <AlertCircle className="w-4 h-4 mt-0.5 text-[#A66A14] dark:text-[#E2A44D] shrink-0" aria-hidden="true" />
                        )}
                        <div className="space-y-1 min-w-0">
                          {isGuidedSetup && !showLinkedSuccess && (
                            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#8F5B12] dark:text-[#E2A44D]">
                              Set up Google sign-in
                            </div>
                          )}
                          <p className={isRecovery || isConnectPrompt || showLinkedSuccess ? 'font-medium leading-relaxed' : 'leading-relaxed'}>
                            {showLinkedSuccess && !isLinkedSuccess
                              ? 'Google is already connected to this account. You can use Continue with Google next time you sign in.'
                              : oauthNotice.message}
                          </p>
                          {!showLinkedSuccess && oauthNotice.detail && (
                            <p className="text-[11px] leading-relaxed text-[#5F461B] dark:text-[#D9C7A8]">
                              {oauthNotice.detail}
                            </p>
                          )}
                          {(isConnectPrompt || isLinkIssue) && googleLinkError && !needsEmailVerification && (
                            <p className="text-[11px] leading-relaxed text-red-700 dark:text-red-300">
                              {googleLinkError}
                            </p>
                          )}
                          {isGuidedSetup && isSetupLoading && (
                            <p className="text-[11px] leading-relaxed text-[#5F461B] dark:text-[#D9C7A8]">
                              Checking your email verification and sign-in setup…
                            </p>
                          )}
                          {isGuidedSetup && !isSetupLoading && !needsEmailVerification && isEmailVerified && (
                            <p className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                              Email verified — ready to connect Google.
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {oauthNotice.kind === 'verification_error' && !user && emailVerificationEnabled && !isOfflineDemo && onOpenVerifyEmail && (
                          <button
                            type="button"
                            onClick={onOpenVerifyEmail}
                            onPointerEnter={onPreloadAuthModal}
                            onFocus={onPreloadAuthModal}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            Verify email
                          </button>
                        )}
                        {isGuidedSetup && !isSetupLoading && !needsEmailVerification && (
                          <button
                            type="button"
                            disabled={googleLinkPending}
                            aria-busy={googleLinkPending}
                            onClick={() => void onConnectGoogle?.()}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity whitespace-nowrap disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            {googleLinkPending ? 'Connecting…' : 'Connect Google'}
                          </button>
                        )}
                        {!showLinkedSuccess && !isConnectPrompt && !isLinkIssue && !isDraftNotCreated && (
                          <button
                            type="button"
                            onClick={() =>
                              onOpenAuthModal(
                                'signin',
                                isRecovery ? 'oauth_recovery' : 'header',
                              )
                            }
                            onPointerEnter={onPreloadAuthModal}
                            onFocus={onPreloadAuthModal}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            {isRecovery ? 'Sign in with email' : 'Sign in'}
                          </button>
                        )}
                        {isLinkIssue && !user && (
                          <button
                            type="button"
                            onClick={() => onOpenAuthModal('signin', 'header')}
                            onPointerEnter={onPreloadAuthModal}
                            onFocus={onPreloadAuthModal}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            Sign in with email
                          </button>
                        )}
                        {onDismissOAuthNotice && (
                          <button
                            type="button"
                            onClick={onDismissOAuthNotice}
                            aria-label="Dismiss sign-in notice"
                            className="p-1 rounded-lg text-[#71717A] hover:text-[#141518] dark:hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                          >
                            <X className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>

                    {isGuidedSetup && !isSetupLoading && needsEmailVerification && onSendVerificationCode && onVerifyEmailCode && (
                      <div className="pl-6 space-y-3 border-t border-black/[0.06] dark:border-white/[0.08] pt-3">
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 text-[11px] font-semibold text-[#3F2A0A] dark:text-[#F6DFB7]">
                            <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-[#141518] text-white dark:bg-[#E2A44D] dark:text-[#111215] text-[10px]">
                              1
                            </span>
                            <span>Step 1 of 2 — Verify your email once</span>
                          </div>
                          <div className="pl-6">
                            <EmailVerificationOtpSection
                              id="aura-setup-otp"
                              email={user?.email}
                              verificationSending={verificationSending}
                              verificationVerifying={verificationVerifying}
                              verificationNotice={verificationNotice}
                              onSendVerificationCode={onSendVerificationCode}
                              onVerifyEmailCode={onVerifyEmailCode}
                              description="Send a one-time code to confirm this email address before connecting Google."
                            />
                          </div>
                        </div>
                        <div className="flex items-center gap-2 text-[11px] text-[#71717A] dark:text-[#9CA3AF]">
                          <span className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-current text-[10px]">
                            2
                          </span>
                          <span>Step 2 of 2 — Connect Google (unlocks right after verification)</span>
                        </div>
                      </div>
                    )}
                  </Squircle>
                </div>
              );
            })()}

            {isAuthUnavailable && (
              <div className="relative">
                <Squircle
                  radius={16}
                  surface="card"
                  role="alert"
                  className="px-4 py-3 bg-white dark:bg-[#09090B] flex flex-wrap items-center justify-between gap-3 text-xs text-[#3F3F46] dark:text-[#D4D4D8]"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <AlertCircle className="w-4 h-4 text-[#A66A14] dark:text-[#E2A44D] shrink-0" aria-hidden="true" />
                    <span>{auth.error.message}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {onRetryAuthCheck && (
                      <button
                        type="button"
                        disabled={retryDelayed} onClick={onRetryAuthCheck}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity"
                      >
                        <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                        {retryDelayed ? 'Please wait before retrying…' : 'Retry account check'}
                      </button>
                    )}
                    {demoWorkspace && (
                      <button
                        type="button"
                        onClick={() => onOpenSpace(demoWorkspace)}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium text-[#52525B] dark:text-[#D4D4D8] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition-colors"
                      >
                        Open demo
                      </button>
                    )}
                  </div>
                </Squircle>
              </div>
            )}

            {isVerificationRequired && (
              <div className="relative">
                <Squircle
                  radius={16}
                  surface="accent"
                  role="status"
                  className="px-4 py-3 bg-[#E2A44D]/10 flex flex-wrap items-center justify-between gap-3 text-xs text-[#7C4D0E] dark:text-[#F6C87E]"
                >
                  <span>{auth.message}</span>
                  <div className="flex items-center gap-3 shrink-0">
                    {emailVerificationEnabled && !isOfflineDemo && onOpenVerifyEmail && (
                      <button
                        type="button"
                        onClick={onOpenVerifyEmail}
                        onPointerEnter={onPreloadAuthModal}
                        onFocus={onPreloadAuthModal}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity whitespace-nowrap"
                      >
                        Enter verification code
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenAuthModal('signin', 'header')}
                      onPointerEnter={onPreloadAuthModal}
                      onFocus={onPreloadAuthModal}
                      className="font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      Sign in
                    </button>
                  </div>
                </Squircle>
              </div>
            )}

            {externalCreateError && (
              <div className="relative">
                <Squircle
                  radius={16}
                  surface="danger"
                  role="alert"
                  className="px-4 py-3 bg-red-500/10 flex flex-wrap items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300"
                >
                  <span>{externalCreateError.message}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    {externalCreateError.uncertain && onReconcileCreateError ? (
                      <button
                        type="button"
                        onClick={onReconcileCreateError}
                        className="px-3 py-1.5 rounded-lg bg-red-600 text-white font-semibold hover:bg-red-700 transition-colors"
                      >
                        Refresh spaces
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void onCreateSpace(externalCreateError.intent.name, externalCreateError.intent.kind).catch(() => {})}
                        className="px-3 py-1.5 rounded-lg bg-red-600 text-white font-semibold hover:bg-red-700 transition-colors"
                      >
                        Try again
                      </button>
                    )}
                    {onDismissCreateError && (
                      <button
                        type="button"
                        onClick={onDismissCreateError}
                        aria-label="Dismiss space creation error"
                        className="p-1 rounded-lg hover:bg-red-500/15"
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </Squircle>
              </div>
            )}
          </section>
        )}

        {/* Bird's-Eye Spaces Gallery Grid */}
        <section aria-label="Study spaces gallery">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {/* Signature NotebookLM "+ Create new space" Card */}
            {filter !== 'demo' && !searchQuery.trim() && (
              <div className="relative flex">
                <Squircle
                  as="button"
                  radius={20}
                  surface="dashed"
                  type="button"
                  onClick={() => {
                    setCreateError(null);
                    setCreateOpen(true);
                  }}
                  className="group flex-1 min-h-[268px] bg-white/55 dark:bg-[#050505] hover:bg-white dark:hover:bg-[#09090B] p-6 flex flex-col items-center justify-center text-center gap-3.5 transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                >
                  <Squircle
                    as="span"
                    radius={14}
                    surface="none"
                    className="w-12 h-12 bg-black/[0.05] dark:bg-white/[0.06] group-hover:bg-[#141518] dark:group-hover:bg-[#F4F4F5] text-[#141518] dark:text-[#F4F4F5] group-hover:text-white dark:group-hover:text-black flex items-center justify-center transition-colors"
                  >
                    <Plus className="w-5 h-5" aria-hidden="true" />
                  </Squircle>
                  <div className="space-y-1 max-w-[220px]">
                    <div className="font-serif text-lg font-medium text-[#141518] dark:text-[#FAFAFA]">
                      Create new space
                    </div>
                    <p className="text-xs text-[#71717A] dark:text-[#8E92A4] leading-relaxed">
                      {isAuthPreview
                        ? 'Name a course or subject to test creating and managing personal spaces.'
                        : 'Name a course or subject, upload your PDFs, and start grounded Q&A.'}
                    </p>
                  </div>
                </Squircle>
              </div>
            )}

            {/* Loading skeleton cards while account or spaces list is pending */}
            {filter !== 'demo' && showPersonalLoading && !searchQuery.trim() && (
              <>
                {[0, 1].map((idx) => (
                  <div key={`skeleton-${idx}`} className="relative flex" aria-hidden="true">
                    <Squircle
                      radius={20}
                      surface="panel"
                      className="flex-1 min-h-[268px] overflow-hidden bg-white dark:bg-[#070709] flex flex-col animate-pulse"
                    >
                      <div className="h-36 w-full bg-black/[0.06] dark:bg-white/[0.06]" />
                      <div className="flex-1 p-5 space-y-3">
                        <div className="h-5 w-3/4 rounded bg-black/[0.07] dark:bg-white/[0.08]" />
                        <div className="h-3.5 w-full rounded bg-black/[0.05] dark:bg-white/[0.06]" />
                        <div className="pt-4 mt-auto border-t border-black/[0.05] dark:border-white/[0.07]">
                          <div className="h-3 w-20 rounded bg-black/[0.05] dark:bg-white/[0.06]" />
                        </div>
                      </div>
                    </Squircle>
                  </div>
                ))}
              </>
            )}

            {/* Scoped demo loading or error card (never blocks personal spaces) */}
            {filter !== 'personal' && !searchQuery.trim() && demo.status === 'loading' && (
              <div className="relative flex" aria-label="Loading sample space">
                <Squircle
                  radius={20}
                  surface="panel"
                  className="flex-1 min-h-[268px] overflow-hidden bg-white dark:bg-[#070709] flex flex-col animate-pulse"
                >
                  <div className="h-36 w-full bg-black/[0.06] dark:bg-white/[0.06]" />
                  <div className="flex-1 p-5 space-y-3">
                    <div className="h-5 w-2/3 rounded bg-black/[0.07] dark:bg-white/[0.08]" />
                    <div className="h-3.5 w-5/6 rounded bg-black/[0.05] dark:bg-white/[0.06]" />
                  </div>
                </Squircle>
              </div>
            )}

            {filter !== 'personal' && demo.status === 'error' && (
              <div className="relative flex">
                <Squircle
                  radius={20}
                  surface="card"
                  role="alert"
                  className="flex-1 min-h-[268px] p-6 bg-white dark:bg-[#070709] flex flex-col items-center justify-center text-center gap-3"
                >
                  <AlertCircle className="w-5 h-5 text-[#A66A14] dark:text-[#E2A44D]" aria-hidden="true" />
                  <p className="font-serif text-lg font-medium text-[#141518] dark:text-[#FAFAFA]">
                    Sample space unavailable
                  </p>
                  <p className="text-xs text-[#71717A] dark:text-[#8E92A4] max-w-[230px]">
                    {demo.message}
                  </p>
                  {onRetryDemo && (
                    <button
                      type="button"
                      onClick={onRetryDemo}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-[#141518] text-white dark:bg-[#F4F4F5] dark:text-[#111215] hover:opacity-90 transition-opacity"
                    >
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                      Retry sample space
                    </button>
                  )}
                </Squircle>
              </div>
            )}

            {/* Existing Workspace Cards */}
            {allSpaces.map((ws) => {
              const artwork = detectSubjectArtwork({ workspaceName: ws.name });
              const needsSources = !isAuthPreview && !ws.is_demo && ws.source_count === 0;
              const dateLabel = formatShortDate(ws.updated_at);

              return (
                <div key={ws.id} className="relative flex">
                  <Squircle
                    as="article"
                    radius={20}
                    surface="panel"
                    className="group relative flex-1 overflow-hidden bg-white dark:bg-[#070709] transition-all flex flex-col"
                  >
                  <button
                    type="button"
                    onClick={() => onOpenSpace(ws)}
                    onPointerEnter={() => onPrefetchSpace?.(ws)}
                    onFocus={() => onPrefetchSpace?.(ws)}
                    className="flex-1 flex flex-col text-left focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[#D4943A]"
                  >
                    {/* Subject Exhibition Artwork Stage */}
                    <div className="relative h-36 w-full overflow-hidden bg-[#101012] dark:bg-black">
                      <img
                        src={artwork.imagePath}
                        alt=""
                        aria-hidden="true"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover object-[50%_28%] opacity-85 group-hover:opacity-100 group-hover:scale-[1.04] transition-all duration-500"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/25 to-transparent" />
                      <div className="absolute bottom-3 left-4 right-4 flex items-center justify-between gap-2 text-[11px] text-white/80">
                        <span className="truncate font-medium text-[#F3CA84]">
                          {artwork.label}
                        </span>
                        {ws.is_demo ? (
                          <span className="inline-flex items-center gap-1 text-white/75 shrink-0">
                            <Lock className="w-3 h-3" aria-hidden="true" />
                            Demo
                          </span>
                        ) : needsSources ? (
                          <span className="inline-flex items-center gap-1 text-white/85 shrink-0">
                            <Upload className="w-3 h-3" aria-hidden="true" />
                            Add sources
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Space Details */}
                    <div className="flex-1 p-5 flex flex-col justify-between gap-4">
                      <div className="space-y-1.5">
                        <h2 className="font-serif text-[19px] leading-snug font-medium text-[#141518] dark:text-[#FAFAFA] line-clamp-2">
                          {ws.name}
                        </h2>
                        <p className="text-xs text-[#71717A] dark:text-[#8E92A4]">
                          {isAuthPreview
                            ? ws.is_demo
                              ? ws.source_count === 0
                                ? 'No sample PDFs · Q&A & audits disabled'
                                : 'Read-only preview · Q&A & audits disabled'
                              : 'Personal test space · Uploads, Q&A & audits disabled'
                            : needsSources
                              ? 'Open to upload your syllabus, notes, or PYQs'
                              : ws.is_demo
                                ? 'Pre-seeded coursework with Q&A & Curriculum Audit'
                                : 'Grounded chat, citations & syllabus coverage'}
                        </p>
                      </div>

                      <div className="pt-3 border-t border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-2 text-[11px] text-[#71717A] dark:text-[#8E92A4] tabular-nums">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-medium text-[#27272A] dark:text-[#D4D4D8] whitespace-nowrap">
                            {ws.source_count}{' '}
                            {ws.source_count === 1 ? 'source' : 'sources'}
                          </span>
                          {dateLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="whitespace-nowrap">{dateLabel}</span>
                            </>
                          )}
                        </div>
                        <ArrowUpRight
                          className="w-4 h-4 text-[#A1A1AA] dark:text-[#71717A] group-hover:text-[#141518] dark:group-hover:text-white group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-all shrink-0"
                          aria-hidden="true"
                        />
                      </div>
                    </div>
                  </button>

                  {!ws.is_demo && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void onDeleteSpace(ws.id).catch(() => {
                          // Handled by WorkspacePage state
                        });
                      }}
                      aria-label={`Delete space ${ws.name}`}
                      title="Delete space"
                      className="absolute top-3 right-3 p-1.5 rounded-lg bg-black/55 hover:bg-red-600 text-white/80 hover:text-white opacity-0 group-hover:opacity-100 focus:opacity-100 transition-all backdrop-blur-sm"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                  </Squircle>
                </div>
              );
            })}
          </div>

          {filter !== 'demo' && isListError && (
            <div className="relative mt-6">
              <Squircle
                radius={20}
                surface="card"
                role="alert"
                className="bg-white dark:bg-[#070709] p-6 text-center space-y-3"
              >
                <p className="font-serif text-lg font-medium text-[#141518] dark:text-[#FAFAFA]">
                  Could not load your spaces
                </p>
                <p className="text-xs text-[#71717A] dark:text-[#8E92A4] max-w-md mx-auto">
                  {auth.error.message} You’re still signed in.
                </p>
                {onRetrySpacesList && (
                  <button
                    type="button"
                    disabled={retryDelayed} onClick={onRetrySpacesList}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold text-white dark:text-black bg-[#141518] dark:bg-[#F4F4F5] hover:opacity-90 transition-opacity"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    {retryDelayed ? 'Please wait before retrying…' : 'Retry loading spaces'}
                  </button>
                )}
              </Squircle>
            </div>
          )}

          {filter === 'personal' && isListReady && ownedWorkspaces.length === 0 && (
            <div className="relative mt-6">
              <Squircle
                radius={20}
                surface="card"
                className="bg-white dark:bg-[#070709] p-8 text-center space-y-3"
              >
                <p className="font-serif text-lg font-medium text-[#141518] dark:text-[#FAFAFA]">
                  Create your first study space
                </p>
                <p className="text-xs text-[#71717A] dark:text-[#8E92A4] max-w-md mx-auto">
                  {isAuthPreview
                    ? 'Create a personal space to test sign-in and space management.'
                    : 'Add a course or project space, upload your PDFs, and start grounded Q&A.'}
                </p>
                <div className="relative inline-block">
                  <Squircle
                    as="button"
                    radius={12}
                    surface="solid"
                    type="button"
                    onClick={() => {
                      setCreateError(null);
                      setCreateOpen(true);
                    }}
                    className="px-4 py-2 text-xs font-semibold text-white dark:text-black bg-[#141518] dark:bg-[#F4F4F5] hover:opacity-90 transition-opacity"
                  >
                    Create new space
                  </Squircle>
                </div>
              </Squircle>
            </div>
          )}

          {allSpaces.length === 0 && filter === 'personal' && isGuestConfirmed && (
            <div className="relative mt-6">
              <Squircle
                radius={20}
                surface="card"
                className="bg-white dark:bg-[#070709] p-8 text-center space-y-4"
              >
                <div className="space-y-1.5">
                  <p className="font-serif text-lg font-medium text-[#141518] dark:text-[#FAFAFA]">
                    Save your personal study spaces
                  </p>
                  <p className="text-xs text-[#71717A] dark:text-[#8E92A4] max-w-md mx-auto">
                    Store private PDFs, saved conversations, and curriculum audits across sessions.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenAuthModal('signin', 'guest_prompt')}
                    onPointerEnter={onPreloadAuthModal}
                    onFocus={onPreloadAuthModal}
                    className="px-4 py-2 rounded-xl text-xs font-medium text-[#27272A] dark:text-[#E4E4E7] bg-black/[0.04] dark:bg-white/[0.06] hover:bg-black/[0.08] dark:hover:bg-white/[0.1] transition-colors"
                  >
                    Sign in
                  </button>
                  <div className="relative inline-block">
                    <Squircle
                      as="button"
                      radius={12}
                      surface="solid"
                      type="button"
                      onClick={() => onOpenAuthModal('signup', 'guest_prompt')}
                      onPointerEnter={onPreloadAuthModal}
                      onFocus={onPreloadAuthModal}
                      className="px-4 py-2 text-xs font-semibold text-white dark:text-black bg-[#141518] dark:bg-[#F4F4F5] hover:opacity-90 transition-opacity"
                    >
                      Create account
                    </Squircle>
                  </div>
                </div>
              </Squircle>
            </div>
          )}
        </section>

        {/* Quick-Start Subject Templates */}
        <section aria-label="Start a space by discipline" className="space-y-4 pt-2">
          <div className="flex items-baseline justify-between gap-4">
            <div className="space-y-0.5">
              <h2 className="font-serif text-xl font-medium text-[#141518] dark:text-[#FAFAFA]">
                Start from a discipline
              </h2>
              <p className="text-xs text-[#71717A] dark:text-[#8E92A4]">
                {isAuthPreview
                  ? 'Launch a tailored space to test creating and managing personal spaces.'
                  : 'Launch a tailored space with matched studio artwork and immediately upload your PDFs.'}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {SUBJECT_TEMPLATES.map((tpl) => {
              const art = detectSubjectArtwork({ workspaceName: tpl.name });
              return (
                <div key={tpl.name} className="relative flex">
                  <Squircle
                    as="button"
                    radius={18}
                    surface="card"
                    type="button"
                    onClick={() => void handleTemplateClick(tpl.name)}
                    className="group flex-1 text-left overflow-hidden bg-white dark:bg-[#070709] transition-all flex flex-col"
                  >
                    <div className="relative h-24 w-full overflow-hidden bg-black">
                      <img
                        src={art.imagePath}
                        alt=""
                        aria-hidden="true"
                        loading="eager"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover object-[50%_26%] opacity-80 group-hover:opacity-100 group-hover:scale-[1.05] transition-all duration-500"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
                      <span className="absolute bottom-2 left-3 text-[10px] font-medium text-[#F3CA84]">
                        {art.label}
                      </span>
                    </div>
                    <div className="p-3.5 space-y-1 flex-1 flex flex-col justify-between">
                      <div className="text-[13px] font-medium text-[#141518] dark:text-[#F4F4F5] leading-snug">
                        {tpl.name}
                      </div>
                      <div className="text-[11px] text-[#71717A] dark:text-[#8E92A4] leading-snug">
                        {tpl.hint}
                      </div>
                    </div>
                  </Squircle>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Create New Space Modal (with live detected subject artwork preview) */}
      <AnimatePresence>
        {createOpen && (
          <div
            className="fixed inset-0 z-50 bg-black/50 dark:bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-space-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setCreateOpen(false);
            }}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.97, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 8 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="relative w-full max-w-md"
            >
              <Squircle
                radius={22}
                surface="modal"
                className="w-full bg-white dark:bg-[#09090B] overflow-hidden"
              >
              {/* Live Subject Artwork Preview Header */}
              <div className="relative h-32 w-full bg-black overflow-hidden">
                <img
                  src={draftPreviewArtwork.imagePath}
                  alt=""
                  aria-hidden="true"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover object-[50%_26%] opacity-85 transition-all duration-300"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/35 to-transparent" />
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  aria-label="Close create space dialog"
                  className="absolute top-3 right-3 p-1.5 rounded-lg bg-black/50 text-white/80 hover:text-white transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
                <div className="absolute bottom-3 left-5 right-5">
                  <div className="text-[11px] font-medium text-[#F3CA84]">
                    {draftPreviewArtwork.label} · {draftPreviewArtwork.motif}
                  </div>
                  <h2
                    id="create-space-modal-title"
                    className="font-serif text-xl font-medium text-white"
                  >
                    Create a new study space
                  </h2>
                </div>
              </div>

              <form onSubmit={handleCreateSubmit} className="p-5 space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="create-space-name-input"
                    className="block text-xs font-medium text-[#3F3F46] dark:text-[#D4D4D8]"
                  >
                    Course, subject, or project title
                  </label>
                  <input
                    id="create-space-name-input"
                    type="text"
                    value={draftName}
                    onChange={(e) => {
                      setDraftName(e.target.value);
                      setCreateError(null);
                    }}
                    placeholder="e.g. PHYS 401 · Quantum Mechanics"
                    maxLength={120}
                    autoFocus
                    className="w-full px-3.5 py-2.5 text-sm bg-[#F8F7F4] dark:bg-black text-[#141518] dark:text-[#F4F4F5] placeholder:text-[#8E92A4] border border-black/10 dark:border-white/14 rounded-xl focus:outline-none focus:border-[#D4943A] focus:ring-2 focus:ring-[#D4943A]/20 transition-all"
                  />
                  <p className="text-[11px] text-[#71717A] dark:text-[#8E92A4]">
                    {showPersonalLoading
                      ? 'Your space will open once your account and spaces are ready.'
                      : user
                        ? isAuthPreview
                          ? 'PDF uploads, Q&A, and audits are disabled in this preview.'
                          : 'Add your PDFs after creating the space.'
                        : 'Sign in or create an account to save this space.'}
                  </p>
                </div>

                {createError && (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {createError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setCreateOpen(false)}
                    className="px-3.5 py-2 text-xs font-medium text-[#71717A] dark:text-[#9CA3AF] hover:text-[#141518] dark:hover:text-white rounded-xl"
                  >
                    Cancel
                  </button>
                  <div className="relative">
                    <Squircle
                      as="button"
                      radius={12}
                      surface="solid"
                      type="submit"
                      disabled={creating}
                      className="px-4 py-2 text-xs font-semibold text-white dark:text-black bg-[#141518] dark:bg-[#F4F4F5] hover:opacity-90 transition-opacity disabled:opacity-50"
                    >
                      {creating
                        ? 'Creating…'
                        : user
                          ? isAuthPreview
                            ? 'Create Space'
                            : 'Create & Add Sources'
                          : 'Continue'}
                    </Squircle>
                  </div>
                </div>
              </form>
              </Squircle>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </main>
  );
});
