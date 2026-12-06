import { memo, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { SubjectArtworkSpec } from '../utils/subjectArtwork';
import {
  buildThinkingQueue,
  getThinkingPhraseAt,
  THINKING_ROTATION_MS,
} from '../utils/thinkingStatus';

interface SculptureThinkingIndicatorProps {
  artwork: SubjectArtworkSpec;
  isDark: boolean;
  artworkAvailable: boolean;
  /** True on the first message of a chat so the hero sculpture flies smoothly via shared layoutId */
  useSharedMorph: boolean;
  /** Compact mode once tokens begin streaming above the indicator */
  compact?: boolean;
  /** Optional subtle pipeline detail from SSE status events */
  pipelineHint?: string | null;
}

/**
 * Sculptural academic thinking indicator inspired by Claude Code's expressive
 * animated mascot + shimmering verbs. On the first prompt of a chat, the hero
 * 3D subject sculpture shrinks and arcs directly into this slot via Framer Motion's
 * shared-element layoutId, gently rotating and breathing while witty scholarly
 * phrases cycle at a brisk study-friendly cadence.
 */
export const SculptureThinkingIndicator = memo(function SculptureThinkingIndicator({
  artwork,
  isDark,
  artworkAvailable,
  useSharedMorph,
  compact = false,
  pipelineHint,
}: SculptureThinkingIndicatorProps) {
  const [seed] = useState(() => Date.now());
  const [step, setStep] = useState(0);

  const phraseQueue = useMemo(
    () => buildThinkingQueue(artwork.domain, seed),
    [artwork.domain, seed],
  );

  useEffect(() => {
    setStep(0);
    const interval = window.setInterval(() => {
      setStep((prev) => prev + 1);
    }, THINKING_ROTATION_MS);
    return () => window.clearInterval(interval);
  }, [phraseQueue]);

  const activePhrase = getThinkingPhraseAt(phraseQueue, step);
  const medallionSize = compact ? 32 : 44;

  return (
    <motion.div
      role="status"
      aria-live="polite"
      data-testid="aura-thinking-indicator"
      initial={useSharedMorph ? { opacity: 1 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{
        opacity: 0,
        height: 0,
        marginTop: 0,
        marginBottom: 0,
        paddingTop: 0,
        paddingBottom: 0,
        overflow: 'hidden',
        transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
      }}
      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
      className={`flex items-center gap-3 px-1 select-none ${
        compact ? 'py-0.5' : 'py-1.5'
      }`}
    >
      {/* Shared-Element Sculptural Avatar (Receives the Hero Sculpture on Message 1!) */}
      <motion.div
        layoutId={useSharedMorph ? 'aura-subject-sculpture' : undefined}
        transition={{
          layout: {
            type: 'spring',
            stiffness: 205,
            damping: 25,
            mass: 0.9,
          },
        }}
        style={{
          width: medallionSize,
          height: medallionSize,
          transition: 'width 240ms cubic-bezier(0.22, 1, 0.36, 1), height 240ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
        className="relative shrink-0 flex items-center justify-center"
      >
        {/* Precision Horological Brass Orbital Filament Ring */}
        <motion.svg
          viewBox="0 0 48 48"
          aria-hidden="true"
          className="absolute inset-0 w-full h-full pointer-events-none"
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1, rotate: -360 }}
          transition={{
            opacity: { duration: 0.3, delay: useSharedMorph ? 0.18 : 0.05 },
            scale: { duration: 0.34, ease: [0.22, 1, 0.36, 1] },
            rotate: { duration: 7.5, repeat: Infinity, ease: 'linear' },
          }}
        >
          <circle
            cx="24"
            cy="24"
            r="22"
            fill="none"
            stroke={isDark ? 'rgba(226, 164, 77, 0.18)' : 'rgba(143, 85, 11, 0.14)'}
            strokeWidth="0.9"
          />
          <circle
            cx="24"
            cy="24"
            r="22"
            fill="none"
            stroke={isDark ? 'rgba(240, 188, 104, 0.72)' : 'rgba(166, 106, 20, 0.62)'}
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeDasharray="18 52 10 58"
          />
        </motion.svg>

        {/* Living Sculptural Kinetic Core (Weighted Non-Linear Float + Slow Orbital Turn) */}
        <motion.div
          animate={{
            rotate: [0, 360],
            y: [0, -1.8, 0, 1.2, 0],
            scale: [0.95, 1.04, 0.97, 1.02, 0.95],
          }}
          transition={{
            rotate: {
              duration: 9.5,
              repeat: Infinity,
              ease: [0.42, 0, 0.58, 1],
            },
            y: {
              duration: 2.8,
              repeat: Infinity,
              ease: 'easeInOut',
            },
            scale: {
              duration: 2.8,
              repeat: Infinity,
              ease: 'easeInOut',
            },
          }}
          className="relative w-[82%] h-[82%] aspect-square"
          style={{
            maskImage:
              'radial-gradient(closest-side circle at 50% 48%, black 0%, black 58%, rgba(0,0,0,0.48) 78%, transparent 98%)',
            WebkitMaskImage:
              'radial-gradient(closest-side circle at 50% 48%, black 0%, black 58%, rgba(0,0,0,0.48) 78%, transparent 98%)',
          }}
        >
          {artworkAvailable ? (
            <>
              <img
                src={artwork.imagePath}
                alt=""
                loading="eager"
                decoding="sync"
                referrerPolicy="no-referrer"
                className={`absolute inset-0 w-full h-full object-cover mix-blend-screen ${
                  isDark ? 'opacity-100 visible' : 'opacity-0 invisible'
                }`}
                style={{
                  filter: 'brightness(1.12) contrast(1.08) saturate(1.08)',
                }}
              />
              <img
                src={artwork.lightImagePath}
                alt=""
                loading="eager"
                decoding="sync"
                referrerPolicy="no-referrer"
                className={`absolute inset-0 w-full h-full object-cover mix-blend-multiply ${
                  isDark ? 'opacity-0 invisible' : 'opacity-100 visible'
                }`}
                style={{
                  filter: 'brightness(1.055) contrast(1.06)',
                }}
              />
            </>
          ) : (
            <div className="w-full h-full rounded-full bg-[radial-gradient(circle_at_40%_35%,#F0BC68_0%,#8F550B_75%,transparent_100%)]" />
          )}
        </motion.div>
      </motion.div>

      {/* Expressive Claude-Code-Inspired Rotating Academic Status Copy with Warm Metallic Shimmer */}
      <div className="min-w-0 flex flex-col justify-center">
        <div className="h-[20px] relative flex items-center overflow-hidden">
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={activePhrase}
              data-testid="aura-thinking-phrase"
              initial={{ opacity: 0, y: 7, filter: 'blur(2px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              exit={{ opacity: 0, y: -7, filter: 'blur(2px)' }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              className={`inline-block font-medium tracking-[-0.005em] truncate aura-thinking-shimmer ${
                compact ? 'text-[12.5px]' : 'text-[13.5px]'
              }`}
            >
              {activePhrase}
            </motion.span>
          </AnimatePresence>
        </div>

        {!compact && pipelineHint && (
          <motion.span
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.16, duration: 0.25 }}
            className="text-[11px] text-[#71717A] dark:text-[#7E8292] truncate leading-snug"
          >
            {pipelineHint}
          </motion.span>
        )}
      </div>
    </motion.div>
  );
});
