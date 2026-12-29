import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import {
  AlertCircle,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  FileSearch,
  ExternalLink,
  Globe,
  Lock,
  MessageSquarePlus,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  ActiveCitationTarget,
  ChatMessage,
  CitationItem,
  Conversation,
  PreferredProvider,
  RetrievalTraceItem,
  SourceDocument,
} from '../types/contracts';
import { DEMO_SUGGESTED_QUESTIONS } from '../api/mockAdapter';
import { getFirstName } from '../utils/displayName';
import { isSourceSearchable } from '../utils/validation';
import {
  detectSubjectArtwork,
  preloadArtworkPair,
} from '../utils/subjectArtwork';
import { RetrievalInspector } from './RetrievalInspector';
import { SculptureThinkingIndicator } from './SculptureThinkingIndicator';
import { Squircle } from './Squircle';
import { StudioLamp } from './StudioLamp';

/* Module-level immutable configs prevent ReactMarkdown & @lisse/react thrashing during 22ms streaming deltas */
const USER_BUBBLE_CORNERS = {
  topLeft: { radius: 18, smoothing: 0.65 },
  topRight: { radius: 5, smoothing: 0.65 },
  bottomLeft: { radius: 18, smoothing: 0.65 },
  bottomRight: { radius: 18, smoothing: 0.65 },
};
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkMath];
const MARKDOWN_REHYPE_PLUGINS = [rehypeKatex];
const MARKDOWN_COMPONENTS = {
  table: ({ children }: ComponentPropsWithoutRef<'table'>) => (
    <div className="overflow-x-auto -mx-1 px-1">
      <table>{children}</table>
    </div>
  ),
};

interface AssistantMessageCardProps {
  msg: ChatMessage;
  onCite: (citation: CitationItem) => void;
  onInspectChunk: (row: RetrievalTraceItem) => void;
}

const AssistantMessageCard = memo(function AssistantMessageCard({
  msg,
  onCite,
  onInspectChunk,
}: AssistantMessageCardProps) {
  const webFallback = msg.grounding_mode === 'web_fallback';
  const webCitations = webFallback
    ? (msg.web_citations_json ?? []).filter((citation) => /^https?:\/\//i.test(citation.url))
    : [];
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
      className="relative"
    >
      <Squircle
        as="article"
        radius={18}
        surface="card"
        className="bg-[#FAF9F7]/92 dark:bg-[#09090B]/84 backdrop-blur-md p-5"
      >
        {webFallback && (
          <div className="mb-3 flex items-center gap-2 rounded-lg bg-[#E2A44D]/14 px-3 py-2 text-xs font-medium text-[#8F5B12] dark:text-[#F6C87E]">
            <Globe className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Not in your uploaded sources · Answered via Web Search</span>
          </div>
        )}
        <div className="aura-prose min-w-0">
          <ReactMarkdown
            remarkPlugins={MARKDOWN_REMARK_PLUGINS}
            rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
            components={MARKDOWN_COMPONENTS}
          >
            {msg.content}
          </ReactMarkdown>
        </div>

        {/* Tactile Clickable Citation Chips */}
        {msg.citations_json.length > 0 && (
          <div className="mt-4 pt-3 border-t border-black/[0.06] dark:border-white/[0.06] space-y-2">
            <div className="text-[11px] font-medium text-[#71717A] dark:text-[#8E92A4]">
              Cited passages
            </div>
            <div className="flex flex-wrap gap-1.5">
              {msg.citations_json.map((citation) => (
                <button
                  key={`${msg.id}-${citation.chunk_id}`}
                  type="button"
                  onClick={() => onCite(citation)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-[#E2A44D]/12 dark:bg-[#E2A44D]/[0.11] text-[#8F5B12] dark:text-[#F6C87E] border border-[#D4943A]/25 hover:bg-[#E2A44D]/22 dark:hover:bg-[#E2A44D]/[0.2] hover:border-[#D4943A]/50 active:translate-y-[0.5px] shadow-[inset_0_1px_0_rgba(255,240,210,0.22)] transition-all focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#D4943A]"
                  title={`Jump to ${citation.source_name}, page ${citation.page_start}`}
                >
                  {citation.extraction_method === 'ocr' ? (
                    <FileSearch
                      className="w-3 h-3 shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <BookOpen
                      className="w-3 h-3 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span className="whitespace-nowrap">
                    [
                    {citation.source_name.length > 24
                      ? `${citation.source_name.slice(0, 24).trimEnd()}...`
                      : citation.source_name}
                    , p. {citation.page_start}]
                  </span>
                  {citation.extraction_method === 'ocr' && (
                    <span className="font-mono text-[10px] px-1 rounded bg-[#D4943A]/20 text-[#7A4B0B] dark:text-[#FDE6C4]">
                      OCR
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {webCitations.length > 0 && (
          <div className="mt-4 space-y-2 border-t border-black/[0.06] pt-3 dark:border-white/[0.06]">
            <div className="text-[11px] font-medium text-[#71717A] dark:text-[#8E92A4]">
              Web sources
            </div>
            <div className="flex flex-wrap gap-1.5">
              {webCitations.map((citation) => (
                <a
                  key={citation.url}
                  href={citation.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-[#D4943A]/25 bg-[#E2A44D]/12 px-2.5 py-1 text-xs font-medium text-[#8F5B12] hover:bg-[#E2A44D]/22 focus-visible:outline-2 focus-visible:outline-[#D4943A] dark:text-[#F6C87E]"
                >
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{citation.title || citation.url}</span>
                </a>
              ))}
            </div>
          </div>
        )}

        <RetrievalInspector
          items={msg.retrieval_trace_json}
          onInspectChunk={onInspectChunk}
        />
      </Squircle>
    </motion.div>
  );
});

interface ChatPanelProps {
  webAvailable: boolean;
  pendingUpload: boolean;
  previewOnly: boolean;
  previewId?: string;
  loadingSources: boolean;
  onAddPdf: () => void;
  onChoosePages: (id: string) => void;
  workspaceId?: string | null;
  theme: 'dark' | 'light';
  workspaceName: string | null;
  isDemoWorkspace: boolean;
  isAuthPreview?: boolean;
  userFirstName?: string | null;
  sources: SourceDocument[];
  /** null means all ready sources are included; array means explicit selection */
  selectedSourceIds: string[] | null;
  conversations: Conversation[];
  activeConversationId: string | null;
  messages: ChatMessage[];
  isStreaming: boolean;
  streamStatus: string | null;
  streamError: string | null;
  onSelectConversation: (conversationId: string) => void;
  onNewConversation: () => void;
  onDeleteConversation: (conversationId: string) => Promise<void>;
  onDeleteUserMessage: (messageId: string) => Promise<void>;
  onSendQuestion: (question: string) => Promise<void>;
  preferredProvider: PreferredProvider;
  allowWebSearch: boolean;
  onChangePreferredProvider: (provider: PreferredProvider) => void;
  onToggleWebSearch: (enabled: boolean) => void;
  onRetryWithWebSearch: (question: string) => Promise<void>;
  onStopStreaming: () => void;
  onCitationClick: (target: ActiveCitationTarget) => void;
}

const ANSWER_ENGINES = [
  { value: 'default', label: 'Auto' },
  { value: 'groq', label: 'Groq' },
  { value: 'gemini', label: 'Gemini' },
] as const;

function StudioSettings({
  webAvailable,
  isDemoWorkspace,
  isAuthPreview = false,
  preferredProvider,
  allowWebSearch,
  onChangePreferredProvider,
  onToggleWebSearch,
}: Pick<ChatPanelProps,
  'isDemoWorkspace' | 'isAuthPreview' | 'preferredProvider' | 'allowWebSearch'
  | 'webAvailable' | 'onChangePreferredProvider' | 'onToggleWebSearch'
>) {
  const [open, setOpen] = useState(false);
  const settingsId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Studio settings"
        aria-expanded={open}
        aria-controls={open ? settingsId : undefined}
        title="Studio settings"
        onClick={() => setOpen((value) => !value)}
        className="grid size-7 place-items-center rounded-lg text-[#52525B] dark:text-[#A1A1AA] hover:bg-black/[0.04] dark:hover:bg-white/[0.08] aria-expanded:bg-black/[0.06] dark:aria-expanded:bg-white/[0.1] focus-visible:outline-2 focus-visible:outline-[#D4943A]"
      >
        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-2 w-64 max-w-[calc(100vw-3rem)]">
          <Squircle
            id={settingsId}
            radius={15}
            surface="modal"
            role="region"
            aria-label="Studio settings"
            className="space-y-3 bg-[#FAF9F7] p-3 text-[#27272A] shadow-lg dark:bg-[#111113] dark:text-[#E4E4E7]"
          >
            <fieldset disabled={isDemoWorkspace || isAuthPreview} className="space-y-1.5 disabled:opacity-60">
              <legend className="font-semibold">Answer Engine</legend>
              <div className="grid grid-cols-3 gap-1 rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.06]">
                {ANSWER_ENGINES.map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={preferredProvider === value}
                    onClick={() => onChangePreferredProvider(value)}
                    className="rounded-md px-2 py-1.5 font-medium aria-pressed:bg-white aria-pressed:shadow-sm dark:aria-pressed:bg-white/[0.15] focus-visible:outline-2 focus-visible:outline-[#D4943A]"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </fieldset>
            {webAvailable && <div className="border-t border-black/[0.08] pt-2.5 dark:border-white/[0.08]">
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-semibold">Web Search Fallback</span>
                <button
                  type="button"
                  role="switch"
                  aria-label="Web Search Fallback"
                  aria-checked={allowWebSearch}
                  aria-describedby={`${settingsId}-web-hint`}
                  disabled={isDemoWorkspace}
                  onClick={() => onToggleWebSearch(!allowWebSearch)}
                  className="rounded-full bg-black/[0.06] px-2.5 py-1 font-medium dark:bg-white/[0.08] aria-checked:bg-[#E2A44D]/20 aria-checked:text-[#8F5B12] dark:aria-checked:text-[#F6C87E] disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-[#D4943A]"
                >
                  {allowWebSearch ? 'On' : 'Off'}
                </button>
              </div>
              <p id={`${settingsId}-web-hint`} className="mt-1 text-[11px] text-[#71717A] dark:text-[#A1A1AA]">
                Only searches the web when your uploaded PDFs lack evidence.
              </p>
            </div>}
            {(isDemoWorkspace || isAuthPreview) && (
              <p className="flex items-center gap-1.5 text-[11px] text-[#71717A] dark:text-[#A1A1AA]">
                <Lock className="size-3 shrink-0" aria-hidden="true" />
                {isAuthPreview
                  ? 'Q&A and answer engines are disabled in this preview.'
                  : 'Choose an answer engine in a personal space'}
              </p>
            )}
          </Squircle>
        </div>
      )}
    </div>
  );
}

export const ChatPanel = memo(function ChatPanel({
  webAvailable, pendingUpload, previewOnly, previewId, loadingSources, onAddPdf, onChoosePages,
  workspaceId,
  theme,
  workspaceName,
  isDemoWorkspace,
  isAuthPreview = false,
  userFirstName = null,
  sources,
  selectedSourceIds,
  conversations,
  activeConversationId,
  messages,
  isStreaming,
  streamStatus,
  streamError,
  onSelectConversation,
  onNewConversation,
  onDeleteConversation,
  onDeleteUserMessage,
  onSendQuestion,
  preferredProvider,
  allowWebSearch,
  onChangePreferredProvider,
  onToggleWebSearch,
  onRetryWithWebSearch,
  onStopStreaming,
  onCitationClick,
}: ChatPanelProps) {
  const [input, setInput] = useState('');
  const [composerFocused, setComposerFocused] = useState(false);
  const [artworkErrorDomain, setArtworkErrorDomain] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Clear unsent composer draft when switching workspaces
  useEffect(() => {
    setInput('');
  }, [workspaceId, activeConversationId]);

  // Smoothly auto-size multi-line composer up to 128px (fixes Shift+Enter / long prompt clipping)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, 128);
    el.style.height = `${Math.max(32, nextHeight)}px`;
    el.style.overflowY = el.scrollHeight > 128 ? 'auto' : 'hidden';
  }, [input]);

  const subjectArtwork = useMemo(
    () =>
      detectSubjectArtwork({
        workspaceName,
        sources,
        messages,
      }),
    [workspaceName, sources, messages],
  );

  const artworkAvailable = artworkErrorDomain !== subjectArtwork.domain;
  const hasMessages = messages.length > 0;
  const isDark = theme === 'dark';
  const minimalSuggestions = isDemoWorkspace ? DEMO_SUGGESTED_QUESTIONS.slice(0, 2) : [
    { id: 'overview', label: 'Explain the main concepts in my sources' },
    { id: 'review', label: 'Quiz me on the key ideas' },
  ];

  // Retain & decode both theme lighting twins + study lamp in GPU cache (0ms Light <-> Dark toggle)
  useEffect(() => {
    preloadArtworkPair(subjectArtwork);
  }, [subjectArtwork]);

  const lastUserIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return i;
    }
    return -1;
  }, [messages]);

  const userMessageCount = messages.reduce(
    (count, m) => (m.role === 'user' ? count + 1 : count),
    0,
  );
  const isFirstTurnStreaming = isStreaming && userMessageCount === 1;
  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  const hasStreamingAnswerText = Boolean(
    isStreaming &&
      lastMsg &&
      lastMsg.role === 'assistant' &&
      lastMsg.content.length > 0,
  );

  const readySources = sources.filter((s) => isSourceSearchable(s));
  const activeSourceCount =
    selectedSourceIds === null
      ? readySources.length
      : selectedSourceIds.filter((id) => readySources.some((r) => r.id === id))
          .length;
  const canUseWebOnly = webAvailable && allowWebSearch && readySources.length === 0;
  const pending = pendingUpload || sources.some(s => ['pending', 'parsing', 'indexing'].includes(s.status));
  const failedScan = sources.find(s => s.status === 'failed' && s.error_code === 'OCR_PAGE_LIMIT_EXCEEDED');
  const unreadable = sources.some(s => s.status === 'failed' && s.error_code === 'NO_READABLE_TEXT');
  const partial = readySources.find(s => s.status !== 'ready' && (!selectedSourceIds || selectedSourceIds.includes(s.id)));
  const rangeId = previewId ?? failedScan?.id;
  const emptyTitle = loadingSources ? 'Opening your space…'
    : isAuthPreview ? 'Q&A unavailable in preview'
    : readySources.length ? 'Select a PDF to chat'
    : pending ? 'Preparing your PDF for chat'
    : rangeId ? (previewOnly ? 'Reading on this device' : 'Choose pages to study')
    : canUseWebOnly ? 'Ask the web' : unreadable ? 'No readable text found' : 'Add a PDF to start';
  const emptyHint = loadingSources ? 'Checking your sources…'
    : isAuthPreview
      ? isDemoWorkspace
        ? 'No sample PDFs are loaded. Uploads, Q&A, and audits are disabled.'
        : 'Use this space to test sign-in. Uploads, Q&A, and audits are disabled.'
    : readySources.length ? 'Select a source in the Sources panel.'
    : pending ? canUseWebOnly ? 'Web is on. Until pages are available, answers will use web sources.'
      : 'Read now or draft a question. You can send it as soon as the first pages are searchable.'
    : rangeId ? 'Choose a section for chat with citations. Each upload supports up to 40 scanned pages.'
    : canUseWebOnly ? 'Answers will use web sources.'
    : unreadable ? 'Try a clearer scan or choose different pages from the original PDF.'
    : 'Chat uses your selected documents and links answers to their pages.';
  const canChat = !isAuthPreview && (activeSourceCount > 0 || canUseWebOnly);
  const safeFirstName = !isDemoWorkspace && !loadingSources
    ? getFirstName({ name: userFirstName, email: null })
    : null;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isStreaming, streamStatus]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isStreaming || !canChat) return;
    setInput('');
    await onSendQuestion(trimmed);
  };

  const handleCite = useCallback(
    (c: CitationItem) => {
      onCitationClick({
        source_id: c.source_id,
        source_name: c.source_name,
        page_start: c.page_start,
        page_end: c.page_end,
        excerpt: c.excerpt,
        extraction_method: c.extraction_method,
        chunk_id: c.chunk_id,
        triggered_at: Date.now(),
      });
    },
    [onCitationClick],
  );

  const handleInspectChunk = useCallback(
    (row: RetrievalTraceItem) => {
      const matchedSource = sources.find((s) => s.filename === row.source_name);
      if (!matchedSource) return;
      onCitationClick({
        source_id: matchedSource.id,
        source_name: matchedSource.filename,
        page_start: row.page_start,
        page_end: row.page_start,
        excerpt: '',
        extraction_method: row.extraction_method,
        chunk_id: row.chunk_id,
        triggered_at: Date.now(),
      });
    },
    [sources, onCitationClick],
  );

  return (
    <div className="relative flex flex-col flex-1 min-h-0 overflow-hidden bg-[#FAF9F6] dark:bg-black">
      {/* Minimal Inline Session Strip */}
      <div className="relative z-20 h-10 px-4 flex items-center justify-between gap-2 text-xs shrink-0 border-b border-black/[0.05] dark:border-white/[0.06] bg-white/75 dark:bg-black/75 backdrop-blur-md">
        {isDemoWorkspace ? (
          <div className="flex items-center gap-2 text-[11px] min-w-0">
            <span
              className="font-medium text-[#8F5B12] dark:text-[#E2A44D]/90 truncate"
              title={`Detected subject artwork: ${subjectArtwork.label} (${subjectArtwork.motif})`}
            >
              {subjectArtwork.label}
            </span>
            <span className="hidden lg:inline text-black/20 dark:text-white/20" aria-hidden="true">
              ·
            </span>
            <span className="hidden lg:inline text-[#71717A] dark:text-[#7F8494] truncate">
              Demo session
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-2 min-w-0">
            <label htmlFor="conversation-select" className="sr-only">
              Select conversation
            </label>
            <select
              id="conversation-select"
              value={activeConversationId ?? ''}
              onChange={(e) => {
                if (e.target.value) onSelectConversation(e.target.value);
              }}
              className="min-w-0 max-w-[180px] text-xs font-medium text-[#27272A] dark:text-[#E4E4E7] bg-transparent hover:bg-black/[0.04] dark:hover:bg-white/[0.07] rounded-lg px-2 py-1 focus:outline-none truncate cursor-pointer"
            >
              {conversations.length === 0 ? (
                <option value="" className="dark:bg-[#0A0A0B]">
                  New conversation
                </option>
              ) : (
                <>
                  {!activeConversationId && (
                    <option value="" className="dark:bg-[#0A0A0B]">
                      New conversation
                    </option>
                  )}
                  {conversations.map((conv) => (
                    <option
                      key={conv.id}
                      value={conv.id}
                      className="dark:bg-[#0A0A0B]"
                    >
                      {conv.title}
                    </option>
                  ))}
                </>
              )}
            </select>
            {activeConversationId && (
              <button
                type="button"
                onClick={() => void onDeleteConversation(activeConversationId)}
                aria-label="Delete active conversation"
                title="Delete conversation"
                className="p-1 text-[#71717A] hover:text-red-500 rounded-md transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onNewConversation}
            aria-label="New Chat"
            disabled={isStreaming || isAuthPreview}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white hover:bg-black/[0.04] dark:hover:bg-white/[0.08] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-40"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden min-[375px]:inline">New Chat</span>
          </button>
          <StudioSettings webAvailable={webAvailable}
            key={workspaceId}
            isDemoWorkspace={isDemoWorkspace}
            isAuthPreview={isAuthPreview}
            preferredProvider={preferredProvider}
            allowWebSearch={allowWebSearch}
            onChangePreferredProvider={onChangePreferredProvider}
            onToggleWebSearch={onToggleWebSearch}
          />
        </div>
      </div>

      {/* Chat Body Stage with Architectural Study Lamp & Non-Overlapping Subject Sculpture */}
      <LayoutGroup id="aura-chat-stage">
      <div className="relative flex-1 flex flex-col min-h-0 overflow-hidden">
        {/* Architectural Dome Study Lamp (switches ON in Dark Mode, retracts cleanly when chat starts) */}
        <StudioLamp isOn={isDark} dimmed={hasMessages} />

        {/* Reading & Conversation Stage (Zero-scroll centered composition when empty; scrollable once chat begins) */}
        <div
          className={`relative z-10 flex-1 min-h-0 px-4 sm:px-6 flex flex-col ${
            hasMessages
              ? 'overflow-y-auto py-4'
              : 'overflow-y-auto py-2 sm:py-3'
          }`}
        >
          {messages.length === 0 ? (
            <div className="flex-1 min-h-0 flex flex-col items-center text-center max-w-[420px] w-full mx-auto">
              {/* Generous breathing clearance beneath the StudyLamp dome rim (capped so sculpture stays in the warm light cone) */}
              <div
                aria-hidden="true"
                className="w-full shrink-0 h-[clamp(68px,10.8vh,108px)]"
              />

              {/* Unobstructed 3D Subject Sculpture (pixel-locked 1:1 light/dark twins; morphs smoothly into thinking slot on first prompt) */}
              <div
                aria-hidden="true"
                data-testid="chat-subject-artwork"
                data-subject={subjectArtwork.domain}
                className="flex-1 min-h-[110px] [@media(max-height:640px)]:min-h-[72px] max-h-[268px] w-full flex items-center justify-center select-none pointer-events-none"
              >
                <motion.div
                  layoutId="aura-subject-sculpture"
                  transition={{
                    layout: {
                      type: 'spring',
                      stiffness: 185,
                      damping: 23,
                      mass: 0.92,
                    },
                  }}
                  className="relative h-full max-h-[clamp(134px,30vh,258px)] max-w-full aspect-square shrink-0"
                  style={{
                    maskImage:
                      'radial-gradient(closest-side circle at 50% 46%, black 0%, black 56%, rgba(0,0,0,0.58) 78%, transparent 98%)',
                    WebkitMaskImage:
                      'radial-gradient(closest-side circle at 50% 46%, black 0%, black 56%, rgba(0,0,0,0.58) 78%, transparent 98%)',
                  }}
                >
                  {artworkAvailable ? (
                    <>
                      {/* Both lighting twins stay permanently mounted & GPU-decoded for instant 0ms Light <-> Dark switches */}
                      <motion.img
                        src={subjectArtwork.imagePath}
                        alt=""
                        loading="eager"
                        decoding="sync"
                        fetchPriority="high"
                        referrerPolicy="no-referrer"
                        onError={() => setArtworkErrorDomain(subjectArtwork.domain)}
                        initial={false}
                        animate={{
                          opacity: isDark ? 1 : 0,
                          filter: isDark
                            ? 'brightness(1.02) contrast(1.05) saturate(1.04)'
                            : 'brightness(0.32) contrast(1.14) saturate(0.84)',
                        }}
                        transition={{
                          opacity: { duration: 0 },
                          filter: isDark
                            ? { delay: 0.02, duration: 0.22, ease: [0.22, 1, 0.36, 1] }
                            : { duration: 0 },
                        }}
                        style={{
                          visibility: isDark ? 'visible' : 'hidden',
                        }}
                        className="absolute inset-0 w-full h-full object-cover mix-blend-screen"
                      />
                      <img
                        src={subjectArtwork.lightImagePath}
                        alt=""
                        loading="eager"
                        decoding="sync"
                        fetchPriority="high"
                        referrerPolicy="no-referrer"
                        onError={() => setArtworkErrorDomain(subjectArtwork.domain)}
                        className="absolute inset-0 w-full h-full object-cover mix-blend-multiply"
                        style={{
                          opacity: isDark ? 0 : 1,
                          visibility: isDark ? 'hidden' : 'visible',
                          filter: 'brightness(1.055) contrast(1.05)',
                        }}
                      />
                    </>
                  ) : (
                    <div className="w-full h-full bg-[radial-gradient(circle_at_50%_40%,rgba(226,164,77,0.12),transparent_65%)]" />
                  )}
                </motion.div>
              </div>

              {/* Clean High-Contrast Typography & Suggestions Tightly Anchored Beneath Sculpture */}
              <div className="w-full -mt-3 sm:-mt-2.5 space-y-2.5 sm:space-y-3 shrink-0 pb-1">
                <div className="space-y-0.5 min-w-0">
                  {safeFirstName && (
                    <p
                      data-testid="chat-welcome-name"
                      className="text-[11px] font-medium tracking-wide text-[#8F5B12] dark:text-[#E2A44D]/90 truncate max-w-full"
                    >
                      Ready to study,{' '}
                      <span className="font-serif italic text-[13px]">
                        {safeFirstName}?
                      </span>
                    </p>
                  )}
                  <h2 className="font-serif text-[25px] sm:text-[29px] leading-[1.1] font-medium tracking-tight text-[#111215] dark:text-[#FAFAFA] text-balance">
                    {!isAuthPreview && activeSourceCount ? 'Ask your sources' : emptyTitle}
                  </h2>
                  <p className="text-sm mt-2 text-[#52525B] dark:text-[#A1A1AA] text-balance">
                    {!isAuthPreview && activeSourceCount ? partial
                      ? `Searching ${partial.extraction_summary.indexed_pages} of ${partial.total_pages} pages while processing continues.`
                      : `Answers cite your selected ${activeSourceCount === 1 ? 'PDF' : 'PDFs'}.`
                      : emptyHint}
                  </p>
                </div>
                {!loadingSources && !isDemoWorkspace && !isAuthPreview && !readySources.length && !pending && (
                  <button type="button" className="rounded-xl bg-[#E2A44D] text-[#18130C] px-4 py-2.5 text-sm font-semibold"
                    onClick={() => rangeId ? onChoosePages(rangeId) : onAddPdf()}>
                    {rangeId ? 'Choose pages' : 'Add PDF'}
                  </button>
                )}
                <div className="flex flex-col items-stretch gap-2 w-full">
                  {!isAuthPreview && activeSourceCount > 0 && minimalSuggestions.map((item) => (
                    <div key={item.id} className="relative">
                      <Squircle
                        as="button"
                        radius={12}
                        surface="keycap"
                        type="button"
                        data-testid="chat-suggestion-btn"
                        disabled={isStreaming || activeSourceCount === 0}
                        onClick={() => void onSendQuestion(item.label)}
                        className="group w-full text-left px-3.5 py-2.5 bg-white dark:bg-[#0B0B0E] hover:bg-[#FFFFFF] dark:hover:bg-[#141418] active:translate-y-[0.5px] transition-transform flex items-center justify-between gap-3 disabled:opacity-40"
                      >
                        <span className="text-xs font-medium text-[#141518] dark:text-[#E4E4E7] truncate">
                          {item.label}
                        </span>
                        <ArrowUpRight
                          className="w-3.5 h-3.5 text-[#71717A] dark:text-[#71717A] group-hover:text-[#A66A14] dark:group-hover:text-[#E2A44D] shrink-0 transition-colors"
                          aria-hidden="true"
                        />
                      </Squircle>
                    </div>
                  ))}
                </div>
              </div>

              {/* Subtle bottom optical cushion on taller viewports */}
              <div
                aria-hidden="true"
                className="flex-1 min-h-0 max-h-[42px]"
              />
            </div>
          ) : (
            <div className="max-w-2xl w-full mx-auto space-y-6 pb-4 pt-1">
            {messages.map((msg, msgIndex) => {
              if (msg.role === 'user') {
                const isLatestUserTurn = msgIndex === lastUserIndex;
                return (
                  <div key={msg.id} className="space-y-3">
                    <motion.div
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.16 }}
                      className="flex justify-end group"
                    >
                      <div className="relative max-w-[85%]">
                        <Squircle
                          as="div"
                          corners={USER_BUBBLE_CORNERS}
                          surface="solid"
                          className="bg-[#141518] dark:bg-[#161618]/90 backdrop-blur-md text-white dark:text-[#F4F4F5] px-4 py-2.5 text-[13.5px] leading-relaxed"
                        >
                          <p className="whitespace-pre-wrap">{msg.content}</p>
                          {!isDemoWorkspace && activeConversationId && (
                            <button
                              type="button"
                              onClick={() => void onDeleteUserMessage(msg.id)}
                              aria-label="Delete your message"
                              title="Delete user message (assistant responses remain for citation integrity)"
                              className="mt-1.5 text-[11px] text-white/55 hover:text-white inline-flex items-center gap-1 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                            >
                              <Trash2 className="w-3 h-3" aria-hidden="true" />
                              Remove prompt
                            </button>
                          )}
                        </Squircle>
                      </div>
                    </motion.div>

                    {/* Stationary Thinking Anchor directly below latest user prompt so the shared-element sculpture never lags or collides with streaming prose */}
                    {isLatestUserTurn && (
                      <AnimatePresence>
                        {isStreaming && (
                          <SculptureThinkingIndicator
                            key="aura-sculpture-thinking"
                            artwork={subjectArtwork}
                            isDark={isDark}
                            artworkAvailable={artworkAvailable}
                            useSharedMorph={isFirstTurnStreaming}
                            compact={hasStreamingAnswerText}
                            pipelineHint={streamStatus}
                          />
                        )}
                      </AnimatePresence>
                    )}
                  </div>
                );
              }

              // Honest Abstention Card
              if (msg.abstained && msg.grounding_mode !== 'web_fallback') {
                const previous = messages[msgIndex - 1];
                const precedingUserPrompt =
                  msg.original_question?.trim() ||
                  (previous?.role === 'user' ? previous.content.trim() : '') ||
                  null;
                const question = msg.rewritten_question?.trim() || precedingUserPrompt;
                return (
                  <motion.div
                    key={msg.id}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18 }}
                    className="relative"
                  >
                    <Squircle
                      as="article"
                      radius={18}
                      surface="danger"
                      aria-label="Abstention notice"
                      className="bg-red-500/[0.05] dark:bg-red-500/[0.07] p-4 sm:p-5 space-y-2.5"
                    >
                    <div className="flex items-start gap-3">
                      <ShieldAlert
                        className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-red-800 dark:text-red-300">
                            Abstained — Insufficient Evidence
                          </span>
                          {msg.abstention_reason && (
                            <span className="font-mono text-[10px] text-red-700/75 dark:text-red-300/75">
                              {msg.abstention_reason}
                            </span>
                          )}
                        </div>
                        <p className="text-sm text-[#27272A] dark:text-[#E4E4E7] leading-relaxed">
                          {msg.content}
                        </p>
                        <p className="text-xs text-[#71717A] dark:text-[#9CA3AF]">
                          Enable additional sources in the Sources rail or upload notes
                          covering this topic.
                        </p>
                        {webAvailable && question && (
                          <button
                            type="button"
                            disabled={isStreaming || activeSourceCount === 0}
                            onClick={() => void onRetryWithWebSearch(question)}
                            className="mt-1 inline-flex items-center gap-1.5 rounded-lg border border-[#D4943A]/30 px-2.5 py-1.5 text-xs font-medium text-[#8F5B12] hover:bg-[#E2A44D]/12 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[#D4943A] dark:text-[#F6C87E]"
                          >
                            <Globe className="size-3.5" aria-hidden="true" />
                            Search the web instead
                          </button>
                        )}
                      </div>
                    </div>

                    <RetrievalInspector
                      items={msg.retrieval_trace_json}
                      onInspectChunk={handleInspectChunk}
                    />
                    </Squircle>
                  </motion.div>
                );
              }

              // Hide empty assistant placeholder until the first token arrives so no blank card flashes
              if (!msg.content && !msg.abstained) {
                return null;
              }

              // Editorial Grounded Assistant Response (memoized so historical messages do zero Markdown/KaTeX work during streaming)
              return (
                <AssistantMessageCard
                  key={msg.id}
                  msg={msg}
                  onCite={handleCite}
                  onInspectChunk={handleInspectChunk}
                />
              );
            })}

            {streamError && (
              <div
                role="alert"
                className="px-4 py-3 bg-red-500/10 border border-red-500/25 rounded-xl flex items-start gap-2 text-xs text-red-700 dark:text-red-300"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{streamError}</span>
              </div>
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Floating Concentric Glass Composer (12px panel inset -> 14px G2 well -> 6px pad -> 8px G2 button) */}
      <form
        onSubmit={handleSubmit}
        className="relative z-10 px-3 pb-3 pt-2 shrink-0"
      >
        <div className="w-full relative">
          <Squircle
            as="div"
            radius={14}
            surface="well"
            highlighted={composerFocused}
            className="flex items-end gap-2.5 bg-[#F4F2EC]/95 dark:bg-[#08080A]/92 backdrop-blur-md py-1.5 pr-1.5 pl-3.5 transition-colors"
          >
            <label htmlFor="chat-question-input" className="sr-only">
              {isAuthPreview
                ? 'Q&A is disabled in this preview'
                : 'Ask a question about your selected PDF sources'}
            </label>
            <textarea
              ref={textareaRef}
              id="chat-question-input"
              rows={1}
              value={input}
              disabled={!canChat && (isAuthPreview || !pending)}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder={
                isAuthPreview
                  ? 'Q&A is disabled in this preview'
                  : activeSourceCount > 0
                    ? 'Ask your sources…'
                    : canUseWebOnly
                      ? 'Ask the web…'
                      : pending ? 'Draft your question…'
                        : readySources.length ? 'Select a PDF to chat…' : rangeId ? 'Upload pages to chat…' : 'Add a PDF to chat…'
              }
              className="block flex-1 min-w-0 min-h-[32px] max-h-32 resize-none overflow-hidden bg-transparent py-[6px] px-0 text-[13.5px] leading-[20px] text-[#141518] dark:text-[#F4F4F5] placeholder:text-[#8E92A4] focus:outline-none"
            />

            <div className="h-8 flex items-center gap-2 shrink-0">
              {webAvailable && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={allowWebSearch}
                  aria-label="Search web sources when PDFs are processing or lack evidence"
                  onClick={() => onToggleWebSearch(!allowWebSearch)}
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-1 text-[10px] font-medium transition-colors cursor-pointer ${
                    allowWebSearch
                      ? 'bg-[#E2A44D]/18 text-[#8F5B12] dark:text-[#F6C87E]'
                      : 'bg-black/[0.04] text-[#71717A] hover:text-[#141518] dark:bg-white/[0.06] dark:text-[#9CA3AF] dark:hover:text-white'
                  }`}
                >
                  <Globe className="size-3" aria-hidden="true" />
                  Web
                </button>
              )}
              {activeSourceCount > 0 && <span className="hidden xl:inline font-mono text-[11px] leading-none text-[#71717A] dark:text-[#8E92A4] tabular-nums whitespace-nowrap">
                {activeSourceCount} {activeSourceCount === 1 ? 'source' : 'sources'}
              </span>}

              {isStreaming ? (
                <Squircle
                  as="button"
                  radius={8}
                  type="button"
                  onClick={onStopStreaming}
                  aria-label="Stop generating response"
                  className="h-8 w-8 bg-black/10 dark:bg-white/10 text-[#141518] dark:text-white flex items-center justify-center hover:bg-black/15 dark:hover:bg-white/15 active:translate-y-[0.5px] transition-all"
                >
                  <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                </Squircle>
              ) : (
                <Squircle
                  as="button"
                  radius={8}
                  type="submit"
                  disabled={!input.trim() || !canChat}
                  aria-label="Send question"
                  className="h-8 w-8 text-white dark:text-[#111215] flex items-center justify-center aura-send-btn transition-all disabled:opacity-30"
                >
                  <ArrowUp className="w-4 h-4" aria-hidden="true" />
                </Squircle>
              )}
            </div>
          </Squircle>
        </div>
      </form>
      </div>
      </LayoutGroup>
    </div>
  );
});
