import { memo, useId } from 'react';

export interface GemClipMotionState {
  tiltX: number;
  tiltY: number;
  tiltZ: number;
  glintX: number;
  glintY: number;
  isHovered: boolean;
  isFlipping: boolean;
  isUnclipped?: boolean;
}

interface GemPaperclipLayerProps {
  motionState: GemClipMotionState;
  theme?: 'dark' | 'light';
}

/**
 * Physically accurate split Gem paperclip geometry (viewBox 0 0 44 96).
 * Paper top edge sits around y = 24.
 *
 * - GemPaperclipBack (z-[6], physically BEHIND the opaque white PDF sheet at z-[10])
 *   draws the right half of the top arch from apex (22.5, 5) down the rear right leg.
 * - GemPaperclipFront (z-[25], physically IN FRONT of the white PDF sheet)
 *   draws the inner loop, bottom arch, front-left leg rising over the top lip, and
 *   left half of the top arch meeting the back wire invisibly at (22.5, 5).
 *
 * Material calibration:
 *   Restrained, photorealistic brushed satin stainless steel matching the overhanging
 *   architectural pendant lamp — smooth low-contrast satin tonal curve, fine directional
 *   brushed micro-grain, soft modulated top specular filament (never harsh solid-white
 *   chrome bands), and warm paper-bounce rim illumination on the underside.
 */
const FRONT_WIRE_PATH =
  'M 20 60 L 20 34 A 3.75 3.75 0 0 1 27.5 34 L 27.5 74.5 A 8 8 0 0 1 11.5 74.5 L 11.5 16 A 11 11 0 0 1 22.5 5';

const BACK_WIRE_PATH =
  'M 21.8 5.02 A 11 11 0 0 1 33.5 16 L 33.5 76';

function buildClipTransform(m: GemClipMotionState): string {
  const baseZ = -9;
  if (m.isUnclipped) {
    // Slides cleanly upward along its -9deg wire axis off the paper lip so the curling sheet clears it naturally
    return `perspective(360px) translate3d(-3.5px, -22px, 0) rotateX(8deg) rotateY(-4deg) rotateZ(${
      baseZ - 3
    }deg) scale(0.98)`;
  }
  const liftY = m.isFlipping ? -1.8 : m.isHovered ? -0.9 : 0;
  const flipTiltZ = m.isFlipping ? -2.2 : 0;
  const scale = m.isHovered ? 1.025 : 1;
  return `perspective(360px) translate3d(0, ${liftY}px, 0) rotateX(${m.tiltX.toFixed(
    2,
  )}deg) rotateY(${m.tiltY.toFixed(2)}deg) rotateZ(${(
    baseZ +
    m.tiltZ +
    flipTiltZ
  ).toFixed(2)}deg) scale(${scale})`;
}

/**
 * Shared brushed satin-steel SVG <defs> calibrated identically in userSpaceOnUse
 * for both Back and Front layers so the top apex join is 100% invisible.
 */
function SatinSteelDefs({
  uid,
  motionState,
  theme = 'light',
}: {
  uid: string;
  motionState: GemClipMotionState;
  theme?: 'dark' | 'light';
}) {
  const isDark = theme === 'dark';
  const glintStartX = Math.round(motionState.glintX * 44 - 16);
  const glintStartY = Math.round(motionState.glintY * 96 - 22);
  const glintEndX = Math.round(motionState.glintX * 44 + 24);
  const glintEndY = Math.round(motionState.glintY * 96 + 38);

  return (
    <>
      {/* Subtle anisotropic brushed satin grain filter */}
      <filter id={`satin-grain-${uid}`} x="-10%" y="-10%" width="120%" height="120%">
        <feTurbulence
          type="fractalNoise"
          baseFrequency="0.95 0.16"
          numOctaves="2"
          seed="7"
          result="noise"
        />
        <feColorMatrix
          type="saturate"
          values="0"
          in="noise"
          result="monoNoise"
        />
        <feComponentTransfer in="monoNoise" result="softNoise">
          <feFuncA type="linear" slope="0.16" />
        </feComponentTransfer>
        <feComposite in="softNoise" in2="SourceAlpha" operator="in" result="clippedNoise" />
        <feBlend in="SourceGraphic" in2="clippedNoise" mode="overlay" />
      </filter>

      {/* Soft optical blur for diffused satin specular highlight */}
      <filter id={`satin-spec-blur-${uid}`} x="-25%" y="-25%" width="150%" height="150%">
        <feGaussianBlur stdDeviation="0.28" />
      </filter>

      {/* Outer machined bevel / ambient occlusion edge */}
      <linearGradient
        id={`satin-rim-${uid}`}
        gradientUnits="userSpaceOnUse"
        x1="6"
        y1="4"
        x2="38"
        y2="84"
      >
        <stop offset="0%" stopColor={isDark ? '#8B919C' : '#858B96'} />
        <stop offset="48%" stopColor={isDark ? '#545A65' : '#616773'} />
        <stop offset="100%" stopColor={isDark ? '#69707B' : '#737985'} />
      </linearGradient>

      {/* Smooth low-contrast brushed satin steel core (NO zebra chrome stripes!) */}
      <linearGradient
        id={`satin-body-${uid}`}
        gradientUnits="userSpaceOnUse"
        x1="6"
        y1="4"
        x2="38"
        y2="84"
      >
        <stop offset="0%" stopColor={isDark ? '#C8CDD6' : '#D2D6DE'} />
        <stop offset="26%" stopColor={isDark ? '#9EA5B0' : '#B2B8C2'} />
        <stop offset="52%" stopColor={isDark ? '#D5D9E1' : '#DFE3EA'} />
        <stop offset="78%" stopColor={isDark ? '#8C939F' : '#A1A7B2'} />
        <stop offset="100%" stopColor={isDark ? '#BCC2CC' : '#C8CDD6'} />
      </linearGradient>

      {/* Modulated satin studio top-light filament (soft at bends, subtle on straight runs) */}
      <linearGradient
        id={`satin-filament-${uid}`}
        gradientUnits="userSpaceOnUse"
        x1="10"
        y1="4"
        x2="34"
        y2="84"
      >
        <stop offset="0%" stopColor={isDark ? '#F7F3EA' : '#F8FAFC'} stopOpacity="0.46" />
        <stop offset="28%" stopColor="#FFFFFF" stopOpacity="0.18" />
        <stop offset="54%" stopColor={isDark ? '#F4F1EA' : '#FFFFFF'} stopOpacity="0.38" />
        <stop offset="82%" stopColor="#E2E6ED" stopOpacity="0.14" />
        <stop offset="100%" stopColor="#F5F7FA" stopOpacity="0.32" />
      </linearGradient>

      {/* Restrained pointer-reactive satin sheen sweep (only blooms softly on hover) */}
      <linearGradient
        id={`satin-glint-${uid}`}
        gradientUnits="userSpaceOnUse"
        x1={glintStartX}
        y1={glintStartY}
        x2={glintEndX}
        y2={glintEndY}
      >
        <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0" />
        <stop offset="40%" stopColor="#F8FAFC" stopOpacity="0.1" />
        <stop offset="50%" stopColor={isDark ? '#FFF8EB' : '#FFFFFF'} stopOpacity="0.56" />
        <stop offset="60%" stopColor="#E5E9F0" stopOpacity="0.12" />
        <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
      </linearGradient>
    </>
  );
}

/**
 * Back right arch + rear leg tucked physically BEHIND the active front paper sheet
 * (z-[6]) and IN FRONT of the fanned stacked sheets (z-[1..3]).
 */
export const GemPaperclipBack = memo(function GemPaperclipBack({
  motionState,
  theme = 'light',
}: GemPaperclipLayerProps) {
  const uid = useId().replace(/:/g, '');

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute -top-[14px] left-[9px] sm:left-[12px] w-[23px] h-[49px] sm:w-[25px] sm:h-[53px] z-[6] will-change-transform"
      style={{
        transformOrigin: '50% 25%',
        transform: buildClipTransform(motionState),
        opacity: motionState.isUnclipped ? 0 : 1,
        transition: motionState.isUnclipped
          ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 170ms ease-out'
          : 'transform 270ms cubic-bezier(0.22, 1, 0.36, 1), opacity 210ms ease-in',
      }}
    >
      <svg
        viewBox="0 0 44 96"
        className="w-full h-full overflow-visible"
        fill="none"
      >
        <defs>
          <SatinSteelDefs uid={uid} motionState={motionState} theme={theme} />
        </defs>

        <path
          d={BACK_WIRE_PATH}
          stroke={`url(#satin-rim-${uid})`}
          strokeWidth="3.35"
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
        <path
          d={BACK_WIRE_PATH}
          stroke={`url(#satin-body-${uid})`}
          strokeWidth="2.65"
          strokeLinecap="butt"
          strokeLinejoin="round"
          filter={`url(#satin-grain-${uid})`}
        />
        <path
          d={BACK_WIRE_PATH}
          transform="translate(-0.4, -0.4)"
          stroke={`url(#satin-filament-${uid})`}
          strokeWidth="0.72"
          strokeLinecap="butt"
          strokeLinejoin="round"
          filter={`url(#satin-spec-blur-${uid})`}
        />
        <path
          d={BACK_WIRE_PATH}
          stroke={`url(#satin-glint-${uid})`}
          strokeWidth="2.45"
          strokeLinecap="butt"
          strokeLinejoin="round"
          style={{
            opacity: motionState.isHovered ? 0.9 : 0,
            transition: 'opacity 200ms ease',
          }}
        />
      </svg>
    </div>
  );
});

/**
 * Decorative front brushed satin-steel loop gripping the front face of the PDF sheet.
 * Strictly pointer-events-none so the underlying PDF.js text layer remains cleanly selectable.
 */
export const GemPaperclipFront = memo(function GemPaperclipFront({
  motionState,
  theme = 'light',
}: GemPaperclipLayerProps) {
  const uid = useId().replace(/:/g, '');

  return (
    <div
      aria-hidden="true"
      data-testid="gem-paperclip"
      className="pointer-events-none absolute -top-[14px] left-[9px] sm:left-[12px] w-[23px] h-[49px] sm:w-[25px] sm:h-[53px] z-[25] rounded-full will-change-transform select-none"
      style={{
        transformOrigin: '50% 25%',
        transform: buildClipTransform(motionState),
        opacity: motionState.isUnclipped ? 0 : 1,
        transition: motionState.isUnclipped
          ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 170ms ease-out'
          : 'transform 270ms cubic-bezier(0.22, 1, 0.36, 1), opacity 210ms ease-in',
      }}
    >
      <svg
        viewBox="0 0 44 96"
        className="w-full h-full overflow-visible"
        fill="none"
      >
        <defs>
          {/* Restrict cast paper shadow strictly to the white paper face (y >= 24.5) */}
          <clipPath id={`paper-face-${uid}`}>
            <rect x="-10" y="24.5" width="66" height="82" />
          </clipPath>

          <filter
            id={`steel-shadow-${uid}`}
            x="-40%"
            y="-20%"
            width="185%"
            height="160%"
          >
            <feGaussianBlur in="SourceGraphic" stdDeviation="1.35" />
          </filter>

          <SatinSteelDefs uid={uid} motionState={motionState} theme={theme} />
        </defs>

        {/* 1. Soft physically grounded paper shadow strictly on the front white sheet */}
        <g
          clipPath={`url(#paper-face-${uid})`}
          style={{
            opacity: motionState.isUnclipped ? 0 : 1,
            transition: 'opacity 140ms ease',
          }}
        >
          <path
            d={FRONT_WIRE_PATH}
            transform={`translate(${(1.4 + motionState.tiltY * 0.08).toFixed(
              2,
            )}, ${(2.0 + (motionState.isHovered ? 0.55 : 0) - motionState.tiltX * 0.07).toFixed(
              2,
            )})`}
            stroke="rgba(18, 22, 30, 0.17)"
            strokeWidth="3.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            filter={`url(#steel-shadow-${uid})`}
          />
          <path
            d={FRONT_WIRE_PATH}
            transform="translate(0.35, 0.55)"
            stroke="rgba(20, 24, 34, 0.14)"
            strokeWidth="2.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* Subtle micro-indentation shadow where left wire pinches the top paper lip */}
          <ellipse cx="11.5" cy="25.1" rx="2.0" ry="0.65" fill="rgba(18,22,30,0.18)" />
        </g>

        {/* 2. Fine cool-steel outer bevel */}
        <path
          d={FRONT_WIRE_PATH}
          stroke={`url(#satin-rim-${uid})`}
          strokeWidth="3.35"
          strokeLinecap="butt"
          strokeLinejoin="round"
        />

        {/* 3. Photorealistic brushed satin steel wire core with subtle micro-grain */}
        <path
          d={FRONT_WIRE_PATH}
          stroke={`url(#satin-body-${uid})`}
          strokeWidth="2.65"
          strokeLinecap="butt"
          strokeLinejoin="round"
          filter={`url(#satin-grain-${uid})`}
        />

        {/* 4. Subtle warm paper-bounce rim light on underside facing the white paper */}
        <path
          d={FRONT_WIRE_PATH}
          transform="translate(0.42, 0.42)"
          stroke="rgba(250, 248, 242, 0.24)"
          strokeWidth="0.6"
          strokeLinecap="butt"
          strokeLinejoin="round"
        />

        {/* 5. Soft diffused satin specular filament (restrained natural sheen, zero harsh white stripe) */}
        <path
          d={FRONT_WIRE_PATH}
          transform="translate(-0.4, -0.4)"
          stroke={`url(#satin-filament-${uid})`}
          strokeWidth="0.72"
          strokeLinecap="butt"
          strokeLinejoin="round"
          filter={`url(#satin-spec-blur-${uid})`}
        />

        {/* 6. Restrained pointer-reactive satin sheen sweep on hover */}
        <path
          d={FRONT_WIRE_PATH}
          stroke={`url(#satin-glint-${uid})`}
          strokeWidth="2.45"
          strokeLinecap="butt"
          strokeLinejoin="round"
          style={{
            opacity: motionState.isHovered ? 0.9 : 0,
            transition: 'opacity 200ms ease',
          }}
        />

        {/* Precision sheared satin wire tip ONLY at inner front wire end (20, 60) */}
        <circle cx="20" cy="60" r="1.65" fill="#6D737F" />
        <circle cx="20" cy="60" r="1.28" fill="#C4C9D2" />
        <circle cx="19.62" cy="59.62" r="0.46" fill="#E8ECF2" fillOpacity="0.82" />
      </svg>
    </div>
  );
});
