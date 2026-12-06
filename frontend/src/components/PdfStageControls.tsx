import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react';

interface PdfSideScrubberProps {
  safePage: number;
  numPages: number;
  hidden?: boolean;
  onScrubStart: () => void;
  onScrubPage: (page: number) => void;
  onScrubEnd: () => void;
}

/**
 * Bespoke Architectural Vernier Index Fader for rapid multi-page PDF scrubbing.
 * Lives in its own dedicated right-side flex lane so it NEVER collides with PDF pages.
 * Smoothly fades out and disables pointer events whenever the page is zoomed in.
 */
export const PdfSideScrubber = memo(function PdfSideScrubber({
  safePage,
  numPages,
  hidden = false,
  onScrubStart,
  onScrubPage,
  onScrubEnd,
}: PdfSideScrubberProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const lastEmittedPageRef = useRef<number>(safePage);

  useEffect(() => {
    if (!isDragging) {
      lastEmittedPageRef.current = safePage;
    }
  }, [safePage, isDragging]);

  useEffect(() => {
    if (!hidden) return;
    setIsHovered(false);
    if (isDragging) {
      setIsDragging(false);
      setDragRatio(null);
      onScrubEnd();
    }
  }, [hidden, isDragging, onScrubEnd]);

  const computeFromClientY = useCallback(
    (clientY: number): { ratio: number; page: number } | null => {
      const track = trackRef.current;
      if (!track || numPages <= 1) return null;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return null;
      const raw = (clientY - rect.top) / rect.height;
      const ratio = Math.max(0, Math.min(1, raw));
      const page = Math.max(
        1,
        Math.min(numPages, Math.round(ratio * (numPages - 1)) + 1),
      );
      return { ratio, page };
    },
    [numPages],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (hidden || numPages <= 1) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Safe fallback if pointer capture is unavailable
      }
      setIsDragging(true);
      onScrubStart();

      const hit = computeFromClientY(e.clientY);
      if (hit) {
        setDragRatio(hit.ratio);
        if (hit.page !== lastEmittedPageRef.current) {
          lastEmittedPageRef.current = hit.page;
          onScrubPage(hit.page);
        }
      }
    },
    [hidden, numPages, computeFromClientY, onScrubStart, onScrubPage],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDragging) return;
      e.preventDefault();
      const hit = computeFromClientY(e.clientY);
      if (!hit) return;
      setDragRatio(hit.ratio);
      if (hit.page !== lastEmittedPageRef.current) {
        lastEmittedPageRef.current = hit.page;
        onScrubPage(hit.page);
      }
    },
    [isDragging, computeFromClientY, onScrubPage],
  );

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDragging) return;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore if capture already released
      }
      setIsDragging(false);
      setDragRatio(null);
      onScrubEnd();
    },
    [isDragging, onScrubEnd],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (numPages <= 1) return;
      let next: number | null = null;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = safePage + 1;
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = safePage - 1;
      else if (e.key === 'PageDown') next = safePage + 5;
      else if (e.key === 'PageUp') next = safePage - 5;
      else if (e.key === 'Home') next = 1;
      else if (e.key === 'End') next = numPages;
      if (next !== null) {
        e.preventDefault();
        const clamped = Math.max(1, Math.min(numPages, next));
        if (clamped !== safePage) onScrubPage(clamped);
      }
    },
    [numPages, safePage, onScrubPage],
  );

  if (numPages <= 1) return null;

  const pageRatio = (safePage - 1) / Math.max(1, numPages - 1);
  const activeRatio = dragRatio ?? pageRatio;
  const showHud = isDragging || isHovered;
  const capHeightPx = 30;

  // Compute architectural calibration ticks (up to 19 evenly spaced ticks for long docs)
  const tickCount = numPages <= 19 ? numPages : 17;
  const ticks = Array.from({ length: tickCount }, (_, idx) => {
    const ratio = tickCount > 1 ? idx / (tickCount - 1) : 0;
    const isEnd = idx === 0 || idx === tickCount - 1;
    const isMajor = isEnd || idx % 4 === 0;
    const mappedPage = Math.round(ratio * (numPages - 1)) + 1;
    const isCurrent = mappedPage === safePage;
    return { idx, ratio, isMajor, isCurrent };
  });

  return (
    <div
      role="slider"
      tabIndex={hidden ? -1 : 0}
      aria-hidden={hidden || undefined}
      aria-label="Scrub PDF pages"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={numPages}
      aria-valuenow={safePage}
      aria-valuetext={`Page ${safePage} of ${numPages}`}
      data-testid="pdf-side-scrubber"
      data-hidden={hidden ? 'true' : 'false'}
      onPointerEnter={() => {
        if (!hidden) setIsHovered(true);
      }}
      onPointerLeave={() => setIsHovered(false)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
      onKeyDown={handleKeyDown}
      style={{
        opacity: hidden ? 0 : 1,
        transform: hidden ? 'translate3d(6px, 0, 0)' : 'translate3d(0, 0, 0)',
        transition:
          'opacity 160ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
      className={`absolute top-0 bottom-0 right-0 z-20 w-[34px] sm:w-[40px] py-6 sm:py-7 flex flex-col items-center justify-center select-none touch-none will-change-[opacity,transform] focus-visible:outline-none group/fader ${
        hidden ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'
      }`}
    >
      {/* Top Endpoint Index Label */}
      <span
        aria-hidden="true"
        className="mb-2 text-[9px] font-mono tabular-nums text-[#8E92A4] dark:text-[#666A78] leading-none"
      >
        1
      </span>

      {/* Precision Hairline Vernier Scale (NO sunken scrollbar box) */}
      <div
        ref={trackRef}
        className="relative flex-1 w-full flex items-center justify-center"
      >
        {/* Whisper-thin center hairline spine */}
        <div
          aria-hidden="true"
          className="w-[1px] h-full bg-black/[0.11] dark:bg-white/[0.12] rounded-full pointer-events-none"
        />

        {/* Warm amber calibration filament tracing from top to shuttle */}
        <div
          aria-hidden="true"
          className="absolute top-0 left-1/2 -translate-x-1/2 w-[1.5px] rounded-full bg-gradient-to-b from-[#D4943A]/55 via-[#D4943A]/85 to-[#C47E1E] dark:from-[#E2A44D]/50 dark:via-[#E8AF5A]/80 dark:to-[#F3C275] pointer-events-none"
          style={{
            height: `${(activeRatio * 100).toFixed(2)}%`,
            transition: isDragging ? 'none' : 'height 150ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        />

        {/* Architectural Vernier Ruler Ticks */}
        {ticks.map((tick) => (
          <span
            key={tick.idx}
            aria-hidden="true"
            className={`pointer-events-none absolute left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors ${
              tick.isCurrent
                ? 'w-[12px] h-[1.5px] bg-[#C47E1E] dark:bg-[#F0B866]'
                : tick.isMajor
                  ? 'w-[9px] h-[1px] bg-black/[0.18] dark:bg-white/[0.20]'
                  : 'w-[5px] h-[1px] bg-black/[0.11] dark:bg-white/[0.11]'
            }`}
            style={{ top: `${(tick.ratio * 100).toFixed(3)}%` }}
          />
        ))}

        {/* Machined Brushed-Metal Studio Fader Shuttle */}
        <div
          data-testid="pdf-scrubber-handle"
          data-dragging={isDragging ? 'true' : undefined}
          className="absolute left-1/2 w-[22px] rounded-[7px] aura-metal-fader-cap flex flex-col items-center justify-center gap-[3.5px] cursor-grab active:cursor-grabbing group-focus-visible/fader:ring-2 group-focus-visible/fader:ring-[#D4943A]"
          style={{
            height: `${capHeightPx}px`,
            top: `calc(${(activeRatio * 100).toFixed(3)}% - ${(activeRatio * capHeightPx).toFixed(2)}px)`,
            transform: isDragging
              ? 'translateX(-50%) scale(1.07)'
              : 'translateX(-50%)',
            transition: isDragging
              ? 'transform 110ms ease-out'
              : 'top 155ms cubic-bezier(0.22, 1, 0.36, 1), transform 110ms ease-out',
          }}
        >
          {/* Upper machined micro-chamfer */}
          <span
            aria-hidden="true"
            className="w-[10px] h-[1px] rounded-full bg-black/22 dark:bg-white/25"
          />
          {/* Precision Amber Optical Index Slit (Braun / Studio Console detail) */}
          <span
            aria-hidden="true"
            className={`w-[12px] h-[2px] rounded-full transition-colors ${
              isDragging
                ? 'bg-[#C97B12] dark:bg-[#F5BA62] shadow-[0_0_6px_rgba(226,164,77,0.75)]'
                : 'bg-[#C98524]/90 dark:bg-[#E8AD55]/90'
            }`}
          />
          {/* Lower machined micro-chamfer */}
          <span
            aria-hidden="true"
            className="w-[10px] h-[1px] rounded-full bg-black/22 dark:bg-white/25"
          />
        </div>

        {/* Live Floating Page Readout Pill (appears to the left while hovering/scrubbing) */}
        <AnimatePresence>
          {showHud && (
            <motion.div
              key="scrubber-hud"
              initial={{ opacity: 0, x: 6, scale: 0.94 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 4, scale: 0.96 }}
              transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
              style={{
                top: `calc(${(activeRatio * 100).toFixed(3)}% - ${(activeRatio * capHeightPx).toFixed(2)}px + ${(capHeightPx / 2).toFixed(1)}px)`,
              }}
              className="pointer-events-none absolute right-[30px] sm:right-[34px] -translate-y-1/2 px-2.5 py-1 rounded-[10px] aura-zoom-hud whitespace-nowrap flex items-center gap-1.5"
            >
              <span className="text-[11px] font-mono font-semibold text-[#141518] dark:text-[#F4F4F5] tabular-nums">
                p. {safePage}
              </span>
              <span className="text-[10px] font-mono text-[#71717A] dark:text-[#8E92A4] tabular-nums">
                / {numPages}
              </span>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Bottom Endpoint Page Count Label */}
      <span
        aria-hidden="true"
        className="mt-2 text-[9px] font-mono tabular-nums text-[#8E92A4] dark:text-[#666A78] leading-none"
      >
        {numPages}
      </span>
    </div>
  );
});

interface PdfFloatingZoomHudProps {
  zoom: number;
  visible: boolean;
  minZoom: number;
  maxZoom: number;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetFit: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}

/**
 * Zero-clutter ephemeral bottom-center zoom pill:
 * Hidden at Fit (100%) until the user pinches/zooms or hovers the bottom edge.
 */
export const PdfFloatingZoomHud = memo(function PdfFloatingZoomHud({
  zoom,
  visible,
  minZoom,
  maxZoom,
  onZoomOut,
  onZoomIn,
  onResetFit,
  onPointerEnter,
  onPointerLeave,
}: PdfFloatingZoomHudProps) {
  const isZoomed = Math.abs(zoom - 1) > 0.025;
  const pct = Math.round(zoom * 100);

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="pdf-floating-zoom-hud"
          data-testid="pdf-zoom-hud"
          initial={{ opacity: 0, y: 10, scale: 0.95 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.96 }}
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-0.5 p-[3px] rounded-[12px] aura-zoom-hud select-none"
        >
          <button
            type="button"
            disabled={zoom <= minZoom + 0.01}
            onClick={onZoomOut}
            aria-label="Zoom out PDF"
            className="w-[26px] h-[26px] flex items-center justify-center rounded-[9px] text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white hover:bg-black/[0.05] dark:hover:bg-white/[0.09] disabled:opacity-35 transition-colors"
          >
            <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={onResetFit}
            title={isZoomed ? 'Reset to Fit Page' : 'Page fitted to screen'}
            className="h-[26px] px-2 rounded-[9px] text-[11px] font-mono font-medium text-[#141518] dark:text-[#F4F4F5] hover:bg-black/[0.05] dark:hover:bg-white/[0.09] tabular-nums whitespace-nowrap transition-colors"
          >
            {isZoomed ? `${pct}%` : 'Fit'}
          </button>

          <button
            type="button"
            disabled={zoom >= maxZoom - 0.01}
            onClick={onZoomIn}
            aria-label="Zoom in PDF"
            className="w-[26px] h-[26px] flex items-center justify-center rounded-[9px] text-[#52525B] dark:text-[#A1A1AA] hover:text-[#141518] dark:hover:text-white hover:bg-black/[0.05] dark:hover:bg-white/[0.09] disabled:opacity-35 transition-colors"
          >
            <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          {isZoomed && (
            <>
              <span
                aria-hidden="true"
                className="w-[1px] h-3.5 bg-black/[0.1] dark:bg-white/[0.12] mx-0.5"
              />
              <button
                type="button"
                onClick={onResetFit}
                aria-label="Fit PDF page to screen"
                className="h-[26px] px-2 rounded-[9px] text-[11px] font-medium text-[#9A5F10] dark:text-[#E8B15E] hover:bg-[#D4943A]/[0.12] dark:hover:bg-[#E2A44D]/[0.14] flex items-center gap-1 whitespace-nowrap transition-colors"
              >
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
                Fit
              </button>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
});
