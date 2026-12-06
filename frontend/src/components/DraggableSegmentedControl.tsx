import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { motion } from 'motion/react';
import { Squircle } from './Squircle';

export interface SegmentedItem<T extends string> {
  value: T;
  label: string;
}

interface SegmentMetric {
  value: string;
  left: number;
  width: number;
  center: number;
}

interface DraggableSegmentedControlProps<T extends string> {
  value: T;
  options: readonly SegmentedItem<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  role?: 'tablist' | 'group';
  radius?: number;
  wellClassName: string;
  pillClassName: string;
  buttonClassName: string;
  activeTextClassName: string;
  inactiveTextClassName: string;
  fullWidth?: boolean;
  renderContent: (item: SegmentedItem<T>, isActive: boolean) => ReactNode;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Tactile G2-squircle segmented control supporting both instant tap/click switching
 * and continuous horizontal pointer drag-to-switch with dynamic pill width morphing
 * and flick velocity recognition.
 */
export function DraggableSegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  role = 'tablist',
  radius = 12,
  wellClassName,
  pillClassName,
  buttonClassName,
  activeTextClassName,
  inactiveTextClassName,
  fullWidth = false,
  renderContent,
}: DraggableSegmentedControlProps<T>) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [metrics, setMetrics] = useState<SegmentMetric[]>([]);
  const [dragVisual, setDragVisual] = useState<{
    left: number;
    width: number;
    targetValue: T;
  } | null>(null);

  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    lastClientX: number;
    lastTime: number;
    velocityX: number;
    trackLeft: number;
    grabFraction: number;
    isDragging: boolean;
    metrics: SegmentMetric[];
    targetValue: T;
  } | null>(null);

  const suppressNextClickRef = useRef(false);

  const measureSegments = useCallback((): SegmentMetric[] => {
    const track = trackRef.current;
    if (!track) return [];
    const next: SegmentMetric[] = [];
    for (let i = 0; i < options.length; i += 1) {
      const btn = buttonRefs.current[i];
      if (!btn) continue;
      const left = btn.offsetLeft;
      const width = btn.offsetWidth;
      next.push({
        value: options[i].value,
        left,
        width,
        center: left + width / 2,
      });
    }
    return next;
  }, [options]);

  useLayoutEffect(() => {
    const update = () => {
      const next = measureSegments();
      if (next.length === options.length) {
        setMetrics(next);
      }
    };
    update();

    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(track);
    return () => ro.disconnect();
  }, [measureSegments, options.length]);

  useEffect(() => {
    if (typeof document === 'undefined' || !('fonts' in document)) return;
    let mounted = true;
    void document.fonts.ready.then(() => {
      if (!mounted) return;
      const next = measureSegments();
      if (next.length === options.length) {
        setMetrics(next);
      }
    });
    return () => {
      mounted = false;
    };
  }, [measureSegments, options.length]);

  const activeMetric =
    metrics.find((m) => m.value === value) ?? metrics[0] ?? null;

  const interpolateWidthAtCenter = (
    centerX: number,
    list: SegmentMetric[],
  ): number => {
    if (list.length === 0) return 0;
    if (list.length === 1 || centerX <= list[0].center) return list[0].width;
    const last = list[list.length - 1];
    if (centerX >= last.center) return last.width;

    for (let i = 0; i < list.length - 1; i += 1) {
      const a = list[i];
      const b = list[i + 1];
      if (centerX >= a.center && centerX <= b.center) {
        const span = Math.max(1, b.center - a.center);
        const t = (centerX - a.center) / span;
        return a.width + (b.width - a.width) * t;
      }
    }
    return list[0].width;
  };

  const findNearestValue = (centerX: number, list: SegmentMetric[]): T => {
    let best = list[0];
    let bestDist = Infinity;
    for (const seg of list) {
      const d = Math.abs(centerX - seg.center);
      if (d < bestDist) {
        bestDist = d;
        best = seg;
      }
    }
    return best.value as T;
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const track = trackRef.current;
    if (!track) return;

    const freshMetrics = measureSegments();
    if (freshMetrics.length < 2) return;
    setMetrics(freshMetrics);

    const trackRect = track.getBoundingClientRect();
    const localX = e.clientX - trackRect.left;
    const currentSeg =
      freshMetrics.find((m) => m.value === value) ?? freshMetrics[0];

    const grabbedInsideActive =
      localX >= currentSeg.left && localX <= currentSeg.left + currentSeg.width;

    const grabFraction = grabbedInsideActive
      ? clamp((localX - currentSeg.left) / Math.max(1, currentSeg.width), 0.2, 0.8)
      : 0.5;

    dragSessionRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      lastClientX: e.clientX,
      lastTime: performance.now(),
      velocityX: 0,
      trackLeft: trackRect.left,
      grabFraction,
      isDragging: false,
      metrics: freshMetrics,
      targetValue: value,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;

    const dx = e.clientX - session.startClientX;
    if (!session.isDragging) {
      if (Math.abs(dx) < 4) return;
      session.isDragging = true;
      suppressNextClickRef.current = true;
      try {
        trackRef.current?.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic or detached pointer events may decline capture
      }
    }

    const now = performance.now();
    const dt = Math.max(1, now - session.lastTime);
    const instantVx = (e.clientX - session.lastClientX) / dt;
    session.velocityX = session.velocityX * 0.45 + instantVx * 0.55;
    session.lastClientX = e.clientX;
    session.lastTime = now;

    const list = session.metrics;
    const first = list[0];
    const last = list[list.length - 1];
    const minEdge = first.left;
    const maxEdge = last.left + last.width;

    const localX = e.clientX - session.trackLeft;
    const clampedPointer = clamp(localX, minEdge, maxEdge);
    const width = interpolateWidthAtCenter(clampedPointer, list);
    const left = clamp(
      localX - session.grabFraction * width,
      minEdge,
      Math.max(minEdge, maxEdge - width),
    );
    const pillCenter = left + width / 2;
    const targetValue = findNearestValue(pillCenter, list);
    session.targetValue = targetValue;

    setDragVisual({
      left,
      width,
      targetValue,
    });
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    dragSessionRef.current = null;

    if (!session.isDragging) return;

    try {
      if (trackRef.current?.hasPointerCapture(e.pointerId)) {
        trackRef.current.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore already released capture
    }

    let finalValue = session.targetValue;
    if (!cancelled && finalValue === value && Math.abs(session.velocityX) > 0.35) {
      const idx = options.findIndex((opt) => opt.value === value);
      if (idx !== -1) {
        const nextIdx = clamp(
          idx + (session.velocityX > 0 ? 1 : -1),
          0,
          options.length - 1,
        );
        finalValue = options[nextIdx].value;
      }
    }

    setDragVisual(null);
    if (!cancelled && finalValue !== value) {
      onChange(finalValue);
    }

    globalThis.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + delta + options.length) % options.length;
    onChange(options[nextIdx].value);
    buttonRefs.current[nextIdx]?.focus();
  };

  const visualValue = dragVisual ? dragVisual.targetValue : value;
  const indicatorLeft = dragVisual ? dragVisual.left : activeMetric?.left ?? 0;
  const indicatorWidth = dragVisual ? dragVisual.width : activeMetric?.width ?? 0;
  const hasIndicator = indicatorWidth > 0;

  return (
    <div className={`relative ${fullWidth ? 'w-full' : ''}`}>
      <Squircle
        as="div"
        radius={radius}
        surface="well"
        className={`${wellClassName} select-none touch-none ${
          dragVisual ? 'cursor-grabbing' : ''
        }`}
      >
        <div
          ref={trackRef}
          role={role}
          aria-label={ariaLabel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => finishDrag(e, false)}
          onPointerCancel={(e) => finishDrag(e, true)}
          onLostPointerCapture={(e) => finishDrag(e, false)}
          className={`relative flex items-center gap-0.5 ${
            fullWidth ? 'w-full' : ''
          }`}
        >
          {hasIndicator && (
            <motion.span
              aria-hidden="true"
              initial={false}
              animate={{
                x: indicatorLeft,
                width: indicatorWidth,
                scale: dragVisual ? 0.985 : 1,
              }}
              transition={
                dragVisual
                  ? { duration: 0 }
                  : { type: 'spring', stiffness: 490, damping: 36 }
              }
              className={`pointer-events-none absolute left-0 top-0 bottom-0 z-0 ${pillClassName}`}
            />
          )}

          {options.map((item, idx) => {
            const isActive = visualValue === item.value;
            const isSelected = value === item.value;
            return (
              <button
                key={item.value}
                ref={(el) => {
                  buttonRefs.current[idx] = el;
                }}
                type="button"
                role={role === 'tablist' ? 'tab' : undefined}
                aria-selected={role === 'tablist' ? isSelected : undefined}
                aria-pressed={role === 'group' ? isSelected : undefined}
                onKeyDown={(e) => handleKeyDown(e, idx)}
                onClick={(e) => {
                  if (suppressNextClickRef.current) {
                    e.preventDefault();
                    return;
                  }
                  onChange(item.value);
                }}
                className={`relative z-10 ${buttonClassName} ${
                  dragVisual ? 'cursor-grabbing' : 'cursor-pointer'
                } ${isActive ? activeTextClassName : inactiveTextClassName}`}
              >
                {renderContent(item, isActive)}
              </button>
            );
          })}
        </div>
      </Squircle>
    </div>
  );
}
