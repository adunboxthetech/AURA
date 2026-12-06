import {
  forwardRef,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ReactNode,
  type Ref,
} from 'react';
import { useSmoothCorners } from '@lisse/react';
import type {
  BorderConfig,
  EffectsConfig,
  ShadowConfig,
  SmoothCornerOptions,
} from '@lisse/core';

/* ──────────────────────────────────────────────────────────────────────────
 * Shared reactive Light/Dark theme store observing <html class="dark">
 * Single MutationObserver shared across all Lisse G2 squircle surfaces.
 * ────────────────────────────────────────────────────────────────────────── */
const themeListeners = new Set<() => void>();
let observerInstalled = false;

function subscribeTheme(callback: () => void): () => void {
  themeListeners.add(callback);
  if (typeof document !== 'undefined' && !observerInstalled) {
    observerInstalled = true;
    const mo = new MutationObserver(() => {
      themeListeners.forEach((fn) => fn());
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
  return () => {
    themeListeners.delete(callback);
  };
}

function getIsDarkSnapshot(): boolean {
  if (typeof document === 'undefined') return true;
  return document.documentElement.classList.contains('dark');
}

export function useIsDarkTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, getIsDarkSnapshot, () => true);
}

export type G2SurfacePreset =
  | 'none'
  | 'panel'
  | 'card'
  | 'well'
  | 'keycap'
  | 'modal'
  | 'dashed'
  | 'accent'
  | 'danger'
  | 'solid'
  | 'brand';

/* Precomputed immutable effect tables (stable references prevent @lisse/react recomputation churn) */
const HIGHLIGHT_DARK: EffectsConfig = {
  innerBorder: { width: 1, color: '#E2A44D', opacity: 0.65 },
};
const HIGHLIGHT_LIGHT: EffectsConfig = {
  innerBorder: { width: 1, color: '#D4943A', opacity: 0.72 },
};
const HIGHLIGHT_WELL_DARK: EffectsConfig = {
  innerBorder: { width: 1, color: '#E2A44D', opacity: 0.65 },
  innerShadow: [
    { offsetX: 0, offsetY: 1.5, blur: 3, spread: 0, color: '#000000', opacity: 0.75 },
  ],
};
const HIGHLIGHT_WELL_LIGHT: EffectsConfig = {
  innerBorder: { width: 1, color: '#D4943A', opacity: 0.72 },
  innerShadow: [
    { offsetX: 0, offsetY: 1.5, blur: 3, spread: 0, color: '#0f1014', opacity: 0.08 },
  ],
};

const PRESET_EFFECTS_DARK: Record<Exclude<G2SurfacePreset, 'none'>, EffectsConfig> = {
  panel: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.095 },
    innerShadow: [
      { offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: '#ffffff', opacity: 0.07 },
    ],
    shadow: [
      { offsetX: 0, offsetY: 14, blur: 34, spread: -14, color: '#000000', opacity: 0.88 },
    ],
  },
  card: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.09 },
  },
  well: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.1 },
    innerShadow: [
      { offsetX: 0, offsetY: 1.5, blur: 3, spread: 0, color: '#000000', opacity: 0.82 },
    ],
  },
  keycap: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.11 },
    innerShadow: [
      { offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: '#ffffff', opacity: 0.12 },
    ],
    shadow: [
      { offsetX: 0, offsetY: 2, blur: 5, spread: -1, color: '#000000', opacity: 0.72 },
    ],
  },
  modal: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.13 },
    shadow: [
      { offsetX: 0, offsetY: 22, blur: 52, spread: -12, color: '#000000', opacity: 0.85 },
    ],
  },
  dashed: {
    innerBorder: {
      width: 1,
      color: '#ffffff',
      opacity: 0.17,
      style: 'dashed',
      dash: 5,
      gap: 4,
    },
  },
  accent: {
    innerBorder: { width: 1, color: '#E2A44D', opacity: 0.3 },
  },
  danger: {
    innerBorder: { width: 1, color: '#EF4444', opacity: 0.26 },
  },
  solid: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.14 },
  },
  brand: {
    innerBorder: { width: 1, color: '#ffffff', opacity: 0.18 },
  },
};

const PRESET_EFFECTS_LIGHT: Record<Exclude<G2SurfacePreset, 'none'>, EffectsConfig> = {
  panel: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.075 },
    innerShadow: [
      { offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: '#ffffff', opacity: 0.85 },
    ],
    shadow: [
      { offsetX: 0, offsetY: 2, blur: 6, spread: -1, color: '#0f1014', opacity: 0.05 },
      { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: '#0f1014', opacity: 0.04 },
    ],
  },
  card: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.07 },
  },
  well: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.08 },
    innerShadow: [
      { offsetX: 0, offsetY: 1, blur: 2.5, spread: 0, color: '#0f1014', opacity: 0.09 },
    ],
  },
  keycap: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.09 },
    innerShadow: [
      { offsetX: 0, offsetY: 1, blur: 0, spread: 0, color: '#ffffff', opacity: 0.9 },
    ],
    shadow: [
      { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: '#0f1014', opacity: 0.08 },
    ],
  },
  modal: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.09 },
    shadow: [
      { offsetX: 0, offsetY: 20, blur: 48, spread: -12, color: '#0f1014', opacity: 0.2 },
    ],
  },
  dashed: {
    innerBorder: {
      width: 1,
      color: '#000000',
      opacity: 0.17,
      style: 'dashed',
      dash: 5,
      gap: 4,
    },
  },
  accent: {
    innerBorder: { width: 1, color: '#D4943A', opacity: 0.34 },
  },
  danger: {
    innerBorder: { width: 1, color: '#EF4444', opacity: 0.26 },
  },
  solid: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.12 },
  },
  brand: {
    innerBorder: { width: 1, color: '#000000', opacity: 0.14 },
  },
};

function resolvePresetEffects(
  preset: G2SurfacePreset,
  isDark: boolean,
  highlighted?: boolean,
): EffectsConfig | undefined {
  if (preset === 'none') return undefined;

  if (highlighted) {
    if (preset === 'well') {
      return isDark ? HIGHLIGHT_WELL_DARK : HIGHLIGHT_WELL_LIGHT;
    }
    return isDark ? HIGHLIGHT_DARK : HIGHLIGHT_LIGHT;
  }

  return isDark ? PRESET_EFFECTS_DARK[preset] : PRESET_EFFECTS_LIGHT[preset];
}

export interface UseG2Options {
  radius?: number;
  smoothing?: number;
  corners?: SmoothCornerOptions;
  surface?: G2SurfacePreset;
  highlighted?: boolean;
  innerBorder?: BorderConfig;
  shadow?: ShadowConfig | ShadowConfig[];
  innerShadow?: ShadowConfig | ShadowConfig[];
}

/**
 * Applies Figma/iOS G2 continuous squircle corners via @lisse/react
 * with live Light/Dark reactive SVG borders and elevation shadows.
 */
export function useG2Corners(
  ref: React.RefObject<HTMLElement | null>,
  {
    radius = 16,
    smoothing = 0.65,
    corners,
    surface = 'none',
    highlighted = false,
    innerBorder,
    shadow,
    innerShadow,
  }: UseG2Options = {},
): void {
  const isDark = useIsDarkTheme();

  const cornerOptions = useMemo<SmoothCornerOptions>(
    () => corners ?? { radius, smoothing },
    [corners, radius, smoothing],
  );

  const effects = useMemo<EffectsConfig | undefined>(() => {
    const preset = resolvePresetEffects(surface, isDark, highlighted);
    if (!innerBorder && !shadow && !innerShadow) return preset;
    return {
      ...preset,
      ...(innerBorder !== undefined ? { innerBorder } : {}),
      ...(shadow !== undefined ? { shadow } : {}),
      ...(innerShadow !== undefined ? { innerShadow } : {}),
    };
  }, [surface, isDark, highlighted, innerBorder, shadow, innerShadow]);

  const hookOptions = useMemo(
    () => ({
      autoEffects: false,
      effects,
    }),
    [effects],
  );

  useSmoothCorners(ref, cornerOptions, hookOptions);
}

type SquircleOwnProps<E extends ElementType> = {
  as?: E;
  radius?: number;
  smoothing?: number;
  corners?: SmoothCornerOptions;
  surface?: G2SurfacePreset;
  highlighted?: boolean;
  innerBorder?: BorderConfig;
  shadow?: ShadowConfig | ShadowConfig[];
  innerShadow?: ShadowConfig | ShadowConfig[];
  children?: ReactNode;
};

type SquircleProps<E extends ElementType> = SquircleOwnProps<E> &
  Omit<ComponentPropsWithoutRef<E>, keyof SquircleOwnProps<E>>;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

const SquircleInner = forwardRef(function SquircleImpl<E extends ElementType = 'div'>(
  {
    as,
    radius = 16,
    smoothing = 0.65,
    corners,
    surface = 'none',
    highlighted = false,
    innerBorder,
    shadow,
    innerShadow,
    children,
    ...rest
  }: SquircleProps<E>,
  forwardedRef: Ref<HTMLElement>,
) {
  const localRef = useRef<HTMLElement | null>(null);
  useG2Corners(localRef, {
    radius,
    smoothing,
    corners,
    surface,
    highlighted,
    innerBorder,
    shadow,
    innerShadow,
  });

  const mergedRef = useCallback(
    (node: HTMLElement | null) => {
      localRef.current = node;
      assignRef(forwardedRef, node);
    },
    [forwardedRef],
  );

  const Tag = (as ?? 'div') as ElementType;

  return (
    <Tag ref={mergedRef} {...rest}>
      {children}
    </Tag>
  );
});

export const Squircle = SquircleInner as <E extends ElementType = 'div'>(
  props: SquircleProps<E> & { ref?: Ref<HTMLElement> },
) => React.ReactElement | null;
