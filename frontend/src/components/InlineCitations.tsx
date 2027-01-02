import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  AlertTriangle,
  BookOpen,
  ExternalLink,
  FileSearch,
  Globe,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { CitationItem, GroundingMode } from '../types/contracts';
import {
  buildGroupAriaLabel,
  createRemarkInlineCitations,
  extractSafeHttpUrl,
  formatChipLabel,
  prepareMessageCitations,
  resolveKeysFromPrepared,
  type ChatMessageLike,
  type NormalizedCitation,
  type PreparedMessageCitations,
} from '../utils/inlineCitations';

const MARKDOWN_REHYPE_PLUGINS = [rehypeKatex];
const BLOCK_MODEL_URL = () => '';
const POPOVER_MARGIN = 12;
const POPOVER_GAP = 6;
const POPOVER_WIDTH = 340;
const POPOVER_ESTIMATED_MAX_HEIGHT = 320;

export interface PopoverRect {
  top: number;
  left: number;
  bottom: number;
  width: number;
}

export interface PopoverPosition {
  top: number;
  left: number;
  width: number;
  placement: 'bottom' | 'top';
}

export function computePopoverPosition(
  trigger: PopoverRect,
  viewport: { width: number; height: number },
  estimatedHeight = POPOVER_ESTIMATED_MAX_HEIGHT,
): PopoverPosition {
  const width = Math.max(220, Math.min(POPOVER_WIDTH, viewport.width - POPOVER_MARGIN * 2));
  const spaceBelow = viewport.height - trigger.bottom - POPOVER_MARGIN;
  const spaceAbove = trigger.top - POPOVER_MARGIN;
  const placement: 'bottom' | 'top' =
    spaceBelow >= Math.min(estimatedHeight, 220) || spaceBelow >= spaceAbove ? 'bottom' : 'top';

  const rawTop =
    placement === 'bottom'
      ? trigger.bottom + POPOVER_GAP
      : trigger.top - POPOVER_GAP - estimatedHeight;
  const maxTop = Math.max(POPOVER_MARGIN, viewport.height - POPOVER_MARGIN - estimatedHeight);
  const top = Math.min(Math.max(POPOVER_MARGIN, rawTop), maxTop);

  const rawLeft = trigger.left;
  const maxLeft = Math.max(POPOVER_MARGIN, viewport.width - POPOVER_MARGIN - width);
  const left = Math.min(Math.max(POPOVER_MARGIN, rawLeft), maxLeft);

  return { top, left, width, placement };
}

export function getNextFocusableIndex(
  key: string,
  currentIndex: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowDown':
      return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
    case 'ArrowUp':
      return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

export interface GroundingBadgeProps {
  groundingKind: GroundingMode;
  isLegacyFormat?: boolean;
  pdfCount?: number;
  webCount?: number;
}

export function GroundingBadge({
  groundingKind,
  isLegacyFormat = false,
  pdfCount = 0,
  webCount = 0,
}: GroundingBadgeProps) {
  if (groundingKind === 'general') {
    return (
      <div
        role="note"
        aria-label="Unverified general knowledge answer"
        className="mb-3 flex items-start gap-2 rounded-lg border border-[#B7791F]/28 bg-[#B7791F]/[0.09] px-3 py-2 text-xs text-[#7A4D0D] dark:border-[#E2A44D]/28 dark:bg-[#E2A44D]/[0.12] dark:text-[#F4CA86]"
      >
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 leading-snug">
          <span className="font-semibold">General knowledge · Unverified</span>
          <span className="ml-1.5 opacity-85">
            No supporting citations. Check important details.
          </span>
        </div>
      </div>
    );
  }

  if (groundingKind === 'mixed') {
    return (
      <div className="mb-3 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-[#35697E]/25 bg-gradient-to-r from-[#2F6F65]/[0.09] to-[#3B6496]/[0.09] px-2.5 py-1.5 text-[11.5px] font-medium text-[#1F3A42] dark:border-[#7BA5D9]/28 dark:from-[#5FB3A4]/[0.13] dark:to-[#7BA5D9]/[0.13] dark:text-[#D1E4EB]">
        <BookOpen className="size-3.5 shrink-0 text-[#2F6F65] dark:text-[#8FD1C5]" aria-hidden="true" />
        <span aria-hidden="true" className="opacity-45">+</span>
        <Globe className="size-3.5 shrink-0 text-[#3B6496] dark:text-[#9FC2EC]" aria-hidden="true" />
        <span>Uploaded sources + Web</span>
        {isLegacyFormat && (
          <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#52525B] dark:bg-white/[0.1] dark:text-[#C4C4CC]">
            Earlier format
          </span>
        )}
      </div>
    );
  }

  if (groundingKind === 'web_fallback') {
    return (
      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-[#3B6496]/25 bg-[#3B6496]/[0.09] px-3 py-2 text-xs font-medium text-[#26466E] dark:border-[#7BA5D9]/28 dark:bg-[#7BA5D9]/[0.12] dark:text-[#AFCBED]">
        <Globe className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Not in your uploaded sources · Web search</span>
        {isLegacyFormat && (
          <span className="rounded bg-[#3B6496]/12 px-1.5 py-0.5 text-[10px] font-medium text-[#26466E] dark:bg-[#7BA5D9]/20 dark:text-[#D3E4F8]">
            Earlier format
          </span>
        )}
      </div>
    );
  }

  if (groundingKind === 'web') {
    return (
      <div className="mb-3 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-[#3B6496]/25 bg-[#3B6496]/[0.09] px-2.5 py-1.5 text-[11.5px] font-medium text-[#26466E] dark:border-[#7BA5D9]/28 dark:bg-[#7BA5D9]/[0.12] dark:text-[#AFCBED]">
        <Globe className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Web search</span>
        {isLegacyFormat && (
          <span className="rounded bg-[#3B6496]/12 px-1.5 py-0.5 text-[10px] font-medium text-[#26466E] dark:bg-[#7BA5D9]/20 dark:text-[#D3E4F8]">
            Earlier format
          </span>
        )}
      </div>
    );
  }

  if (groundingKind === 'abstained') {
    return (
      <div className="mb-3 flex items-center gap-2 rounded-lg border border-red-500/25 bg-red-500/[0.06] px-3 py-2 text-xs font-medium text-red-800 dark:text-red-300">
        <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Insufficient evidence in selected sources</span>
      </div>
    );
  }

  // If grounding_mode was 'sources' (or omitted) on an older answer that carried web citations too
  if (isLegacyFormat && pdfCount > 0 && webCount > 0) {
    return (
      <div className="mb-3 inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-[#35697E]/25 bg-gradient-to-r from-[#2F6F65]/[0.09] to-[#3B6496]/[0.09] px-2.5 py-1.5 text-[11.5px] font-medium text-[#1F3A42] dark:border-[#7BA5D9]/28 dark:from-[#5FB3A4]/[0.13] dark:to-[#7BA5D9]/[0.13] dark:text-[#D1E4EB]">
        <BookOpen className="size-3.5 shrink-0 text-[#2F6F65] dark:text-[#8FD1C5]" aria-hidden="true" />
        <Globe className="size-3.5 shrink-0 text-[#3B6496] dark:text-[#9FC2EC]" aria-hidden="true" />
        <span>Sources + Web</span>
        <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#52525B] dark:bg-white/[0.1] dark:text-[#C4C4CC]">
          Earlier format
        </span>
      </div>
    );
  }

  return null;
}

export interface InlineCitationGroupProps {
  items: readonly NormalizedCitation[];
  onCite: (citation: CitationItem) => void;
  isLegacyFormat?: boolean;
  defaultOpen?: boolean;
}

function getChipTone(items: readonly NormalizedCitation[]): {
  kind: 'pdf' | 'web' | 'mixed';
  className: string;
} {
  let hasPdf = false;
  let hasWeb = false;
  for (const item of items) {
    if (item.kind === 'pdf') hasPdf = true;
    else hasWeb = true;
  }
  if (hasPdf && hasWeb) {
    return {
      kind: 'mixed',
      className:
        'bg-gradient-to-r from-[#2F6F65]/[0.10] via-[#35697E]/[0.08] to-[#3B6496]/[0.10] dark:from-[#5FB3A4]/[0.14] dark:via-[#6EADC0]/[0.11] dark:to-[#7BA5D9]/[0.14] text-[#1F3A42] dark:text-[#D1E4EB] border-[#35697E]/28 dark:border-[#7BA5D9]/30 hover:border-[#35697E]/48 dark:hover:border-[#7BA5D9]/50 focus-visible:outline-[#35697E] dark:focus-visible:outline-[#8FB4E0]',
    };
  }
  if (hasWeb) {
    return {
      kind: 'web',
      className:
        'bg-[#3B6496]/[0.09] dark:bg-[#7BA5D9]/[0.13] text-[#26466E] dark:text-[#AFCBED] border-[#3B6496]/25 dark:border-[#7BA5D9]/28 hover:bg-[#3B6496]/[0.16] dark:hover:bg-[#7BA5D9]/[0.21] hover:border-[#3B6496]/42 dark:hover:border-[#7BA5D9]/45 focus-visible:outline-[#3B6496] dark:focus-visible:outline-[#8FB4E0]',
    };
  }
  return {
    kind: 'pdf',
    className:
      'bg-[#2F6F65]/[0.09] dark:bg-[#5FB3A4]/[0.13] text-[#1D4E46] dark:text-[#9FD8CD] border-[#2F6F65]/25 dark:border-[#5FB3A4]/28 hover:bg-[#2F6F65]/[0.16] dark:hover:bg-[#5FB3A4]/[0.21] hover:border-[#2F6F65]/42 dark:hover:border-[#5FB3A4]/45 focus-visible:outline-[#2F6F65] dark:focus-visible:outline-[#7CCBC0]',
  };
}

export interface CitationPopoverItemListProps {
  items: readonly NormalizedCitation[];
  onCite: (citation: CitationItem) => void;
  onClose: (restoreFocus: boolean) => void;
  itemRefs?: React.MutableRefObject<Array<HTMLElement | null>>;
}

export function CitationPopoverItemList({
  items,
  onCite,
  onClose,
  itemRefs,
}: CitationPopoverItemListProps) {
  return (
    <span role="list" className="block max-h-[280px] overflow-y-auto divide-y divide-black/[0.06] dark:divide-white/[0.07]">
      {items.map((item, idx) => {
        if (item.kind === 'pdf') {
          const isOcr = item.citation.extraction_method === 'ocr';
          const excerpt = typeof item.citation.excerpt === 'string' ? item.citation.excerpt.trim() : '';
          return (
            <span key={item.key} role="listitem" className="block">
              <button
                ref={(el) => {
                  if (itemRefs) itemRefs.current[idx] = el;
                }}
                type="button"
                data-citation-kind="pdf"
                data-citation-page={item.citation.page_start}
                onClick={() => {
                  onCite(item.citation);
                  onClose(false);
                }}
                className="flex min-h-[44px] w-full flex-col items-start gap-1 px-3 py-2.5 text-left transition-colors hover:bg-[#2F6F65]/[0.07] focus-visible:bg-[#2F6F65]/[0.09] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#2F6F65] dark:hover:bg-[#5FB3A4]/[0.10] dark:focus-visible:bg-[#5FB3A4]/[0.13] dark:focus-visible:outline-[#7CCBC0]"
              >
                <span className="flex w-full items-center gap-1.5 min-w-0">
                  {isOcr ? (
                    <FileSearch
                      className="size-3.5 shrink-0 text-[#2F6F65] dark:text-[#8FD1C5]"
                      aria-hidden="true"
                    />
                  ) : (
                    <BookOpen
                      className="size-3.5 shrink-0 text-[#2F6F65] dark:text-[#8FD1C5]"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[#18181B] dark:text-[#F4F4F5]">
                    {item.fullSourceName}
                  </span>
                  <span className="shrink-0 rounded bg-[#2F6F65]/[0.11] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#1D4E46] tabular-nums dark:bg-[#5FB3A4]/[0.16] dark:text-[#A5DDD2]">
                    {item.pageLabel}
                  </span>
                  {isOcr && (
                    <span className="shrink-0 rounded bg-black/[0.06] px-1 py-0.5 font-mono text-[9.5px] font-medium text-[#52525B] dark:bg-white/[0.1] dark:text-[#D4D4D8]">
                      OCR
                    </span>
                  )}
                </span>
                {excerpt && (
                  <span className="line-clamp-3 text-[11.5px] leading-relaxed text-[#52525B] dark:text-[#A1A1AA]">
                    “{excerpt}”
                  </span>
                )}
                <span className="text-[11px] font-medium text-[#2F6F65] dark:text-[#8FD1C5]">
                  Open {item.pageLabel}
                </span>
              </button>
            </span>
          );
        }

        const safeHref = extractSafeHttpUrl(item.url);
        if (!safeHref) return null;
        return (
          <span key={item.key} role="listitem" className="block">
            <a
              ref={(el) => {
                if (itemRefs) itemRefs.current[idx] = el;
              }}
              href={safeHref.href}
              target="_blank"
              rel="noopener noreferrer"
              data-citation-kind="web"
              className="flex min-h-[44px] w-full flex-col items-start gap-1 px-3 py-2.5 text-left transition-colors hover:bg-[#3B6496]/[0.07] focus-visible:bg-[#3B6496]/[0.09] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#3B6496] dark:hover:bg-[#7BA5D9]/[0.10] dark:focus-visible:bg-[#7BA5D9]/[0.13] dark:focus-visible:outline-[#8FB4E0]"
            >
              <span className="flex w-full items-center gap-1.5 min-w-0">
                <Globe
                  className="size-3.5 shrink-0 text-[#3B6496] dark:text-[#9FC2EC]"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[#18181B] dark:text-[#F4F4F5]">
                  {item.title}
                </span>
                <ExternalLink
                  className="size-3 shrink-0 text-[#3B6496] dark:text-[#9FC2EC]"
                  aria-hidden="true"
                />
              </span>
              <span className="w-full truncate font-mono text-[10.5px] text-[#52525B] dark:text-[#A1A1AA]">
                {safeHref.domain}
              </span>
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </span>
        );
      })}
    </span>
  );
}

export function InlineCitationGroup({
  items,
  onCite,
  isLegacyFormat = false,
  defaultOpen = false,
}: InlineCitationGroupProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [position, setPosition] = useState<PopoverPosition | null>(null);
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLSpanElement>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const wasOpenRef = useRef(false);

  const chipLabel = formatChipLabel(items);
  const ariaLabel = buildGroupAriaLabel(items, { isLegacyFormat });
  const tone = getChipTone(items);
  const canPortal = typeof document !== 'undefined' && Boolean(document.body);

  const updatePosition = useCallback(() => {
    if (typeof window === 'undefined' || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const estimatedHeight = panelRef.current?.offsetHeight || Math.min(320, 76 + items.length * 88);
    setPosition(
      computePopoverPosition(
        { top: rect.top, left: rect.left, bottom: rect.bottom, width: rect.width },
        { width: window.innerWidth, height: window.innerHeight },
        estimatedHeight,
      ),
    );
  }, [items.length]);

  const closePanel = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) {
      queueMicrotask(() => triggerRef.current?.focus());
    }
  }, []);

  useLayoutEffect(() => {
    if (!open || !canPortal) return;
    updatePosition();
  }, [open, canPortal, updatePosition]);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current && canPortal) {
      wasOpenRef.current = true;
      const firstAction = itemRefs.current[0];
      if (firstAction) {
        firstAction.focus();
      } else {
        panelRef.current?.focus();
      }
    }
    if (!canPortal) return;

    const onOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !panelRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePanel(true);
      }
    };
    const onReposition = () => updatePosition();

    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, canPortal, closePanel, updatePosition]);

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
      return;
    }
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusable = itemRefs.current.filter((el): el is HTMLElement => Boolean(el));
    const currentIndex = focusable.findIndex((el) => el === activeEl);
    const nextIndex = getNextFocusableIndex(event.key, currentIndex, focusable.length);
    if (nextIndex !== null) {
      event.preventDefault();
      focusable[nextIndex]?.focus();
    }
  };

  if (items.length === 0) return null;

  const first = items[0];
  const headerText =
    items.length === 1
      ? first.kind === 'pdf'
        ? 'Cited passage'
        : 'Web source'
      : `${items.length} cited sources`;

  // Use phrasing elements only inside the panel so SSR/inline rendering inside <p> stays valid HTML.
  const panelContent = (
    <span
      ref={panelRef}
      id={panelId}
      role="dialog"
      aria-modal="false"
      aria-label={headerText}
      tabIndex={-1}
      onKeyDown={handlePanelKeyDown}
      data-citation-popover=""
      data-placement={position?.placement ?? 'bottom'}
      style={
        canPortal && position && window.innerWidth >= 640
          ? { top: position.top, left: position.left, width: position.width }
          : undefined
      }
      className={
        canPortal
          ? 'fixed z-50 flex flex-col overflow-hidden rounded-xl border border-black/[0.10] bg-[#FAF9F7] text-[#18181B] shadow-[0_14px_38px_-10px_rgba(15,16,20,0.28)] dark:border-white/[0.13] dark:bg-[#101014] dark:text-[#F4F4F5] dark:shadow-[0_18px_46px_-10px_rgba(0,0,0,0.88)] max-sm:inset-x-3 max-sm:bottom-3 max-sm:top-auto max-sm:w-auto max-sm:max-h-[60dvh] sm:max-h-[min(360px,calc(100vh-32px))]'
          : 'mt-1.5 block w-full max-w-[340px] overflow-hidden rounded-xl border border-black/[0.10] bg-[#FAF9F7] text-left text-[#18181B] shadow-md dark:border-white/[0.13] dark:bg-[#101014] dark:text-[#F4F4F5]'
      }
    >
      <span className="flex items-center justify-between gap-2 border-b border-black/[0.07] px-3 py-2 text-[11px] font-medium text-[#52525B] dark:border-white/[0.08] dark:text-[#A1A1AA]">
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="truncate">{headerText}</span>
          {isLegacyFormat && (
            <span className="shrink-0 rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] text-[#52525B] dark:bg-white/[0.09] dark:text-[#C4C4CC]">
              Earlier format
            </span>
          )}
        </span>
        <button
          type="button"
          onClick={() => closePanel(true)}
          aria-label="Close citations"
          className="grid size-7 shrink-0 place-items-center rounded-md text-[#71717A] transition-colors hover:bg-black/[0.06] hover:text-[#18181B] focus-visible:outline-2 focus-visible:outline-[#2F6F65] dark:text-[#A1A1AA] dark:hover:bg-white/[0.08] dark:hover:text-white dark:focus-visible:outline-[#7CCBC0]"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </span>

      <CitationPopoverItemList
        items={items}
        onCite={onCite}
        onClose={closePanel}
        itemRefs={itemRefs}
      />
    </span>
  );

  return (
    <span className="relative inline-flex items-baseline align-baseline">
      <button
        ref={triggerRef}
        type="button"
        data-citation-chip={tone.kind}
        data-citation-count={items.length}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => setOpen((prev) => !prev)}
        className={`relative mx-[2px] inline-flex max-w-[200px] sm:max-w-[220px] items-center gap-1 rounded-md border px-1.5 py-[1px] align-baseline font-sans text-[11px] font-medium leading-[1.35] transition-colors after:absolute after:-inset-x-1 after:-inset-y-1.5 after:content-[''] sm:after:inset-0 focus-visible:outline-2 focus-visible:outline-offset-2 cursor-pointer ${tone.className}`}
      >
        {tone.kind === 'mixed' ? (
          <span className="inline-flex shrink-0 items-center gap-0.5" aria-hidden="true">
            <BookOpen className="size-2.5 text-[#2F6F65] dark:text-[#8FD1C5]" />
            <Globe className="size-2.5 text-[#3B6496] dark:text-[#9FC2EC]" />
          </span>
        ) : tone.kind === 'web' ? (
          <Globe className="size-2.5 shrink-0" aria-hidden="true" />
        ) : first.kind === 'pdf' && first.citation.extraction_method === 'ocr' ? (
          <FileSearch className="size-2.5 shrink-0" aria-hidden="true" />
        ) : (
          <BookOpen className="size-2.5 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate whitespace-nowrap">{items.length > 1 ? first.sourceLabel : chipLabel}</span>
        {items.length > 1 && <span className="shrink-0">+{items.length - 1}</span>}
      </button>

      {open &&
        (canPortal
          ? createPortal(
              <>
                <span
                  aria-hidden="true"
                  onClick={() => closePanel(true)}
                  className="fixed inset-0 z-40 bg-black/25 backdrop-blur-[1px] sm:hidden dark:bg-black/55"
                />
                {panelContent}
              </>,
              document.body,
            )
          : panelContent)}
    </span>
  );
}

export interface CitationFooterGroupProps {
  pdfItems: readonly NormalizedCitation[];
  webItems: readonly NormalizedCitation[];
  onCite: (citation: CitationItem) => void;
}

export function CitationFooterGroup({
  pdfItems,
  webItems,
  onCite,
}: CitationFooterGroupProps) {
  const heading = pdfItems.length && webItems.length ? 'Sources · Earlier format'
    : pdfItems.length ? 'Cited sources · Earlier format' : 'Web sources · Earlier format';
  return (
    <div
      data-citation-footer="legacy_compact"
      className="mt-4 space-y-1.5 border-t border-black/[0.06] pt-3 dark:border-white/[0.06]"
    >
      <div className="text-[11px] font-medium text-[#71717A] dark:text-[#8E92A4]">
        {heading}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {pdfItems.length > 0 && (
          <InlineCitationGroup
            items={pdfItems}
            onCite={onCite}
            isLegacyFormat
          />
        )}
        {webItems.length > 0 && (
          <InlineCitationGroup
            items={webItems}
            onCite={onCite}
            isLegacyFormat
          />
        )}
      </div>
    </div>
  );
}

interface CustomElementProps {
  'data-citation-keys'?: string;
  'data-citation-legacy'?: string;
  'data-pdf-keys'?: string;
  'data-web-keys'?: string;
}

export interface GroundedMarkdownProps {
  msg: ChatMessageLike;
  onCite: (citation: CitationItem) => void;
}

export function GroundedMarkdown({
  msg,
  onCite,
}: GroundedMarkdownProps) {
  const prepared: PreparedMessageCitations = useMemo(
    () =>
      prepareMessageCitations({
        citations_json: msg.citations_json,
        web_citations_json: msg.web_citations_json,
        grounding_mode: msg.grounding_mode,
      }),
    [msg.citations_json, msg.web_citations_json, msg.grounding_mode],
  );

  const remarkPlugins = useMemo(
    () => [remarkGfm, remarkMath, createRemarkInlineCitations(prepared)],
    [prepared],
  );

  const components = useMemo(
    () =>
      ({
        table: ({ children }: ComponentPropsWithoutRef<'table'>) => (
          <div className="overflow-x-auto -mx-1 px-1">
            <table>{children}</table>
          </div>
        ),
        // Never allow model-emitted links or remote images inside assistant prose.
        a: ({ children }: ComponentPropsWithoutRef<'a'>) => <>{children}</>,
        img: ({ alt }: ComponentPropsWithoutRef<'img'>) => (alt ? <span>{alt}</span> : null),
        'aura-citation-group': (props: CustomElementProps) => {
          const items = resolveKeysFromPrepared(props['data-citation-keys'], prepared);
          const isLegacy = props['data-citation-legacy'] === 'true';
          return (
            <InlineCitationGroup
              items={items}
              onCite={onCite}
              isLegacyFormat={isLegacy}
            />
          );
        },
        'aura-citation-footer': (props: CustomElementProps) => {
          const pdfItems = resolveKeysFromPrepared(props['data-pdf-keys'], prepared);
          const webItems = resolveKeysFromPrepared(props['data-web-keys'], prepared);
          return (
            <CitationFooterGroup
              pdfItems={pdfItems}
              webItems={webItems}
              onCite={onCite}
            />
          );
        },
      }) as Components,
    [prepared, onCite],
  );

  return (
    <>
      <GroundingBadge
        groundingKind={prepared.groundingKind}
        isLegacyFormat={prepared.isLegacyFormat}
        pdfCount={prepared.pdfItems.length}
        webCount={prepared.webItems.length}
      />
      <div className="aura-prose min-w-0">
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          components={components}
          skipHtml
          urlTransform={BLOCK_MODEL_URL}
        >
          {msg.content}
        </ReactMarkdown>
      </div>
    </>
  );
}
