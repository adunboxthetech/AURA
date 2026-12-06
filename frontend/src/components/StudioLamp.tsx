import { memo } from 'react';
import { motion } from 'motion/react';
import { STUDIO_LAMP_DOME_SRC } from '../utils/subjectArtwork';

interface StudioLampProps {
  /** True in dark mode (warm 2700K tungsten study dome ON), false in light mode (unlit brushed aluminum OFF) */
  isOn: boolean;
  /** Retracts smoothly once conversation messages appear so reading stays unobstructed */
  dimmed?: boolean;
}

/**
 * Architectural pendant dome study lamp (inspired by Dieter Rams / Artemide Tolomeo).
 * Renders ONE single transparent-cutout brushed-metal dome in both Light and Dark mode so
 * toggling themes produces zero pixel shift and zero blend-mode crossfade ghosting.
 * When switched to Dark Mode, the recessed 2700K tungsten diffuser and softly feathered
 * downward volumetric cone ignite crisply strictly inside and beneath the metal rim.
 */
export const StudioLamp = memo(function StudioLamp({ isOn, dimmed = false }: StudioLampProps) {
  return (
    <div
      aria-hidden="true"
      data-testid="studio-pendant-lamp"
      data-lamp-on={isOn ? 'true' : 'false'}
      className="pointer-events-none absolute inset-0 z-[5] flex justify-center select-none overflow-hidden transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      style={{
        opacity: dimmed ? 0 : 1,
        transform: dimmed ? 'translateY(-16px)' : 'translateY(0px)',
      }}
    >
      {/* Single Pixel-Locked Architectural Lamp Container */}
      <div className="relative w-[clamp(152px,21vh,198px)] h-[clamp(152px,21vh,198px)] shrink-0">
        {/*
          Softly Feathered Volumetric 2700K Tungsten Cone (SVG with optical Gaussian feathering + smooth vertical mask).
          Zero hard clipPath or overflow-hidden knife edge at y=0, so no horizontal shelf or Mach band ever appears
          to the left or right of the brushed-metal dome, while alpha stays strictly 0 above the shade.
        */}
        {isOn && (
          <motion.div
            key="lamp-beam-cone"
            initial={{ opacity: 0, scaleY: 0.82 }}
            animate={{ opacity: 1, scaleY: 1 }}
            transition={{
              delay: 0.02,
              duration: 0.22,
              ease: [0.22, 1, 0.36, 1],
            }}
            className="absolute left-1/2 -translate-x-1/2 pointer-events-none"
            style={{
              top: 'calc(57.2% - clamp(34px, 4.8vh, 45px) - 44px)',
              width: '560px',
              height: '380px',
              transformOrigin: '50% 44px',
            }}
          >
            <svg
              viewBox="0 0 560 380"
              className="w-full h-full overflow-visible"
              preserveAspectRatio="none"
            >
              <defs>
                <linearGradient
                  id="aura-lamp-beam-grad"
                  gradientUnits="userSpaceOnUse"
                  x1="280"
                  y1="44"
                  x2="280"
                  y2="344"
                >
                  <stop offset="0%" stopColor="#FFE1A3" stopOpacity="0.26" />
                  <stop offset="28%" stopColor="#F0B559" stopOpacity="0.13" />
                  <stop offset="64%" stopColor="#D49032" stopOpacity="0.038" />
                  <stop offset="100%" stopColor="#B8741E" stopOpacity="0" />
                </linearGradient>

                {/* Smooth vertical + horizontal optical mask so blur tails dissolve organically without any hard line */}
                <linearGradient
                  id="aura-lamp-mask-vertical"
                  gradientUnits="userSpaceOnUse"
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="380"
                >
                  <stop offset="0%" stopColor="#000000" />
                  <stop offset="10.5%" stopColor="#000000" />
                  <stop offset="14.5%" stopColor="#555555" />
                  <stop offset="20.5%" stopColor="#D6D6D6" />
                  <stop offset="28%" stopColor="#FFFFFF" />
                  <stop offset="76%" stopColor="#B8B8B8" />
                  <stop offset="94%" stopColor="#141414" />
                  <stop offset="100%" stopColor="#000000" />
                </linearGradient>

                <mask
                  id="aura-lamp-soft-mask"
                  maskUnits="userSpaceOnUse"
                  x="0"
                  y="0"
                  width="560"
                  height="380"
                >
                  <rect
                    x="0"
                    y="0"
                    width="560"
                    height="380"
                    fill="url(#aura-lamp-mask-vertical)"
                  />
                </mask>

                <filter
                  id="aura-lamp-beam-feather"
                  x="-30%"
                  y="-30%"
                  width="160%"
                  height="160%"
                >
                  <feGaussianBlur stdDeviation="24" />
                </filter>

                <filter
                  id="aura-lamp-core-feather"
                  x="-50%"
                  y="-50%"
                  width="200%"
                  height="200%"
                >
                  <feGaussianBlur stdDeviation="10" />
                </filter>
              </defs>

              <g mask="url(#aura-lamp-soft-mask)">
                {/* Wide volumetric light cone emerging softly beneath the brushed-metal dome */}
                <polygon
                  points="262,48 298,48 454,336 106,336"
                  fill="url(#aura-lamp-beam-grad)"
                  filter="url(#aura-lamp-beam-feather)"
                />
                {/* Soft central warm pool immediately beneath the recessed tungsten mouth */}
                <ellipse
                  cx="280"
                  cy="62"
                  rx="30"
                  ry="16"
                  fill="#FFE3A4"
                  fillOpacity="0.18"
                  filter="url(#aura-lamp-core-feather)"
                />
              </g>
            </svg>
          </motion.div>
        )}

        {/* Exact Same Transparent Brushed-Metal Dome Housing in Both Light & Dark Mode */}
        <div className="absolute left-1/2 -translate-x-1/2 -top-[clamp(34px,4.8vh,45px)] w-full h-full">
          <img
            src={STUDIO_LAMP_DOME_SRC}
            alt=""
            loading="eager"
            decoding="sync"
            fetchPriority="high"
            referrerPolicy="no-referrer"
            className="w-full h-full object-contain"
            style={{
              filter: isOn
                ? 'brightness(0.45) contrast(1.24) saturate(0.28) drop-shadow(0 6px 14px rgba(0, 0, 0, 0.85))'
                : 'brightness(1.03) contrast(1.04) saturate(0.82)',
            }}
          />

          {/* Recessed 2700K Warm Tungsten Reflector & Bulb Core (strictly inside the dome's oval mouth) */}
          {isOn && (
            <motion.div
              key="lamp-filament-aperture"
              initial={{ opacity: 0, scale: 0.68 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{
                delay: 0.035,
                duration: 0.2,
                ease: [0.22, 1, 0.36, 1],
              }}
              className="absolute left-1/2 -translate-x-1/2 pointer-events-none"
              style={{
                top: '54.4%',
                width: '24.6%',
                height: '4.6%',
                borderRadius: '50%',
                background:
                  'radial-gradient(ellipse at 50% 42%, #FFF9E6 0%, #FFE09A 34%, #E6A342 74%, rgba(214, 134, 34, 0.12) 100%)',
                boxShadow:
                  '0 1px 10px 2px rgba(255, 206, 112, 0.62), 0 4px 18px 3px rgba(232, 160, 56, 0.32)',
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
});
