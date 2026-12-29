import { pending, runJob, type Job } from '../api/resume';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AlertCircle, BookOpenCheck, FileText, FolderOpen, MessageSquare, X } from 'lucide-react';
import {
  ApiClientError,
  workspaceUsage,
  type AuraApiClient,
  type UploadSourceOptions,
} from '../api/client';
import type {
  ActiveCitationTarget,
  ChatMessage,
  Conversation,
  CurriculumAudit,
  DocType,
  PreferredProvider,
  SourceDocument,
  Workspace,
} from '../types/contracts';
import { AuthModalFallback } from '../components/AuthModalFallback';
import {
  AUTH_CONNECTION_IDLE_MS,
  AUTH_GUEST_WARM_MAX_DURATION_MS,
  AUTH_GUEST_WARM_MAX_PINGS,
  AUTH_INTENT_WARM_INTERVAL_MS,
  prepareAuthConnection,
  startAuthConnectionKeepalive,
} from '../utils/prepareAuthConnection';
import { DeleteDialog, type DeleteRequest } from '../components/DeleteDialog';
import {
  DraggableSegmentedControl,
  type SegmentedItem,
} from '../components/DraggableSegmentedControl';
import { PrivacyBanner } from '../components/PrivacyBanner';
import { SourcesPanel } from '../components/SourcesPanel';
import { SpacesHome } from '../components/SpacesHome';
import { Squircle } from '../components/Squircle';
import { TopBar } from '../components/TopBar';
import {
  AuthCoordinator,
  isVerifiedAuth,
  type AuthModalSource,
  type PendingSpaceIntent,
} from '../utils/authCoordinator';
import { isProcessing, startSourcePolling } from '../utils/sourcePolling';
import { getFirstName } from '../utils/displayName';
import { formatUploadProgressLabel } from '../utils/pdfScanInspect';
import { isSourceSearchable } from '../utils/validation';
import { warmAllStudioArtworks } from '../utils/subjectArtwork';
import {
  adoptLocalPreview,
  loadCachedPdfDocument,
  invalidateCachedPdfDocument,
  invalidateWorkspacePdfs,
  prewarmPdfSource,
  clearPdfCache,
} from '../utils/pdfDocumentCache';

const STUDIO_TAB_OPTIONS: readonly SegmentedItem<'chat' | 'audit'>[] = [
  { value: 'chat', label: 'Chat' },
  { value: 'audit', label: 'Curriculum Audit' },
];

const MOBILE_PANE_OPTIONS: readonly SegmentedItem<'sources' | 'studio' | 'pdf'>[] = [
  { value: 'sources', label: 'Sources' },
  { value: 'studio', label: 'Studio' },
  { value: 'pdf', label: 'PDF Viewer' },
];

const loadAuthModal = () =>
  import('../components/AuthModal').then((m) => ({ default: m.AuthModal }));
const loadUploadModal = () =>
  import('../components/UploadModal').then((m) => ({ default: m.UploadModal }));
const loadCurriculumAuditPanel = () =>
  import('../components/CurriculumAuditPanel').then((m) => ({
    default: m.CurriculumAuditPanel,
  }));
const loadChatPanel = () =>
  import('../components/ChatPanel').then((m) => ({ default: m.ChatPanel }));
const loadPdfViewerPane = () =>
  import('../components/PdfViewerPane').then((m) => ({ default: m.PdfViewerPane }));

const AuthModal = lazy(loadAuthModal);
const UploadModal = lazy(loadUploadModal);
const CurriculumAuditPanel = lazy(loadCurriculumAuditPanel);
const ChatPanel = lazy(loadChatPanel);
const PdfViewerPane = lazy(loadPdfViewerPane);

type AppView = 'home' | 'studio';
type StudioTab = 'chat' | 'audit';
type MobilePane = 'sources' | 'studio' | 'pdf';
type ThemeMode = 'dark' | 'light';

function isPreviewApi(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const path = new URL(raw, 'https://placeholder.invalid').pathname;
    return path.replace(/\/+$/, '').endsWith('/preview-api');
  } catch {
    return false;
  }
}

const usesPreviewApi = isPreviewApi(import.meta.env?.VITE_API_BASE_URL);

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  try {
    const saved = window.localStorage.getItem('aura-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage read issues
  }
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

function isTerminalAuditPollError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

export function WorkspacePage({ apiClient }: { apiClient: AuraApiClient }) {
  /* Theme (Defaults to Nocturne Obsidian Dark Mode with instant Alabaster Light Mode toggle) */
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      window.localStorage.setItem('aura-theme', theme);
    } catch {
      // Ignore storage write issues
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  /* Navigation & UI Chrome */
  const [view, setView] = useState<AppView>('home');
  const [privacyDismissed, setPrivacyDismissed] = useState(false);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DeleteRequest | null>(null);
  const [uploadDraft, setUploadDraft] = useState<{ file: File; docType: DocType; range?: boolean; startPage?: number; previewId?: string; sourceId?: string }>();
  const [loadingSources, setLoadingSources] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadOnboarding, setUploadOnboarding] = useState(false);
  const [sourcesCollapsed, setSourcesCollapsed] = useState(false);
  const [studioTab, setStudioTab] = useState<StudioTab>('chat');
  const [mobilePane, setMobilePane] = useState<MobilePane>('studio');
  const [studioWidthPct, setStudioWidthPct] = useState<number>(50);
  const splitContainerRef = useRef<HTMLDivElement>(null);

  /* Sources */
  const [sources, setSources] = useState<SourceDocument[]>([]);
  const sourceRevision = useRef(0);
  const workspaceGeneration = useRef(0);
  const pollBudget = useRef(0);
  const [pollRevision, restartPolling] = useState(0);
  function sourceChanged() {
    restartPolling(++sourceRevision.current);
  }
  /** null means all ready sources are active; string[] is an explicit subset (may be empty) */
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[] | null>(null);

  /* PDF Viewer */
  const [previews, setPreviews] = useState<Array<{
    id: string; filename: string; file: File; progress: string; workspace: string;
    docType: DocType; localOnly?: boolean; percent?: number;
  }>>([]);
  const [uploadError, setUploadError] = useState('');
  const localPreviews = previews.filter(p => p.workspace === activeWorkspaceId);
  const viewerSources = [...localPreviews, ...sources.filter(s => s.workspace_id === activeWorkspaceId)];
  const [viewerSourceId, setViewerSourceId] = useState<string | null>(null);
  const [viewerPage, setViewerPage] = useState<number>(1);
  // Session-only positions. Explicit citation navigation always overrides them.
  const readingPositions = useRef(new Map<string, number>());
  const viewerSourceIdRef = useRef(viewerSourceId);
  const sourcesRef = useRef(sources);
  useLayoutEffect(() => {
    viewerSourceIdRef.current = viewerSourceId;
    sourcesRef.current = sources;
  }, [viewerSourceId, sources]);
  useEffect(() => {
    if (viewerSourceId) readingPositions.current.set(viewerSourceId, viewerPage);
  }, [viewerSourceId, viewerPage]);
  const [activeCitation, setActiveCitation] = useState<ActiveCitationTarget | null>(
    null,
  );

  /* Chat & SSE */
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamStatus, setStreamStatus] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [preferredProvider, setPreferredProvider] = useState<PreferredProvider>('default');
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  /* Curriculum Audit */
  const [activeAudit, setActiveAudit] = useState<CurriculumAudit | null>(null);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [runningAudit, setRunningAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditPollDelayMs, setAuditPollDelayMs] = useState<number | null>(null);
  const auditRequestRef = useRef(0);
  const accountEpoch = useRef(0);
  const activeUserIdRef = useRef<string | null>(null);
  const demoWorkspaceIdRef = useRef<string | null>(null);

  const clearPrivateClientState = useCallback(() => {
    accountEpoch.current++;
    workspaceGeneration.current++;
    sourceRevision.current++;
    auditRequestRef.current++;
    setPendingDelete(null);
    const previousUserId = activeUserIdRef.current;
    activeUserIdRef.current = null;
    if (previousUserId) {
      void pending(previousUserId, undefined, true).catch(() => {});
    }
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsStreaming(false);
    setStreamStatus(null);
    setStreamError(null);
    setUploadError('');
    clearPdfCache();
    readingPositions.current.clear();
    setMessages([]);
    setConversations([]);
    setActiveConversationId(null);
    setActiveAudit(null);
    setAuditError(null);
    setAuditPollDelayMs(null);
    setRunningAudit(false);
    setUploadDraft(undefined);
    setPreviews([]);
    setUploadModalOpen(false);
    setUploadOnboarding(false);
    setSelectedSourceIds(null);
    setActiveCitation(null);
    setViewerSourceId(null);
    setViewerPage(1);
    setSources([]);
    setActiveWorkspaceId(null);
    setView('home');
  }, []);

  const isAuthPreview = !apiClient.isOfflineDemo && usesPreviewApi;
  const coordinatorRef = useRef<AuthCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new AuthCoordinator(apiClient, {
      onAccountCleared: clearPrivateClientState,
      onAccountChanged: clearPrivateClientState,
      onOpenWorkspace: (workspace, { onboarding }) => {
        setActiveWorkspaceId(workspace.id);
        setStudioTab('chat');
        setMobilePane('studio');
        setView('studio');
        const showUpload = onboarding && !isAuthPreview;
        setUploadOnboarding(showUpload);
        setUploadModalOpen(showUpload);
      },
      onAuthenticatedFromDemo: (firstSpace) => {
        setActiveWorkspaceId(firstSpace.id);
        setStudioTab('chat');
        setMobilePane('studio');
        setView('studio');
      },
    });
  }
  const coordinator = coordinatorRef.current;

  const authSnapshot = useSyncExternalStore(
    useCallback((cb: () => void) => coordinator.subscribe(cb), [coordinator]),
    useCallback(() => coordinator.getSnapshot(), [coordinator]),
    useCallback(() => coordinator.getSnapshot(), [coordinator]),
  );

  const authState = authSnapshot.auth;
  const demoState = authSnapshot.demo;
  const authModalOpen = authSnapshot.authModalOpen;
  const authModalMode = authSnapshot.authModalMode;
  const signOutError = authSnapshot.signOutError;
  const createSpaceError = authSnapshot.createError;
  const oauthNotice = authSnapshot.oauthNotice;
  const googlePopup = authSnapshot.googlePopup;
  const googlePopupNotice = authSnapshot.googlePopupNotice;
  const linkedAccounts = authSnapshot.linkedAccounts;
  const emailVerification = authSnapshot.emailVerification;
  const verificationSending = authSnapshot.verificationSending;
  const verificationVerifying = authSnapshot.verificationVerifying;
  const verificationNotice = authSnapshot.verificationNotice;
  const verificationMode = authSnapshot.verificationMode;
  const passwordResetMode = authSnapshot.passwordResetMode;
  const passwordResetSending = authSnapshot.passwordResetSending;
  const passwordResetSubmitting = authSnapshot.passwordResetSubmitting;
  const passwordResetNotice = authSnapshot.passwordResetNotice;
  const googleLinkPending = authSnapshot.googleLinkPending;
  const googleLinkError = authSnapshot.googleLinkError;
  const authMode = apiClient.getAuthMode?.() ?? 'managed';
  const googleSignInEnabled = apiClient.isGoogleSignInEnabled();
  const emailVerificationEnabled = apiClient.isEmailVerificationEnabled();
  const passwordResetEnabled = Boolean(
    !apiClient.isOfflineDemo &&
      apiClient.getAuthMode?.() === 'self_hosted' &&
      (apiClient.isEmailPasswordEnabled?.() ?? true) &&
      emailVerificationEnabled,
  );

  const demoAccountAction = authState.status === 'guest' || authState.status === 'verification_required'
    ? 'Sign in' : 'My spaces';
  const user = isVerifiedAuth(authState) ? authState.user : null;
  const webAvailable = isVerifiedAuth(authState) ? authState.webSearchAvailable : false;
  const demoWorkspace = demoState.status === 'ready' ? demoState.workspace : null;
  const ownedWorkspaces = useMemo(
    () => (authState.status === 'verified_ready' ? authState.spaces : []),
    [authState],
  );
  const quotaUsage = useMemo(() => workspaceUsage(ownedWorkspaces), [ownedWorkspaces]);

  useLayoutEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
    demoWorkspaceIdRef.current = demoWorkspace?.id ?? null;
  }, [user, demoWorkspace]);

  const activeWorkspace = useMemo(() => {
    if (!activeWorkspaceId) return demoWorkspace;
    if (demoWorkspace && activeWorkspaceId === demoWorkspace.id) return demoWorkspace;
    return (
      ownedWorkspaces.find((w) => w.id === activeWorkspaceId) ?? demoWorkspace
    );
  }, [activeWorkspaceId, demoWorkspace, ownedWorkspaces]);

  const isDemoWorkspace = Boolean(activeWorkspace?.is_demo ?? true);
  const verifiedFirstName = !isDemoWorkspace && user ? getFirstName(user) : null;

  useEffect(() => {
    if (isDemoWorkspace) {
      setPreferredProvider('default');
      setAllowWebSearch(false);
    }
  }, [isDemoWorkspace]);

  const accountLoading =
    authState.status === 'checking' ||
    authState.status === 'session_pending_verification' ||
    authState.status === 'verified_list_pending';
  /* Eagerly decode studio artworks & warm secondary chunks while idle (sample PDFs strictly offline only) */
  useEffect(() => {
    if (accountLoading && !apiClient.isOfflineDemo) return;
    warmAllStudioArtworks('computer_science');

    const warmSecondary = () => {
      if (apiClient.isOfflineDemo) {
        void import('../utils/samplePdfs')
          .then((m) => m.getGeneratedDemoPdfs())
          .catch(() => {});
      }
      void loadChatPanel().catch(() => {});
      void loadPdfViewerPane().catch(() => {});
      void loadCurriculumAuditPanel().catch(() => {});
      void loadAuthModal().catch(() => {});
      if (!isAuthPreview) void loadUploadModal().catch(() => {});
    };

    const g = globalThis as typeof globalThis & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (g.requestIdleCallback && g.cancelIdleCallback) {
      const idleId = g.requestIdleCallback(warmSecondary, { timeout: 600 });
      const cancelIdle = g.cancelIdleCallback;
      return () => cancelIdle(idleId);
    }
    const timer = globalThis.setTimeout(warmSecondary, 180);
    return () => globalThis.clearTimeout(timer);
  }, [apiClient.isOfflineDemo, accountLoading, isAuthPreview]);

  /* Start demo metadata/detail and account restoration independently and in parallel */
  useEffect(() => {
    coordinator.startInitialLoad();
    return () => coordinator.dispose();
  }, [coordinator]);

  /* Bounded one-shot connection warm for visible live self-hosted guests so
     rapid Sign in -> Continue with Google does not stall on a stale h2 socket. */
  const guestWarmDoneRef = useRef(false);
  const canSignInWithEmailOrGoogle =
    googleSignInEnabled || (apiClient.isEmailPasswordEnabled?.() ?? true);
  useEffect(() => {
    if (authState.status !== 'guest' && authState.status !== 'checking') {
      guestWarmDoneRef.current = false;
      return;
    }
    if (
      apiClient.isOfflineDemo ||
      apiClient.getAuthMode?.() !== 'self_hosted' ||
      !canSignInWithEmailOrGoogle ||
      authState.status !== 'guest' ||
      authModalOpen ||
      googlePopup.status !== 'idle' ||
      guestWarmDoneRef.current
    ) {
      return;
    }
    let stopWarm: (() => void) | null = null;
    const startBoundedGuestWarm = () => {
      if (guestWarmDoneRef.current || document.visibilityState !== 'visible') return;
      guestWarmDoneRef.current = true;
      stopWarm = startAuthConnectionKeepalive({
        intervalMs: AUTH_INTENT_WARM_INTERVAL_MS,
        maxDurationMs: AUTH_GUEST_WARM_MAX_DURATION_MS,
        maxPings: AUTH_GUEST_WARM_MAX_PINGS,
        requireVisible: true,
        respectRecentActivityMs: AUTH_CONNECTION_IDLE_MS - 500,
        skipOnSaveData: true,
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        startBoundedGuestWarm();
      } else if (stopWarm) {
        stopWarm();
        stopWarm = null;
      }
    };
    startBoundedGuestWarm();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopWarm?.();
    };
  }, [
    apiClient,
    authState.status,
    authModalOpen,
    googlePopup.status,
    canSignInWithEmailOrGoogle,
  ]);

  /* Load workspace sources and conversations only when an active workspace is explicitly opened */
  useEffect(() => {
    if (!activeWorkspaceId) {
      setLoadingSources(false);
      return;
    }
    workspaceGeneration.current++;
    readingPositions.current.clear();
    setPreviews((prev) => prev.filter((p) => p.workspace === activeWorkspaceId));
    setUploadDraft(undefined);
    setLoadingSources(true);
    setUploadError('');
    const initialRevision = ++sourceRevision.current;
    let active = true;

    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsStreaming(false);
    setStreamStatus(null);
    setStreamError(null);
    setSources([]);
    setViewerSourceId(null);
    setConversations([]);
    setSelectedSourceIds(null);
    setActiveCitation(null);
    setViewerPage(1);
    setMessages([]);
    setActiveConversationId(null);

    void (async () => {
      try {
        const { items: srcList } = await apiClient.listSources(activeWorkspaceId);
        if (!active) return;

        setLoadingSources(false);
        if (initialRevision === sourceRevision.current) {
          setSources(srcList);
        } else {
          // Preserve newly created sources if the initial list was still in flight.
          setSources(prev => [...prev, ...srcList.filter(s => !prev.some(p => p.id === s.id))]);
        }
        // Default PDF viewer to notes or first available source
        const preferredPdf =
          srcList.find((s) => s.doc_type === 'notes' && s.status === 'ready') ??
          srcList.find((s) => s.status === 'ready') ??
          srcList[0] ??
          null;
        if (initialRevision === sourceRevision.current) setViewerSourceId(id => id ?? preferredPdf?.id ?? null);

        // Eagerly spin up PDF.js worker + parse + render Page 1 while user is still on SpacesHome
        if (apiClient.isOfflineDemo && preferredPdf?.status === 'ready') {
          prewarmPdfSource(apiClient, activeWorkspaceId, preferredPdf.id);
        }
        const secondaryReady = srcList.filter(
          (s) => s.status === 'ready' && s.id !== preferredPdf?.id,
        );
        if (apiClient.isOfflineDemo && secondaryReady.length > 0) {
          globalThis.setTimeout(() => {
            if (!active) return;
            for (const s of secondaryReady.slice(0, 2)) {
              prewarmPdfSource(apiClient, activeWorkspaceId, s.id);
            }
          }, 260);
        }

        if (activeWorkspaceId !== demoWorkspaceIdRef.current) {
          const { items: convs } = await apiClient.listConversations(activeWorkspaceId);
          if (!active) return;
          setConversations(convs);
          if (convs.length > 0) {
            setActiveConversationId(convs[0].id);
            const msgPage = await apiClient.listMessages(
              activeWorkspaceId,
              convs[0].id,
            );
            if (active) setMessages(msgPage.items);
          }
        } else {
          setConversations([]);
        }
      } catch (error) {
        if (active) {
          setLoadingSources(false);
          setStreamError(error instanceof Error ? error.message : 'Unable to load the workspace.');
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [apiClient, activeWorkspaceId]);

  /* Poll sources while any source is ingesting or deleting */
  const hasTransientSource = sources.some(isProcessing);
  useEffect(() => {
    if (!activeWorkspaceId || !hasTransientSource) return;
    const revision = sourceRevision.current;
    return startSourcePolling({
      offline: apiClient.isOfflineDemo,
      budget: pollBudget,
      read: async () => (await apiClient.listSources(activeWorkspaceId, true)).items,
      retryAfter: error => error instanceof ApiClientError ? error.retryAfterSeconds : undefined,
      publish(items, finished) {
        if (sourceRevision.current !== revision) return;
        setSources(items);
        if (!finished || activeWorkspaceId === demoWorkspaceIdRef.current) return;
        // Publish readiness before the secondary quota refresh, even if it fails.
        void coordinator.refreshSpacesQuietly().catch(() => { /* A later refresh reconciles space totals. */ });
      },
    });
  }, [apiClient, activeWorkspaceId, coordinator, hasTransientSource, pollRevision]);

  useEffect(() => {
    const request = ++auditRequestRef.current;
    setActiveAudit(null);
    setAuditError(null);
    setAuditPollDelayMs(null);
    setRunningAudit(false);
    setLoadingAudit(Boolean(activeWorkspaceId));
    if (!activeWorkspaceId) return;
    void (async () => {
      try {
        const { items } = await apiClient.listCurriculumAudits(activeWorkspaceId);
        if (!items.length || request !== auditRequestRef.current) return;
        const audit = await apiClient.getCurriculumAudit(activeWorkspaceId, items[0].id);
        if (request === auditRequestRef.current) {
          setActiveAudit(audit);
          setRunningAudit(audit.status === 'processing');
        }
      } catch (err) {
        if (request === auditRequestRef.current) {
          setAuditError(err instanceof Error ? err.message : 'Unable to load curriculum audits.');
        }
      } finally {
        if (request === auditRequestRef.current) setLoadingAudit(false);
      }
    })();
    return () => { auditRequestRef.current += 1; };
  }, [apiClient, activeWorkspaceId]);

  const processingAuditId = activeAudit?.status === 'processing'
    && activeAudit.workspace_id === activeWorkspaceId ? activeAudit.id : null;

  useEffect(() => {
    if (!activeWorkspaceId || !processingAuditId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let consecutiveErrors = 0;
    const interval = apiClient.isOfflineDemo ? 500 : 5_000;
    const poll = async () => {
      try {
        const updated = await apiClient.getCurriculumAudit(activeWorkspaceId, processingAuditId);
        if (!active) return;
        consecutiveErrors = 0;
        setActiveAudit(updated);
        if (updated.status === 'processing') timer = setTimeout(poll, interval);
        else {
          setAuditPollDelayMs(null);
          setRunningAudit(false);
        }
      } catch (error) {
        if (!active) return;
        if (isTerminalAuditPollError(error)) {
          setAuditPollDelayMs(null);
          setActiveAudit(null);
          setRunningAudit(false);
          setAuditError(error instanceof Error ? error.message : 'Unable to get audit results.');
          return;
        }
        consecutiveErrors += 1;
        const backoff = Math.min(30_000, interval * 2 ** Math.min(consecutiveErrors - 1, 3));
        const retryAfterMs =
          error instanceof ApiClientError && error.retryAfterSeconds
            ? error.retryAfterSeconds * 1_000
            : 0;
        timer = setTimeout(poll, Math.max(backoff, retryAfterMs));
      }
    };
    timer = setTimeout(poll, auditPollDelayMs ?? interval);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [apiClient, activeWorkspaceId, auditPollDelayMs, processingAuditId]);

  /* Navigation & Space Entry Handlers */
  const handleGoHome = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsStreaming(false);
    setStreamStatus(null);
    setUploadModalOpen(false);
    setUploadDraft(undefined);
    setUploadOnboarding(false);
    setView('home');
  }, []);

  const handleOpenSpace = useCallback((workspace: Workspace) => {
    setActiveWorkspaceId(workspace.id);
    setStudioTab('chat');
    setMobilePane('studio');
    setView('studio');
    // Only newly created spaces need onboarding. Reopening an empty space
    // must not cover a local reader or an upload still in progress.
    setUploadOnboarding(false);
    setUploadModalOpen(false);
  }, []);

  const handlePrefetchSpace = useCallback(
    (workspace: Workspace) => {
      void loadChatPanel().catch(() => {});
      void loadPdfViewerPane().catch(() => {});
      if (!apiClient.isOfflineDemo || workspace.source_count === 0) return;
      void apiClient
        .listSources(workspace.id)
        .then(({ items }) => {
          const preferred =
            items.find((s) => s.doc_type === 'notes' && s.status === 'ready') ??
            items.find((s) => s.status === 'ready');
          if (preferred) {
            prewarmPdfSource(apiClient, workspace.id, preferred.id);
          }
        })
        .catch(() => {});
    },
    [apiClient],
  );

  const handleSelectWorkspace = useCallback(
    (workspaceId: string) => {
      setActiveWorkspaceId(workspaceId);
      setView('studio');
      setUploadOnboarding(false);
      setUploadModalOpen(false);
    },
    [],
  );

  /* Workspace Handlers */
  const handleCreateWorkspace = useCallback(
    async (name: string, kind: 'new_space' | 'template' = 'new_space') => {
      await coordinator.createSpace(name, kind);
    },
    [coordinator],
  );

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) coordinator.resetGoogleSignInPending();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [coordinator]);

  /* Auth Handlers */
  const handleAuthSubmit = useCallback(
    (email: string, password: string, mode: 'signin' | 'signup', name?: string) =>
      coordinator.submitCredentials(mode, email, password, name),
    [coordinator],
  );

  const handleUpdateDisplayName = useCallback(
    (name: string) => coordinator.updateDisplayName(name),
    [coordinator],
  );

  const handleAccountDeleted = useCallback(() => {
    coordinator.handleAccountDeleted();
    if (typeof window !== 'undefined' && typeof window.location?.replace === 'function') {
      window.location.replace(`${window.location.origin}/`);
    }
  }, [coordinator]);

  const handleGoogleSignIn = useCallback(
    (options?: { replacePopup?: boolean }) => coordinator.startGoogleSignIn(options),
    [coordinator],
  );

  const handleCancelGoogleSignIn = useCallback(
    () => coordinator.cancelGooglePopupSignIn(),
    [coordinator],
  );

  const handleOpenAccountMenu = useCallback(() => {
    void coordinator.loadLinkedAccounts(linkedAccounts.status === 'error');
    void coordinator.loadEmailVerificationStatus(emailVerification.status === 'error');
  }, [coordinator, linkedAccounts.status, emailVerification.status]);

  const handleSendVerificationCode = useCallback(
    (email: string) => coordinator.sendVerificationCode(email),
    [coordinator],
  );

  const handleVerifyEmailCode = useCallback(
    (email: string, otp: string) => coordinator.verifyEmailCode(email, otp),
    [coordinator],
  );

  const handleToggleVerificationMode = useCallback(
    (enabled: boolean) => coordinator.setVerificationMode(enabled),
    [coordinator],
  );

  const handleTogglePasswordResetMode = useCallback(
    (enabled: boolean) => coordinator.setPasswordResetMode(enabled),
    [coordinator],
  );

  const handleRequestPasswordResetCode = useCallback(
    (email: string) => coordinator.requestPasswordResetCode(email),
    [coordinator],
  );

  const handleResetPasswordWithCode = useCallback(
    (email: string, otp: string, newPassword: string) =>
      coordinator.resetPasswordWithCode(email, otp, newPassword),
    [coordinator],
  );

  const handleOpenVerifyEmail = useCallback(() => {
    coordinator.openAuthModal('signin', 'header', undefined, { verificationMode: true });
  }, [coordinator]);

  const handleConnectGoogle = useCallback(
    () => coordinator.startGoogleAccountLink(),
    [coordinator],
  );

  const handleDismissOAuthNotice = useCallback(() => {
    coordinator.dismissOAuthNotice();
  }, [coordinator]);

  const handleSignOut = useCallback(async () => {
    await coordinator.signOut();
  }, [coordinator]);

  const handleDeleteWorkspace = useCallback(
    async (workspaceId: string) => {
      await coordinator.deleteSpace(workspaceId);
      if (user) await pending(user.id, workspaceId, true).catch(() => {});
      invalidateWorkspacePdfs(workspaceId);
      if (activeWorkspaceId === workspaceId) {
        setActiveWorkspaceId(null);
        setView('home');
      }
    },
    [activeWorkspaceId, coordinator, user],
  );

  /* Source Handlers */
  const handleToggleSelectSource = useCallback(
    (sourceId: string) => {
      const readyIds = sources.filter((s) => isSourceSearchable(s)).map((s) => s.id);
      setSelectedSourceIds((prev) => {
        const current = prev === null ? readyIds : prev;
        if (current.includes(sourceId)) {
          return current.filter((id) => id !== sourceId);
        }
        const next = [...current, sourceId];
        return next.length === readyIds.length ? null : next;
      });
    },
    [sources],
  );

  const handleSelectAllReady = useCallback(() => {
    setSelectedSourceIds(null);
  }, []);

  const prepared = useRef(new WeakMap<File, string>());
  const prepare = useCallback((file: File) => {
    if (!activeWorkspaceId) throw Error('Select a space to open a PDF.');
    // Reuse the original server document for recovery. Its ID must never be
    // adopted by a new upload or invalidated when the dialog closes.
    if (uploadDraft?.file === file && uploadDraft.sourceId) {
      return {
        document: loadCachedPdfDocument(apiClient, activeWorkspaceId, uploadDraft.sourceId, { uploadedFile: file }),
        dispose() {},
      };
    }
    const files = prepared.current;
    const existing = uploadDraft?.file === file ? uploadDraft.previewId : undefined;
    const id = existing ?? 'local-' + crypto.randomUUID();
    files.set(file, id);
    const document = loadCachedPdfDocument(apiClient, activeWorkspaceId, id, { uploadedFile: file });
    return { document, dispose() {
      if (files.get(file) === id) {
        files.delete(file);
        if (!existing) invalidateCachedPdfDocument(activeWorkspaceId, id);
      }
    } };
  }, [activeWorkspaceId, apiClient, uploadDraft]);

  const previewOnly = (file: File, docType: DocType) => {
    if (!activeWorkspaceId) return;
    const returningTo = uploadDraft?.file === file && (uploadDraft.sourceId ?? uploadDraft.previewId);
    if (returningTo) {
      handleCloseUploadModal();
      if (viewerSourceId !== returningTo) handleOpenSourceInViewer(returningTo);
      else setMobilePane('pdf');
      return;
    }
    const id = prepared.current.get(file) ?? 'local-' + crypto.randomUUID();
    prepared.current.delete(file);
    setPreviews(prev => [...prev.filter(p => p.id !== id), {
      id, file, docType, filename: file.name, workspace: activeWorkspaceId,
      progress: 'On this device only', localOnly: true,
    }]);
    setUploadDraft(undefined);
    setUploadModalOpen(false);
    setUploadOnboarding(false);
    setViewerSourceId(id);
    setActiveCitation(null);
    setViewerPage(1);
    setMobilePane('pdf');
  };

  const choosePages = async (id: string) => {
    const generation = workspaceGeneration.current;
    const local = localPreviews.find(p => p.id === id);
    const source = sources.find(s => s.id === id);
    const startPage = viewerSourceId === id ? viewerPage : readingPositions.current.get(id) ?? 1;
    if (local) setUploadDraft({ file: local.file, docType: local.docType, range: true, previewId: id, startPage });
    else if (source && activeWorkspaceId) {
      try {
        const doc = await loadCachedPdfDocument(apiClient, activeWorkspaceId, id);
        const bytes = await doc.getData();
        if (workspaceGeneration.current !== generation) return;
        setUploadDraft({ file: new File([new Uint8Array(bytes)], source.filename, { type: 'application/pdf' }),
          docType: source.doc_type, range: true, sourceId: id, startPage });
      } catch {
        if (workspaceGeneration.current !== generation) return;
        setUploadError('Could not reopen the original. Choose the PDF from your device.');
        return;
      }
    } else return;
    setUploadError('');
    setUploadOnboarding(false);
    setUploadModalOpen(true);
  };

  const runningJobs = useRef(new Set<string>());
  const handleUploadSource = useCallback(
    async (file: File, docType: DocType, options?: UploadSourceOptions) => {
      if (!activeWorkspaceId) return;
      const generation = workspaceGeneration.current;
      const epoch = accountEpoch.current;
      const localId = apiClient.isOfflineDemo ? null : options?.resume?.key ?? prepared.current.get(file) ?? 'local-' + crypto.randomUUID();
      if (localId && runningJobs.current.has(localId)) return;
      if (localId) runningJobs.current.add(localId);
      setUploadError('');
      const job = localId && user && import.meta.env.VITE_RESUME_HOST && activeWorkspaceId !== demoWorkspaceIdRef.current
        ? options?.resume ?? { key: localId, owner: user.id, workspace: activeWorkspaceId, file, docType, created: Date.now() }
        : undefined;
      let paused = false;
      let keepPreview = false;
      prepared.current.delete(file);
      if (localId) {
        setPreviews(prev => [...prev.filter(p => p.id !== localId), {
          id: localId, file, docType, filename: file.name, progress: 'Uploading', workspace: activeWorkspaceId,
        }]);
        setUploadDraft(undefined);
        setUploadModalOpen(false);
        setUploadOnboarding(false);
        setMobilePane('pdf');
        setViewerSourceId(localId);
        setViewerPage(1);
        setActiveCitation(null);
      }
      let created: SourceDocument;
      try {
        const send = (resume?: Job) => apiClient.uploadSource(activeWorkspaceId, file, docType, localId ? {
          ...options, resume,
          onUploadPhase(phase, percent, detail) {
            if (generation !== workspaceGeneration.current) return;
            const progress = phase === 'processing'
              ? 'Validating'
              : percent === undefined
                ? 'Uploading'
                : formatUploadProgressLabel(percent, detail);
            setPreviews(prev => {
              const current = prev.find(p => p.id === localId);
              if (!current || current.progress === progress) return prev;
              return prev.map(p => p.id === localId ? { ...p, progress, percent } : p);
            });
          },
        } : options);
        const result = job ? await runJob(job, !!options?.resume, () => epoch === accountEpoch.current, send, message => {
          if (workspaceGeneration.current !== generation) return;
          paused = message.startsWith('Sync paused');
          setUploadError(message);
          if (paused) setPreviews(prev => prev.map(p => p.id === localId ? { ...p, progress: 'Sync paused' } : p));
        }) : await send();
        if (!result || workspaceGeneration.current !== generation) return;
        created = result;
        if (options?.resume) setUploadError('');
        if (localId && file.size === created.size_bytes &&
            !adoptLocalPreview(activeWorkspaceId, localId, created.id)) {
          void loadCachedPdfDocument(apiClient, activeWorkspaceId, created.id, {
            uploadedFile: file,
          }).catch(() => { /* The viewer can retry from storage. */ });
        }
      } catch (error) {
        if (!localId) throw error;
        if (generation === workspaceGeneration.current) {
          // A failed cloud transfer must not close the reader or lose the page.
          keepPreview = true;
          setPreviews(prev => prev.map(p => p.id === localId
            ? { ...p, percent: undefined, localOnly: true, progress: 'Upload failed · Local copy' } : p));
          setUploadError(file.name + ' · ' + (error instanceof Error ? error.message : 'Upload failed.'));
        }
        return;
      } finally {
        if (localId) runningJobs.current.delete(localId);
        if (localId && !paused && !keepPreview) {
          invalidateCachedPdfDocument(activeWorkspaceId, localId);
          setPreviews(prev => prev.filter(p => p.id !== localId));
        }
      }
      sourceChanged();
      setSources((prev) => [created, ...prev.filter(s => s.id !== created.id)]);
      setViewerSourceId(id => !localId || id === localId ? created.id : id);
      if (!localId) {
        setViewerPage(1);
        setActiveCitation(null);
        setUploadOnboarding(false);
      }
      // The upload already succeeded. Reconcile totals when ingestion finishes.
      coordinator.patchSpace(activeWorkspaceId, (workspace) => ({
        ...workspace,
        source_count: workspace.source_count + 1,
        storage_used_bytes: workspace.storage_used_bytes + created.size_bytes,
      }));
    },
    [activeWorkspaceId, apiClient, coordinator, user],
  );

  useEffect(() => {
    if (!user || !activeWorkspaceId || apiClient.isOfflineDemo || !import.meta.env.VITE_RESUME_HOST ||
        !ownedWorkspaces.some(w => w.id === activeWorkspaceId)) return;
    let live = true;
    const owner = user.id;
    const workspace = activeWorkspaceId;
    async function restore() {
      const jobs = await pending(owner, workspace).catch(() => []);
      for (const job of jobs) {
        if (!live || !navigator.onLine) return;
        if (!runningJobs.current.has(job.key)) await handleUploadSource(job.file, job.docType, { resume: job });
      }
    }
    void restore();
    window.addEventListener('online', restore);
    return () => { live = false; window.removeEventListener('online', restore); };
  }, [user, activeWorkspaceId, ownedWorkspaces, apiClient, handleUploadSource]);

  const handleRetrySource = useCallback(
    async (sourceId: string) => {
      if (!activeWorkspaceId) return;
      const generation = workspaceGeneration.current;
      const updated = await apiClient.retrySource(activeWorkspaceId, sourceId);
      if (workspaceGeneration.current !== generation) return;
      sourceChanged();
      setSources((prev) => prev.map((s) => (s.id === sourceId ? updated : s)));
    },
    [activeWorkspaceId, apiClient],
  );

  const handleDeleteSource = useCallback(
    async (sourceId: string) => {
      if (!activeWorkspaceId) return;
      const generation = workspaceGeneration.current;
      await apiClient.deleteSource(activeWorkspaceId, sourceId);
      if (workspaceGeneration.current !== generation) return;
      sourceChanged();
      readingPositions.current.delete(sourceId);
      invalidateCachedPdfDocument(activeWorkspaceId, sourceId);
      const next = sourcesRef.current.map((s) =>
        s.id === sourceId ? { ...s, status: 'deleting' as const } : s,
      );
      setSources((prev) =>
        prev.map((s) =>
          s.id === sourceId ? { ...s, status: 'deleting' as const } : s,
        ),
      );
      if (viewerSourceIdRef.current === sourceId) {
        const fallback = next.find(
          (s) => s.id !== sourceId && s.status === 'ready',
        );
        setViewerSourceId(fallback?.id ?? null);
        setViewerPage(
          fallback ? readingPositions.current.get(fallback.id) ?? 1 : 1,
        );
      }
      setSelectedSourceIds((prev) =>
        prev === null ? null : prev.filter((id) => id !== sourceId),
      );
      setActiveCitation((prev) => (prev?.source_id === sourceId ? null : prev));
    },
    [activeWorkspaceId, apiClient],
  );

  /* Citation Navigation Handler (Chat & Curriculum Audit -> PDF Viewer) */
  const handleCitationClick = useCallback((target: ActiveCitationTarget) => {
    setViewerSourceId(target.source_id);
    setViewerPage(target.page_start);
    setActiveCitation(target);
    setMobilePane('pdf');
  }, []);

  /* Stable UI & Viewer Callbacks (keeps memoized TopBar, SourcesPanel & PdfViewerPane idle during chat streaming) */
  const handlePreloadAuthModal = useCallback(() => {
    if (!apiClient.isOfflineDemo && apiClient.getAuthMode?.() === 'self_hosted') {
      prepareAuthConnection();
    }
    void loadAuthModal().catch(() => {});
  }, [apiClient]);
  const handleOpenAuthModal = useCallback(
    (mode: 'signin' | 'signup' = 'signin', source: AuthModalSource = 'header') => {
      coordinator.openAuthModal(mode, source);
    },
    [coordinator],
  );
  const handleOpenDemoAuthModal = useCallback(() => {
    if (authState.status !== 'guest' && authState.status !== 'verification_required') {
      handleGoHome();
      return;
    }
    coordinator.openAuthModal('signin', 'demo');
  }, [coordinator, authState.status, handleGoHome]);
  const handleCloseAuthModal = useCallback(() => {
    coordinator.dismissAuthModal();
  }, [coordinator]);
  const handleAuthModeChange = useCallback(
    (mode: 'signin' | 'signup') => {
      coordinator.setAuthModalMode(mode);
    },
    [coordinator],
  );
  const handleRetryAuthCheck = useCallback(() => {
    void coordinator.restoreSession();
  }, [coordinator]);
  const handleRetrySpacesList = useCallback(() => {
    void coordinator.retrySpacesList();
  }, [coordinator]);
  const handleRetryDemo = useCallback(() => {
    void coordinator.loadDemo();
  }, [coordinator]);
  const handleReconcileCreateError = useCallback(() => {
    void coordinator.reconcileAfterCreateError();
  }, [coordinator]);
  const handleDismissCreateError = useCallback(() => {
    coordinator.clearCreateError();
  }, [coordinator]);
  const handleCloseUploadModal = useCallback(() => {
    setUploadDraft(undefined);
    setUploadModalOpen(false);
    setUploadOnboarding(false);
  }, []);
  const handleShowPrivacy = useCallback(() => setPrivacyDismissed(false), []);
  const handleDismissPrivacy = useCallback(() => setPrivacyDismissed(true), []);
  const handleToggleCollapseSources = useCallback(
    () => setSourcesCollapsed((c) => !c),
    [],
  );
  const handleOpenSourceInViewer = useCallback((sourceId: string) => {
    setViewerSourceId(sourceId);
    setViewerPage(readingPositions.current.get(sourceId) ?? 1);
    setActiveCitation(null);
    setMobilePane('pdf');
  }, []);
  const handleOpenUploadModal = useCallback(() => {
    setUploadDraft(undefined);
    setUploadOnboarding(false);
    setUploadModalOpen(true);
  }, []);
  const handleViewerSelectSource = useCallback((id: string) => {
    setViewerSourceId(id);
    setViewerPage(readingPositions.current.get(id) ?? 1);
    setActiveCitation(null);
  }, []);
  const handleViewerPageChange = useCallback((page: number) => {
    setViewerPage(page);
  }, []);
  const handleClearCitation = useCallback(() => setActiveCitation(null), []);
  const handleRequestAuthForSpace = useCallback(
    (intent: PendingSpaceIntent) => {
      void coordinator.createSpace(intent.name, intent.kind).catch(() => {});
    },
    [coordinator],
  );
  const handleStopStreaming = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  /* Chat & SSE Handlers */
  const handleSelectConversation = useCallback(
    async (conversationId: string) => {
      if (!activeWorkspaceId || isDemoWorkspace) return;
      setActiveConversationId(conversationId);
      setStreamError(null);
      const page = await apiClient.listMessages(activeWorkspaceId, conversationId);
      setMessages(page.items);
    },
    [activeWorkspaceId, apiClient, isDemoWorkspace],
  );

  const handleSelectConversationVoid = useCallback(
    (id: string) => {
      void handleSelectConversation(id);
    },
    [handleSelectConversation],
  );

  const handleNewConversation = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsStreaming(false);
    setStreamStatus(null);
    setStreamError(null);
    setActiveConversationId(null);
    setMessages([]);
  }, []);

  const handleDeleteConversation = useCallback(
    async (conversationId: string) => {
      if (!activeWorkspaceId || isDemoWorkspace) return;
      await apiClient.deleteConversation(activeWorkspaceId, conversationId);
      const next = conversations.filter((c) => c.id !== conversationId);
      setConversations(next);
      if (activeConversationId === conversationId) {
        if (next.length > 0) {
          await handleSelectConversation(next[0].id);
        } else {
          setActiveConversationId(null);
          setMessages([]);
        }
      }
    },
    [
      activeConversationId,
      activeWorkspaceId,
      apiClient,
      conversations,
      handleSelectConversation,
      isDemoWorkspace,
    ],
  );

  const handleDeleteUserMessage = useCallback(
    async (messageId: string) => {
      if (!activeWorkspaceId || !activeConversationId || isDemoWorkspace) return;
      await apiClient.deleteUserMessage(
        activeWorkspaceId,
        activeConversationId,
        messageId,
      );
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    },
    [activeConversationId, activeWorkspaceId, apiClient, isDemoWorkspace],
  );

  const handleSendQuestion = useCallback(
    async (question: string, useWebSearch = allowWebSearch, sourceIds = selectedSourceIds) => {
      if (!activeWorkspaceId || isStreaming || abortControllerRef.current) return;
      if (sourceIds !== null && sourceIds.length === 0 && !(useWebSearch && webAvailable && !isDemoWorkspace && !sources.some(isSourceSearchable))) {
        setStreamError('Select a searchable PDF to continue.');
        return;
      }

    setStreamError(null);
    setIsStreaming(true);
    setStreamStatus('Preparing request…');

    const tempUserId = `user-${Date.now()}`;
    const tempAssistantId = `asst-${Date.now()}`;
    const now = new Date().toISOString();

    const userMsg: ChatMessage = {
      id: tempUserId,
      conversation_id: isDemoWorkspace ? null : activeConversationId,
      role: 'user',
      content: question,
      citations_json: [],
      retrieval_trace_json: [],
      abstained: false,
      created_at: now,
    };

    const assistantPlaceholder: ChatMessage = {
      id: tempAssistantId,
      conversation_id: isDemoWorkspace ? null : activeConversationId,
      role: 'assistant',
      content: '',
      original_question: question,
      citations_json: [],
      retrieval_trace_json: [],
      abstained: false,
      created_at: now,
    };

    setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      await apiClient.streamQuestion(
        activeWorkspaceId,
        {
          question,
          conversation_id: isDemoWorkspace ? null : activeConversationId,
          selected_source_ids: sourceIds ?? undefined,
          ...(!isDemoWorkspace && {
            allow_web_search: webAvailable && useWebSearch,
            preferred_provider: preferredProvider,
          }),
        },
        (evt) => {
          if (controller.signal.aborted) return;
          switch (evt.event) {
            case 'status':
              setStreamStatus(evt.data.message);
              if (evt.data.stage === 'generating' && /\bweb\b/i.test(evt.data.message)) {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === tempAssistantId
                      ? { ...m, grounding_mode: 'web_fallback' }
                      : m,
                  ),
                );
              }
              break;
            case 'token':
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempAssistantId
                    ? { ...m, content: m.content + evt.data.text }
                    : m,
                ),
              );
              break;
            case 'citations':
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempAssistantId
                    ? { ...m, citations_json: evt.data.items }
                    : m,
                ),
              );
              break;
            case 'web_citations':
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempAssistantId
                    ? { ...m, grounding_mode: evt.data.grounding_mode, web_citations_json: evt.data.items }
                    : m,
                ),
              );
              break;
            case 'retrieval_trace':
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempAssistantId
                    ? { ...m, retrieval_trace_json: evt.data.items }
                    : m,
                ),
              );
              break;
            case 'abstained':
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === tempAssistantId
                    ? {
                        ...m,
                        abstained: true,
                        grounding_mode: 'abstained',
                        abstention_reason: evt.data.reason,
                        content: evt.data.message,
                      }
                    : m,
                ),
              );
              break;
            case 'error':
              setStreamError(evt.data.message);
              break;
            case 'done':
              if (evt.data.conversation_id && !isDemoWorkspace) {
                setActiveConversationId(evt.data.conversation_id);
                void apiClient
                  .listConversations(activeWorkspaceId)
                  .then((res) => setConversations(res.items));
              }
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id === tempUserId && evt.data.user_message_id) {
                    return {
                      ...m,
                      id: evt.data.user_message_id,
                      conversation_id: evt.data.conversation_id,
                    };
                  }
                  if (m.id === tempAssistantId) {
                    return {
                      ...m,
                      id: evt.data.assistant_message_id ?? m.id,
                      conversation_id: evt.data.conversation_id,
                      abstained: evt.data.abstained,
                      grounding_mode: evt.data.grounding_mode ?? m.grounding_mode,
                    };
                  }
                  return m;
                }),
              );
              break;
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (abortControllerRef.current === controller && !controller.signal.aborted) {
        const msg =
          err instanceof ApiClientError || err instanceof Error
            ? err.message
            : 'Unable to complete response stream.';
        setStreamError(msg);
        // Remove empty assistant placeholder if failure occurred before any output
        setMessages((prev) =>
          prev.filter((m) => !(m.id === tempAssistantId && !m.content)),
        );
      }
    } finally {
      if (abortControllerRef.current === controller) {
        setIsStreaming(false);
        setStreamStatus(null);
        abortControllerRef.current = null;
      }
    }
  },
    [
      activeConversationId,
      activeWorkspaceId,
      apiClient,
      isDemoWorkspace,
      isStreaming,
      selectedSourceIds,
      allowWebSearch,
      webAvailable,
      sources,
      preferredProvider,
    ],
  );

  const handleCloudQuestion = useCallback((question: string, sourceId: string) => {
    setStudioTab('chat');
    setMobilePane('studio');
    void handleSendQuestion(question, false, [sourceId]);
  }, [handleSendQuestion]);

  const handleRetryWithWebSearch = useCallback(
    (question: string) => handleSendQuestion(question, true),
    [handleSendQuestion],
  );

  /* Curriculum Audit Runner */
  const handleRunAudit = useCallback(
    async (syllabusSourceId: string, comparisonSourceIds: string[]) => {
      if (!activeWorkspaceId || isDemoWorkspace) return;
      const request = ++auditRequestRef.current;
      const interval = apiClient.isOfflineDemo ? 500 : 5_000;
      setLoadingAudit(false);
      setAuditError(null);
      setAuditPollDelayMs(null);
      setRunningAudit(true);
      try {
        const accepted = await apiClient.createCurriculumAudit(activeWorkspaceId, {
          syllabus_source_id: syllabusSourceId,
          comparison_source_ids: comparisonSourceIds,
        });
        if (request !== auditRequestRef.current) return;
        const now = new Date().toISOString();
        setActiveAudit({
          id: accepted.audit_id,
          workspace_id: activeWorkspaceId,
          syllabus_source_id: syllabusSourceId,
          comparison_source_ids: comparisonSourceIds,
          status: 'processing',
          topics: [],
          error_code: null,
          error_message: null,
          created_at: now,
          updated_at: now,
        });
        try {
          const initial = await apiClient.getCurriculumAudit(
            activeWorkspaceId,
            accepted.audit_id,
          );
          if (request !== auditRequestRef.current) return;
          setActiveAudit(initial);
          setRunningAudit(initial.status === 'processing');
        } catch (pollErr) {
          if (request !== auditRequestRef.current) return;
          if (!isTerminalAuditPollError(pollErr)) {
            const retryAfterMs =
              pollErr instanceof ApiClientError && pollErr.retryAfterSeconds
                ? pollErr.retryAfterSeconds * 1_000
                : 0;
            setAuditPollDelayMs(Math.max(interval, retryAfterMs));
            setRunningAudit(true);
          } else {
            setActiveAudit(null);
            setRunningAudit(false);
            setAuditError(
              pollErr instanceof Error
                ? pollErr.message
                : 'Unable to get audit results.',
            );
          }
        }
      } catch (err) {
        if (request !== auditRequestRef.current) return;
        setRunningAudit(false);
        setAuditError(
          err instanceof Error ? err.message : 'Unable to start curriculum audit.',
        );
      }
    },
    [activeWorkspaceId, apiClient, isDemoWorkspace],
  );

  const requestSpaceDeletion = async (id: string) => {
    const space = ownedWorkspaces.find((item) => item.id === id);
    if (!space || space.is_demo) return;
    setPendingDelete({
      title: 'Delete study space?',
      description: `“${space.name}” and all its PDFs, conversations and audits will be removed.`,
      remove: () => handleDeleteWorkspace(id),
    });
  };

  /* Desktop Split-Pane Resizing between Center Studio and Right PDF Reader */
  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    const onMove = (moveEvt: MouseEvent) => {
      const relX = moveEvt.clientX - rect.left;
      const pct = Math.max(36, Math.min(64, (relX / rect.width) * 100));
      setStudioWidthPct(pct);
    };
    const onUp = () => {
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  return (
    <div className="h-dvh flex flex-col bg-[#F3F2EE] dark:bg-black text-[#141518] dark:text-[#F4F4F5] overflow-hidden">
      {pendingDelete && (
        <DeleteDialog request={pendingDelete} onClose={() => setPendingDelete(null)} />
      )}
      <TopBar
        view={view}
        isOfflineDemo={apiClient.isOfflineDemo}
        authMode={authMode}
        googleSignInEnabled={googleSignInEnabled}
        emailVerificationEnabled={emailVerificationEnabled}
        emailVerification={emailVerification}
        verificationSending={verificationSending}
        verificationVerifying={verificationVerifying}
        verificationNotice={verificationNotice}
        onSendVerificationCode={emailVerificationEnabled ? handleSendVerificationCode : undefined}
        onVerifyEmailCode={emailVerificationEnabled ? handleVerifyEmailCode : undefined}
        linkedAccounts={linkedAccounts}
        googleLinkPending={googleLinkPending}
        googleLinkError={googleLinkError}
        onOpenAccountMenu={handleOpenAccountMenu}
        onConnectGoogle={googleSignInEnabled ? handleConnectGoogle : undefined}
        onUpdateDisplayName={!apiClient.isOfflineDemo && apiClient.updateDisplayName ? handleUpdateDisplayName : undefined}
        onAccountDeleted={authMode === 'self_hosted' && !apiClient.isOfflineDemo ? handleAccountDeleted : undefined}
        theme={theme}
        onToggleTheme={toggleTheme}
        authStatus={authState.status}
        user={user}
        demoWorkspace={demoWorkspace}
        ownedWorkspaces={ownedWorkspaces}
        activeWorkspace={activeWorkspace}
        privacyDismissed={privacyDismissed}
        onGoHome={handleGoHome}
        onSelectWorkspace={handleSelectWorkspace}
        onCreateWorkspace={handleCreateWorkspace}
        onDeleteWorkspace={requestSpaceDeletion}
        onOpenAuthModal={handleOpenAuthModal}
        onPreloadAuthModal={handlePreloadAuthModal}
        onSignOut={handleSignOut}
        onShowPrivacy={handleShowPrivacy}
      />

      {!privacyDismissed && (
        <PrivacyBanner offline={apiClient.isOfflineDemo} onDismiss={handleDismissPrivacy} />
      )}

      {signOutError && (
        <div className="mx-3 sm:mx-5 mb-2 shrink-0 relative z-30">
          <Squircle
            as="div"
            radius={14}
            surface="danger"
            role="alert"
            className="bg-red-500/10 px-3.5 py-2 flex items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="leading-snug">{signOutError}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="px-2.5 py-1 rounded-lg bg-red-600 text-white hover:bg-red-700 font-medium transition-colors whitespace-nowrap"
              >
                Retry sign out
              </button>
              <button
                type="button"
                onClick={() => void coordinator.restoreSession()}
                aria-label="Dismiss sign-out error"
                className="p-1 text-red-700/80 dark:text-red-300/80 hover:text-red-900 dark:hover:text-white rounded-lg transition-colors"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </Squircle>
        </div>
      )}

      {view === 'home' ? (
        <SpacesHome
          auth={authState}
          demo={demoState}
          user={user}
          demoWorkspace={demoWorkspace}
          ownedWorkspaces={ownedWorkspaces}
          isAuthPreview={isAuthPreview}
          createError={createSpaceError}
          oauthNotice={oauthNotice}
          googleSignInEnabled={googleSignInEnabled}
          emailVerificationEnabled={emailVerificationEnabled}
          emailVerification={emailVerification}
          verificationSending={verificationSending}
          verificationVerifying={verificationVerifying}
          verificationNotice={verificationNotice}
          isOfflineDemo={apiClient.isOfflineDemo}
          linkedAccounts={linkedAccounts}
          googleLinkPending={googleLinkPending}
          googleLinkError={googleLinkError}
          onConnectGoogle={googleSignInEnabled ? handleConnectGoogle : undefined}
          onSendVerificationCode={emailVerificationEnabled ? handleSendVerificationCode : undefined}
          onVerifyEmailCode={emailVerificationEnabled ? handleVerifyEmailCode : undefined}
          onOpenVerifyEmail={emailVerificationEnabled ? handleOpenVerifyEmail : undefined}
          onOpenSpace={handleOpenSpace}
          onPrefetchSpace={handlePrefetchSpace}
          onCreateSpace={handleCreateWorkspace}
          onDeleteSpace={requestSpaceDeletion}
          onRequestAuthForSpace={handleRequestAuthForSpace}
          onOpenAuthModal={handleOpenAuthModal}
          onPreloadAuthModal={handlePreloadAuthModal}
          onRetryAuthCheck={handleRetryAuthCheck}
          onRetrySpacesList={handleRetrySpacesList}
          onRetryDemo={handleRetryDemo}
          onReconcileCreateError={handleReconcileCreateError}
          onDismissCreateError={handleDismissCreateError}
          onDismissOAuthNotice={handleDismissOAuthNotice}
        />
      ) : (
        <>
          {uploadError && (
            <div role="alert" className="flex items-center gap-3 px-4 py-2 text-xs bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100">
              <span className="min-w-0 break-words">{uploadError}</span>
              <button className="ml-auto shrink-0 underline" onClick={() => { setUploadError(''); handleOpenUploadModal(); }}>Choose PDF</button>
              <button aria-label="Dismiss upload error" onClick={() => setUploadError('')}><X size={16} /></button>
            </div>
          )}
          {/* Mobile / Narrow-Screen Draggable Segmented Switcher (< lg) */}
          <div className="lg:hidden shrink-0 px-3 sm:px-4 pb-2.5">
            <DraggableSegmentedControl
              value={mobilePane}
              options={MOBILE_PANE_OPTIONS}
              onChange={setMobilePane}
              role="tablist"
              ariaLabel="Workspace view switcher"
              radius={14}
              fullWidth
              wellClassName="p-[3px] bg-[#E8E6DF] dark:bg-[#09090B] flex items-center"
              pillClassName="rounded-[11px] aura-brushed-trim"
              buttonClassName="flex-1 h-8 px-2.5 rounded-[11px] text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
              activeTextClassName="text-[#141518] dark:text-[#F4F4F5]"
              inactiveTextClassName="text-[#71717A] dark:text-[#8E92A4]"
              renderContent={(item) => {
                const Icon =
                  item.value === 'sources'
                    ? FolderOpen
                    : item.value === 'studio'
                      ? MessageSquare
                      : FileText;
                const badge =
                  item.value === 'sources'
                    ? sources.length + localPreviews.length
                    : item.value === 'pdf' && viewerSourceId
                      ? `p.${viewerPage}`
                      : null;
                return (
                  <>
                    <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                    {badge !== null && (
                      <span className="font-mono text-[10px] text-[#71717A] dark:text-[#9CA3AF] tabular-nums">
                        {badge}
                      </span>
                    )}
                  </>
                );
              }}
            />
          </div>

      {/* Main 3-Panel NotebookLM-Inspired Floating Studio */}
      <main className="flex-1 flex min-h-0 px-3 sm:px-4 pb-3 sm:pb-4 gap-3 overflow-hidden">
        {/* Panel 1: Dedicated Collapsible Sources Rail */}
        <div
          className={`${
            mobilePane === 'sources' ? 'flex' : 'hidden'
          } lg:flex flex-col min-h-0 shrink-0 w-full ${
            sourcesCollapsed ? 'lg:w-14' : 'lg:w-[272px] xl:w-[288px]'
          } transition-[width] duration-200`}
        >
          <SourcesPanel
            previews={localPreviews}
            loading={loadingSources}
            onChoosePages={choosePages}
            onClosePreview={id => {
              readingPositions.current.delete(id);
              invalidateCachedPdfDocument(activeWorkspaceId, id);
              setPreviews(prev => prev.filter(p => p.id !== id));
              if (viewerSourceId === id) {
                const fallback = localPreviews.find(p => p.id !== id)?.id ?? sources[0]?.id;
                setViewerSourceId(fallback ?? null);
                setViewerPage(fallback ? readingPositions.current.get(fallback) ?? 1 : 1);
                setActiveCitation(null);
              }
            }}
            sources={sources}
            isDemoWorkspace={isDemoWorkspace}
            isAuthPreview={isAuthPreview}
            selectedSourceIds={selectedSourceIds}
            activeViewerSourceId={viewerSourceId}
            quotaUsage={quotaUsage}
            collapsed={sourcesCollapsed}
            onToggleCollapse={handleToggleCollapseSources}
            onToggleSelectSource={handleToggleSelectSource}
            onSelectAllReady={handleSelectAllReady}
            onOpenSourceInViewer={handleOpenSourceInViewer}
            onOpenUploadModal={handleOpenUploadModal}
            onQuickDropUpload={async (file, docType) => {
              setUploadDraft({ file, docType });
              setUploadOnboarding(false);
              setUploadModalOpen(true);
            }}
            onRetrySource={handleRetrySource}
            onDeleteSource={async (id) => {
              const source = sources.find((item) => item.id === id);
              if (!source) return;
              setPendingDelete({
                title: 'Remove PDF?',
                description: `“${source.filename}” will be removed from this space. Saved citations may no longer open.`,
                remove: () => handleDeleteSource(id),
              });
            }}
            demoAccountAction={demoAccountAction}
            onPromptSignIn={handleOpenDemoAuthModal}
          />
        </div>

        {/* Panels 2 & 3: Resizable Center Study Studio + Right Archival PDF Viewer */}
        <div
          ref={splitContainerRef}
          className={`${
            mobilePane === 'sources' ? 'hidden lg:flex' : 'flex'
          } flex-1 min-w-0 min-h-0 overflow-hidden`}
        >
          {/* Panel 2: Center Study Studio (Chat | Curriculum Audit) with Lisse G2 Corners */}
          <div
            style={{ ['--studio-pane-width' as string]: `${studioWidthPct}%` }}
            className={`${
              mobilePane === 'studio' ? 'flex' : 'hidden'
            } lg:flex relative flex-col min-h-0 min-w-0 w-full lg:w-[var(--studio-pane-width)]`}
          >
            <Squircle
              as="section"
              radius={22}
              surface="panel"
              aria-label="Study studio"
              className="flex flex-col flex-1 min-h-0 min-w-0 bg-white dark:bg-[#050505] overflow-hidden"
            >
              {/* Studio Header: exact 52px horizon + concentric 10px inset (22px -> 12px -> 9px) */}
              <div className="h-[52px] px-2.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2 shrink-0 bg-white dark:bg-[#050505]">
                <DraggableSegmentedControl
                  value={studioTab}
                  options={STUDIO_TAB_OPTIONS}
                  onChange={setStudioTab}
                  role="tablist"
                  ariaLabel="Study workspace modes"
                  radius={12}
                  wellClassName="h-8 p-[3px] bg-[#EFEDE7] dark:bg-[#09090B] inline-flex items-center"
                  pillClassName="rounded-[9px] aura-brushed-trim"
                  buttonClassName="h-[26px] px-3 rounded-[9px] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D4943A]"
                  activeTextClassName="text-[#141518] dark:text-[#F4F4F5]"
                  inactiveTextClassName="text-[#71717A] dark:text-[#8E92A4] hover:text-[#27272A] dark:hover:text-[#D4D4D8]"
                  renderContent={(tab, active) => {
                    const Icon =
                      tab.value === 'chat' ? MessageSquare : BookOpenCheck;
                    return (
                      <>
                        <Icon
                          className={`w-3.5 h-3.5 ${
                            active ? 'text-[#A66A14] dark:text-[#E2A44D]' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span>{tab.label}</span>
                      </>
                    );
                  }}
                />

              </div>

            <div
              className={
                studioTab === 'chat'
                  ? 'flex flex-col flex-1 min-h-0'
                  : 'hidden'
              }
            >
              <Suspense fallback={<div className="flex-1 flex items-center justify-center text-xs text-[#71717A] dark:text-[#9CA3AF]">Loading chat…</div>}>
              <ChatPanel
                webAvailable={webAvailable && !isDemoWorkspace}
                pendingUpload={localPreviews.some(p => !p.localOnly)}
                previewOnly={localPreviews.some(p => p.localOnly)}
                loadingSources={loadingSources}
                onAddPdf={handleOpenUploadModal}
                onChoosePages={choosePages}
                previewId={(localPreviews.find(p => p.localOnly && p.id === viewerSourceId) ?? localPreviews.find(p => p.localOnly))?.id}
                theme={theme}
                workspaceId={activeWorkspaceId}
                workspaceName={activeWorkspace?.name ?? null}
                isDemoWorkspace={isDemoWorkspace}
                isAuthPreview={isAuthPreview}
                userFirstName={verifiedFirstName}
                sources={sources}
                selectedSourceIds={selectedSourceIds}
                conversations={conversations}
                activeConversationId={activeConversationId}
                messages={messages}
                isStreaming={isStreaming}
                streamStatus={streamStatus}
                streamError={streamError}
                onSelectConversation={handleSelectConversationVoid}
                onNewConversation={handleNewConversation}
                onDeleteConversation={async (id) => setPendingDelete({
                  title: 'Delete conversation?',
                  description: 'All messages in this conversation will be removed.',
                  remove: () => handleDeleteConversation(id),
                })}
                onDeleteUserMessage={async (id) => setPendingDelete({
                  title: 'Delete question?',
                  description: 'Your question will be removed from this conversation.',
                  remove: () => handleDeleteUserMessage(id),
                })}
                onSendQuestion={handleSendQuestion}
                preferredProvider={isDemoWorkspace ? 'default' : preferredProvider}
                allowWebSearch={!isDemoWorkspace && allowWebSearch}
                onChangePreferredProvider={setPreferredProvider}
                onToggleWebSearch={setAllowWebSearch}
                onRetryWithWebSearch={handleRetryWithWebSearch}
                onStopStreaming={handleStopStreaming}
                onCitationClick={handleCitationClick}
              />
              </Suspense>
            </div>

            {studioTab === 'audit' && (
              <Suspense fallback={null}>
                <CurriculumAuditPanel
                  isDemoWorkspace={isDemoWorkspace}
                  isAuthPreview={isAuthPreview}
                  sources={sources}
                  activeAudit={activeAudit}
                  loadingAudit={loadingAudit}
                  runningAudit={runningAudit}
                  auditError={auditError}
                  onRunAudit={handleRunAudit}
                  onCitationClick={handleCitationClick}
                  demoAccountAction={demoAccountAction}
                  onPromptSignIn={handleOpenDemoAuthModal}
                />
              </Suspense>
            )}
            </Squircle>
          </div>

          {/* Minimal Anodized Split-Pane Handle (Desktop only) */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize study studio and PDF viewer panes"
            tabIndex={0}
            onMouseDown={startResize}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') setStudioWidthPct((w) => Math.max(36, w - 3));
              if (e.key === 'ArrowRight') setStudioWidthPct((w) => Math.min(64, w + 3));
            }}
            className="hidden lg:flex w-3 shrink-0 cursor-col-resize items-center justify-center group focus-visible:outline-none"
          >
            <span
              aria-hidden="true"
              className="w-[4px] h-9 rounded-full aura-brushed-metal border border-black/[0.08] dark:border-white/[0.12] group-hover:h-12 group-hover:border-[#D4943A]/60 group-focus-visible:border-[#D4943A] transition-all duration-150"
            />
          </div>

          {/* Panel 3: Archival PDF.js Viewer */}
          <div
            className={`${
              mobilePane === 'pdf' ? 'flex' : 'hidden'
            } lg:flex flex-col flex-1 min-h-0 min-w-0`}
          >
            <Suspense fallback={<div className="flex-1 flex items-center justify-center rounded-[22px] bg-white dark:bg-[#050505] text-xs text-[#71717A] dark:text-[#9CA3AF]">Loading PDF viewer…</div>}>
            <PdfViewerPane
              apiClient={apiClient}
              workspaceId={activeWorkspaceId}
              sources={viewerSources}
              isAuthPreview={isAuthPreview}
              onChoosePages={choosePages}
              onOpenChat={() => { setStudioTab('chat'); setMobilePane('studio'); }}
              conversationId={activeConversationId}
              onCloudQuestion={!isStreaming && !apiClient.isOfflineDemo && !isDemoWorkspace
                ? handleCloudQuestion : undefined}
              localFile={localPreviews.find(p => p.id === viewerSourceId)?.file}
              activeSourceId={viewerSources.some(s => s.id === viewerSourceId) ? viewerSourceId : null}
              activePage={viewerPage}
              activeCitation={activeCitation}
              theme={theme}
              onSelectSource={handleViewerSelectSource}
              onPageChange={handleViewerPageChange}
              onClearCitation={handleClearCitation}
            />
            </Suspense>
          </div>
        </div>
      </main>
        </>
      )}

      {/* Modals surfaced strictly on demand */}
      {authModalOpen && (
        <Suspense fallback={<AuthModalFallback onClose={handleCloseAuthModal} />}>
          <AuthModal
            isOpen={authModalOpen}
            mode={authModalMode}
            onModeChange={handleAuthModeChange}
            isOfflineDemo={apiClient.isOfflineDemo}
            authMode={apiClient.getAuthMode?.() ?? 'managed'}
            emailPasswordEnabled={apiClient.isEmailPasswordEnabled?.() ?? true}
            googleSignInEnabled={googleSignInEnabled}
            emailVerificationEnabled={emailVerificationEnabled}
            verificationMode={verificationMode}
            verificationSending={verificationSending}
            verificationVerifying={verificationVerifying}
            verificationNotice={verificationNotice}
            passwordResetEnabled={passwordResetEnabled}
            passwordResetMode={passwordResetMode}
            passwordResetSending={passwordResetSending}
            passwordResetSubmitting={passwordResetSubmitting}
            passwordResetNotice={passwordResetNotice}
            preferEmailSignIn={authSnapshot.authModalSource === 'oauth_recovery'}
            verificationMessage={
              authState.status === 'verification_required' ? authState.message : null
            }
            onClose={handleCloseAuthModal}
            onSubmit={handleAuthSubmit}
            onGoogleIntent={() => coordinator.prepareGoogleOnIntent()}
            onGoogleSignIn={googleSignInEnabled ? handleGoogleSignIn : undefined}
            onCancelGoogleSignIn={googleSignInEnabled ? handleCancelGoogleSignIn : undefined}
            googlePopupState={googlePopup}
            googlePopupNotice={googlePopupNotice}
            onToggleVerificationMode={handleToggleVerificationMode}
            onSendVerificationCode={emailVerificationEnabled ? handleSendVerificationCode : undefined}
            onVerifyEmailCode={emailVerificationEnabled ? handleVerifyEmailCode : undefined}
            onTogglePasswordResetMode={handleTogglePasswordResetMode}
            onRequestPasswordResetCode={passwordResetEnabled ? handleRequestPasswordResetCode : undefined}
            onResetPasswordWithCode={passwordResetEnabled ? handleResetPasswordWithCode : undefined}
            onRetryAccountCheck={handleRetryAuthCheck}
          />
        </Suspense>
      )}

      {uploadModalOpen && (
        <Suspense fallback={null}>
          <UploadModal
            isOpen={uploadModalOpen}
            isOfflineDemo={apiClient.isOfflineDemo}
            workspaceName={activeWorkspace?.name ?? null}
            isOnboarding={uploadOnboarding}
            quotaUsage={quotaUsage}
            onClose={handleCloseUploadModal}
            prepare={prepare}
            initial={uploadDraft}
            onPreview={previewOnly}
            onUpload={handleUploadSource}
          />
        </Suspense>
      )}
    </div>
  );
}
