import { useCallback, useEffect, useRef, useState } from 'react';

export interface CurlBitmap {
  canvas: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
}

interface Point2D {
  x: number;
  y: number;
}

interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

export interface PdfPageCurlOverlayProps {
  safePage: number;
  numPages: number;
  enabled: boolean;
  /** Returns current visible page canvas & dimensions */
  getCurrentBitmap: () => CurlBitmap | null;
  /** Returns neighbor page bitmap immediately if cached, or resolves asynchronously */
  requestNeighborBitmap: (page: number) => Promise<CurlBitmap | null>;
  /** Notify parent of peel progress/state so the 3D Gem paperclip can react subtly */
  onPeelStateChange?: (active: boolean, fastCommit?: boolean) => void;
  /** Called right as the curl finishes committing a page turn (provides rendered target bitmap for zero-flash swap) */
  onCommitPage: (targetPage: number, targetBitmap: CurlBitmap | null) => void;
}

interface CurlSession {
  pointerId: number;
  direction: 'next' | 'prev';
  originPage: number;
  targetPage: number;
  committed: boolean;
  w: number;
  h: number;
  dpr: number;
  topCanvas: HTMLCanvasElement | null;
  underCanvas: HTMLCanvasElement | null;
  targetBitmap: CurlBitmap | null;
  dragging: boolean;
  startClientX: number;
  startClientY: number;
  startTime: number;
  maxMoveDist: number;
  pointerTip: Point2D;
  renderedTip: Point2D;
  samples: VelocitySample[];
  smoothedSpeed: number;
  releaseAnim: {
    commit: boolean;
    from: Point2D;
    to: Point2D;
    startTime: number;
    durationMs: number;
    fastFlick: boolean;
  } | null;
}

function clipPolygonByHalfPlane(
  poly: Point2D[],
  mx: number,
  my: number,
  nx: number,
  ny: number,
  keepPositive: boolean,
): Point2D[] {
  const out: Point2D[] = [];
  const n = poly.length;
  if (n === 0) return out;

  const evalDist = (p: Point2D) => (p.x - mx) * nx + (p.y - my) * ny;
  const isInside = (d: number) => (keepPositive ? d >= -1e-4 : d <= 1e-4);

  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = evalDist(a);
    const db = evalDist(b);
    const aIn = isInside(da);
    const bIn = isInside(db);

    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const denom = da - db;
      if (Math.abs(denom) > 1e-6) {
        const t = da / denom;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    } else if (!aIn && bIn) {
      const denom = da - db;
      if (Math.abs(denom) > 1e-6) {
        const t = da / denom;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
      out.push(b);
    }
  }
  return out;
}

function tracePoly(ctx: CanvasRenderingContext2D, poly: Point2D[]) {
  if (poly.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(poly[0].x, poly[0].y);
  for (let i = 1; i < poly.length; i += 1) {
    ctx.lineTo(poly[i].x, poly[i].y);
  }
  ctx.closePath();
}

function constrainCurlTip(rawX: number, rawY: number, w: number, h: number): Point2D {
  let x = Math.max(-w * 1.08, Math.min(w - 0.5, rawX));
  let y = Math.max(-h * 0.2, Math.min(h * 1.06, rawY));

  // Spine constraint 1: bottom edge of paper pivots naturally around left spine (0, H)
  if (x > 0) {
    const dxS = x;
    const dyS = y - h;
    const distS = Math.hypot(dxS, dyS);
    if (distS > w) {
      const k = w / distS;
      x = dxS * k;
      y = h + dyS * k;
    }

    // Spine constraint 2: diagonal pivots naturally around top-left Gem paperclip (0, 0)
    const diag = Math.hypot(w, h);
    const distTL = Math.hypot(x, y);
    if (distTL > diag) {
      const k = diag / distTL;
      x *= k;
      y *= k;
    }
  }

  // Avoid degenerate zero-length fold when tip sits directly on corner (w, h)
  if (Math.hypot(w - x, h - y) < 1.0) {
    x = w - 1.0;
    y = h - 0.6;
  }

  return { x, y };
}

function drawKindlePageCurl(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  dpr: number,
  topCanvas: HTMLCanvasElement | null,
  underCanvas: HTMLCanvasElement | null,
  tip: Point2D,
  speedBoost: number,
) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Pass 1: Draw revealed destination page underneath
  if (underCanvas) {
    ctx.drawImage(underCanvas, 0, 0, w, h);
  } else {
    ctx.fillStyle = '#FCFBF8';
    ctx.fillRect(0, 0, w, h);
  }

  const dx = w - tip.x;
  const dy = h - tip.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1.2) {
    if (topCanvas) ctx.drawImage(topCanvas, 0, 0, w, h);
    return;
  }

  // Perpendicular bisector of corner (w, h) and dragged tip (tip.x, tip.y)
  const mx = (w + tip.x) * 0.5;
  const my = (h + tip.y) * 0.5;
  const nx = dx / dist;
  const ny = dy / dist;

  // Exact geometric progress from 0 (tip at x = w) to 1 (tip at x = -w, crease leaves left spine)
  const geomProgress = Math.max(0, Math.min(1, (w - tip.x) / (w * 2.0)));
  const liftBell = Math.sin(geomProgress * Math.PI); // peaks smoothly mid-turn, zero at both flat ends

  const pageRect: Point2D[] = [
    { x: 0, y: 0 },
    { x: w, y: 0 },
    { x: w, y: h },
    { x: 0, y: h },
  ];

  const unpeeledPoly = clipPolygonByHalfPlane(pageRect, mx, my, nx, ny, false);
  const revealedPoly = clipPolygonByHalfPlane(pageRect, mx, my, nx, ny, true);

  // Pass 2: Draw unpeeled front portion of top page
  if (unpeeledPoly.length >= 3) {
    ctx.save();
    tracePoly(ctx, unpeeledPoly);
    ctx.clip();
    if (topCanvas) {
      ctx.drawImage(topCanvas, 0, 0, w, h);
    } else {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
  }

  // Pass 3: Dynamic curved crease shadow cast onto the revealed underneath page
  if (revealedPoly.length >= 3 && liftBell > 0.01) {
    const underShadowDepth = Math.min(w * 0.4, 14 + liftBell * 36 + speedBoost * 16);
    const fadeOut = Math.max(0, 1 - Math.max(0, geomProgress - 0.84) * 6.2);
    if (fadeOut > 0.01) {
      ctx.save();
      tracePoly(ctx, revealedPoly);
      ctx.clip();
      const grad = ctx.createLinearGradient(
        mx,
        my,
        mx + nx * underShadowDepth,
        my + ny * underShadowDepth,
      );
      grad.addColorStop(0, `rgba(12, 14, 22, ${(0.26 + speedBoost * 0.08) * fadeOut})`);
      grad.addColorStop(0.24, `rgba(12, 14, 22, ${(0.12 + speedBoost * 0.04) * fadeOut})`);
      grad.addColorStop(0.62, `rgba(12, 14, 22, ${0.032 * fadeOut})`);
      grad.addColorStop(1, 'rgba(12, 14, 22, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
  }

  // Pass 4: Curled backside flap (mirrored archival paper underside + cylindrical specular light)
  if (revealedPoly.length >= 3) {
    const reflectedPoly = revealedPoly.map((q) => {
      const s = (q.x - mx) * nx + (q.y - my) * ny;
      return {
        x: q.x - 2 * s * nx,
        y: q.y - 2 * s * ny,
      };
    });

    const flapOpacity = Math.max(0, 1 - Math.max(0, geomProgress - 0.88) * 8.4);
    if (flapOpacity > 0.01) {
      // 4a. Soft lifted drop shadow cast by the curled flap onto the unpeeled front sheet
      ctx.save();
      ctx.globalAlpha = flapOpacity;
      ctx.shadowColor = `rgba(12, 14, 22, ${0.21 + speedBoost * 0.06})`;
      ctx.shadowBlur = 10 + liftBell * 20 + speedBoost * 10;
      ctx.shadowOffsetX = -nx * (2.5 + liftBell * 6);
      ctx.shadowOffsetY = -ny * (2.5 + liftBell * 6);
      tracePoly(ctx, reflectedPoly);
      ctx.fillStyle = '#F7F5F0';
      ctx.fill();
      ctx.restore();

      // 4b. Clipped backside paper + subtle mirrored ink bleed-through + 3D cylindrical curl lighting
      ctx.save();
      ctx.globalAlpha = flapOpacity;
      tracePoly(ctx, reflectedPoly);
      ctx.clip();

      // Warm archival ivory paper underside
      ctx.fillStyle = '#F7F5EF';
      ctx.fillRect(0, 0, w, h);

      // Authentic mirrored ink bleed-through from the front of the turning sheet
      if (topCanvas) {
        const dot = mx * nx + my * ny;
        const a = 1 - 2 * nx * nx;
        const b = -2 * nx * ny;
        const c = -2 * nx * ny;
        const d = 1 - 2 * ny * ny;
        const e = 2 * nx * dot;
        const f = 2 * ny * dot;

        ctx.save();
        ctx.globalAlpha = 0.14 * flapOpacity;
        ctx.transform(a, b, c, d, e, f);
        ctx.drawImage(topCanvas, 0, 0, w, h);
        ctx.restore();
      }

      // Cylindrical curl specular highlight & crease shading (reacts to curl width & peel velocity)
      const curlBandWidth = Math.min(w * 0.54, 20 + liftBell * 48 + speedBoost * 18);
      const ridgeGrad = ctx.createLinearGradient(
        mx,
        my,
        mx - nx * curlBandWidth,
        my - ny * curlBandWidth,
      );
      ridgeGrad.addColorStop(0, 'rgba(15, 18, 26, 0.16)');
      ridgeGrad.addColorStop(0.11, 'rgba(218, 212, 200, 0.22)');
      ridgeGrad.addColorStop(0.32, `rgba(255, 255, 255, ${0.68 + speedBoost * 0.14})`);
      ridgeGrad.addColorStop(0.62, 'rgba(222, 216, 205, 0.18)');
      ridgeGrad.addColorStop(1, 'rgba(165, 158, 145, 0.08)');
      ctx.fillStyle = ridgeGrad;
      ctx.fillRect(0, 0, w, h);

      // Delicate outer paper-edge rim
      tracePoly(ctx, reflectedPoly);
      ctx.strokeStyle = 'rgba(15, 18, 26, 0.11)';
      ctx.lineWidth = 0.85;
      ctx.stroke();

      ctx.restore();
    }
  }
}

function computeReleaseVelocity(samples: VelocitySample[]): {
  vx: number;
  vy: number;
  speed: number;
} {
  if (samples.length < 2) return { vx: 0, vy: 0, speed: 0 };
  const latest = samples[samples.length - 1];
  let base = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    base = samples[i];
    if (latest.t - base.t >= 35) break;
  }
  const dt = Math.max(8, latest.t - base.t);
  const vx = (latest.x - base.x) / dt;
  const vy = (latest.y - base.y) / dt;
  return { vx, vy, speed: Math.hypot(vx, vy) };
}

/**
 * Real-time interactive Kindle-style page-peel overlay & corner grab handles.
 * - Drag bottom-right corner leftward/upward to peel to the next page (or quick-tap).
 * - Drag bottom-left corner rightward to unfold the previous page back over.
 * - Guaranteed to ALWAYS settle smoothly (either completing the turn or springing back)
 *   via window-level pointer/blur listeners, always-mounted canvas, and external page-change reset.
 */
export function PdfPageCurlLayer({
  safePage,
  numPages,
  enabled,
  getCurrentBitmap,
  requestNeighborBitmap,
  onPeelStateChange,
  onCommitPage,
}: PdfPageCurlOverlayProps) {
  const [isCurling, setIsCurling] = useState(false);
  const [rightHovered, setRightHovered] = useState(false);
  const [leftHovered, setLeftHovered] = useState(false);

  const layerRef = useRef<HTMLDivElement | null>(null);
  const curlCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const activeSessionRef = useRef<CurlSession | null>(null);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);

  const stopLoop = useCallback(() => {
    if (animFrameRef.current !== null) {
      window.cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
  }, []);

  const detachWindowListeners = useCallback(() => {
    if (cleanupWindowListenersRef.current) {
      cleanupWindowListenersRef.current();
      cleanupWindowListenersRef.current = null;
    }
  }, []);

  const clearSession = useCallback(() => {
    detachWindowListeners();
    stopLoop();
    activeSessionRef.current = null;
    setIsCurling(false);
    onPeelStateChange?.(false);
  }, [detachWindowListeners, stopLoop, onPeelStateChange]);

  // If safePage changes externally (e.g., Vernier scrubber, prev/next buttons, wheel scroll, citation jump),
  // immediately clear any stale curl overlay so it can NEVER remain stuck!
  useEffect(() => {
    const session = activeSessionRef.current;
    if (!session) return;
    if (session.committed && safePage === session.targetPage) {
      return;
    }
    if (safePage !== session.originPage) {
      clearSession();
    }
  }, [safePage, clearSession]);

  // Clean up on disable (e.g., while zoomed in) or unmount
  useEffect(() => {
    if (!enabled) {
      setRightHovered(false);
      setLeftHovered(false);
      if (activeSessionRef.current) {
        clearSession();
      }
    }
  }, [enabled, clearSession]);

  useEffect(() => {
    return () => {
      detachWindowListeners();
      stopLoop();
    };
  }, [detachWindowListeners, stopLoop]);

  const renderLoop = useCallback(() => {
    const session = activeSessionRef.current;
    const canvas = curlCanvasRef.current;
    if (!session || !canvas) {
      animFrameRef.current = null;
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      animFrameRef.current = null;
      return;
    }

    const now = performance.now();

    if (session.dragging) {
      const speedBoost = Math.min(1, session.smoothedSpeed / 1.6);
      const followAlpha = 0.45 + speedBoost * 0.4;
      session.renderedTip = {
        x:
          session.renderedTip.x +
          (session.pointerTip.x - session.renderedTip.x) * followAlpha,
        y:
          session.renderedTip.y +
          (session.pointerTip.y - session.renderedTip.y) * followAlpha,
      };
      const constrained = constrainCurlTip(
        session.renderedTip.x,
        session.renderedTip.y,
        session.w,
        session.h,
      );
      drawKindlePageCurl(
        ctx,
        session.w,
        session.h,
        session.dpr,
        session.topCanvas,
        session.underCanvas,
        constrained,
        speedBoost,
      );
      animFrameRef.current = window.requestAnimationFrame(renderLoop);
      return;
    }

    if (session.releaseAnim) {
      const anim = session.releaseAnim;
      const u = Math.max(0, Math.min(1, (now - anim.startTime) / anim.durationMs));
      // Smooth velocity-matched deceleration: snappy quartic for fast flicks, calm cubic drape for slow peels
      const eased = anim.fastFlick
        ? 1 - Math.pow(1 - u, 4)
        : 1 - Math.pow(1 - u, 3);

      const curX = anim.from.x + (anim.to.x - anim.from.x) * eased;
      const curY = anim.from.y + (anim.to.y - anim.from.y) * eased;
      const arcLift = Math.sin(u * Math.PI) * (anim.fastFlick ? 14 : 7);

      const tip = constrainCurlTip(curX, curY - arcLift, session.w, session.h);
      const speedBoost = anim.fastFlick ? (1 - u) * 0.72 : (1 - u) * 0.22;

      drawKindlePageCurl(
        ctx,
        session.w,
        session.h,
        session.dpr,
        session.topCanvas,
        session.underCanvas,
        tip,
        speedBoost,
      );

      if (u < 1) {
        animFrameRef.current = window.requestAnimationFrame(renderLoop);
      } else {
        animFrameRef.current = null;
        if (anim.commit) {
          session.committed = true;
          const targetPage = session.targetPage;
          const targetBitmap = session.targetBitmap;
          onCommitPage(targetPage, targetBitmap);
          // Clear curl canvas cleanly on the next frame after main canvas paints
          window.requestAnimationFrame(() => {
            if (activeSessionRef.current === session) {
              activeSessionRef.current = null;
              setIsCurling(false);
              onPeelStateChange?.(false);
            }
          });
        } else {
          activeSessionRef.current = null;
          setIsCurling(false);
          onPeelStateChange?.(false);
        }
      }
    }
  }, [onCommitPage, onPeelStateChange]);

  const finishActiveDrag = useCallback(
    (forceSnapBack = false) => {
      const session = activeSessionRef.current;
      if (!session || !session.dragging) return;

      detachWindowListeners();
      session.dragging = false;

      const now = performance.now();
      const elapsed = now - session.startTime;
      const { vx, speed } = computeReleaseVelocity(session.samples);
      const isQuickTap = !forceSnapBack && session.maxMoveDist < 9 && elapsed < 260;

      const w = session.w;
      const h = session.h;
      let shouldCommit = false;
      let fastFlick = false;

      if (!forceSnapBack) {
        if (isQuickTap) {
          shouldCommit = true;
          fastFlick = false;
        } else if (session.direction === 'next') {
          // Turning progress: 0 at right edge (w), 0.5 at left spine (0), 1.0 at (-w)
          // Commit once user peels past ~32% across the page width (tip.x < 0.56 * w) OR flicks leftward!
          const turnFraction = Math.max(0, (w - session.renderedTip.x) / (w * 1.4));
          const isLeftFlick = vx < -0.32 && turnFraction > 0.05;
          shouldCommit = turnFraction >= 0.34 || isLeftFlick;
          fastFlick = isLeftFlick || Math.abs(vx) > 0.68;
        } else {
          const turnFraction = Math.max(0, (session.renderedTip.x + w * 0.72) / (w * 1.72));
          const isRightFlick = vx > 0.32 && turnFraction > 0.08;
          shouldCommit = turnFraction >= 0.36 || isRightFlick;
          fastFlick = isRightFlick || Math.abs(vx) > 0.68;
        }
      }

      const to: Point2D =
        session.direction === 'next'
          ? shouldCommit
            ? {
                x: -w * 1.06,
                y: Math.max(
                  h * 0.28,
                  Math.min(h * 0.92, session.renderedTip.y - h * 0.06),
                ),
              }
            : { x: w - 0.5, y: h - 0.5 }
          : shouldCommit
            ? { x: w - 0.5, y: h - 0.5 }
            : { x: -w * 1.06, y: h * 0.88 };

      const remDist = Math.hypot(
        to.x - session.renderedTip.x,
        to.y - session.renderedTip.y,
      );
      const distNorm = Math.max(0.18, Math.min(1.15, remDist / Math.max(1, w * 1.45)));

      let durationMs: number;
      if (isQuickTap) {
        durationMs = 310;
      } else if (fastFlick) {
        const velBoost = Math.min(1, Math.max(0, (speed - 0.32) / 1.35));
        durationMs = Math.round((235 - velBoost * 85) * Math.max(0.62, distNorm));
      } else if (shouldCommit) {
        const slowFactor = Math.max(0, 1 - speed / 0.58);
        durationMs = Math.round((275 + slowFactor * 185) * Math.max(0.55, distNorm));
      } else {
        // Smooth proportional snap-back to rest
        durationMs = Math.round(185 + distNorm * 135);
      }

      durationMs = Math.max(135, Math.min(480, durationMs));

      if (shouldCommit) {
        onPeelStateChange?.(true, fastFlick);
      }

      session.releaseAnim = {
        commit: shouldCommit,
        from: { ...session.renderedTip },
        to,
        startTime: now,
        durationMs,
        fastFlick,
      };

      if (animFrameRef.current === null) {
        animFrameRef.current = window.requestAnimationFrame(renderLoop);
      }
    },
    [detachWindowListeners, renderLoop, onPeelStateChange],
  );

  const updateDragFromClientPos = useCallback((clientX: number, clientY: number) => {
    const session = activeSessionRef.current;
    const layer = layerRef.current;
    if (!session || !session.dragging || !layer) return;

    const rect = layer.getBoundingClientRect();
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const now = performance.now();

    const moveDist = Math.hypot(
      clientX - session.startClientX,
      clientY - session.startClientY,
    );
    if (moveDist > session.maxMoveDist) {
      session.maxMoveDist = moveDist;
    }

    session.samples.push({ x: localX, y: localY, t: now });
    if (session.samples.length > 7) {
      session.samples.shift();
    }

    const { speed } = computeReleaseVelocity(session.samples);
    session.smoothedSpeed = session.smoothedSpeed * 0.6 + speed * 0.4;

    if (session.direction === 'next') {
      // Smooth continuous mapping so pulling toward the left edge sweeps the crease cleanly past x = 0
      const relX =
        localX < session.w * 0.42
          ? localX - (session.w * 0.42 - localX) * 0.72
          : localX;
      session.pointerTip = {
        x: Math.max(-session.w * 1.04, Math.min(session.w - 3, relX)),
        y: Math.max(-session.h * 0.14, Math.min(session.h * 1.04, localY)),
      };
    } else {
      const mappedX =
        -session.w * 0.72 + (localX / Math.max(1, session.w)) * session.w * 1.72;
      session.pointerTip = {
        x: Math.max(-session.w * 0.98, Math.min(session.w - 1, mappedX)),
        y: Math.max(session.h * 0.12, Math.min(session.h * 1.04, localY)),
      };
    }
  }, []);

  const startCurlSession = useCallback(
    (direction: 'next' | 'prev', e: React.PointerEvent<HTMLButtonElement>) => {
      if (!enabled) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const targetPage = direction === 'next' ? safePage + 1 : safePage - 1;
      if (targetPage < 1 || targetPage > numPages) return;

      const currentBitmap = getCurrentBitmap();
      const layer = layerRef.current;
      const canvas = curlCanvasRef.current;
      if (!currentBitmap || !layer || !canvas) return;

      e.preventDefault();
      e.stopPropagation();

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Window listeners below guarantee full drag tracking even if capture fails
      }

      detachWindowListeners();
      stopLoop();

      const rect = layer.getBoundingClientRect();
      const w = currentBitmap.cssWidth || rect.width;
      const h = currentBitmap.cssHeight || rect.height;
      if (w <= 10 || h <= 10) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      // Size always-mounted canvas SYNCHRONOUSLY so fast taps/flicks never hit an unmounted canvas
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;

      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;

      const initTip: Point2D =
        direction === 'next'
          ? {
              x: Math.min(w - 18, Math.max(0, localX)),
              y: Math.min(h - 14, Math.max(0, localY)),
            }
          : {
              x: Math.max(-w * 0.65, localX - w * 0.18),
              y: Math.min(h - 12, Math.max(h * 0.35, localY)),
            };

      const now = performance.now();
      const session: CurlSession = {
        pointerId: e.pointerId,
        direction,
        originPage: safePage,
        targetPage,
        committed: false,
        w,
        h,
        dpr,
        topCanvas: direction === 'next' ? currentBitmap.canvas : null,
        underCanvas: direction === 'next' ? null : currentBitmap.canvas,
        targetBitmap: null,
        dragging: true,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startTime: now,
        maxMoveDist: 0,
        pointerTip: initTip,
        renderedTip: initTip,
        samples: [{ x: localX, y: localY, t: now }],
        smoothedSpeed: 0,
        releaseAnim: null,
      };

      activeSessionRef.current = session;
      setIsCurling(true);
      onPeelStateChange?.(true, false);

      // Window-level fail-safe listeners guarantee release is NEVER missed across iframe edges or fast flicks
      const onWinPointerMove = (ev: PointerEvent) => {
        if (activeSessionRef.current !== session || !session.dragging) return;
        if (ev.pointerId !== session.pointerId) return;
        // If mouse button was released outside iframe and re-entered, settle immediately!
        if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) {
          finishActiveDrag(false);
          return;
        }
        updateDragFromClientPos(ev.clientX, ev.clientY);
      };

      const onWinPointerUp = (ev: PointerEvent) => {
        if (activeSessionRef.current !== session || !session.dragging) return;
        if (ev.pointerId !== session.pointerId) return;
        finishActiveDrag(false);
      };

      const onWinPointerCancel = (ev: PointerEvent) => {
        if (activeSessionRef.current !== session || !session.dragging) return;
        if (ev.pointerId !== session.pointerId) return;
        finishActiveDrag(false);
      };

      const onWinBlur = () => {
        if (activeSessionRef.current !== session || !session.dragging) return;
        finishActiveDrag(false);
      };

      window.addEventListener('pointermove', onWinPointerMove, { passive: true });
      window.addEventListener('pointerup', onWinPointerUp, { passive: true });
      window.addEventListener('pointercancel', onWinPointerCancel, { passive: true });
      window.addEventListener('blur', onWinBlur);

      cleanupWindowListenersRef.current = () => {
        window.removeEventListener('pointermove', onWinPointerMove);
        window.removeEventListener('pointerup', onWinPointerUp);
        window.removeEventListener('pointercancel', onWinPointerCancel);
        window.removeEventListener('blur', onWinBlur);
      };

      // Draw frame 0 immediately & start 60fps loop
      const ctx = canvas.getContext('2d');
      if (ctx) {
        drawKindlePageCurl(
          ctx,
          w,
          h,
          dpr,
          session.topCanvas,
          session.underCanvas,
          constrainCurlTip(initTip.x, initTip.y, w, h),
          0,
        );
      }
      animFrameRef.current = window.requestAnimationFrame(renderLoop);

      // Fetch target page bitmap (instant cache hit when pre-warmed)
      void requestNeighborBitmap(targetPage).then((neighbor) => {
        if (activeSessionRef.current !== session || !neighbor) return;
        session.targetBitmap = neighbor;
        if (direction === 'next') {
          session.underCanvas = neighbor.canvas;
        } else {
          session.topCanvas = neighbor.canvas;
        }
      });
    },
    [
      enabled,
      safePage,
      numPages,
      getCurrentBitmap,
      requestNeighborBitmap,
      detachWindowListeners,
      stopLoop,
      renderLoop,
      onPeelStateChange,
      finishActiveDrag,
      updateDragFromClientPos,
    ],
  );

  const handleButtonLostCapture = useCallback(() => {
    const session = activeSessionRef.current;
    if (session && session.dragging) {
      finishActiveDrag(false);
    }
  }, [finishActiveDrag]);

  if (!enabled || numPages <= 1) return null;

  const canGoNext = safePage < numPages;
  const canGoPrev = safePage > 1;

  return (
    <div ref={layerRef} className="pointer-events-none absolute inset-0 z-[24]">
      {/* Always-mounted 60fps Canvas Kindle Page-Curl Renderer (eliminates mount race forever) */}
      <canvas
        ref={curlCanvasRef}
        data-testid="pdf-page-curl-canvas"
        className={`pointer-events-none absolute inset-0 rounded-[5px] ${
          isCurling ? 'block' : 'hidden'
        }`}
      />

      {/* Interactive Bottom-Right Corner Drag-to-Peel Handle (Next Page) */}
      {canGoNext && (
        <button
          type="button"
          data-testid="pdf-peel-corner-next"
          aria-label={`Drag corner to peel to page ${safePage + 1}`}
          title={`Drag corner to peel to page ${safePage + 1}`}
          onPointerEnter={() => setRightHovered(true)}
          onPointerLeave={() => setRightHovered(false)}
          onPointerDown={(e) => startCurlSession('next', e)}
          onPointerUp={() => finishActiveDrag(false)}
          onPointerCancel={() => finishActiveDrag(false)}
          onLostPointerCapture={handleButtonLostCapture}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onCommitPage(safePage + 1, null);
            }
          }}
          className="pointer-events-auto absolute bottom-0 right-0 z-[26] w-14 h-14 flex items-end justify-end overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#D4943A]"
        >
          {/* Resting inviting paper dog-ear (hides seamlessly the moment live curl canvas takes over) */}
          <span
            aria-hidden="true"
            className="block w-8 h-8 origin-bottom-right transition-all duration-200 ease-out"
            style={{
              opacity: isCurling ? 0 : 1,
              transform: rightHovered ? 'scale(1.36)' : 'scale(1)',
              background:
                'linear-gradient(135deg, transparent 47%, rgba(15,16,22,0.09) 48.5%, #ECE8E0 53%, #FDFBF7 70%, #DCD6CB 100%)',
              boxShadow: rightHovered
                ? '-4px -4px 10px rgba(15,16,22,0.16)'
                : '-2px -2px 5px rgba(15,16,22,0.11)',
            }}
          />
        </button>
      )}

      {/* Subtle Bottom-Left Corner Drag-to-Peel Handle (Previous Page) */}
      {canGoPrev && (
        <button
          type="button"
          data-testid="pdf-peel-corner-prev"
          aria-label={`Drag corner to peel back to page ${safePage - 1}`}
          title={`Drag corner to peel back to page ${safePage - 1}`}
          onPointerEnter={() => setLeftHovered(true)}
          onPointerLeave={() => setLeftHovered(false)}
          onPointerDown={(e) => startCurlSession('prev', e)}
          onPointerUp={() => finishActiveDrag(false)}
          onPointerCancel={() => finishActiveDrag(false)}
          onLostPointerCapture={handleButtonLostCapture}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onCommitPage(safePage - 1, null);
            }
          }}
          className="pointer-events-auto absolute bottom-0 left-0 z-[26] w-12 h-12 flex items-end justify-start overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#D4943A]"
        >
          <span
            aria-hidden="true"
            className="block w-6 h-6 origin-bottom-left transition-all duration-200 ease-out"
            style={{
              opacity: isCurling ? 0 : leftHovered ? 0.95 : 0,
              transform: leftHovered ? 'scale(1.25)' : 'scale(0.65)',
              background:
                'linear-gradient(225deg, transparent 47%, rgba(15,16,22,0.09) 48.5%, #ECE8E0 53%, #FDFBF7 70%, #DCD6CB 100%)',
              boxShadow: '3px -3px 8px rgba(15,16,22,0.14)',
            }}
          />
        </button>
      )}
    </div>
  );
}
