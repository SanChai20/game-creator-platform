// Interactive full-page 2D rigid-body physics toy layer for HearthCade Play homepage.
// Renders via portal into `.pl-shell` so toys span the full viewport width (including gutters)
// and fall past the hero with zero middle barrier, colliding against real cards & shelves below
// all the way down to the bottom of the page.
//
// Physics: 16 varied-size Three.js PBR 3D-lit WebP stickers with exact traced CW convex-hull
// outer-contour colliders, transform-immune layout-space 12-vertex rounded-rect static card
// colliders (zero scroll-animation drift), general convex polygon SAT + edge-clipping solver,
// 8-iter sequential impulse + Coulomb friction + torque, 3-pass zero-slop static separation,
// relative-velocity PD grab with gravity compensation, adaptive 4-substep integration,
// auto-sleep only when zero penetration remains, and smooth scroll-locked dragging.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { t } from './lib';
import { TOY_SHAPES, type ToyShapeSpec } from './showcase-toy-shapes';

interface Vec2 { x: number; y: number; }
interface PointerSample { x: number; y: number; t: number; }

interface Body {
  idx: number;
  hw: number;
  hh: number;
  boundR: number;
  localVerts: Vec2[]; // CW in screen coords (+x right, +y down)
  x: number;
  y: number;
  vx: number;
  vy: number;
  theta: number;
  omega: number;
  invM: number;
  invI: number;
  e: number;
  mu: number;
}

interface StaticBox {
  x: number;
  y: number;
  hw: number;
  hh: number;
  boundR: number;
  localVerts: Vec2[]; // 12-vertex rounded-rect CW contour
}

interface Contact {
  a: number;
  b: number;
  nx: number; // points a -> b
  ny: number;
  px: number;
  py: number;
  pen: number;
}

const STATIC_SELECTOR = '.pl-card, .pl-poster, .pl-rank > a, .pl-tile, .pl-lrow, .hc-surface, .pl-head > a, .pl-head > button, .pl-head > .hc-seg, .pl-head > .pl-arrows';

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const dot = (ax: number, ay: number, bx: number, by: number) => ax * bx + ay * by;

function samplePointerVel(samples: PointerSample[], now: number): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 };
  const last = samples[samples.length - 1];
  if (now - last.t > 65) return { vx: 0, vy: 0 };
  const cutoff = now - 80;
  let first = samples[0];
  for (let i = 0; i < samples.length - 1; i++) {
    if (samples[i].t >= cutoff) { first = samples[i]; break; }
  }
  const dt = Math.max(0.008, (last.t - first.t) / 1000);
  return { vx: (last.x - first.x) / dt, vy: (last.y - first.y) / dt };
}

function worldVerts(b: Body): Vec2[] {
  const c = Math.cos(b.theta);
  const s = Math.sin(b.theta);
  const lv = b.localVerts;
  const out = new Array<Vec2>(lv.length);
  for (let i = 0; i < lv.length; i++) {
    const v = lv[i];
    out[i] = { x: b.x + v.x * c - v.y * s, y: b.y + v.x * s + v.y * c };
  }
  return out;
}

function clipSegment(v1: Vec2, v2: Vec2, nx: number, ny: number, offset: number): Vec2[] {
  const out: Vec2[] = [];
  const d1 = dot(nx, ny, v1.x, v1.y) - offset;
  const d2 = dot(nx, ny, v2.x, v2.y) - offset;
  if (d1 >= 0) out.push(v1);
  if (d2 >= 0) out.push(v2);
  if (d1 * d2 < 0) {
    const tClip = d1 / (d1 - d2);
    out.push({ x: v1.x + (v2.x - v1.x) * tClip, y: v1.y + (v2.y - v1.y) * tClip });
  }
  return out;
}

// CW outward edge normal in screen coords (+x right, +y down): (ey/len, -ex/len).
function edgeNormal(p1: Vec2, p2: Vec2): Vec2 {
  const ex = p2.x - p1.x;
  const ey = p2.y - p1.y;
  const len = Math.hypot(ex, ey) || 1;
  return { x: ey / len, y: -ex / len };
}

// General 2D convex polygon SAT collision detection + incident edge clipping.
// Both polygons MUST be wound clockwise in screen coordinates (+x right, +y down).
function collidePolyPoly(a: Body, b: Body, out: Contact[]): void {
  const va = a.theta === 0
    ? a.localVerts.map((v) => ({ x: a.x + v.x, y: a.y + v.y }))
    : worldVerts(a);
  const vb = b.theta === 0
    ? b.localVerts.map((v) => ({ x: b.x + v.x, y: b.y + v.y }))
    : worldVerts(b);
  const na = va.length;
  const nb = vb.length;

  let minOverlap = Infinity;
  let bestNx = 1;
  let bestNy = 0;
  let refIsA = true;
  let refFaceIdx = 0;

  // Test outward normals of A.
  for (let i = 0; i < na; i++) {
    const p1 = va[i];
    const p2 = va[(i + 1) % na];
    const n = edgeNormal(p1, p2);
    let minA = Infinity, maxA = -Infinity;
    for (let k = 0; k < na; k++) {
      const p = dot(va[k].x, va[k].y, n.x, n.y);
      if (p < minA) minA = p;
      if (p > maxA) maxA = p;
    }
    let minB = Infinity, maxB = -Infinity;
    for (let k = 0; k < nb; k++) {
      const p = dot(vb[k].x, vb[k].y, n.x, n.y);
      if (p < minB) minB = p;
      if (p > maxB) maxB = p;
    }
    const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
    if (overlap <= 0) return;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestNx = n.x;
      bestNy = n.y;
      refIsA = true;
      refFaceIdx = i;
    }
  }

  // Test outward normals of B.
  for (let i = 0; i < nb; i++) {
    const p1 = vb[i];
    const p2 = vb[(i + 1) % nb];
    const n = edgeNormal(p1, p2);
    let minA = Infinity, maxA = -Infinity;
    for (let k = 0; k < na; k++) {
      const p = dot(va[k].x, va[k].y, n.x, n.y);
      if (p < minA) minA = p;
      if (p > maxA) maxA = p;
    }
    let minB = Infinity, maxB = -Infinity;
    for (let k = 0; k < nb; k++) {
      const p = dot(vb[k].x, vb[k].y, n.x, n.y);
      if (p < minB) minB = p;
      if (p > maxB) maxB = p;
    }
    const overlap = Math.min(maxA, maxB) - Math.max(minA, minB);
    if (overlap <= 0) return;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      bestNx = n.x;
      bestNy = n.y;
      refIsA = false;
      refFaceIdx = i;
    }
  }

  // Ensure normal points from A toward B.
  let nx = bestNx;
  let ny = bestNy;
  let flipped = false;
  if (dot(b.x - a.x, b.y - a.y, nx, ny) < 0) {
    nx = -nx;
    ny = -ny;
    flipped = true;
  }

  const refVerts = refIsA ? va : vb;
  const incVerts = refIsA ? vb : va;
  const rn = refVerts.length;
  const inN = incVerts.length;
  // Outward normal of reference face points from ref toward inc.
  const rnx = refIsA ? nx : -nx;
  const rny = refIsA ? ny : -ny;

  // If best axis flipped (rare degenerate centroid overlap), pick the ref face most aligned with rnx, rny.
  let rIdx = refFaceIdx;
  if (flipped) {
    let bestD = -Infinity;
    for (let i = 0; i < rn; i++) {
      const fn = edgeNormal(refVerts[i], refVerts[(i + 1) % rn]);
      const d = dot(fn.x, fn.y, rnx, rny);
      if (d > bestD) { bestD = d; rIdx = i; }
    }
  }
  const refA = refVerts[rIdx];
  const refB = refVerts[(rIdx + 1) % rn];
  const refEx = refB.x - refA.x;
  const refEy = refB.y - refA.y;
  const refLen = Math.hypot(refEx, refEy) || 1;
  const refTx = refEx / refLen;
  const refTy = refEy / refLen;

  // Pick incident face most anti-aligned with ref outward normal.
  let minDot = Infinity;
  let incA = incVerts[0];
  let incB = incVerts[1 % inN];
  for (let i = 0; i < inN; i++) {
    const p1 = incVerts[i];
    const p2 = incVerts[(i + 1) % inN];
    const fn = edgeNormal(p1, p2);
    const d = dot(fn.x, fn.y, rnx, rny);
    if (d < minDot) {
      minDot = d;
      incA = p1;
      incB = p2;
    }
  }

  // Clip incident segment against the two side planes orthogonal to the reference edge.
  let clipped = clipSegment(incA, incB, refTx, refTy, dot(refTx, refTy, refA.x, refA.y));
  if (clipped.length < 2) return;
  clipped = clipSegment(clipped[0], clipped[1], -refTx, -refTy, -dot(refTx, refTy, refB.x, refB.y));
  if (!clipped.length) return;

  const faceOffset = dot(rnx, rny, refA.x, refA.y);
  let added = 0;
  for (const pt of clipped) {
    const sep = dot(rnx, rny, pt.x, pt.y) - faceOffset;
    if (sep <= 0.5) {
      out.push({ a: a.idx, b: b.idx, nx, ny, px: pt.x, py: pt.y, pen: Math.max(0, -sep) });
      added++;
    }
  }
  if (!added) {
    out.push({ a: a.idx, b: b.idx, nx, ny, px: (a.x + b.x) * 0.5, py: (a.y + b.y) * 0.5, pen: minOverlap });
  }
}

// 12-vertex CW rounded-rectangle convex polygon matching each card's real border-radius.
function makeRoundedRectVerts(hw: number, hh: number, r: number): Vec2[] {
  const cr = clamp(r, 0, Math.min(hw, hh) * 0.35);
  if (cr < 1.5) {
    return [
      { x: -hw, y: -hh },
      { x: hw, y: -hh },
      { x: hw, y: hh },
      { x: -hw, y: hh },
    ];
  }
  const s = cr * Math.SQRT1_2;
  const cx = hw - cr;
  const cy = hh - cr;
  // CW order in screen coords (+x right, +y down): top -> right -> bottom -> left.
  return [
    { x: -cx, y: -hh },
    { x: cx, y: -hh },
    { x: cx + s, y: -cy - s },
    { x: hw, y: -cy },
    { x: hw, y: cy },
    { x: cx + s, y: cy + s },
    { x: cx, y: hh },
    { x: -cx, y: hh },
    { x: -cx - s, y: cy + s },
    { x: -hw, y: cy },
    { x: -hw, y: -cy },
    { x: -cx - s, y: -cy - s },
  ];
}

// Transform-immune layout coordinates inside `.pl-shell` (immune to scroll-driven CSS translate/scale & hover transforms).
function layoutOffsetInDoc(el: HTMLElement): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let cur: HTMLElement | null = el;
  while (cur) {
    x += cur.offsetLeft;
    y += cur.offsetTop;
    const parent = cur.offsetParent as HTMLElement | null;
    if (parent) {
      x -= parent.scrollLeft;
      y -= parent.scrollTop;
      x += parent.clientLeft;
      y += parent.clientTop;
    }
    cur = parent;
  }
  return { x, y };
}

function layoutRectInShell(el: HTMLElement, shell: HTMLElement, shellDoc: { x: number; y: number }): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const p = layoutOffsetInDoc(el);
  const left = p.x - shellDoc.x;
  const top = p.y - shellDoc.y;
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  return { left, top, right: left + width, bottom: top + height, width, height };
}

// Convert visible cards & panels below the hero into transform-immune `.pl-shell`-local static colliders.
function scanStaticColliders(shell: HTMLElement): { boxes: StaticBox[]; sig: number } {
  const main = shell.querySelector<HTMLElement>('#main');
  if (!main) return { boxes: [], sig: 0 };
  const shellDoc = layoutOffsetInDoc(shell);
  const nodes = main.querySelectorAll<HTMLElement>(STATIC_SELECTOR);
  const railRectCache = new WeakMap<HTMLElement, { left: number; right: number }>();
  const boxes: StaticBox[] = [];
  let sig = 0;

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el.closest('.pl-showcase, .pl-top, .pl-dock, .pl-foot-band, .pl-toys-arena')) continue;
    const isHeadCtrl = !!el.closest('.pl-head');
    const r = layoutRectInShell(el, shell, shellDoc);
    if (r.width < (isHeadCtrl ? 28 : 32) || r.height < (isHeadCtrl ? 16 : 24)) continue;

    // Skip cards currently scrolled completely out of view inside a horizontal rail.
    const rail = el.closest<HTMLElement>('.pl-rail');
    if (rail) {
      let rr = railRectCache.get(rail);
      if (!rr) {
        const rawR = layoutRectInShell(rail, shell, shellDoc);
        rr = { left: rawR.left, right: rawR.left + rail.clientWidth };
        railRectCache.set(rail, rr);
      }
      if (r.right <= rr.left + 4 || r.left >= rr.right - 4) continue;
    }

    const pad = isHeadCtrl ? 4 : 0;
    const hw = r.width * 0.5 + pad;
    const hh = r.height * 0.5 + pad;
    const cx = r.left + r.width * 0.5;
    const cy = r.top + r.height * 0.5;
    const radiusPx = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 14;
    boxes.push({
      x: cx,
      y: cy,
      hw,
      hh,
      boundR: Math.hypot(hw, hh),
      localVerts: makeRoundedRectVerts(hw, hh, radiusPx),
    });
    sig += Math.round(cx * 3 + cy * 7 + hw * 11 + hh * 13);
  }

  // Tight rendered-text colliders for section headings so stickers never cover titles
  // while still tumbling freely through the empty space between a heading and its right-hand controls.
  const headings = main.querySelectorAll<HTMLElement>('.pl-head > h2');
  for (let i = 0; i < headings.length; i++) {
    const h2 = headings[i];
    if (h2.closest('.pl-showcase, .pl-top, .pl-dock, .pl-foot-band, .pl-toys-arena')) continue;
    const r = layoutRectInShell(h2, shell, shellDoc);
    if (r.width < 28 || r.height < 16) continue;
    let textW = 0;
    try {
      const range = document.createRange();
      range.selectNodeContents(h2);
      const tr = range.getBoundingClientRect();
      if (tr.width > 0) textW = Math.ceil(tr.width) + 12;
    } catch { /* ignore */ }
    const boxW = Math.min(r.width, textW > 0 ? textW : Math.min(r.width, 320));
    const pad = 4;
    const hw = boxW * 0.5 + pad;
    const hh = r.height * 0.5 + pad;
    const cx = r.left + boxW * 0.5;
    const cy = r.top + r.height * 0.5;
    boxes.push({
      x: cx,
      y: cy,
      hw,
      hh,
      boundR: Math.hypot(hw, hh),
      localVerts: makeRoundedRectVerts(hw, hh, 10),
    });
    sig += Math.round(cx * 3 + cy * 7 + hw * 11 + hh * 13);
  }
  return { boxes, sig };
}

const makeStaticTemp = (s: StaticBox, idx: number): Body => ({
  idx,
  hw: s.hw,
  hh: s.hh,
  boundR: s.boundR,
  localVerts: s.localVerts,
  x: s.x,
  y: s.y,
  vx: 0,
  vy: 0,
  theta: 0,
  omega: 0,
  invM: 0,
  invI: 0,
  e: 0.35,
  mu: 0.65,
});

function scaleForWidth(w: number): number {
  if (w <= 640) return 0.60;
  if (w <= 960) return 0.80;
  return 1.0;
}

export function ShowcaseToys() {
  const [shell, setShell] = useState<HTMLElement | null>(null);
  const [specs, setSpecs] = useState<readonly ToyShapeSpec[]>(() => TOY_SHAPES);
  const arenaRef = useRef<HTMLDivElement>(null);
  const toyRefs = useRef<(HTMLDivElement | null)[]>([]);
  const scaleRef = useRef(1);

  const sim = useRef({
    bodies: [] as Body[],
    statics: [] as StaticBox[],
    staticSig: 0,
    maxPen: 0,
    width: 1280,
    height: 2400,
    visible: true,
    reduced: false,
    quietTime: 0,
    rafId: 0,
    lastT: 0,
    grab: null as null | {
      idx: number;
      pointerId: number;
      localX: number;
      localY: number;
      px: number;
      py: number;
      pvx: number;
      pvy: number;
      clientX: number;
      clientY: number;
      samples: PointerSample[];
    },
  });

  useEffect(() => {
    setShell(document.querySelector<HTMLElement>('.pl-shell'));
  }, []);

  const buildBodies = useCallback((
    list: readonly ToyShapeSpec[],
    width: number,
    height: number,
    scale: number,
    mode: 'hero' | 'static',
    baseY = 0,
  ) => {
    const bodies: Body[] = [];
    const padX = Math.min(72, width * 0.055);
    const usableW = Math.max(180, width - padX * 2);
    const step = list.length > 1 ? usableW / (list.length - 1) : 0;

    for (let i = 0; i < list.length; i++) {
      const sp = list[i];
      const w = sp.w * scale;
      const h = sp.h * scale;
      const hw = w * 0.5;
      const hh = h * 0.5;
      const localVerts: Vec2[] = sp.hull.map(([hx, hy]) => ({ x: hx * w, y: hy * h }));
      let boundR = 1;
      let r2Sum = 0;
      for (let k = 0; k < localVerts.length; k++) {
        const v = localVerts[k];
        const d2 = v.x * v.x + v.y * v.y;
        r2Sum += d2;
        const d = Math.sqrt(d2);
        if (d > boundR) boundR = d;
      }

      const mass = sp.mass * scale;
      const avgR2 = r2Sum / Math.max(1, localVerts.length);
      const inertia = Math.max(220, mass * avgR2 * 0.9);

      const jitterX = mode === 'static' ? 0 : ((i * 37) % 44) - 22;
      const x = clamp(padX + (list.length > 1 ? i * step : usableW * 0.5) + jitterX, hw + 12, width - hw - 12);

      let y: number;
      let vx = 0;
      let vy = 0;
      let omega = 0;

      if (mode === 'static') {
        y = Math.max(60, height - hh - 12);
      } else {
        // Spawn across the lower edge of the showcase so toys land & perch cleanly on cards below or tumble into gutters.
        y = clamp(baseY - 90 + ((i * 31) % 130), 80, Math.max(120, height - 120));
        vx = ((i % 3) - 1) * 42;
        vy = 90 + (i % 4) * 36;
        omega = (i % 2 === 0 ? 1 : -1) * 0.65;
      }

      bodies.push({
        idx: i,
        hw,
        hh,
        boundR,
        localVerts,
        x,
        y,
        vx,
        vy,
        theta: ((i % 5) - 2) * 0.08,
        omega,
        invM: 1 / Math.max(0.2, mass),
        invI: 1 / inertia,
        e: sp.restitution,
        mu: sp.friction,
      });
    }
    return bodies;
  }, []);

  const renderBodies = useCallback(() => {
    const bs = sim.current.bodies;
    for (let i = 0; i < bs.length; i++) {
      const el = toyRefs.current[i];
      if (!el) continue;
      const b = bs[i];
      el.style.transform = `translate3d(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px, 0) rotate(${b.theta.toFixed(4)}rad)`;
    }
  }, []);

  const stepPhysics = useCallback((dt: number) => {
    const st = sim.current;
    const bs = st.bodies;
    const statics = st.statics;
    const W = st.width;
    const H = st.height;
    const gravity = 1480;
    const grab = st.grab;

    // Auto-scroll smoothly when dragging a toy near top or bottom of viewport.
    if (grab && shell) {
      const vh = window.innerHeight;
      let scrollDelta = 0;
      if (grab.clientY > vh - 64) scrollDelta = 4;
      else if (grab.clientY < 64) scrollDelta = -4;
      if (scrollDelta !== 0) {
        const before = window.scrollY;
        window.scrollBy(0, scrollDelta);
        const actual = window.scrollY - before;
        grab.py = clamp(grab.py + actual, 20, H - 20);
      }
    }

    // Integrate gravity, grab joint & velocity damping.
    for (let i = 0; i < bs.length; i++) {
      const b = bs[i];
      b.vy += gravity * dt;

      if (grab && grab.idx === i) {
        const c = Math.cos(b.theta);
        const s = Math.sin(b.theta);
        const rx = grab.localX * c - grab.localY * s;
        const ry = grab.localX * s + grab.localY * c;
        const wx = b.x + rx;
        const wy = b.y + ry;

        const ex = grab.px - wx;
        const ey = grab.py - wy;
        const vxPt = b.vx - b.omega * ry;
        const vyPt = b.vy + b.omega * rx;

        // Relative-velocity PD control + gravity compensation -> zero sag & tight 1:1 cursor tracking.
        const k = 950 / b.invM;
        const d = 54 / b.invM;
        const fx = ex * k + (grab.pvx - vxPt) * d;
        const fy = ey * k + (grab.pvy - vyPt) * d + gravity / b.invM;

        b.vx += fx * b.invM * dt;
        b.vy += fy * b.invM * dt;
        b.omega += (rx * fy - ry * fx) * b.invI * dt * 0.55;
        b.omega *= Math.pow(0.84, dt * 60);
      }

      b.vx *= Math.pow(0.92, dt * 60 * 0.11);
      b.vy *= Math.pow(0.92, dt * 60 * 0.08);
      b.omega *= Math.pow(0.88, dt * 60 * 0.15);

      const spd = Math.hypot(b.vx, b.vy);
      if (spd > 2600) { b.vx = (b.vx / spd) * 2600; b.vy = (b.vy / spd) * 2600; }
      b.omega = clamp(b.omega, -11, 11);

      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.theta += b.omega * dt;
    }

    // Collect dynamic-dynamic convex hull contacts.
    const contacts: Contact[] = [];
    for (let i = 0; i < bs.length; i++) {
      for (let j = i + 1; j < bs.length; j++) {
        const a = bs[i];
        const b = bs[j];
        if (Math.hypot(b.x - a.x, b.y - a.y) > a.boundR + b.boundR) continue;
        collidePolyPoly(a, b, contacts);
      }
    }

    // Collect dynamic vs static rounded-rect card contacts (broadphase AABB culled).
    interface StaticContact { bodyIdx: number; nx: number; ny: number; px: number; py: number; pen: number; }
    const sContacts: StaticContact[] = [];
    for (let i = 0; i < bs.length; i++) {
      const b = bs[i];
      for (let sIdx = 0; sIdx < statics.length; sIdx++) {
        const s = statics[sIdx];
        if (Math.abs(b.x - s.x) > b.boundR + s.hw || Math.abs(b.y - s.y) > b.boundR + s.hh) continue;
        const sBody = makeStaticTemp(s, -1);
        const tmp: Contact[] = [];
        collidePolyPoly(b, sBody, tmp);
        for (let k = 0; k < tmp.length; k++) {
          const tc = tmp[k];
          // tmp normal points b -> static; flip so normal points static -> b.
          sContacts.push({ bodyIdx: i, nx: -tc.nx, ny: -tc.ny, px: tc.px, py: tc.py, pen: tc.pen });
        }
      }
    }

    // Sequential impulse solver (8 iterations).
    const ITERS = 8;
    for (let it = 0; it < ITERS; it++) {
      // Dynamic vs dynamic.
      for (let k = 0; k < contacts.length; k++) {
        const c = contacts[k];
        const a = bs[c.a];
        const b = bs[c.b];
        const rax = c.px - a.x, ray = c.py - a.y;
        const rbx = c.px - b.x, rby = c.py - b.y;

        const rvx = (b.vx - b.omega * rby) - (a.vx - a.omega * ray);
        const rvy = (b.vy + b.omega * rbx) - (a.vy + a.omega * rax);
        const velN = dot(rvx, rvy, c.nx, c.ny);
        if (velN > 0) continue;

        const raCrossN = rax * c.ny - ray * c.nx;
        const rbCrossN = rbx * c.ny - rby * c.nx;
        const invMassSum = a.invM + b.invM + raCrossN * raCrossN * a.invI + rbCrossN * rbCrossN * b.invI;
        if (invMassSum <= 0) continue;

        const e = Math.abs(velN) < 95 ? 0 : Math.min(a.e, b.e);
        const jn = (-(1 + e) * velN) / invMassSum;
        const jx = c.nx * jn;
        const jy = c.ny * jn;

        a.vx -= jx * a.invM;
        a.vy -= jy * a.invM;
        a.omega -= (rax * jy - ray * jx) * a.invI;
        b.vx += jx * b.invM;
        b.vy += jy * b.invM;
        b.omega += (rbx * jy - rby * jx) * b.invI;

        const rvx2 = (b.vx - b.omega * rby) - (a.vx - a.omega * ray);
        const rvy2 = (b.vy + b.omega * rbx) - (a.vy + a.omega * rax);
        let tx = rvx2 - dot(rvx2, rvy2, c.nx, c.ny) * c.nx;
        let ty = rvy2 - dot(rvx2, rvy2, c.nx, c.ny) * c.ny;
        const tLen = Math.hypot(tx, ty);
        if (tLen > 1e-4) {
          tx /= tLen;
          ty /= tLen;
          const raCrossT = rax * ty - ray * tx;
          const rbCrossT = rbx * ty - rby * tx;
          const invMassT = a.invM + b.invM + raCrossT * raCrossT * a.invI + rbCrossT * rbCrossT * b.invI;
          let jt = -dot(rvx2, rvy2, tx, ty) / invMassT;
          const mu = Math.sqrt(a.mu * b.mu);
          jt = clamp(jt, -jn * mu, jn * mu);
          const ftx = tx * jt;
          const fty = ty * jt;
          a.vx -= ftx * a.invM;
          a.vy -= fty * a.invM;
          a.omega -= (rax * fty - ray * ftx) * a.invI;
          b.vx += ftx * b.invM;
          b.vy += fty * b.invM;
          b.omega += (rbx * fty - rby * ftx) * b.invI;
        }
      }

      // Dynamic vs static rounded-rect card colliders.
      for (let k = 0; k < sContacts.length; k++) {
        const sc = sContacts[k];
        const b = bs[sc.bodyIdx];
        const rx = sc.px - b.x;
        const ry = sc.py - b.y;
        const vx = b.vx - b.omega * ry;
        const vy = b.vy + b.omega * rx;
        const vn = dot(vx, vy, sc.nx, sc.ny);
        if (vn < 0) {
          const rcn = rx * sc.ny - ry * sc.nx;
          const invS = b.invM + rcn * rcn * b.invI;
          const e = Math.abs(vn) < 105 ? 0 : Math.min(b.e, 0.35);
          const jn = (-(1 + e) * vn) / invS;
          b.vx += sc.nx * jn * b.invM;
          b.vy += sc.ny * jn * b.invM;
          b.omega += rcn * jn * b.invI;

          const tx = -sc.ny;
          const ty = sc.nx;
          const vt = dot(b.vx - b.omega * ry, b.vy + b.omega * rx, tx, ty);
          const rct = rx * ty - ry * tx;
          const invT = b.invM + rct * rct * b.invI;
          let jt = -vt / invT;
          const mu = Math.sqrt(b.mu * 0.65);
          jt = clamp(jt, -jn * mu, jn * mu);
          b.vx += tx * jt * b.invM;
          b.vy += ty * jt * b.invM;
          b.omega += rct * jt * b.invI;
        }
      }

      // Full-page `.pl-shell` bounds over actual convex hull vertices.
      for (let i = 0; i < bs.length; i++) {
        const b = bs[i];
        const pts = worldVerts(b);
        for (let p = 0; p < pts.length; p++) {
          const pt = pts[p];
          const checks: [number, number, number][] = [];
          if (pt.y > H - 2) checks.push([0, -1, pt.y - (H - 2)]);
          if (pt.y < 2) checks.push([0, 1, 2 - pt.y]);
          if (pt.x < 2) checks.push([1, 0, 2 - pt.x]);
          if (pt.x > W - 2) checks.push([-1, 0, pt.x - (W - 2)]);

          for (let q = 0; q < checks.length; q++) {
            const [nx, ny, pen] = checks[q];
            const rx = pt.x - b.x;
            const ry = pt.y - b.y;
            const vx = b.vx - b.omega * ry;
            const vy = b.vy + b.omega * rx;
            const vn = dot(vx, vy, nx, ny);
            if (vn < 0) {
              const rcn = rx * ny - ry * nx;
              const invS = b.invM + rcn * rcn * b.invI;
              const e = Math.abs(vn) < 110 ? 0 : b.e * 0.85;
              const jn = (-(1 + e) * vn) / invS;
              b.vx += nx * jn * b.invM;
              b.vy += ny * jn * b.invM;
              b.omega += rcn * jn * b.invI;

              const tx = -ny;
              const ty = nx;
              const vt = dot(b.vx - b.omega * ry, b.vy + b.omega * rx, tx, ty);
              const rct = rx * ty - ry * tx;
              const invT = b.invM + rct * rct * b.invI;
              let jt = -vt / invT;
              jt = clamp(jt, -jn * b.mu, jn * b.mu);
              b.vx += tx * jt * b.invM;
              b.vy += ty * jt * b.invM;
              b.omega += rct * jt * b.invI;
            }
            if (it === ITERS - 1 && pen > 0) {
              b.x += nx * pen * 0.96;
              b.y += ny * pen * 0.96;
            }
          }
        }
      }
    }

    // Tight dynamic-dynamic positional correction so stacked stickers kiss edge-to-edge.
    const slop = 0.15;
    const percent = 0.72;
    for (let k = 0; k < contacts.length; k++) {
      const c = contacts[k];
      if (c.pen <= slop) continue;
      const a = bs[c.a];
      const b = bs[c.b];
      const invSum = a.invM + b.invM;
      if (invSum <= 0) continue;
      const corr = Math.min(28, (percent * (c.pen - slop)) / invSum);
      a.x -= c.nx * corr * a.invM;
      a.y -= c.ny * corr * a.invM;
      b.x += c.nx * corr * b.invM;
      b.y += c.ny * corr * b.invM;
    }

    // 3-pass ZERO-SLOP static separation guarantee (prevents sinking even under stiff drag or deep overlap).
    let maxPen = 0;
    for (let pass = 0; pass < 3; pass++) {
      let passMax = 0;
      for (let i = 0; i < bs.length; i++) {
        const b = bs[i];
        for (let sIdx = 0; sIdx < statics.length; sIdx++) {
          const s = statics[sIdx];
          if (Math.abs(b.x - s.x) > b.boundR + s.hw || Math.abs(b.y - s.y) > b.boundR + s.hh) continue;
          const sBody = makeStaticTemp(s, -1);
          const tmp: Contact[] = [];
          collidePolyPoly(b, sBody, tmp);
          if (!tmp.length) continue;
          let maxC = tmp[0];
          for (let k = 1; k < tmp.length; k++) {
            if (tmp[k].pen > maxC.pen) maxC = tmp[k];
          }
          if (maxC.pen > 0.05) {
            const nx = -maxC.nx;
            const ny = -maxC.ny;
            b.x += nx * maxC.pen * 0.96;
            b.y += ny * maxC.pen * 0.96;
            const vn = dot(b.vx, b.vy, nx, ny);
            if (vn < 0) {
              b.vx -= nx * vn;
              b.vy -= ny * vn;
            }
            if (maxC.pen > passMax) passMax = maxC.pen;
          }
        }
      }
      maxPen = passMax;
      if (passMax <= 0.05) break;
    }
    st.maxPen = maxPen;

    // Final safety page-bounds clamp.
    for (let i = 0; i < bs.length; i++) {
      const b = bs[i];
      const pad = Math.min(b.hw, b.hh);
      b.x = clamp(b.x, pad * 0.35, W - pad * 0.35);
      b.y = clamp(b.y, pad * 0.35, H - 2);
    }
  }, [shell]);

  const ensureLoop = useCallback(() => {
    const st = sim.current;
    st.quietTime = 0;
    if (st.reduced || !st.visible || st.rafId || typeof requestAnimationFrame !== 'function') return;
    st.lastT = performance.now();
    const tick = (now: number) => {
      const s = sim.current;
      if (s.reduced || !s.visible) { s.rafId = 0; return; }
      const rawDt = Math.min(0.033, Math.max(0.001, (now - s.lastT) / 1000));
      s.lastT = now;

      if (s.grab) {
        const pv = samplePointerVel(s.grab.samples, now);
        s.grab.pvx = pv.vx;
        s.grab.pvy = pv.vy;
      }
      const fast = !!s.grab || s.bodies.some((b) => Math.hypot(b.vx, b.vy) > 650);
      const steps = fast ? 4 : 2;
      const subDt = rawDt / steps;
      for (let k = 0; k < steps; k++) stepPhysics(subDt);
      renderBodies();

      // Never auto-sleep while dragged OR while any static penetration > 0.35px remains.
      let moving = !!s.grab || s.maxPen > 0.35;
      if (!moving) {
        for (let i = 0; i < s.bodies.length; i++) {
          const b = s.bodies[i];
          if (Math.hypot(b.vx, b.vy) >= 4 || Math.abs(b.omega) >= 0.08) {
            moving = true;
            break;
          }
        }
      }
      if (moving) {
        s.quietTime = 0;
        s.rafId = requestAnimationFrame(tick);
      } else {
        s.quietTime += rawDt;
        if (s.quietTime < 0.8) {
          s.rafId = requestAnimationFrame(tick);
        } else {
          s.rafId = 0;
        }
      }
    };
    st.rafId = requestAnimationFrame(tick);
  }, [renderBodies, stepPhysics]);

  useEffect(() => {
    if (!shell) return;
    shell.classList.add('pl-has-toys');
    const st = sim.current;
    const main = shell.querySelector<HTMLElement>('#main');
    st.reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

    const refreshColliders = (wakeIfChanged = false) => {
      const w = shell.clientWidth || window.innerWidth;
      const h = shell.offsetHeight || document.documentElement.scrollHeight || 1600;
      const prevSig = st.staticSig;
      const prevLen = st.statics.length;
      st.width = w;
      st.height = h;
      const res = scanStaticColliders(shell);
      st.statics = res.boxes;
      st.staticSig = res.sig;
      if (wakeIfChanged && (res.boxes.length !== prevLen || res.sig !== prevSig)) ensureLoop();
    };

    const initOrResize = (forceDrop: boolean) => {
      const w = shell.clientWidth || window.innerWidth;
      const h = shell.offsetHeight || document.documentElement.scrollHeight || 1600;
      const isMobile = w <= 640;
      const nextSpecs = isMobile ? TOY_SHAPES.filter((x) => x.mobile) : TOY_SHAPES;
      const nextScale = scaleForWidth(w);

      st.width = w;
      st.height = h;
      const res = scanStaticColliders(shell);
      st.statics = res.boxes;
      st.staticSig = res.sig;

      const showcase = shell.querySelector<HTMLElement>('.pl-showcase');
      const shellDoc = layoutOffsetInDoc(shell);
      const showcaseBottom = showcase
        ? (layoutRectInShell(showcase, shell, shellDoc).bottom)
        : 580;

      const sizeChanged = !st.bodies.length || nextSpecs.length !== st.bodies.length || Math.abs(nextScale - scaleRef.current) > 0.01;
      if (forceDrop || sizeChanged) {
        scaleRef.current = nextScale;
        setSpecs(nextSpecs);
        st.bodies = buildBodies(nextSpecs, w, h, nextScale, st.reduced ? 'static' : 'hero', showcaseBottom);
      } else {
        for (const b of st.bodies) {
          b.x = clamp(b.x, 32, Math.max(32, w - 32));
          b.y = clamp(b.y, 32, Math.max(32, h - 16));
        }
      }
      renderBodies();
      ensureLoop();
    };

    initOrResize(true);

    const t1 = window.setTimeout(() => refreshColliders(true), 250);
    const t2 = window.setTimeout(() => refreshColliders(true), 800);

    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      refreshColliders(true);
      initOrResize(false);
    }) : null;
    ro?.observe(shell);
    if (main) ro?.observe(main);

    let mutTimer = 0;
    const mo = main && typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
          if (mutTimer) window.clearTimeout(mutTimer);
          mutTimer = window.setTimeout(() => { mutTimer = 0; refreshColliders(true); }, 150);
        })
      : null;
    if (main) mo?.observe(main, { childList: true, subtree: true });

    let railScrollRaf = 0;
    const onRailScroll = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target || !target.classList?.contains('pl-rail')) return;
      if (railScrollRaf) return;
      railScrollRaf = requestAnimationFrame(() => {
        railScrollRaf = 0;
        refreshColliders(true);
      });
    };
    main?.addEventListener('scroll', onRailScroll, { capture: true, passive: true });

    const onWinScroll = () => {
      if (!st.grab) return;
      const rect = arenaRef.current?.getBoundingClientRect();
      if (!rect) return;
      st.grab.px = st.grab.clientX - rect.left;
      st.grab.py = st.grab.clientY - rect.top;
      ensureLoop();
    };
    window.addEventListener('scroll', onWinScroll, { passive: true });

    const onVis = () => {
      st.visible = !document.hidden;
      if (st.visible) ensureLoop();
    };
    document.addEventListener('visibilitychange', onVis);

    const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
    const onMq = () => {
      st.reduced = !!mq?.matches;
      const isMobile = st.width <= 640;
      const curSpecs = isMobile ? TOY_SHAPES.filter((x) => x.mobile) : TOY_SHAPES;
      if (st.reduced) {
        st.bodies = buildBodies(curSpecs, st.width, st.height, scaleRef.current, 'static');
        renderBodies();
      } else {
        ensureLoop();
      }
    };
    mq?.addEventListener?.('change', onMq);

    return () => {
      shell.classList.remove('pl-has-toys');
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      if (mutTimer) window.clearTimeout(mutTimer);
      if (railScrollRaf) cancelAnimationFrame(railScrollRaf);
      ro?.disconnect();
      mo?.disconnect();
      main?.removeEventListener('scroll', onRailScroll, { capture: true });
      window.removeEventListener('scroll', onWinScroll);
      document.removeEventListener('visibilitychange', onVis);
      mq?.removeEventListener?.('change', onMq);
      if (st.rafId) { cancelAnimationFrame(st.rafId); st.rafId = 0; }
    };
  }, [shell, buildBodies, renderBodies, ensureLoop]);

  const toArenaPoint = (clientX: number, clientY: number) => {
    const rect = arenaRef.current?.getBoundingClientRect();
    if (!rect) return { x: clientX, y: clientY };
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const onToyPointerDown = (idx: number, e: ReactPointerEvent<HTMLDivElement>) => {
    if (sim.current.reduced) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();
    const pt = toArenaPoint(e.clientX, e.clientY);
    const b = sim.current.bodies[idx];
    if (!b) return;
    const dx = pt.x - b.x;
    const dy = pt.y - b.y;
    const c = Math.cos(-b.theta);
    const s = Math.sin(-b.theta);
    const maxLx = b.hw * 0.5;
    const maxLy = b.hh * 0.5;
    const localX = clamp(dx * c - dy * s, -maxLx, maxLx);
    const localY = clamp(dx * s + dy * c, -maxLy, maxLy);
    sim.current.grab = {
      idx,
      pointerId: e.pointerId,
      localX,
      localY,
      px: pt.x,
      py: pt.y,
      pvx: 0,
      pvy: 0,
      clientX: e.clientX,
      clientY: e.clientY,
      samples: [{ x: pt.x, y: pt.y, t: performance.now() }],
    };
    e.currentTarget.classList.add('is-grabbed');
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    ensureLoop();
  };

  const onToyPointerMove = (idx: number, e: ReactPointerEvent<HTMLDivElement>) => {
    const grab = sim.current.grab;
    if (!grab || grab.idx !== idx || grab.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const pt = toArenaPoint(e.clientX, e.clientY);
    const now = performance.now();
    grab.px = pt.x;
    grab.py = pt.y;
    grab.clientX = e.clientX;
    grab.clientY = e.clientY;
    grab.samples.push({ x: pt.x, y: pt.y, t: now });
    const cutoff = now - 90;
    while (grab.samples.length > 10 || (grab.samples.length > 2 && grab.samples[0].t < cutoff)) {
      grab.samples.shift();
    }
    const pv = samplePointerVel(grab.samples, now);
    grab.pvx = pv.vx;
    grab.pvy = pv.vy;
  };

  const endToyGrab = (idx: number, e: ReactPointerEvent<HTMLDivElement>) => {
    const grab = sim.current.grab;
    if (!grab || grab.idx !== idx || grab.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const v = samplePointerVel(grab.samples, performance.now());
    const b = sim.current.bodies[idx];
    if (b && Math.hypot(v.vx, v.vy) > 40) {
      b.vx = clamp(b.vx * 0.35 + v.vx * 0.8, -2600, 2600);
      b.vy = clamp(b.vy * 0.35 + v.vy * 0.8, -2600, 2600);
    }
    sim.current.grab = null;
    e.currentTarget.classList.remove('is-grabbed');
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  if (!shell) return null;
  const scale = scaleRef.current;

  return createPortal(
    <div ref={arenaRef} className="pl-toys-arena" aria-label={t('Interactive toys', '互动小玩具')}>
      {specs.map((sp, idx) => {
        const w = Math.round(sp.w * scale);
        const h = Math.round(sp.h * scale);
        return (
          <div
            key={sp.id}
            ref={(el) => { toyRefs.current[idx] = el; }}
            className="pl-toy"
            style={{ width: w, height: h, marginLeft: -w / 2, marginTop: -h / 2 }}
            onDragStart={(e) => e.preventDefault()}
            onPointerDown={(e) => onToyPointerDown(idx, e)}
            onPointerMove={(e) => onToyPointerMove(idx, e)}
            onPointerUp={(e) => endToyGrab(idx, e)}
            onPointerCancel={(e) => endToyGrab(idx, e)}
            aria-hidden="true"
          >
            <img src={sp.src} alt="" width={w} height={h} draggable={false} decoding="async" />
          </div>
        );
      })}
    </div>,
    shell,
  );
}
