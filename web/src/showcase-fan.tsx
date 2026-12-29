// Interactive fanned card-deck showcase for HearthCade Play homepage.
// Continuous rAF damped-spring fan physics, hover breathing & side-card peek,
// 1:1 pointer/touch scrubbing with momentum flick, horizontal wheel & arrow keys,
// Key Colour dock-orb sync, long-title protection, and HearthCade Play/Details actions.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { blurb, count, CoverImg, genreName, Link, MatureTag, num, price, shown, t, trialLabel, trialOf, useLang, type GameCard } from './lib';
import { Button, Icon, coverFit, keyColorFor, keyStyle, setDocumentKeyColor } from './ui';
import { CoverMotion } from './cover-motion';
import type { StoreStats } from './store';
import './showcase-fan.css';

type Density = 'desktop' | 'tablet' | 'mobile';

interface SlotSample {
  tx: number;      // % of card width
  ty: number;      // % of card height
  rot: number;     // deg
  scale: number;
  z: number;
  opacity: number;
  scrim: number;
}

// Rest-state control points for |offset| = 0, 1, 2, 3.
// Alternating rotation (+/-/+ on the right, -/+/- on the left) gives the organic hand-dealt fan.
const CURVES: Record<Density, readonly SlotSample[]> = {
  desktop: [
    { tx: 0, ty: 0, rot: 0, scale: 1.0, z: 101, opacity: 1, scrim: 0 },
    { tx: 41, ty: -1.5, rot: 11, scale: 0.78, z: 80, opacity: 1, scrim: 0.24 },
    { tx: 69, ty: -3.0, rot: -13, scale: 0.6, z: 60, opacity: 1, scrim: 0.38 },
    { tx: 88, ty: -4.0, rot: 8, scale: 0.46, z: 40, opacity: 0, scrim: 0.46 },
  ],
  tablet: [
    { tx: 0, ty: 0, rot: 0, scale: 1.0, z: 101, opacity: 1, scrim: 0 },
    { tx: 36, ty: -1.5, rot: 10, scale: 0.78, z: 80, opacity: 1, scrim: 0.24 },
    { tx: 62, ty: -3.0, rot: -12, scale: 0.6, z: 60, opacity: 1, scrim: 0.38 },
    { tx: 80, ty: -4.0, rot: 8, scale: 0.46, z: 40, opacity: 0, scrim: 0.46 },
  ],
  mobile: [
    { tx: 0, ty: 0, rot: 0, scale: 1.0, z: 101, opacity: 1, scrim: 0 },
    { tx: 26, ty: -1.5, rot: 8, scale: 0.8, z: 80, opacity: 1, scrim: 0.24 },
    { tx: 46, ty: -3.0, rot: -10, scale: 0.62, z: 60, opacity: 1, scrim: 0.38 },
    { tx: 64, ty: -4.0, rot: 6, scale: 0.48, z: 40, opacity: 0, scrim: 0.46 },
  ],
};

const MAX_CARDS = 9;
const SPRING_K = 390;
const SPRING_C = 32;
const HOVER_K = 440;
const HOVER_C = 34;
const EPS = 0.0005;

interface PosSample { x: number; t: number; }

function getDragSpan(s: { cardW: number; density: Density }): number {
  return Math.max(120, s.cardW * (CURVES[s.density][1].tx / 100));
}

function pushSample(samples: PosSample[], x: number, t: number): void {
  samples.push({ x, t });
  const cutoff = t - 90;
  while (samples.length > 10 || (samples.length > 2 && samples[0].t < cutoff)) {
    samples.shift();
  }
}

function computeSampleVelocity(samples: PosSample[], now: number, span: number): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  if (now - last.t > 70) return 0;
  const first = samples[0];
  const dt = Math.max(0.008, (last.t - first.t) / 1000);
  return -(last.x - first.x) / (span * dt);
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const mod = (n: number, m: number) => ((n % m) + m) % m;

function wrapOffset(diff: number, n: number): number {
  let d = diff % n;
  if (d > n / 2) d -= n;
  if (d < -n / 2) d += n;
  return d;
}

function getDensity(width: number): Density {
  if (width <= 720) return 'mobile';
  if (width <= 1040) return 'tablet';
  return 'desktop';
}

function sampleCurve(offset: number, density: Density): SlotSample {
  const pts = CURVES[density];
  const sign = offset < 0 ? -1 : 1;
  const a = Math.abs(offset);
  if (a >= 3) {
    const p = pts[3];
    return {
      tx: sign * p.tx,
      ty: p.ty,
      rot: sign * p.rot,
      scale: p.scale,
      z: Math.max(10, Math.round(p.z - (a - 3) * 10)),
      opacity: 0,
      scrim: p.scrim,
    };
  }
  const lo = Math.floor(a);
  const hi = Math.min(3, lo + 1);
  const f = a - lo;
  const rotF = 0.5 - 0.5 * Math.cos(Math.PI * f);
  const p0 = pts[lo];
  const p1 = pts[hi];
  return {
    tx: sign * lerp(p0.tx, p1.tx, f),
    ty: lerp(p0.ty, p1.ty, f),
    rot: sign * lerp(p0.rot, p1.rot, rotF),
    scale: lerp(p0.scale, p1.scale, f),
    z: Math.round(lerp(p0.z, p1.z, f) - (a > 0.001 ? a * 0.5 : 0)),
    opacity: lerp(p0.opacity, p1.opacity, f),
    scrim: lerp(p0.scrim, p1.scrim, f),
  };
}

function pickLabel(g: GameCard, i: number): string {
  switch (g.pick) {
    case 'featured': return t("Today's pick", '今日推荐');
    case 'rising': return t('Rising fast', '人气飙升');
    case 'new': return t('New', '新上架');
    case 'gem': return t('Hidden gem', '宝藏佳作');
    case 'free': return t('Free', '免费');
    case 'trending': case 'more': return t('Trending', '热门');
  }
  return g.featured ? t("Today's pick", '今日推荐') : i === 0 ? t('#1 this week', '本周第一') : t('Trending', '热门');
}

function textEm(text: string, latin: number): string {
  let em = 0;
  for (const ch of String(text || '')) {
    em += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 1 : latin;
  }
  return Math.max(4, em).toFixed(1);
}

function longestWordEm(text: string): string {
  const words = String(text || '').split(/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u);
  const longest = Math.max(4, ...words.map((w) => [...w].length));
  return (longest * 0.62).toFixed(2);
}

const prefersReduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const canHoverPointer = () => typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches;

export function ShowcaseFan({ games }: { games: GameCard[]; stats?: StoreStats }) {
  const lang = useLang();
  const deck = useMemo(() => {
    const seen = new Set<string>();
    const out: GameCard[] = [];
    for (const raw of games) {
      if (!raw || seen.has(raw.id)) continue;
      seen.add(raw.id);
      out.push(shown(raw));
      if (out.length >= MAX_CARDS) break;
    }
    return out;
  }, [games, lang]);

  const n = deck.length;
  const wrap = n >= 5;
  const [activeIdx, setActiveIdx] = useState(0);

  const rootRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<(HTMLDivElement | null)[]>([]);
  const scrimRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Physics & interaction state kept in refs so scrubbing runs at 60/120fps with zero React re-renders.
  const phys = useRef({
    pos: 0,
    vel: 0,
    target: 0,
    hovered: null as number | null,
    frontHover: 0,
    frontHoverVel: 0,
    cardHover: new Array<number>(MAX_CARDS).fill(0),
    cardHoverVel: new Array<number>(MAX_CARDS).fill(0),
    dragging: false,
    pendingDrag: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startPos: 0,
    samples: [] as PosSample[],
    vx: 0,
    wheelVx: 0,
    lastWheelT: 0,
    cardW: 600,
    density: 'desktop' as Density,
    reduced: false,
    hoverable: false,
    rafId: 0,
    lastFrame: 0,
    wheelSnapTimer: 0,
    suppressClickUntil: 0,
    n: 0,
    wrap: false,
  });

  // Sync deck count and keep activeIdx valid when deck changes.
  useEffect(() => {
    const s = phys.current;
    s.n = n;
    s.wrap = wrap;
    if (n === 0) return;
    const clampedIdx = wrap ? mod(Math.round(s.target), n) : clamp(Math.round(s.target), 0, n - 1);
    if (!wrap) {
      s.target = clampedIdx;
      s.pos = clamp(s.pos, 0, Math.max(0, n - 1));
    }
    setActiveIdx(clampedIdx);
  }, [n, wrap]);

  // Sync Key Colour on :root so the floating bottom dock orb matches the active front card.
  const safeActive = n > 0 ? mod(activeIdx, n) : 0;
  const activeGame = deck[safeActive];
  useEffect(() => {
    if (activeGame) setDocumentKeyColor(keyColorFor(activeGame.slug));
  }, [activeGame?.slug]);

  // Paint a single frame from current ref state to DOM transforms & scrims.
  const applyTransforms = useCallback(() => {
    const s = phys.current;
    const countN = s.n;
    if (countN <= 0) return;
    const useWrap = s.wrap;
    const frontBreath = s.reduced ? 0 : s.frontHover;

    for (let i = 0; i < countN; i++) {
      const el = cardRefs.current[i];
      if (!el) continue;

      const rawDiff = i - s.pos;
      const offset = useWrap ? wrapOffset(rawDiff, countN) : rawDiff;
      const base = sampleCurve(offset, s.density);
      const absOff = Math.abs(offset);
      const sign = offset < 0 ? -1 : 1;

      const sideHover = s.reduced ? 0 : (s.cardHover[i] || 0);
      let tx = base.tx;
      let ty = base.ty;
      let rot = base.rot;
      let scale = base.scale;
      let scrim = base.scrim;
      let z = base.z;

      if (absOff < 0.35) {
        // Front card lift & subtle zoom on hover.
        const frontWeight = 1 - absOff / 0.35;
        ty -= 2 * frontBreath * frontWeight;
        scale *= 1 + 0.045 * frontBreath * frontWeight;
      } else if (absOff < 2.8) {
        // Fan breathes outward when the front card is hovered.
        const sideWeight = clamp(1 - Math.max(0, absOff - 2) / 0.8, 0, 1);
        tx += sign * 8 * frontBreath * sideWeight;

        // Side card peek-out when directly hovered.
        if (sideHover > 0.001) {
          tx += sign * 8 * sideHover;
          ty -= 4 * sideHover;
          scale += 0.055 * sideHover;
          rot = lerp(rot, rot * 0.48, sideHover);
          scrim = lerp(scrim, 0, sideHover);
          z = Math.round(z + 6 * sideHover);
        }
      }

      const opacity = clamp(base.opacity, 0, 1);
      el.style.transform = `translate3d(${tx.toFixed(3)}%, ${ty.toFixed(3)}%, 0) rotate(${rot.toFixed(3)}deg) scale(${scale.toFixed(4)})`;
      el.style.zIndex = String(z);
      el.style.opacity = opacity.toFixed(3);
      el.style.visibility = opacity < 0.01 ? 'hidden' : 'visible';

      const scrimEl = scrimRefs.current[i];
      if (scrimEl) scrimEl.style.opacity = clamp(scrim, 0, 0.55).toFixed(3);
    }
  }, []);

  const wake = useCallback(() => {
    const s = phys.current;
    if (s.rafId || typeof requestAnimationFrame !== 'function') return;
    s.lastFrame = performance.now();

    const tick = (now: number) => {
      const st = phys.current;
      const dt = Math.min(0.032, Math.max(0.001, (now - st.lastFrame) / 1000));
      st.lastFrame = now;

      let moving = false;

      if (st.reduced) {
        st.pos = st.target;
        st.vel = 0;
        st.frontHover = 0;
        st.frontHoverVel = 0;
        for (let i = 0; i < st.n; i++) {
          st.cardHover[i] = 0;
          st.cardHoverVel[i] = 0;
        }
      } else {
        if (!st.dragging) {
          const disp = st.pos - st.target;
          const acc = -SPRING_K * disp - SPRING_C * st.vel;
          st.vel += acc * dt;
          st.pos += st.vel * dt;
          if (Math.abs(st.pos - st.target) < EPS && Math.abs(st.vel) < EPS) {
            st.pos = st.target;
            st.vel = 0;
          } else {
            moving = true;
          }
        } else {
          moving = true;
        }

        const activeMod = st.n > 0 ? mod(Math.round(st.target), st.n) : 0;
        const wantFront = st.hoverable && !st.dragging && st.hovered === activeMod ? 1 : 0;
        {
          const d = st.frontHover - wantFront;
          st.frontHoverVel += (-HOVER_K * d - HOVER_C * st.frontHoverVel) * dt;
          st.frontHover += st.frontHoverVel * dt;
          if (Math.abs(st.frontHover - wantFront) < EPS && Math.abs(st.frontHoverVel) < EPS) {
            st.frontHover = wantFront;
            st.frontHoverVel = 0;
          } else {
            moving = true;
          }
        }

        for (let i = 0; i < st.n; i++) {
          const wantSide = st.hoverable && !st.dragging && st.hovered === i && i !== activeMod ? 1 : 0;
          const d = st.cardHover[i] - wantSide;
          st.cardHoverVel[i] += (-HOVER_K * d - HOVER_C * st.cardHoverVel[i]) * dt;
          st.cardHover[i] += st.cardHoverVel[i] * dt;
          if (Math.abs(st.cardHover[i] - wantSide) < EPS && Math.abs(st.cardHoverVel[i]) < EPS) {
            st.cardHover[i] = wantSide;
            st.cardHoverVel[i] = 0;
          } else {
            moving = true;
          }
        }
      }

      applyTransforms();

      if (moving) {
        st.rafId = requestAnimationFrame(tick);
      } else {
        st.rafId = 0;
      }
    };

    s.rafId = requestAnimationFrame(tick);
  }, [applyTransforms]);

  // Move target index using shortest arc when wrapping.
  const goToIndex = useCallback((nextIdx: number) => {
    const s = phys.current;
    if (s.n <= 0) return;
    if (s.wrap) {
      const targetMod = mod(nextIdx, s.n);
      const curMod = mod(s.target, s.n);
      const delta = wrapOffset(targetMod - curMod, s.n);
      s.target += delta;
      setActiveIdx(targetMod);
    } else {
      const clamped = clamp(nextIdx, 0, s.n - 1);
      s.target = clamped;
      setActiveIdx(clamped);
    }
    wake();
  }, [wake]);

  const stepBy = useCallback((delta: number) => {
    const s = phys.current;
    if (s.n <= 1) return;
    if (s.wrap) {
      s.target = Math.round(s.target) + delta;
      setActiveIdx(mod(Math.round(s.target), s.n));
    } else {
      const clamped = clamp(Math.round(s.target) + delta, 0, s.n - 1);
      s.target = clamped;
      setActiveIdx(clamped);
    }
    wake();
  }, [wake]);

  // Measure container density & card width, react to reduced-motion & resize.
  useEffect(() => {
    const s = phys.current;
    s.reduced = prefersReduced();
    s.hoverable = canHoverPointer();

    const measure = () => {
      const host = rootRef.current;
      const w = host ? host.clientWidth : window.innerWidth;
      s.density = getDensity(w);
      const firstCard = cardRefs.current[0];
      if (firstCard && firstCard.offsetWidth > 0) s.cardW = firstCard.offsetWidth;
      else s.cardW = Math.min(620, Math.max(280, w * 0.46));
      applyTransforms();
      wake();
    };

    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (ro && rootRef.current) ro.observe(rootRef.current);

    const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    const onMq = () => { s.reduced = !!mq?.matches; applyTransforms(); wake(); };
    mq?.addEventListener?.('change', onMq);

    return () => {
      ro?.disconnect();
      mq?.removeEventListener?.('change', onMq);
      if (s.rafId) { cancelAnimationFrame(s.rafId); s.rafId = 0; }
      if (s.wheelSnapTimer) { window.clearTimeout(s.wheelSnapTimer); s.wheelSnapTimer = 0; }
    };
  }, [applyTransforms, wake, n]);

  // Non-passive horizontal wheel/trackpad handler — never hijacks vertical scrolling!
  useEffect(() => {
    const el = stageRef.current;
    if (!el || n <= 1) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Math.abs(e.deltaX) <= 3) return;
      e.preventDefault();
      const s = phys.current;
      const now = performance.now();
      const shift = e.deltaX / Math.max(180, s.cardW * 0.44);
      const dt = s.lastWheelT ? Math.max(0.008, (now - s.lastWheelT) / 1000) : 0.016;
      s.wheelVx = lerp(s.wheelVx, shift / dt, 0.4);
      s.lastWheelT = now;
      if (s.wrap) {
        s.pos += shift;
        s.target = s.pos;
        setActiveIdx(mod(Math.round(s.pos), s.n));
      } else {
        s.pos = clamp(s.pos + shift, -0.25, s.n - 0.75);
        s.target = clamp(s.pos, 0, s.n - 1);
        setActiveIdx(clamp(Math.round(s.pos), 0, s.n - 1));
      }
      applyTransforms();
      if (s.wheelSnapTimer) window.clearTimeout(s.wheelSnapTimer);
      s.wheelSnapTimer = window.setTimeout(() => {
        s.wheelSnapTimer = 0;
        const snapped = s.wrap ? Math.round(s.pos) : clamp(Math.round(s.pos), 0, s.n - 1);
        s.target = snapped;
        s.vel = clamp(s.wheelVx * 0.35, -8, 8);
        s.wheelVx = 0;
        setActiveIdx(s.wrap ? mod(snapped, s.n) : snapped);
        wake();
      }, 100);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [n, applyTransforms, wake]);

  // Pointer drag / swipe with intent lock, zero-jump grab, live tracking, and momentum flick.
  const onPointerDown = (e: PointerEvent | ReactPointerEvent<HTMLDivElement>) => {
    if (n <= 1) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const s = phys.current;
    if (s.wheelSnapTimer) { window.clearTimeout(s.wheelSnapTimer); s.wheelSnapTimer = 0; }
    s.pendingDrag = true;
    s.dragging = false;
    s.pointerId = e.pointerId;
    s.startX = e.clientX;
    s.startY = e.clientY;
    s.startPos = s.pos;
    s.samples = [{ x: e.clientX, t: performance.now() }];
    s.vx = 0;
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = phys.current;
    if ((!s.pendingDrag && !s.dragging) || e.pointerId !== s.pointerId) return;
    const dx = e.clientX - s.startX;
    const dy = e.clientY - s.startY;
    const thresh = e.pointerType === 'touch' ? 6 : 4;
    if (s.pendingDrag) {
      if (Math.hypot(dx, dy) < thresh) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        // Vertical intent: yield immediately to native page scroll.
        s.pendingDrag = false;
        s.pointerId = -1;
        return;
      }
      s.pendingDrag = false;
      s.dragging = true;
      s.hovered = null;
      s.vel = 0;
      s.startX = e.clientX;
      s.startY = e.clientY;
      s.startPos = s.pos;
      s.samples = [{ x: e.clientX, t: performance.now() }];
      stageRef.current?.classList.add('is-dragging');
      try { stageRef.current?.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }

    const now = performance.now();
    const span = getDragSpan(s);
    pushSample(s.samples, e.clientX, now);
    const dragDx = e.clientX - s.startX;
    const rawPos = s.startPos - dragDx / span;
    if (s.wrap) {
      s.pos = rawPos;
    } else {
      // Soft rubber-band beyond ends when deck is non-wrapping (< 5).
      const maxIdx = Math.max(0, s.n - 1);
      if (rawPos < 0) s.pos = rawPos * 0.28;
      else if (rawPos > maxIdx) s.pos = maxIdx + (rawPos - maxIdx) * 0.28;
      else s.pos = rawPos;
    }
    const nearest = s.wrap ? mod(Math.round(s.pos), s.n) : clamp(Math.round(s.pos), 0, s.n - 1);
    setActiveIdx((prev) => (prev === nearest ? prev : nearest));
    applyTransforms();
    wake();
  };

  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = phys.current;
    if (e.pointerId !== s.pointerId) return;
    const wasDragging = s.dragging;
    s.pendingDrag = false;
    s.dragging = false;
    s.pointerId = -1;
    stageRef.current?.classList.remove('is-dragging');
    if (wasDragging) {
      try { stageRef.current?.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      const now = performance.now();
      const span = getDragSpan(s);
      const vx = computeSampleVelocity(s.samples, now, span);
      s.suppressClickUntil = now + 130;
      const baseIdx = Math.round(s.startPos);
      let snapped: number;
      if (Math.abs(vx) >= 1.0) {
        const flickShift = clamp(vx * 0.22, -2.2, 2.2);
        const rawTarget = Math.round(s.pos + flickShift);
        const dir = vx > 0 ? 1 : -1;
        snapped = rawTarget === baseIdx ? baseIdx + dir : rawTarget;
      } else {
        const delta = s.pos - baseIdx;
        if (Math.abs(delta) > 0.34) snapped = baseIdx + (delta > 0 ? 1 : -1);
        else snapped = Math.round(s.pos);
      }
      if (!s.wrap) snapped = clamp(snapped, 0, s.n - 1);
      s.target = snapped;
      s.vel = clamp(vx * 0.92, -14, 14);
      setActiveIdx(s.wrap ? mod(snapped, s.n) : snapped);
      wake();
    }
  };

  const onCardClick = (idx: number, e: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() < phys.current.suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (idx !== safeActive) {
      e.preventDefault();
      e.stopPropagation();
      goToIndex(idx);
    }
  };

  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() < phys.current.suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepBy(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); stepBy(1); }
  };

  const setHovered = (idx: number | null) => {
    const s = phys.current;
    if (!s.hoverable || s.dragging) return;
    if (s.hovered === idx) return;
    s.hovered = idx;
    wake();
  };

  if (!n) return null;

  return (
    <section
      ref={rootRef}
      className="pl-showcase"
      aria-label={t("Today's picks", '今日推荐')}
    >
      <div
        ref={stageRef}
        className="pl-fan-stage"
        tabIndex={n > 1 ? 0 : undefined}
        role="region"
        aria-roledescription="carousel"
        aria-label={t("Today's picks", '今日推荐')}
        onKeyDown={onKeyDown}
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onPointerLeave={() => setHovered(null)}
      >
        <div className="pl-fan-deck">
          {/* Flow spacer guarantees .pl-fan-deck always reserves the exact height of the front card. */}
          <div className="pl-fan-spacer" aria-hidden="true">
            <div className="pl-fan-media-wrap">
              <div className="pl-fan-media" />
            </div>
            <div className="pl-fan-body">
              <div className="pl-fan-meta"><span>&nbsp;</span></div>
              <div className="pl-fan-title hc-display">&nbsp;</div>
              <div className="pl-fan-foot">
                <p className="pl-fan-blurb">&nbsp;</p>
                <div className="pl-fan-acts">
                  <span className="hc-btn hc-btn--md">&nbsp;</span>
                </div>
              </div>
            </div>
          </div>
          {deck.map((g, idx) => {
            const isFront = idx === safeActive;
            const to = `/g/${g.slug}`;
            const trial = trialOf(g);
            const genre = g.tags[0];
            const line = blurb(g);
            const Heading = isFront ? 'h1' : 'h2';
            const titleVars = {
              '--title-em': longestWordEm(g.title),
              '--title-len': textEm(g.title, 0.56),
            } as CSSProperties;

            return (
              <div
                key={g.id}
                ref={(el) => { cardRefs.current[idx] = el; }}
                className={'pl-fan-card' + (isFront ? ' is-front' : ' is-side')}
                style={keyStyle(g.slug)}
                data-front={isFront ? 'true' : undefined}
                aria-hidden={!isFront && n > 1 ? 'true' : undefined}
                onPointerEnter={() => setHovered(idx)}
                onPointerLeave={() => { if (phys.current.hovered === idx) setHovered(null); }}
                onClickCapture={onClickCapture}
                onClick={(e) => onCardClick(idx, e)}
              >
                <div className="pl-fan-media-wrap">
                  <Link
                    to={to}
                    className="pl-fan-media"
                    tabIndex={isFront ? 0 : -1}
                    aria-label={g.title}
                    draggable={false}
                  >
                    {g.cover ? (
                      <CoverImg g={g} src={g.cover} first={isFront} sizes="(max-width: 720px) 84vw, 620px" />
                    ) : (
                      <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}>
                        <span>{g.title}</span>
                      </span>
                    )}
                    {isFront && g.cover && <CoverMotion key={g.slug} src={g.cover_video} mature={g.mature} />}
                    <MatureTag g={g} />
                    <span className="pl-fan-badges">
                      <span className="pl-fan-pill">{pickLabel(g, idx)}</span>
                      {(g.playing ?? 0) > 0 ? (
                        <span className="pl-fan-pill is-live">
                          <i aria-hidden="true" />
                          {t('{n} playing now', '{n} 人正在玩', { n: num(g.playing ?? 0) })}
                        </span>
                      ) : g.plays > 0 ? (
                        <span className="pl-fan-pill">{count(g.plays, 'play', 'plays', '次游玩')}</span>
                      ) : null}
                    </span>
                  </Link>
                </div>

                <div className="pl-fan-body">
                  <div className="pl-fan-meta">
                    {genre && <span>{genreName(genre)}</span>}
                    <span>{price(g.price_cents)}</span>
                    {!!trial && <span>{trialLabel(trial, true)}</span>}
                  </div>

                  <Heading className="pl-fan-title hc-display" style={titleVars} title={g.title}>
                    {g.title}
                  </Heading>

                  <div className="pl-fan-foot">
                    <p className="pl-fan-blurb" title={line || undefined}>{line || ''}</p>
                    <div className="pl-fan-acts">
                      <Button
                        to={to}
                        variant="tint"
                        size="md"
                        tabIndex={isFront ? 0 : -1}
                      >
                        {t('Details', '游戏详情')}
                      </Button>
                      <Button
                        to={g.price_cents > 0 ? to : `${to}?play=1`}
                        variant="onkey"
                        size="md"
                        icon={<Icon kind="play" />}
                        tabIndex={isFront ? 0 : -1}
                      >
                        {g.price_cents > 0 ? t('View game', '查看游戏') : t('Play now', '立即游玩')}
                      </Button>
                    </div>
                  </div>
                </div>

                <div
                  ref={(el) => { scrimRefs.current[idx] = el; }}
                  className="pl-fan-scrim"
                  aria-hidden="true"
                />
              </div>
            );
          })}
        </div>
      </div>

      <div className="pl-fan-controls">
        {n > 1 && (
          <button
            type="button"
            className="pl-fan-nav is-prev"
            onClick={() => stepBy(-1)}
            aria-label={t('Previous', '上一组')}
          >
            <Icon kind="arrow" />
          </button>
        )}

        <Button to="/browse" size="sm" className="pl-fan-all">
          {t('See all', '查看全部')}
        </Button>

        {n > 1 && (
          <button
            type="button"
            className="pl-fan-nav is-next"
            onClick={() => stepBy(1)}
            aria-label={t('Next', '下一组')}
          >
            <Icon kind="arrow" />
          </button>
        )}
      </div>
    </section>
  );
}
