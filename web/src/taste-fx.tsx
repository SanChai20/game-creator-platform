// Taste Skill 2.5.1 visual engine for HearthCade:
// - Play (hearthcade.com · gaming): `silk-folds` WebGL shader, `liquid-hover` pointer ripple, `marquee-row` ticker, `initial` mark.
// - Creator (creator.hearthcade.com · software): `painterly-landscape` WebGL shader, `counter-rolls` odometer, `pinned-chapters` scroll narrative, `stack` mark.
// Every visual ships with an instant CSS fallback underneath, respects `prefers-reduced-motion`, honours the site's
// Effects toggle (`fxPref`), keeps live WebGL contexts well under the 4-context budget, and exposes pause controls.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fxPref } from './ui/fx';
import { t } from './lib';

const isReduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const isFinePointer = () => typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches;

// ---- Brand marks (Taste Skill dealt: `initial` for Play, `stack` for Creator) -----------------
export function BrandMark({ site }: { site: 'play' | 'creator' | 'admin' }) {
  if (site === 'creator') {
    return (
      <span className="ts-mark ts-mark--stack" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor">
          <rect x="2" y="3" width="20" height="4.8" rx="1.2" />
          <rect x="2" y="9.6" width="14.5" height="4.8" rx="1.2" />
          <rect x="2" y="16.2" width="9" height="4.8" rx="1.2" />
        </svg>
      </span>
    );
  }
  if (site === 'admin') {
    return <span className="ts-mark ts-mark--initial" aria-hidden="true">A</span>;
  }
  return <span className="ts-mark ts-mark--initial" aria-hidden="true">H</span>;
}

// ---- Minimal WebGL quad runner ----------------------------------------------------------------
const VERT = `attribute vec2 a_pos; varying vec2 v_uv; void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

function compileGl(gl: WebGLRenderingContext, frag: string): WebGLProgram | null {
  const mk = (type: number, src: string) => {
    const s = gl.createShader(type);
    if (!s) return null;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
    return s;
  };
  const vs = mk(gl.VERTEX_SHADER, VERT), fs = mk(gl.FRAGMENT_SHADER, frag);
  if (!vs || !fs) return null;
  const p = gl.createProgram();
  if (!p) return null;
  gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { gl.deleteProgram(p); return null; }
  return p;
}

// ---- Effect 1: `silk-folds` (Play dealt WebGL satin folds in blue-black-cornflower) -----------
const SILK_FRAG = `
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_res;
uniform float u_time;
uniform float u_dark;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main(){
  vec2 uv = v_uv;
  float asp = u_res.x / max(1.0, u_res.y);
  vec2 p = vec2((uv.x - 0.5) * asp, uv.y - 0.5);
  float t = u_time * 0.085;
  // Rotated satin fold axes (26 deg)
  float ca = 0.898, sa = 0.438;
  float a = p.x * ca - p.y * sa;
  float b = p.x * sa + p.y * ca;
  float bend = noise(vec2(b * 1.15 + 2.4, a * 0.45 + t)) * 1.65;
  float bend2 = noise(vec2(b * 1.8 - 5.1, a * 0.65 - t * 0.7)) * 1.25;
  float fan = a * (1.0 + 0.34 * b);
  float h = sin(fan * 6.4 + bend + t * 1.4)
          + 0.42 * sin(fan * 11.2 + bend2 - t * 0.9)
          + 0.55 * sin(fan * 3.4 + bend * 0.6);
  float dh = cos(fan * 6.4 + bend + t * 1.4) * 0.65 + cos(fan * 11.2 + bend2 - t * 0.9) * 0.35;
  float sheen = exp(-dh * dh * 5.2) * (0.52 + 0.48 * smoothstep(-1.1, 1.0, h));
  // Calm left-lower zone so editorial text holds high contrast
  float calm = smoothstep(0.68, 0.14, length((uv - vec2(0.24, 0.35)) * vec2(1.1, 1.25)));
  sheen *= (1.0 - calm * 0.78);
  vec3 deep = u_dark > 0.5 ? vec3(0.039, 0.055, 0.094) : vec3(0.045, 0.075, 0.155);
  vec3 mid  = u_dark > 0.5 ? vec3(0.078, 0.135, 0.245) : vec3(0.085, 0.185, 0.395);
  vec3 hi   = u_dark > 0.5 ? vec3(0.353, 0.725, 0.988) : vec3(0.380, 0.745, 0.992);
  vec3 col = mix(deep, mid, smoothstep(-1.4, 1.2, h) * (1.0 - calm * 0.55));
  col = mix(col, hi, clamp(sheen * 0.58, 0.0, 0.62));
  float g = (hash(gl_FragCoord.xy + fract(u_time)) - 0.5) * 0.022;
  gl_FragColor = vec4(clamp(col + g, 0.0, 1.0), 1.0);
}
`;

export function SilkFoldsCanvas({ className = '', paused: extPaused }: { className?: string; paused?: boolean }) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(() => isReduced());
  const [active, setActive] = useState(false);
  const isPaused = extPaused ?? paused;

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv || fxPref() === 'off') return;
    const gl = cv.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: false });
    if (!gl) return;
    const prog = compileGl(gl, SILK_FRAG);
    if (!prog) return;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uRes = gl.getUniformLocation(prog, 'u_res');
    const uTime = gl.getUniformLocation(prog, 'u_time');
    const uDark = gl.getUniformLocation(prog, 'u_dark');
    let raf = 0, vis = true, t0 = performance.now(), elapsed = 2.4, lastDraw = 0;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.15);
      const w = Math.max(2, Math.floor(cv.clientWidth * dpr * 0.72));
      const h = Math.max(2, Math.floor(cv.clientHeight * dpr * 0.72));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; gl.viewport(0, 0, w, h); }
    };
    const draw = (now: number) => {
      raf = 0;
      if (!vis) return;
      if (!isPaused && now - lastDraw < 33) { raf = requestAnimationFrame(draw); return; }
      resize();
      if (!isPaused) elapsed += Math.min(0.08, (now - t0) / 1000);
      t0 = now; lastDraw = now;
      const dark = document.documentElement.dataset.theme === 'night' ? 1 : 0;
      gl.uniform2f(uRes, cv.width, cv.height);
      gl.uniform1f(uTime, elapsed);
      gl.uniform1f(uDark, dark);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      setActive(true);
      if (!isPaused && !isReduced()) raf = requestAnimationFrame(draw);
    };
    const io = new IntersectionObserver((es) => {
      vis = es.some((e) => e.isIntersecting);
      if (vis && !raf) { t0 = performance.now(); raf = requestAnimationFrame(draw); }
    }, { rootMargin: '120px' });
    io.observe(cv);
    const ro = new ResizeObserver(() => { if (vis && !raf) raf = requestAnimationFrame(draw); });
    ro.observe(cv);
    t0 = performance.now();
    raf = requestAnimationFrame(draw);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      io.disconnect(); ro.disconnect();
      gl.deleteBuffer(buf); gl.deleteProgram(prog);
    };
  }, [isPaused]);

  return (
    <div className={`ts-fx-layer ts-fx-silk ${className}`} aria-hidden="true">
      <canvas ref={cvRef} className={active ? 'on' : ''} />
      {extPaused === undefined && !isReduced() && (
        <button type="button" className="ts-fx-pause" aria-hidden="false"
          aria-label={paused ? t('Play background motion', '播放背景动效') : t('Pause background motion', '暂停背景动效')}
          aria-pressed={paused}
          onClick={() => setPaused((p) => !p)}>
          {paused ? (
            <svg viewBox="0 0 12 12" fill="currentColor"><path d="M3 2l7 4-7 4z" /></svg>
          ) : (
            <svg viewBox="0 0 12 12" fill="currentColor"><rect x="2.5" y="2" width="2.4" height="8" rx=".6" /><rect x="7.1" y="2" width="2.4" height="8" rx=".6" /></svg>
          )}
        </button>
      )}
    </div>
  );
}

// ---- Effect 2: `painterly-landscape` (Creator dealt x.ai-style painted sky & hills ground) ----
const PAINTERLY_FRAG = `
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_res;
uniform float u_time;
uniform float u_dark;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p){
  return 0.55 * noise(p) + 0.30 * noise(p * 2.13 + 4.2) + 0.15 * noise(p * 4.4 - 2.7);
}
float dab(float n){
  float q = n * 2.6;
  return (floor(q) + smoothstep(0.22, 0.78, fract(q))) / 2.6;
}
void main(){
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  float asp = u_res.x / max(1.0, u_res.y);
  vec2 p = vec2((uv.x - 0.5) * asp, uv.y);
  float t = u_time * 0.025;
  float hz = 0.46;

  // Light mode: pale architectural sky -> sunlit horizon -> slate-cobalt ridge -> warm olive-cobalt foreground
  // Dark mode: deep carbon dusk -> pale azure horizon glow -> deep slate hills
  vec3 skyTop  = u_dark > 0.5 ? vec3(0.043, 0.055, 0.095) : vec3(0.455, 0.635, 0.855);
  vec3 skyMid  = u_dark > 0.5 ? vec3(0.075, 0.115, 0.220) : vec3(0.675, 0.790, 0.915);
  vec3 skyLow  = u_dark > 0.5 ? vec3(0.220, 0.365, 0.650) : vec3(0.875, 0.910, 0.945);
  vec3 glowCol = u_dark > 0.5 ? vec3(0.420, 0.620, 0.960) : vec3(0.955, 0.970, 0.990);
  vec3 farCol  = u_dark > 0.5 ? vec3(0.110, 0.165, 0.290) : vec3(0.560, 0.665, 0.785);
  vec3 midCol  = u_dark > 0.5 ? vec3(0.070, 0.105, 0.195) : vec3(0.265, 0.385, 0.615);
  vec3 nearLit = u_dark > 0.5 ? vec3(0.135, 0.230, 0.470) : vec3(0.175, 0.340, 0.780);
  vec3 nearDp  = u_dark > 0.5 ? vec3(0.040, 0.055, 0.095) : vec3(0.085, 0.175, 0.445);

  float sy = clamp(uv.y / hz, 0.0, 1.0);
  vec3 col = mix(skyTop, skyMid, smoothstep(0.0, 0.72, sy));
  col = mix(col, skyLow, pow(smoothstep(0.28, 1.0, sy), 1.4));

  vec2 sun = vec2(0.26 * asp + 0.08 * sin(t * 2.0), hz - 0.08);
  vec2 ds = (p - sun) * vec2(0.48, 1.0);
  float glow = exp(-dot(ds, ds) * 4.6);
  col = mix(col, glowCol, glow * 0.62);

  float skyStroke = dab(noise(vec2(p.x * 1.4 + t * 0.5, p.y * 7.0)));
  col = mix(col, glowCol, skyStroke * 0.14 * (0.35 + 0.65 * sy));

  float farY = hz + 0.032 * fbm(vec2(p.x * 1.7 + 2.4, 1.3));
  col = mix(col, mix(farCol, skyLow, 0.28 * glow), smoothstep(farY - 0.014, farY + 0.014, uv.y));

  float midY = hz + 0.085 + 0.09 * p.x + 0.038 * fbm(vec2(p.x * 1.35 + 8.1, 2.2));
  float mStroke = dab(noise(vec2(p.x * 2.3 + t * 0.15, p.y * 12.0)));
  vec3 mC = mix(midCol, farCol, mStroke * 0.24);
  col = mix(col, mC, smoothstep(midY - 0.022, midY + 0.022, uv.y));

  float nearY = hz + 0.17 - 0.20 * p.x + 0.058 * fbm(vec2(p.x * 1.05 + 6.4, 4.1));
  float into = clamp((uv.y - nearY) / 0.44, 0.0, 1.0);
  float b = dab(noise(vec2(p.x * 2.6 + t * 0.12, p.y * 14.0 + 3.0)));
  vec3 nC = mix(nearLit, nearDp, smoothstep(0.05, 0.92, into));
  nC = mix(nC, glowCol, b * 0.14 * (1.0 - into));
  col = mix(col, nC, smoothstep(nearY - 0.036, nearY + 0.024, uv.y));

  float d = (hash(gl_FragCoord.xy) - 0.5) * 0.018;
  gl_FragColor = vec4(clamp(col + d, 0.0, 1.0), 1.0);
}
`;

export function PainterlyCanvas({ className = '' }: { className?: string }) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const cv = cvRef.current;
    if (!cv || fxPref() === 'off') return;
    const gl = cv.getContext('webgl', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) return;
    const prog = compileGl(gl, PAINTERLY_FRAG);
    if (!prog) return;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uRes = gl.getUniformLocation(prog, 'u_res');
    const uTime = gl.getUniformLocation(prog, 'u_time');
    const uDark = gl.getUniformLocation(prog, 'u_dark');

    // Taste Skill rule: hero painterly ground draws once and holds still (zero ambient churn over UI)
    const renderStill = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.0);
      const w = Math.max(2, Math.floor(cv.clientWidth * dpr * 0.6));
      const h = Math.max(2, Math.floor(cv.clientHeight * dpr * 0.6));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; gl.viewport(0, 0, w, h); }
      const dark = document.documentElement.dataset.theme === 'night' ? 1 : 0;
      gl.uniform2f(uRes, cv.width, cv.height);
      gl.uniform1f(uTime, 4.0);
      gl.uniform1f(uDark, dark);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      setActive(true);
    };
    renderStill();
    const ro = new ResizeObserver(renderStill);
    ro.observe(cv);
    const mo = new MutationObserver(renderStill);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => { ro.disconnect(); mo.disconnect(); gl.deleteBuffer(buf); gl.deleteProgram(prog); };
  }, []);

  return (
    <div className={`ts-fx-layer ts-fx-painterly ${className}`} aria-hidden="true">
      <canvas ref={cvRef} className={active ? 'on' : ''} />
      <div className="ts-fx-grain" />
    </div>
  );
}

// ---- Moment 1 (Play): `liquid-hover` interactive ripple overlay on featured key art -----------
export function LiquidHoverSurface({ children, className = '' }: { children: ReactNode; className?: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const cvRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current, cv = cvRef.current;
    if (!host || !cv || isReduced() || !isFinePointer() || fxPref() === 'off') return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    type Wave = { x: number; y: number; r: number; a: number; vx: number; vy: number };
    const waves: Wave[] = [];
    let raf = 0, lastX = 0, lastY = 0, hasLast = false;

    const resize = () => {
      const r = host.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const w = Math.max(2, Math.floor(r.width * dpr));
      const h = Math.max(2, Math.floor(r.height * dpr));
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    };

    const tick = () => {
      raf = 0;
      const w = cv.width, h = cv.height;
      ctx.clearRect(0, 0, w, h);
      let alive = false;
      for (let i = waves.length - 1; i >= 0; i--) {
        const p = waves[i];
        p.r += 4.2;
        p.a *= 0.935;
        p.x += p.vx * 0.2;
        p.y += p.vy * 0.2;
        if (p.a < 0.015) { waves.splice(i, 1); continue; }
        alive = true;
        // Anisotropic caustic sheen ring (sky blue + crisp highlight, no violet)
        const g = ctx.createRadialGradient(p.x, p.y, Math.max(1, p.r * 0.52), p.x, p.y, p.r);
        g.addColorStop(0, 'rgba(90, 185, 252, 0)');
        g.addColorStop(0.68, `rgba(90, 185, 252, ${(p.a * 0.14).toFixed(4)})`);
        g.addColorStop(0.86, `rgba(233, 237, 243, ${(p.a * 0.22).toFixed(4)})`);
        g.addColorStop(1, 'rgba(90, 185, 252, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      if (alive) raf = requestAnimationFrame(tick);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      resize();
      const rect = host.getBoundingClientRect();
      const dpr = cv.width / Math.max(1, rect.width);
      const x = (e.clientX - rect.left) * dpr;
      const y = (e.clientY - rect.top) * dpr;
      const vx = hasLast ? x - lastX : 0;
      const vy = hasLast ? y - lastY : 0;
      const dist = Math.hypot(vx, vy);
      if (hasLast && dist < 18) return;
      lastX = x; lastY = y; hasLast = true;
      waves.push({ x, y, r: 16 * dpr, a: Math.min(1, 0.55 + dist * 0.008), vx: Math.max(-18, Math.min(18, vx)), vy: Math.max(-18, Math.min(18, vy)) });
      if (waves.length > 14) waves.shift();
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onLeave = () => { hasLast = false; };
    host.addEventListener('pointermove', onMove, { passive: true });
    host.addEventListener('pointerleave', onLeave, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerleave', onLeave);
    };
  }, []);

  return (
    <div ref={hostRef} className={`ts-liquid ${className}`} data-moment="liquid-hover">
      {children}
      <canvas ref={cvRef} className="ts-liquid-cv" aria-hidden="true" />
    </div>
  );
}

// ---- Moment 2 (Play): `marquee-row` continuous editorial word/tag strip -----------------------
export interface MarqueeEntry { key: string; label: string; count?: string; to?: string }

export function MarqueeRow({
  items,
  label,
  renderItem,
}: {
  items: MarqueeEntry[];
  label: string;
  renderItem: (item: MarqueeEntry, dup: boolean) => ReactNode;
}) {
  const [paused, setPaused] = useState(() => isReduced());
  if (!items.length) return null;
  return (
    <div className={`mo-marquee${paused ? ' is-paused' : ''}`} data-moment="marquee-row" aria-label={label}>
      <div className="mo-marquee__track">
        <div className="mo-marquee__rail">
          {items.map((it) => renderItem(it, false))}
          {items.map((it) => renderItem(it, true))}
        </div>
      </div>
      <button
        type="button"
        className="mo-marquee__pause"
        aria-pressed={paused}
        onClick={() => setPaused((p) => !p)}
      >
        {paused ? t('Play', '继续') : t('Pause', '暂停')}
      </button>
    </div>
  );
}

// ---- Moment 3 (Creator): `counter-rolls` odometer digit strip roller --------------------------
const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

export function OdometerValue({ value }: { value: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [rolled, setRolled] = useState(() => isReduced());

  useEffect(() => {
    if (isReduced()) { setRolled(true); return; }
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setRolled(true);
        io.disconnect();
      }
    }, { threshold: 0.25 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const chars = [...value];
  const totalDigits = chars.filter((c) => c >= '0' && c <= '9').length;
  let digitIndex = 0;

  return (
    <span ref={ref} className={`mo-odo${rolled ? ' is-rolled' : ''}`} aria-label={value}>
      {chars.map((ch, i) => {
        if (ch < '0' || ch > '9') return <span key={i} className="mo-odo__sep" aria-hidden="true">{ch}</span>;
        const n = Number(ch);
        const order = digitIndex++;
        const delayMs = Math.max(0, (totalDigits - 1 - order) * 75);
        return (
          <span key={i} className="mo-odo__col" aria-hidden="true">
            <span
              className="mo-odo__strip"
              style={{
                transform: rolled ? `translateY(-${n * 10}%)` : 'translateY(0%)',
                transitionDelay: `${delayMs}ms`,
              }}
            >
              {DIGITS.map((d) => <span key={d}>{d}</span>)}
            </span>
          </span>
        );
      })}
    </span>
  );
}

// ---- Moment 4 (Creator): `pinned-chapters` sticky 2-screen scroll narrative -------------------
export interface ChapterStep {
  code: string;
  title: string;
  body: string;
  visual: ReactNode;
}

export function PinnedChapters({
  heading,
  lead,
  steps,
}: {
  heading: ReactNode;
  lead?: ReactNode;
  steps: ChapterStep[];
}) {
  const hostRef = useRef<HTMLElement>(null);
  const [active, setActive] = useState(0);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const checkLive = () => {
      const ok = !isReduced() && window.innerWidth >= 1024 && window.innerHeight >= 660;
      setLive(ok);
    };
    checkLive();
    window.addEventListener('resize', checkLive);
    return () => window.removeEventListener('resize', checkLive);
  }, []);

  useEffect(() => {
    if (!live) return;
    const host = hostRef.current;
    if (!host) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const rect = host.getBoundingClientRect();
      const span = Math.max(1, host.offsetHeight - window.innerHeight);
      const p = Math.max(0, Math.min(0.9999, -rect.top / span));
      const idx = Math.min(steps.length - 1, Math.floor(p * steps.length));
      setActive((cur) => (cur === idx ? cur : idx));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [live, steps.length]);

  const jumpTo = (i: number) => {
    setActive(i);
    const host = hostRef.current;
    if (!live || !host) return;
    const top = host.getBoundingClientRect().top + window.scrollY;
    const span = Math.max(1, host.offsetHeight - window.innerHeight);
    window.scrollTo({ top: top + ((i + 0.15) / steps.length) * span, behavior: 'smooth' });
  };

  return (
    <section
      ref={hostRef}
      className={`mo-pc${live ? ' is-live' : ''}`}
      data-moment="pinned-chapters"
    >
      <div className="wrap mo-pc__grid">
        <div className="mo-pc__text">
          <div className="mo-pc__head">
            <h2>{heading}</h2>
            {lead && <p>{lead}</p>}
          </div>
          <ol className="mo-pc__steps">
            {steps.map((s, i) => {
              const on = i === active;
              return (
                <li key={s.code} className={`mo-pc__step${on ? ' is-on' : ''}`}>
                  <button type="button" className="mo-pc__btn" aria-current={on ? 'step' : undefined} onClick={() => jumpTo(i)}>
                    <span className="mo-pc__num mono">{s.code}</span>
                    <span className="mo-pc__copy">
                      <span className="mo-pc__title">{s.title}</span>
                      <span className="mo-pc__body"><span className="mo-pc__body-in">{s.body}</span></span>
                    </span>
                  </button>
                  {!live && <div className="mo-pc__mobile-vis">{s.visual}</div>}
                </li>
              );
            })}
          </ol>
        </div>
        {live && (
          <div className="mo-pc__stage" aria-live="polite">
            {steps.map((s, i) => (
              <div key={s.code} className={`mo-pc__frame${i === active ? ' is-on' : i < active ? ' is-past' : ''}`} aria-hidden={i !== active}>
                {s.visual}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
