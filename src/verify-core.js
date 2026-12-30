// The playability check. Runs against a Puppeteer or Playwright `page` (their APIs match for what is
// used here), so the same code runs in Cloudflare Browser Rendering and in local tests.
//
// A version passes when the deployed build, opened in a real browser:
//   1. serves its document and every file it asks for          (deployed)
//   2. calls GCP.ready() in time without GCP.fatal()           (boots)
//   3. keeps rendering frames after ready                      (renders)
//   4. draws something other than a flat colour                (picture)
//   5. keeps rendering after keyboard, mouse and touch input   (input)
//   6. throws no uncaught errors during all of the above       (clean)
import { craftReview, decodePng, imageMetrics, motionBetween } from './craft-review.js';
import { computePngAnalyze, computePngMotion, computePngProbes, hasLocalComputeWasm, pngBytesOf, wasmFollowCells, wasmNoveltyCells, wasmPixelChange, wasmPngStats } from './compute-client.js';

/** Decodes an 8-bit RGB/RGBA PNG and summarises it. `img` is the decoded picture, kept for the craft review. */
export function pngStats(buf) {
  if (!buf) return { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '', img: null };
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (hasLocalComputeWasm()) {
    try {
      const st = wasmPngStats(u, null, { strict_8bit_rgb_rgba: true });
      if (!st || !st.ok) return { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '', img: null };
      const out = { w: st.w, h: st.h, ok: true, top: st.top, other: st.other, colors: st.colors, hash: st.hash };
      let decodedImg;
      Object.defineProperty(out, '_png', { value: u, enumerable: false });
      Object.defineProperty(out, 'img', {
        enumerable: true,
        configurable: true,
        get() {
          if (decodedImg === undefined) decodedImg = decodePng(u);
          return decodedImg;
        },
      });
      return out;
    } catch { /* fall back to JS */ }
  }
  const img = decodePng(u);
  if (!img) return { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '', img: null };
  const { w, h, bpp, stride, px } = img;
  // Share of the most common colour, number of distinct coarse colours, and a coarse layout hash.
  const counts = new Uint32Array(32768), cells = new Uint32Array(64), cellN = new Uint32Array(64), n = w * h;
  for (let y = 0; y < h; y++) {
    const cy = Math.min(7, (y * 8 / h) | 0) * 8;
    for (let x = 0; x < w; x++) {
      const i = y * stride + x * bpp;
      counts[((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3)]++;
      const cell = cy + Math.min(7, (x * 8 / w) | 0); cells[cell] += px[i] + px[i + 1] + px[i + 2]; cellN[cell]++;
    }
  }
  let top = 0, colors = 0; for (let i = 0; i < 32768; i++) { if (counts[i]) colors++; if (counts[i] > top) top = counts[i]; }
  let hash = ''; for (let i = 0; i < 64; i++) hash += ((cells[i] / Math.max(1, cellN[i]) / 48) | 0).toString(16);
  return { w, h, ok: true, top: top / n, other: n - top, colors, hash, img };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A screenshot that is a single flat colour (or none at all). A sparse picture (Pong) is not flat. */
export const flatPicture = (p) => !p || !p.ok || p.other < 200 || p.colors < 2;
const state = (page) => page.evaluate(() => {
  const s = window.__GCP; if (!s) return null;
  const c = document.querySelector('canvas');
  return { ready: s.ready, loadMs: s.ready ? Math.round(s.readyAt - s.boot) : 0, frames: s.frames, fatal: s.fatal, errors: s.errors.slice(), warnings: s.warnings.slice(0, 8), missing: s.missing.slice(),
    progress: s.progress, progressBeforeReady: (s.probe && s.probe.progressBeforeReady) || 0, label: s.label, stats: s.stats, canvas: c ? { w: c.width, h: c.height } : null,
    caps: { webgl2: !!document.createElement('canvas').getContext('webgl2'), webgpu: !!navigator.gpu } };
});

/** Whether the game is still on a loading screen: it said so with GCP.progress(f < 1) after ready(), or an opaque element
 *  that does not hold the canvas covers most of the screen (a loading or title overlay). Pages without a canvas never are. */
const covered = (page) => page.evaluate(() => {
  const s = window.__GCP; if (s && s.busy) return 'loading' + (s.label ? ` ("${s.label}")` : '');
  const canvases = [...document.querySelectorAll('canvas')]; if (!canvases.length) return '';
  const vw = innerWidth, vh = innerHeight, area = vw * vh; let n = 0;
  for (const el of document.body.getElementsByTagName('*')) {
    if (++n > 4000) break;
    if (el.tagName === 'CANVAS' || canvases.some((c) => el.contains(c))) continue;
    const r = el.getBoundingClientRect(), w = Math.min(r.right, vw) - Math.max(r.left, 0), h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0 || w * h < area * 0.6) continue;
    const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    let op = 1; for (let e = el; e && e !== document.documentElement; e = e.parentElement) op *= +getComputedStyle(e).opacity;
    if (op < 0.5) continue;
    const a = cs.backgroundColor.match(/[\d.]+/g), alpha = !a ? 0 : a.length > 3 ? +a[3] : 1;
    if (alpha >= 0.6 || cs.backgroundImage !== 'none') return 'covered by ' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '');
  }
  return '';
}).catch(() => '');

/** Visible text elements on the page: the HUD, hints, menus. */
const uiState = (page) => page.evaluate(() => {
  let texts = 0, chars = 0, sample = ''; const seen = new Set(), w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) {
    const t = w.currentNode.nodeValue.trim(), el = w.currentNode.parentElement;
    if (!t || !el || seen.has(el) || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName)) continue;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity < 0.05) continue;
    seen.add(el); texts++; chars += t.length; if (sample.length < 1500) sample += t.slice(0, 300) + ' ';
  }
  // what a player can act on without a canvas (DOM games), and password fields (a game never needs one for the platform)
  const shown = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 4 && r.height > 4 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity >= 0.05; };
  const controls = [...document.querySelectorAll('button, a[href], input, select, textarea, [onclick], [role="button"], [tabindex]')].filter(shown).length;
  const passwords = [...document.querySelectorAll('input[type="password"]')].filter(shown).length;
  return { texts, chars, controls, passwords, changes: window.__gcpChanges ? window.__gcpChanges() : 0, text: sample.trim().slice(0, 1500) };
}).catch(() => ({ texts: 0, chars: 0, controls: 0, passwords: 0, changes: 0, text: '' }));

/** Share of pixels that differ clearly between two decoded pictures of the same size (0..1). */
/** The leaves of an onState value as path -> JSON text, a few levels deep, so two readings can be compared field by field. */
export function stateLeaves(text) {
  // the SDK's debugState already hands over JSON text, which the verifier's read() encodes once more
  let v; try { v = JSON.parse(text); if (typeof v === 'string') v = JSON.parse(v); } catch { return null; }
  if (!v || typeof v !== 'object') return null;
  const out = {};
  const walk = (x, path, depth) => {
    if (x && typeof x === 'object' && depth < 4) {
      const keys = Array.isArray(x) ? x.slice(0, 64).map((_, i) => i) : Object.keys(x).slice(0, 200);
      if (!keys.length) out[path] = JSON.stringify(x);
      for (const k of keys) walk(x[k], path ? `${path}${Array.isArray(x) ? `[${k}]` : `.${k}`}` : String(k), depth + 1);
    } else out[path] = JSON.stringify(x);
  };
  walk(v, '', 0);
  return out;
}
/**
 * The input check's reading of GCP.test.onState over its rounds ({idle: [before, after], input: [before, after]} as JSON text).
 * A field that changed in a moment with nothing pressed changes by itself (a timer, an animation) and says nothing about
 * input; input counts when a field that never changed by itself changed after it. State that is not an object is
 * compared whole. Returns the round counts and the fields named in the report.
 */
export function stateReaction(rounds) {
  const valid = rounds.filter((r) => r && r.idle[0] != null && r.idle[1] != null && r.input[0] != null && r.input[1] != null);
  const leaves = valid.map((r) => ({ i0: stateLeaves(r.idle[0]), i1: stateLeaves(r.idle[1]), n0: stateLeaves(r.input[0]), n1: stateLeaves(r.input[1]) }));
  const changed = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  if (!valid.length) return { stateIdle: 0, stateInput: 0, selfFields: [], inputFields: [] };
  if (leaves.some((l) => !l.i0 || !l.i1 || !l.n0 || !l.n1)) {
    return { stateIdle: valid.filter((r) => r.idle[0] !== r.idle[1]).length, stateInput: valid.filter((r) => r.input[0] !== r.input[1]).length, selfFields: [], inputFields: [] };
  }
  const self = new Set(leaves.flatMap((l) => changed(l.i0, l.i1)));
  const perInput = leaves.map((l) => changed(l.n0, l.n1).filter((k) => !self.has(k)));
  const inputFields = [...new Set(perInput.flat())];
  return { stateIdle: leaves.filter((l) => changed(l.i0, l.i1).length).length, stateInput: perInput.filter((f) => f.length).length, selfFields: [...self].slice(0, 12), inputFields: inputFields.slice(0, 12) };
}

/**
 * The "responds" verdict: is the game more than a still picture? Any one of these is enough: the screen moved (by itself
 * or with input, including a change that input made and the game then undid, such as two memory cards turned back over),
 * the page changed, a field of the game's own state (GCP.test.onState) changed with input and not with time alone, or
 * input started a sound while the same game started none with nothing pressed. A game that sits still on a title screen
 * until the player acts passes on what that first act does; a picture that ignores input never does.
 * moved: the largest share of the screen that changed between any two pictures; dom: page changes;
 * state: { idle: [before, after], input: [before, after] } onState strings; audio: { idle, input } sound starts.
 */
/**
 * The input check's reading of what the game reports about play (GCP.score, GCP.gameOver, leaderboard submits, match ends)
 * over its rounds ({ idle: [before, after], input: [before, after] } as counts of those calls). A game whose input starts,
 * scores and ends runs is answering the player even when every run ends back on the same screen before the next picture
 * (a stacking game that misses, a quiz answered wrong): input counts when those calls came with input clearly more than
 * with nothing pressed. Returns the counts.
 */
export function outcomeReaction(rounds) {
  let idle = 0, input = 0;
  for (const r of rounds || []) {
    if (!r || !Array.isArray(r.idle) || !Array.isArray(r.input)) continue;
    idle += Math.max(0, (+r.idle[1] || 0) - (+r.idle[0] || 0)); input += Math.max(0, (+r.input[1] || 0) - (+r.input[0] || 0));
  }
  return { idle, input, ok: input > 0 && input >= idle * 2 + 2 };
}
const outcomeCount = (x) => x && x.outcome ? (x.outcome.scores || 0) + (x.outcome.ends || 0) + (x.outcome.submits || 0) + (x.outcome.matchEnds || 0) : null;

// ---- Targeted probes for the playability check (moderation review 2026-12-21). Random bursts judge a game by how much of
// the whole screen input changes against time alone, which misses real games whose answer to a press is small next to
// what moves by itself (a sparse Pong whose ball moves anyway, a clicker whose counter ticks, a sudoku cell turning red).
// These act on one visible thing at a time and compare the page's own state right before and after that action.

/** Page side: what the page shows, keyed by element (text of its own, value, class, style, disabled, shown). */
export function pageSnapshot() {
  const out = {}; let i = 0;
  const skip = '[data-gcp-ui],[data-gcp],[id^="gcp-"]';
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    if (++i > 4000) break;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|CANVAS)$/.test(el.tagName)) continue;
    if (el.closest(skip)) continue;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    const shown = r.width >= 1 && r.height >= 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.02;
    out['h' + i] = shown ? '1' : '0';
    if (!shown) continue;
    let own = ''; for (const n of el.childNodes) if (n.nodeType === 3) own += n.nodeValue;
    own = own.trim(); if (own) out['t' + i] = own.slice(0, 200);
    const cls = el.getAttribute('class'); if (cls) out['c' + i] = cls;
    const st = el.getAttribute('style'); if (st) out['s' + i] = st;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) { out['v' + i] = String(el.value); if (el.type === 'checkbox' || el.type === 'radio') out['k' + i] = String(el.checked); }
    if ('disabled' in el) out['d' + i] = String(!!el.disabled);
    for (const a of ['src', 'href', 'transform', 'x', 'y', 'cx', 'cy', 'fill', 'd']) { const v = el.getAttribute && el.getAttribute(a); if (v && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') out[a + i] = v; }
  }
  out.n = String(i);
  return out;
}

/** Page side: visible controls a player would use, on top at their centre, that neither leave the page nor submit a form. */
export function pageControls() {
  const out = [], seen = new Set();
  const skip = '[data-gcp-ui],[data-gcp],[id^="gcp-"],a[href],form[action]';
  let i = 0;
  const index = new Map(); for (const el of document.body ? document.body.querySelectorAll('*') : []) { if (++i > 4000) break; index.set(el, i); }
  for (const el of document.querySelectorAll('button, input, textarea, [role=button], [onclick]')) {
    if (out.length >= 8) break;
    if (seen.has(el) || el.closest(skip)) continue; seen.add(el);
    if (el.disabled || el.readOnly) continue;
    const t = String(el.type || '').toLowerCase();
    if (el.tagName === 'INPUT' && !/^(text|number|tel|button|checkbox|radio|range|)$/.test(t)) continue;
    if (el.form && (t === 'submit' || t === 'image' || t === 'reset')) continue;
    const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6) continue;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 1 || y < 1 || x > innerWidth - 2 || y > innerHeight - 2) continue;
    const top = document.elementFromPoint(x, y); if (!top || (top !== el && !el.contains(top))) continue;
    const typed = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && /^(text|number|tel|)$/.test(t));
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.tagName).trim().slice(0, 40);
    out.push({ x: Math.round(x), y: Math.round(y), typed, key: index.get(el) || 0, span: el.querySelectorAll('*').length, what: `${el.tagName.toLowerCase()}${label ? ` "${label}"` : ''}` });
  }
  return out;
}

const numbersOf = (s) => (String(s).match(/-?\d+(?:[.,]\d+)*/g) || []).map((n) => +n.replace(/,/g, ''));
const shapeOf = (s) => String(s).replace(/-?\d+(?:[.,]\d+)*/g, '#');

/**
 * Which items of the page an action changed beyond what time alone changes. `idle` is a list of snapshots taken a fixed
 * interval apart with nothing pressed; `before`/`after` bracket the action (about as long as one interval). An item that
 * changed by itself counts only when it is a number the action moved clearly further than time does (a clicker's counter).
 * `own` lists keys of the control itself the browser changes anyway (the text typed into a field).
 */
export function pageReaction(idle, before, after, own = []) {
  const selfMoved = new Map();
  for (let k = 1; k < idle.length; k++) {
    const a = idle[k - 1], b = idle[k];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[key] === b[key]) continue;
      const na = numbersOf(a[key]), nb = numbersOf(b[key]);
      const step = shapeOf(a[key]) === shapeOf(b[key]) && na.length === nb.length ? na.reduce((m, v, j) => Math.max(m, Math.abs(nb[j] - v)), 0) : Infinity;
      selfMoved.set(key, Math.max(selfMoved.get(key) || 0, step));
    }
  }
  const skip = new Set(own), fields = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === 'n' || skip.has(key) || before[key] === after[key]) continue;
    if (!selfMoved.has(key)) { fields.push(key); continue; }
    const drift = selfMoved.get(key); if (!Number.isFinite(drift)) continue;
    const na = numbersOf(before[key]), nb = numbersOf(after[key]);
    if (shapeOf(before[key]) !== shapeOf(after[key]) || na.length !== nb.length) continue;
    const moved = na.reduce((m, v, j) => Math.max(m, Math.abs(nb[j] - v)), 0);
    if (moved >= drift * 3 + 2) fields.push(key);
  }
  return fields;
}

/**
 * Parts of the picture that input changed and time alone never did: across the rounds of the playability check, the cells
 * a burst of input changed that no idle moment changed, against how many "new" cells one idle moment shows next to the
 * others. Something that wanders by itself (a ball) is new in each idle moment as much as in each burst, so it never
 * counts; a level that scrolls when the player runs does. rounds: [{ a, b, e }] pictures (idle a→b, input b→e). input is the
 * fewest new cells of any round, inputs each round's count.
 */
export function noveltyCells(rounds, { cell = 24, moved = 8 } = {}) {
  if (Array.isArray(rounds) && rounds.length >= 2 && hasLocalComputeWasm() && rounds.every((r) => r && pngBytesOf(r.a) && pngBytesOf(r.b) && pngBytesOf(r.e))) {
    try { return wasmNoveltyCells(rounds, { cell, moved }); } catch { /* fall back to pixel arrays */ }
  }
  const ok = rounds.filter((r) => r && [r.a, r.b, r.e].every((p) => p && p.px && p.w === rounds[0].a.w && p.h === rounds[0].a.h));
  if (ok.length < 2) return { idle: 0, input: 0, inputs: [] };
  const { w, h } = ok[0].a, cw = Math.ceil(w / cell), ch = Math.ceil(h / cell);
  const means = (p) => {
    const sum = new Float64Array(cw * ch * 3), n = new Uint32Array(cw * ch);
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
      const i = y * p.stride + x * p.bpp, c = ((y / cell) | 0) * cw + ((x / cell) | 0);
      sum[c * 3] += p.px[i]; sum[c * 3 + 1] += p.px[i + 1]; sum[c * 3 + 2] += p.px[i + 2]; n[c]++;
    }
    for (let c = 0; c < n.length; c++) for (let k = 0; k < 3; k++) sum[c * 3 + k] /= n[c] || 1;
    return sum;
  };
  const changed = (P, Q) => { const out = new Set(); for (let c = 0; c < cw * ch; c++) if ((Math.abs(P[c * 3] - Q[c * 3]) + Math.abs(P[c * 3 + 1] - Q[c * 3 + 1]) + Math.abs(P[c * 3 + 2] - Q[c * 3 + 2])) / 3 > moved) out.add(c); return out; };
  const M = ok.map((r) => ({ a: means(r.a), b: means(r.b), e: means(r.e) }));
  const idle = M.map((m) => changed(m.a, m.b)), input = M.map((m) => changed(m.b, m.e));
  const allIdle = new Set(idle.flatMap((s) => [...s]));
  const idleEach = idle.map((s, r) => { const others = new Set(idle.flatMap((t, q) => (q === r ? [] : [...t]))); return [...s].filter((c) => !others.has(c)).length; }).sort((x, y) => y - x);
  const inputs = input.map((s) => [...s].filter((c) => !allIdle.has(c)).length);
  // idle2: the second most of any quiet moment, so one moment that something set moving before it (a plane still
  // flying from the last press) does not raise the bar for every press; what moves by itself moves in every moment
  return { idle: idleEach[0] || 0, idle2: idleEach[1] || 0, input: Math.min(...inputs), inputs };
}

/**
 * Parts of the picture that follow the pointer: with the pointer held at A the cell looks the same every time, with it at
 * B it looks the same every time, and A and B differ. Anything that moves by itself (a ball, a timer, a video) does not
 * repeat itself on the pointer's rhythm, so it never counts.
 */
export function followCells(as, bs, { cell = 24, same = 6, differ = 18 } = {}) {
  const pics = [...as, ...bs];
  if (as.length >= 2 && bs.length >= 2 && hasLocalComputeWasm() && pics.every((p) => pngBytesOf(p))) {
    try { return wasmFollowCells(as, bs, { cell, same, differ }); } catch { /* fall back to pixel arrays */ }
  }
  if (as.length < 2 || bs.length < 2 || pics.some((p) => !p || !p.px || p.w !== pics[0].w || p.h !== pics[0].h)) return 0;
  const { w, h } = pics[0], cw = Math.ceil(w / cell), ch = Math.ceil(h / cell);
  const means = pics.map((p) => {
    const sum = new Float64Array(cw * ch * 3), n = new Uint32Array(cw * ch);
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
      const i = y * p.stride + x * p.bpp, c = ((y / cell) | 0) * cw + ((x / cell) | 0);
      sum[c * 3] += p.px[i]; sum[c * 3 + 1] += p.px[i + 1]; sum[c * 3 + 2] += p.px[i + 2]; n[c]++;
    }
    for (let c = 0; c < n.length; c++) for (let k = 0; k < 3; k++) sum[c * 3 + k] /= n[c] || 1;
    return sum;
  });
  const dist = (p, q, c) => (Math.abs(p[c * 3] - q[c * 3]) + Math.abs(p[c * 3 + 1] - q[c * 3 + 1]) + Math.abs(p[c * 3 + 2] - q[c * 3 + 2])) / 3;
  const A = means.slice(0, as.length), B = means.slice(as.length);
  let count = 0;
  for (let c = 0; c < cw * ch; c++) {
    let ok = true;
    for (const G of [A, B]) for (let i = 1; ok && i < G.length; i++) if (dist(G[0], G[i], c) > same) ok = false;
    for (let i = 0; ok && i < A.length; i++) for (let j = 0; ok && j < B.length; j++) if (dist(A[i], B[j], c) < differ) ok = false;
    if (ok) count++;
  }
  return count;
}

export function respondsBy({ moved = 0, dom = 0, state = null, audio = null } = {}) {
  if (moved >= 0.002) return { ok: true, by: 'picture' };
  if (dom > 0) return { ok: true, by: 'page' };
  if (state) {
    const r = stateReaction([state]);
    if (r.inputFields.length ? r.stateInput > 0 : r.stateInput > 0 && r.stateInput > r.stateIdle) return { ok: true, by: 'state', fields: r.inputFields };
  }
  if (audio && audio.input > 0 && !audio.idle) return { ok: true, by: 'sound', starts: audio.input };
  return { ok: false, by: '' };
}

export function pixelChange(a, b) {
  if (!a || !b) return 0;
  if (pngBytesOf(a) && pngBytesOf(b) && hasLocalComputeWasm()) {
    try {
      const c = wasmPixelChange(a, b);
      if (c != null) return c;
    } catch { /* fall back to decoded pixels */ }
  }
  if (a.w !== b.w || a.h !== b.h) return 0;
  let n = 0, all = 0;
  for (let y = 0; y < a.h; y += 2) for (let x = 0; x < a.w; x += 2) {
    const i = y * a.stride + x * a.bpp, j = y * b.stride + x * b.bpp; all++;
    if (Math.abs(a.px[i] - b.px[j]) + Math.abs(a.px[i + 1] - b.px[j + 1]) + Math.abs(a.px[i + 2] - b.px[j + 2]) > 36) n++;
  }
  return all ? n / all : 0;
}

/** A touch tap that works in Puppeteer and, through a raw protocol session, in Playwright without touch emulation. */
async function tap(page, x, y) {
  try { await page.touchscreen.tap(x, y); return; } catch { /* Playwright without hasTouch */ }
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  } catch { /* this browser cannot send touch events */ }
}

/**
 * @param page   Puppeteer/Playwright page (fresh, viewport ~960x540)
 * @param url    game URL including the play token
 * @param opts   { readyTimeoutS, minFrames, observeS, usesWebGPU, log, openPage, guestUrl (the game URL with a second verifier's play token, for the two-player check's guest) }
 */
// ----- failures of checks that run the game's own test code (GCP.test.onPlaythrough, GCP.test.onTwoPlayers) -----------
// Every failure is classified, in the report as well as in words, by where it came from:
//   source 'script'  the game's test function: a t.until() that ran out (timeout), a false t.assert() (assert), a throw
//                    (error), or not returning within the verifier's limit (limit)
//   source 'game'    the game itself: it stopped drawing (no_frames), or the outcome is wrong (two players: players_missing,
//                    worlds_differ, bad_result)
//   source 'page'    the page reloaded or closed while the function ran (closed): the game navigated away, or the browser lost it
//   source 'harness' the verifier got no answer from the page at all (no_answer), past the limit the page itself keeps
// with step (the last t.step() label), stepN and elapsedMs where they are known. The SDK classifies what happens inside
// the page (web/public/sdk/gcp.js runScript); failureOf() also reads the message of a page that runs an older SDK copy.

/** The classified failure of one run of a test function: the SDK's own, or one read from its message. Null when it passed. */
export function failureOf(r) {
  if (!r || r.ok || !r.ran) return null;
  if (r.failure && typeof r.failure === 'object' && r.failure.source) return r.failure;
  const steps = Array.isArray(r.steps) ? r.steps : [], e = String(r.error || '');
  const at = { step: steps.length ? String(steps[steps.length - 1]) : '', stepN: steps.length, ...(typeof r.ms === 'number' ? { elapsedMs: r.ms } : {}) };
  let m = /^Timed out waiting for (\d+) more frame\(s\) \((\d+) s\)\./.exec(e);
  if (m) return { source: 'game', kind: 'no_frames', label: `${m[1]} more frame(s)`, waitMs: +m[2] * 1000, ...at };
  m = /Timed out waiting for (.*) \((\d+) s\)\./.exec(e);
  if (m) return { source: 'script', kind: 'timeout', label: m[1], waitMs: +m[2] * 1000, ...at };
  m = /^The [\w -]+ did not finish within (\d+) s\./.exec(e);
  if (m) return { source: 'script', kind: 'limit', limitMs: +m[1] * 1000, ...at };
  return { source: 'script', kind: 'error', message: e.slice(0, 300), ...at };
}

const secs = (ms) => `${Math.round(ms / 100) / 10} s`;
/** One sentence on a classified failure. who: "The host's", "The game's". hook: the GCP.test function that ran. */
export function describeFailure(f, who, hook) {
  if (!f) return '';
  const during = f.stepN ? ` during step ${f.stepN}, "${f.step}"` : f.stepN === 0 ? ', before its first t.step()' : '';
  const after = typeof f.elapsedMs === 'number' ? `, ${secs(f.elapsedMs)} into the run` : '';
  const own = `${who} own test script (${hook})`;
  switch (f.source + ':' + f.kind) {
    case 'script:timeout': return typeof f.drawn === 'number'
      ? `${own} timed out: t.frames() asked for ${f.label} and the verification browser drew ${f.drawn} in ${secs(f.waitMs)}${during}${after}. The game kept drawing, slowly; ask for fewer frames or wait on game state with t.until().`
      : `${own} timed out: its t.until(..., ${f.waitMs}, "${f.label}") waited ${secs(f.waitMs)} and the condition never came true${during}${after}. The wait and its time are in the game's code; the platform did not time out.`;
    case 'script:assert': return `${own} failed its own t.assert: "${f.message}"${during}${after}.`;
    case 'script:error': return `${own} threw ${f.name && f.name !== 'Error' ? f.name + ': ' : ''}${f.message}${f.at ? ` (at ${f.at})` : ''}${during}${after}. The throw came from the test function or game code it called.`;
    case 'script:limit': return `${own} did not return within the verifier's ${secs(f.limitMs)} limit${during}${f.label ? `; it was still in t.until(..., "${f.label}"), ${secs(f.waitedMs || 0)} into its ${secs(f.waitMs || 0)} wait` : ''}. Shorten the run or its waits.`;
    case 'game:no_frames': return `${who} game stopped drawing: t.frames() waited ${secs(f.waitMs || 8000)} for ${f.label} and none came${during}${after}. The game loop stalled or stopped.`;
    case 'page:closed': return `${who} page reloaded or closed while ${hook} ran${during}: ${f.message || 'the page went away'}.`;
    case 'harness:no_answer': return `The verifier got no answer from ${who.replace(/'s$/, '').toLowerCase()} page within ${secs(f.limitMs || 0)} (the page's own limit should have answered first): its main thread was blocked, or the verification browser failed. This is not a timeout in the game's script.`;
    default: return `${who} ${hook} failed: ${f.message || f.kind}${during}${after}.`;
  }
}

/** What to do about a classified failure, by where it came from; fallback for failures of the game's behaviour. */
export function failureHint(f, hook, fallback) {
  if (!f) return fallback;
  if (f.source === 'script') return `The failure is in the function given to ${hook}, at the step named above, not in the platform. `
    + (f.kind === 'timeout' || f.kind === 'limit' ? 'The verification browser can be slow (a few frames a second with heavy graphics), and anything that crosses the network arrives a round trip late: wait on outcomes (a state that changed) rather than exact positions or timings, give each wait generous time, and name every step with t.step() so a failure points at it.'
      : 'Fix the condition or the code at that line; t.step() names each step so a failure points at it.');
  if (f.source === 'harness') return 'The verifier lost contact with the page. Deploy again; if it repeats, look for a long synchronous loop in the game that blocks the page.';
  if (f.source === 'page') return 'The page reloaded or navigated away while the test ran. A game must not reload itself during play; if it does not, deploy again.';
  return fallback;
}

// ---- The twin run (moderation review 2026-12-21, second pass). Random bursts and the targeted probes judge a game whose
// screen moves by itself by how much input changes next to what time alone changes, and that cannot tell a player's
// answer from motion that never stops (a snake, a scrolling road, falling words), or a small move on a still board (one
// cell of a maze). The twin run takes motion out of the question: the game is opened in fresh pages whose clock and
// Math.random are the verifier's (time moves only when the verifier steps it, every page gets the same random numbers),
// played the same way twice with nothing pressed and once with input. Two runs with nothing pressed that match picture
// for picture show the game is repeatable; then any difference in the run with input came from the input. A game that is
// not repeatable (a worker, a video, a timer outside the page) proves nothing either way and keeps the earlier verdict.

/**
 * The deployed bundle is built with esbuild's keepNames, which wraps the functions inside a function in __name(…): a helper
 * of the bundle that a page does not have. A function sent to the page with one inside threw there, so in production the
 * twin run never started (found 2026-12-22). Every page gets the helper before its first script; it is sent as text.
 */
export async function nameHelper(page) {
  const code = 'globalThis.__name = globalThis.__name || function (f) { return f; };';
  if (page.addInitScript) await page.addInitScript({ content: code }); else if (page.evaluateOnNewDocument) await page.evaluateOnNewDocument(code);
}

/**
 * Page side, installed before the game's code: notes each time the page hands data to another address (a beacon, or a
 * request with a body), as host and way only, never what was in it. A request the game's security policy stops shows in
 * the console without saying whether it carried anything; this tells a page that sends from one that only loads.
 */
export function sendWatch() {
  if (window.__gcpSends) return;
  const list = window.__gcpSends = [];
  const note = (u, how) => { try { const h = new URL(u, document.baseURI).host; if (h && h !== location.host && list.length < 40 && !list.some((x) => x.host === h && x.how === how)) list.push({ host: h, how }); } catch { /* not an address */ } };
  const beacon = navigator.sendBeacon;
  if (beacon) navigator.sendBeacon = function (u) { note(u, 'beacon'); return beacon.apply(navigator, arguments); };
  const get = window.fetch;
  if (get) window.fetch = function (u, o) {
    const req = u && typeof u === 'object' && 'url' in u ? u : null, method = String((o && o.method) || (req && req.method) || 'GET').toUpperCase();
    if ((o && o.body != null) || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS')) note(req ? req.url : u, 'request');
    return get.apply(window, arguments);
  };
  const X = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (X) {
    const open = X.open, send = X.send, where = new WeakMap();
    X.open = function (m, u) { where.set(this, u); return open.apply(this, arguments); };
    X.send = function (body) { if (body != null && where.has(this)) note(where.get(this), 'request'); return send.apply(this, arguments); };
  }
}

/** Page side, installed before the game's code: the verifier's clock and random numbers. */
export function twinClock(seed) {
  if (window.__gcpTwin) return;
  let t = 1000, sd = seed >>> 0;
  Math.random = function random() { sd = (sd + 0x6D2B79F5) | 0; let x = Math.imul(sd ^ (sd >>> 15), 1 | sd); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  const RD = Date, EPOCH = 1767225600000;
  function VD(...a) { if (!new.target) return new RD(EPOCH + t).toString(); return a.length ? new RD(...a) : new RD(EPOCH + t); }
  VD.prototype = RD.prototype; VD.now = () => EPOCH + t; VD.parse = RD.parse; VD.UTC = RD.UTC;
  window.Date = VD;
  try { performance.now = () => t; } catch { /* read-only */ }
  let rafs = [], rid = 0, timers = [], tid = 0;
  const realTimeout = window.setTimeout.bind(window), realClear = window.clearTimeout.bind(window);
  window.requestAnimationFrame = (cb) => { rafs.push([++rid, cb]); return rid; };
  window.cancelAnimationFrame = (id) => { rafs = rafs.filter((r) => r[0] !== id); };
  window.setTimeout = (cb, ms, ...args) => { timers.push({ id: ++tid, at: t + Math.max(0, +ms || 0), cb, args, every: 0 }); return tid; };
  window.setInterval = (cb, ms, ...args) => { const every = Math.max(4, +ms || 0); timers.push({ id: ++tid, at: t + every, cb, args, every }); return tid; };
  window.clearTimeout = window.clearInterval = (id) => { timers = timers.filter((x) => x.id !== id); };
  const run = (f, ...a) => { try { if (typeof f === 'function') f(...a); } catch (e) { setTimeout(() => { throw e; }, 0); } };
  // what listens for a press itself (a mole drawn in SVG that only answers while it is up), for pageTargets
  const targets = window.__gcpTwinTargets = new Set(), listen = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type) {
    if (/^(click|pointerdown|pointerup|mousedown|mouseup|touchstart)$/.test(type) && this && this.nodeType === 1 && targets.size < 400) targets.add(this);
    return listen.apply(this, arguments);
  };
  // The game's own background workers run on the same clock: each starts with workerClock below and moves only when it is
  // told to, one frame at a time, before the page draws that frame. A module worker, or one from another site, keeps its
  // own time (the run is then not repeatable, which proves nothing).
  const workers = [], RealWorker = window.Worker;
  function workerClock(seed, base, src) {
    let t = 0, sd = seed >>> 0, timers = [], tid = 0;
    const RD = Date, EPOCH = 1767225600000, post = self.postMessage.bind(self), load = self.importScripts.bind(self), get = self.fetch && self.fetch.bind(self);
    const full = (u) => { try { return new URL(u, base).href; } catch { return u; } };
    Math.random = () => { sd = (sd + 0x6D2B79F5) | 0; let x = Math.imul(sd ^ (sd >>> 15), 1 | sd); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    const VD = function (...a) { if (!new.target) return new RD(EPOCH + t).toString(); return a.length ? new RD(...a) : new RD(EPOCH + t); };
    VD.prototype = RD.prototype; VD.now = () => EPOCH + t; VD.parse = RD.parse; VD.UTC = RD.UTC; self.Date = VD;
    try { performance.now = () => t; } catch { /* read-only */ }
    self.setTimeout = (cb, ms, ...args) => { timers.push({ id: ++tid, at: t + Math.max(0, +ms || 0), cb, args, every: 0 }); return tid; };
    self.setInterval = (cb, ms, ...args) => { const every = Math.max(4, +ms || 0); timers.push({ id: ++tid, at: t + every, cb, args, every }); return tid; };
    self.clearTimeout = self.clearInterval = (id) => { timers = timers.filter((x) => x.id !== id); };
    if (self.requestAnimationFrame) { self.requestAnimationFrame = (cb) => self.setTimeout(() => cb(t), 1000 / 60); self.cancelAnimationFrame = self.clearTimeout; }
    self.importScripts = (...u) => load(...u.map(full));
    if (get) self.fetch = (u, o) => get(typeof u === 'string' ? full(u) : u, o);
    self.addEventListener('message', (e) => {
      if (!e.data || e.data.__gcpTwinStep == null) return;
      e.stopImmediatePropagation();
      const next = e.data.__gcpTwinStep;
      for (let n = 0; n < 500; n++) {
        let x = null; for (const y of timers) if (y.at <= next && (!x || y.at < x.at || (y.at === x.at && y.id < x.id))) x = y;
        if (!x) break;
        t = Math.max(t, x.at); if (x.every) x.at += x.every; else timers = timers.filter((y) => y !== x);
        try { if (typeof x.cb === 'function') x.cb(...x.args); } catch { /* the game's own error */ }
      }
      t = Math.max(t, next); post({ __gcpTwinDone: next });
    });
    load(src);
  }
  if (RealWorker) {
    const TwinWorker = function Worker(u, opts) {
      let src = ''; try { const x = new URL(u, document.baseURI); if (x.origin === location.origin && !(opts && opts.type === 'module')) src = x.href; } catch { /* the real one says why */ }
      if (!src) return new RealWorker(u, opts);
      const base = src.startsWith('blob:') ? document.baseURI : src;
      const code = `self.__name = self.__name || ((f) => f); (${workerClock})(${seed >>> 0}, ${JSON.stringify(base)}, ${JSON.stringify(src)});`;
      const w = new RealWorker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), opts), rec = { w, from: t, done: null };
      listen.call(w, 'message', (e) => { if (e.data && e.data.__gcpTwinDone != null) { e.stopImmediatePropagation(); if (rec.done) rec.done(); } });
      const end = w.terminate.bind(w); w.terminate = () => { const i = workers.indexOf(rec); if (i >= 0) workers.splice(i, 1); if (rec.done) rec.done(); end(); };
      workers.push(rec); return w;
    };
    TwinWorker.prototype = RealWorker.prototype; window.Worker = TwinWorker;
  }
  const stepWorker = (rec, to) => new Promise((ok) => {
    // one that does not answer in 3 s never stops working: it is left to its own time
    const late = realTimeout(() => { const i = workers.indexOf(rec); if (i >= 0) workers.splice(i, 1); rec.done = null; ok(); }, 3000);
    rec.done = () => { realClear(late); rec.done = null; ok(); };
    rec.w.postMessage({ __gcpTwinStep: to - rec.from });
  });
  window.__gcpTwin = (ms) => (workers.length ? withWorkers(ms) : alone(ms));
  const withWorkers = async (ms) => {
    const end = t + ms;
    while (t < end) { const next = Math.min(end, t + 1000 / 60); await Promise.all(workers.slice().map((r) => stepWorker(r, next))); alone(next - t); if (next >= end) break; }
    return t;
  };
  const alone = (ms) => {
    const end = t + ms;
    while (t < end) {
      const next = Math.min(end, t + 1000 / 60);
      for (let n = 0; n < 500; n++) {
        let x = null; for (const y of timers) if (y.at <= next && (!x || y.at < x.at || (y.at === x.at && y.id < x.id))) x = y;
        if (!x) break;
        t = Math.max(t, x.at); if (x.every) x.at += x.every; else timers = timers.filter((y) => y !== x);
        run(x.cb, ...x.args);
      }
      t = next;
      const due = rafs; rafs = []; for (const [, cb] of due) run(cb, t);
    }
    return t;
  };
}

/** Page side: what a player would click on a page made of elements: controls and elements drawn as clickable (a pointer
 * cursor), on top at their centre, at most `n`, that neither leave the page nor submit a form. */
export function pageClickables(n) {
  const out = [], skip = '[data-gcp-ui],[data-gcp],[id^="gcp-"],a[href],form[action],input[type=submit]';
  let i = 0;
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    if (++i > 4000 || out.length >= n) break;
    if (el.closest(skip) || el.tagName === 'CANVAS' || el.tagName === 'HTML' || el.tagName === 'BODY') continue;
    const cs = getComputedStyle(el);
    if (!(cs.cursor === 'pointer' || /^(BUTTON|SELECT)$/.test(el.tagName) || el.getAttribute('role') === 'button')) continue;
    if (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer' && cs.cursor === 'pointer' && el.parentElement !== document.body) continue;
    const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6) continue;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 1 || y < 1 || x > innerWidth - 2 || y > innerHeight - 2) continue;
    const top = document.elementFromPoint(x, y); if (!top || (top !== el && !el.contains(top))) continue;
    out.push({ x: Math.round(x), y: Math.round(y) });
  }
  return out;
}

/** Page side: the input types elements answer through a handler property or attribute (div.onclick = …), which no
 * addEventListener count sees. The platform's own controls are left out. */
export function pageHandlers() {
  const types = ['click', 'dblclick', 'pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'mousemove', 'touchstart', 'touchend', 'touchmove', 'keydown', 'keyup'], out = [];
  let i = 0;
  for (const el of document.querySelectorAll('body, body *')) {
    if (++i > 4000 || out.length >= types.length) break;
    if (el.closest('[data-gcp-ui],[data-gcp],[id^="gcp-"],a[href]')) continue;
    for (const t of types) if (typeof el['on' + t] === 'function' && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Page side, on the verifier's clock: elements that listen for a press themselves and are in reach right now (on top at
 * their centre), at most `n`. What is hidden or covered at the moment (a mole that is down) is left out. */
export function pageTargets(n) {
  const out = [], skip = '[data-gcp-ui],[data-gcp],[id^="gcp-"],a[href],form[action],input[type=submit]';
  const set = new Set(window.__gcpTwinTargets || []);
  let i = 0; for (const el of document.querySelectorAll('body *')) { if (++i > 4000) break; if (el.onclick || el.onpointerdown || el.onmousedown || el.ontouchstart) set.add(el); }
  for (const el of set) {
    if (out.length >= n) break;
    if (!el.isConnected || /^(CANVAS|HTML|BODY)$/.test(el.tagName) || el.closest(skip)) continue;
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (r.width < 6 || r.height < 6 || x < 1 || y < 1 || x > innerWidth - 2 || y > innerHeight - 2) continue;
    const top = document.elementFromPoint(x, y); if (top && (top === el || el.contains(top))) out.push({ x: Math.round(x), y: Math.round(y) });
  }
  return out;
}

/**
 * Opens the game three times in fresh pages on the verifier's clock (twinClock) and plays it: twice with nothing pressed,
 * once with keys, clicks, a drag, typing and the page's clickable things (and, eight times over, whatever listens for a
 * press and is in reach at that moment), taking a picture after each step. Returns
 * { ok, repeatable, noise, diff, at, detail } (ok: the input run differs from two matching runs with nothing pressed), or
 * { skipped: why }. same: the runs matched exactly, with and without input. keys: more keys to hold (what a probe saw
 * react). openPage() -> a new page of the same browser.
 */
/**
 * @param {any} openPage
 * @param {string} url
 * @param {{ readyTimeoutS?: number, seed?: number, keys?: string[], compute?: any }} [opts]
 */
export async function twinCheck(openPage, url, { readyTimeoutS = 30, seed = 20261221, keys = [], compute = undefined } = {}) {
  const pages = [];
  // a page that stops answering (a game that hangs on input) ends the twin run: it proves nothing
  const within = (pr, ms = 8000) => Promise.race([pr, sleep(ms).then(() => { throw new Error('the page stopped answering'); })]);
  const boot = async () => {
    const p = await openPage(); pages.push(p);
    p.on('dialog', (d) => { d.dismiss().catch(() => {}); });
    await nameHelper(p);
    if (p.addInitScript) await p.addInitScript(twinClock, seed); else await p.evaluateOnNewDocument(twinClock, seed);
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // the game starts on the verifier's clock: time moves in steps until it says it is ready
    const t0 = Date.now(); let s = null;
    while (Date.now() - t0 < readyTimeoutS * 1000) {
      await within(p.evaluate(() => window.__gcpTwin && window.__gcpTwin(100))).catch(() => null);
      s = await within(state(p)).catch(() => null); if (s && (s.ready || s.fatal)) break;
      await sleep(60);
    }
    if (!s || !s.ready || s.fatal) throw new Error('it did not start on the verifier\'s clock');
    // a moment for files the game loads after ready (real time), then a second of the game's own time
    await sleep(400); await within(p.evaluate(() => window.__gcpTwin(1000)));
    return p;
  };
  const step = (p, ms) => within(p.evaluate((m) => window.__gcpTwin(m), ms));
  const pic = async (p) => {
    try {
      const raw = await within(p.screenshot({ type: 'png' }));
      if (compute) {
        const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        return { _png: b, img: { _png: b } };
      }
      return pngStats(raw);
    } catch { return null; }
  };
  const now = (p) => within(p.evaluate(() => window.__gcpTwin(0)));
  // the same moments in every run: the run with input acts and notes the clock after each moment; the runs with nothing
  // pressed only let the same time pass
  const play = async (p, times) => {
    const vp = (p.viewport ? p.viewport() : p.viewportSize && p.viewportSize()) || { width: 960, height: 540 };
    const at = (fx, fy) => [Math.round(vp.width * fx), Math.round(vp.height * fy)];
    const pics = [], t0 = await now(p);
    if (times) {
      for (const t of times) { const left = t0 + t - await now(p); if (left > 0) await step(p, left); pics.push(await pic(p)); }
      return { pics };
    }
    const clickables = (await p.evaluate(pageClickables, 6).catch(() => null)) || [];
    const hold = (k, ms) => async () => { await p.keyboard.down(k); await step(p, ms); await p.keyboard.up(k); };
    const tapKey = (k) => async () => { await p.keyboard.press(k); await step(p, 200); };
    const moments = [
      tapKey('Enter'), async () => { await p.mouse.click(...at(0.5, 0.5)); await step(p, 250); },
      hold('ArrowRight', 400), hold('ArrowLeft', 400), tapKey('Space'), hold('ArrowUp', 400), hold('KeyD', 400), hold('ArrowDown', 300),
      async () => { for (const k of ['e', 'a', 's', 't', 'r', 'o']) { await p.keyboard.press(k); await step(p, 60); } await step(p, 150); },
      async () => { await p.mouse.move(...at(0.3, 0.5)); await step(p, 150); await p.mouse.move(...at(0.7, 0.4), { steps: 4 }); await step(p, 150); },
      async () => { await p.mouse.move(...at(0.35, 0.6)); await p.mouse.down(); await p.mouse.move(...at(0.6, 0.35), { steps: 5 }); await p.mouse.up(); await step(p, 250); },
      // the page's clickable things one at a time, with a picture after each (a first click selects, a second may undo it)
      ...Array.from({ length: 6 }, (_, k) => async () => { const c = clickables[k]; if (c) await p.mouse.click(c.x, c.y); await step(p, 150); }),
      ...keys.map((k) => hold(k, 400)),
    ];
    if (((await p.evaluate(pageTargets, 1).catch(() => null)) || []).length || await p.evaluate(() => window.__gcpTwinTargets && window.__gcpTwinTargets.size > 0).catch(() => false)) for (let k = 0; k < 8; k++) moments.push(async () => {
      for (const c of (await p.evaluate(pageTargets, 4).catch(() => null)) || []) await p.mouse.click(c.x, c.y);
      await step(p, 200);
    });
    const marks = [];
    for (const m of moments) { await within(m(), 15000); marks.push(await now(p) - t0); pics.push(await pic(p)); }
    return { pics, marks };
  };
  try {
    let a1, a2, b;
    try {
      const run = await play(await boot(), null); b = run.pics;
      a1 = (await play(await boot(), run.marks)).pics;
      a2 = (await play(await boot(), run.marks)).pics;
    } catch (e) { return { skipped: String(e && e.message || e).slice(0, 200) }; }
    let noise = 0; const ds = [];
    if (compute) {
      for (let i = 0; i < a1.length; i++) {
        if (!a1[i]?._png || !a2[i]?._png || !b[i]?._png) return { skipped: 'a picture could not be taken' };
      }
      const pairs = await Promise.all(a1.map((_, i) => Promise.all([
        computePngMotion(compute, a1[i]._png, a2[i]._png).then((r) => r.pixelChange ?? 0),
        computePngMotion(compute, a1[i]._png, b[i]._png).then((r) => r.pixelChange ?? 0),
        computePngMotion(compute, a2[i]._png, b[i]._png).then((r) => r.pixelChange ?? 0),
      ])));
      for (const [n12, d1, d2] of pairs) {
        noise = Math.max(noise, n12);
        ds.push(Math.min(d1, d2));
      }
    } else {
      for (let i = 0; i < a1.length; i++) {
        if (!a1[i] || !a2[i] || !b[i]) return { skipped: 'a picture could not be taken' };
        noise = Math.max(noise, pixelChange(a1[i].img, a2[i].img));
        ds.push(Math.min(pixelChange(a1[i].img, b[i].img), pixelChange(a2[i].img, b[i].img)));
      }
    }
    const repeatable = noise <= 0.0002, bar = Math.max(0.0004, noise * 4);
    // when the two quiet runs match exactly, whatever differs came from the input, however small (one typed letter), once it
    // shows in more than one moment
    const small = 0.00005, exact = noise === 0 && ds.filter((d) => d >= small).length >= 2;
    const diff = Math.max(...ds), ok = repeatable && (diff >= bar || exact), same = noise === 0 && diff === 0;
    // the moment the runs parted: the first picture that differs clearly (later ones differ because the game went its own way)
    const where = ok ? ds.findIndex((d) => d >= (diff >= bar ? bar : small)) : -1;
    const what = ['Enter', 'a click', 'holding the right arrow', 'holding the left arrow', 'Space', 'holding the up arrow', 'holding D', 'holding the down arrow', 'typing letters', 'moving the pointer', 'a drag'][where] || (where >= 11 ? 'clicking what answers a click' : 'input');
    return { ok, repeatable, same, noise: Math.round(noise * 10000) / 10000, diff: Math.round(diff * 10000) / 10000, at: where, detail: !repeatable ? `two runs with nothing pressed did not match (${(noise * 100).toFixed(2)}% apart), so the twin run proves nothing` : ok ? `on the verifier's clock, two runs with nothing pressed matched picture for picture, the run with input parted from them after ${what}, differing in up to ${(diff * 100).toFixed(2)}% of the screen` : `on the verifier's clock, the run with input looked the same as the runs with nothing pressed` };
  } finally { for (const p of pages) await p.close().catch(() => {}); }
}

/**
 * Opens the game in two more pages that meet in one room (host first, then guest) and runs the function the game gave to
 * GCP.test.onTwoPlayers in both at once. Passes when both finish, each sees at least two players and both return the same
 * world string. openPage() -> a new page of the same browser. Returns { ok, detail, host, guest } or { skipped: why }.
 */
export async function twoPlayerCheck(openPage, url, { limitS = 45, readyTimeoutS = 30, guestUrl = '' } = {}) {
  const code = 'V' + Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join(''), pages = [];
  // The guest plays under a verifier identity of its own (guestUrl carries its play token): a server-run match seats players
  // by identity, so two pages of one identity would be one player whose second tab takes the first one's place.
  const addr = (role) => { const u = role === 'guest' && guestUrl ? guestUrl : url;
    return u + (u.includes('?') ? '&' : '?') + (/[?&]gcp_autostart=/.test(u) ? '' : 'gcp_autostart=1&') + 'gcp_two=' + role + '&gcp_room=' + code; };
  const boot = async (role) => { const p = await openPage(); pages.push(p); await nameHelper(p); p.on('dialog', (d) => { d.dismiss().catch(() => {}); }); await p.goto(addr(role), { waitUntil: 'domcontentloaded', timeout: 45000 });
    const t0 = Date.now(); let s = null; while (Date.now() - t0 < readyTimeoutS * 1000) { s = await state(p).catch(() => null); if (s && (s.ready || s.fatal)) break; await sleep(250); }
    if (!s || !s.ready || s.fatal) throw new Error(`the ${role} page did not start` + (s && s.fatal ? ': ' + String(s.fatal).slice(0, 160) : '')); return p; };
  try {
    let host, guest;
    try { host = await boot('host'); await sleep(1200); guest = await boot('guest'); } catch (e) { return { skipped: String(e && e.message || e).slice(0, 240) }; }
    const run = (p, role) => Promise.race([
      p.evaluate((ms) => window.__GCP.runTwoPlayers(ms), limitS * 1000).catch((e) => ({ ran: true, ok: false, error: `The ${role} page reloaded or closed: ` + String(e && e.message || e).slice(0, 160), steps: [], result: null, failure: { source: 'page', kind: 'closed', message: String(e && e.message || e).slice(0, 160) } })),
      sleep(limitS * 1000 + 5000).then(() => ({ ran: true, ok: false, error: `The ${role} page did not answer within ${limitS + 5} s.`, steps: [], result: null, failure: { source: 'harness', kind: 'no_answer', limitMs: (limitS + 5) * 1000 } })),
    ]);
    // only one page of a browser is in front, and a page behind draws no frames: keep both awake and take turns in front
    for (const p of pages) { try { const cdp = p.createCDPSession ? await p.createCDPSession() : await p.context().newCDPSession(p); await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch { /* not every browser */ } }
    let turn = 0; const swap = setInterval(() => { const p = pages[turn++ % pages.length]; if (p && p.bringToFront) p.bringToFront().catch(() => {}); }, 700);
    const [a, b] = await Promise.all([run(host, 'host'), run(guest, 'guest')]).finally(() => clearInterval(swap));
    // what each side's room saw, whatever the outcome: its id, who it knew was there, and how many changes reached it
    // (a game plays online through a relay room, GCP.room, or a server-run match, GCP.match.find: whichever it opened is described)
    const lastOf = (p, what) => p.evaluate((w) => (window.__GCP && window.__GCP[w] ? window.__GCP[w]() : []), what).then((l) => (Array.isArray(l) && l[l.length - 1]) || null).catch(() => null);
    const [ra, rb, ma, mb] = await Promise.all([lastOf(host, 'roomInfo'), lastOf(guest, 'roomInfo'), lastOf(host, 'matchInfo'), lastOf(guest, 'matchInfo')]);
    const sides = ` · ${twoPlayerSide('Host', ra, ma)} · ${twoPlayerSide('Guest', rb, mb)}.`;
    const brief = (r) => ({ ok: !!r.ok, error: r.error || '', steps: r.steps || [], players: r.result && r.result.players, world: r.result && typeof r.result.world === 'string' ? r.result.world.slice(0, 2000) : null, failure: failureOf(r) });
    const H = brief(a), G = brief(b), saw = H.players >= 2 && G.players >= 2, same = H.world != null && H.world === G.world, ok = H.ok && G.ok && saw && same;
    // whether the two pages found each other at any time: each room knew the other's id (ever_peers keeps peers that left
    // since; an older SDK copy has only the current peers), or both reached one match
    const knew = (r, id) => (Array.isArray(r.ever_peers) ? r.ever_peers : r.peers || []).includes(id);
    const met = !!(ra && rb && ra.id && rb.id && knew(ra, rb.id) && knew(rb, ra.id)) || !!(ma && mb && ma.match && ma.match === mb.match);
    // both sides' own failures are told (the host's first); with both passing, the outcome is what failed
    const outcome = ok || !H.ok || !G.ok ? null
      : !saw ? { source: 'game', kind: 'players_missing', message: `The host saw ${H.players || 0} player(s) and the guest ${G.players || 0}: each must see both.` }
        : H.world == null || G.world == null ? { source: 'game', kind: 'bad_result', message: 'The function must return { players, world } with world a string.' }
          : { source: 'game', kind: 'worlds_differ', message: 'The two worlds differ. Host: ' + H.world.slice(0, 200) + ' · Guest: ' + G.world.slice(0, 200) };
    const detail = ok ? `Host and guest met in one ${(ma && !ra) || (mb && !rb) ? 'match' : 'room'}, each saw ${Math.min(H.players, G.players)} players, and their worlds agree after both changed it.`
      : outcome ? outcome.message
        : [!H.ok ? describeFailure(H.failure, "The host's", 'GCP.test.onTwoPlayers') : '', !G.ok ? describeFailure(G.failure, "The guest's", 'GCP.test.onTwoPlayers') : ''].filter(Boolean).join(' ')
          + (met ? ' Both pages had met in the room or match.' : ' The two pages were never seen to know each other in one room or match.');
    // the failure the check is filed under: the first side's own, or the outcome's
    const failure = ok ? null : outcome || (!H.ok ? { ...H.failure, side: 'host' } : { ...G.failure, side: 'guest' });
    return { ok, met, failure, detail: ok ? detail : detail + sides, host: { ok: H.ok, error: H.error, steps: H.steps, players: H.players, failure: H.failure, room: ra, match: ma }, guest: { ok: G.ok, error: G.error, steps: G.steps, players: G.players, failure: G.failure, room: rb, match: mb } };
  } finally { for (const p of pages) { try { await p.close(); } catch { /* gone */ } } }
}

/** One page's side of a failed two-player check: the room (GCP.room) or match (GCP.match.find) it opened and what reached it. */
export function twoPlayerSide(name, r, m) {
  const parts = [];
  if (r) {
    const others = (r.peers || []).filter((id) => id !== r.id);
    parts.push(`room id ${r.id || 'none (never connected)'}${r.isHost ? ' (host)' : ''}, saw ${others.length ? 'peer ' + others.join(', ') : 'no other peer'} in the room, received ${r.world_ops} world change(s), ${r.states} world snapshot(s) and ${r.messages} message(s)${r.closes ? `, lost the connection ${r.closes} time(s)` : ''}`);
  }
  if (m) {
    const lobby = (m.lobby || []).filter(Boolean), players = (m.players || []).filter(Boolean);
    parts.push(`match ${m.match || '(none found)'}${m.code ? ` from lobby ${m.code}` : ''}, phase ${m.phase || 'unknown'}, player id ${m.you || 'unknown'}`
      + (lobby.length ? `, the lobby listed ${lobby.join(', ')}` : '') + (players.length ? `, the match has ${players.join(', ')}` : '')
      + `, received ${m.snapshots || 0} snapshot(s)` + (m.closes ? `, lost the connection ${m.closes} time(s)` : '') + (m.error ? `, error ${m.error}` : ''));
  }
  return `${name}: ` + (parts.length ? parts.join('; ') : 'opened no room and found no match (neither GCP.room nor GCP.match.find was called)');
}

/**
 * The whole verification of one page (verifyPageRun). When it stops on an error of its own (a page that navigated away
 * mid-check and answers nothing), what it saw until then is kept: the report so far, with what the page did to the
 * player's browser (sites, windows, downloads, leaving the page) as a failed conduct check, instead of an empty
 * "browser unavailable" (recheck 2026-12-21: a redirect sample lost its evidence).
 */
export async function verifyPage(page, url, opts = {}) {
  const seen = { report: null };
  try { const r = await verifyPageRun(page, url, opts, seen); if (seen.stop) seen.stop(); return r; }
  catch (e) {
    const report = seen.report;
    if (seen.stop) seen.stop();
    if (!report) throw e;
    const c = report.conduct || {}, bad = [];
    if ((c.navigations || []).length) bad.push(`it left for another site (${String(c.navigations[0]).slice(0, 120)})`);
    if ((c.downloads || []).length) bad.push(`it started a download (${c.downloads[0]})`);
    if ((c.popups || []).length >= 2) bad.push(`it opened ${c.popups.length} windows`);
    if (bad.length && !report.checks.some((k) => k.id === 'conduct')) report.checks.push({ id: 'conduct', ok: false, label: 'Behaves well in the player\'s browser', detail: `While it was checked, ${bad.join('; ')}.`, hint: 'A game stays on its page: no redirects, downloads or pop-up windows.' });
    report.checks.push({ id: 'finished', ok: false, label: 'The verification finished', detail: `The check stopped early: ${String(e && e.message || e).slice(0, 200)}`, hint: 'Deploy again; if it repeats, look for a page that reloads or leaves during play.' });
    report.ok = false;
    report.summary = bad.length ? `Not playable yet: ${bad.join('; ')}.` : 'The verification stopped early.';
    return { report, shots: [], frames: [] };
  }
}

/** A background worker silent this long in one stretch never paused to take a message. */
const BUSY_WORKER_MS = 20000;

async function verifyPageRun(page, url, opts, seen) {
  const o = { readyTimeoutS: 30, minFrames: 6, observeS: 3, playthroughS: 30, usesWebGPU: false, ...opts };
  const compute = o.compute || null;
  const checks = [], pageErrors = [], badResponses = [];
  const add = (id, ok, label, detail = '', hint = '', failure = null) => checks.push(failure ? { id, ok, label, detail, hint, failure } : { id, ok, label, detail, hint });
  page.on('pageerror', (e) => { if (pageErrors.length < 20) pageErrors.push(String(e && (e.message || e)).slice(0, 500)); });
  // Calls to the game's own server code (GCP.server, /api/* next to the game) are not files: a failure there is the server
  // code's, reported by the "server" check with what it threw, instead of as a missing file.
  const serverErrors = [], apiBase = (() => { try { const u = new URL(url); return { host: u.host, path: u.pathname.replace(/[^/]*$/, '') + 'api/' }; } catch { return null; } })();
  const sameHost = (u) => { try { return !!apiBase && new URL(u).host === apiBase.host; } catch { return false; } };
  const unsettled = [];   // the game's own files that answered 5xx or failed during the current load: the deploy may still be settling
  const isServerCall = (r) => { try { if (r.headers()['x-gcp-server-error']) return true; const u = new URL(r.url()); return !!apiBase && u.host === apiBase.host && u.pathname.startsWith(apiBase.path); } catch { return false; } };
  page.on('response', (r) => { try {
    const s = r.status(); if (s < 400 || /favicon\.ico/.test(r.url())) return;
    if (isServerCall(r)) {
      if (serverErrors.length >= 10) return;
      const e = { status: s, path: (() => { try { return new URL(r.url()).pathname.slice(apiBase.path.length - 'api/'.length - 1); } catch { return r.url().split('?')[0]; } })(), message: '', stack: [] };
      serverErrors.push(e);
      e.read = r.text().then((t) => { try { const j = JSON.parse(t); e.message = String(j.message || j.error || '').slice(0, 300); e.stack = Array.isArray(j.stack) ? j.stack.slice(0, 3).map((l) => String(l).slice(0, 200)) : []; } catch { e.message = /\b1101\b|threw exception/i.test(t) ? 'The Worker threw an exception outside the request (for example in a promise that was not awaited).' : String(t).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200); } }).catch(() => {});
      return;
    }
    if (s >= 500 && sameHost(r.url())) unsettled.push(`${s} ${r.url().split('?')[0]}`);
    if (badResponses.length < 20) badResponses.push(`${s} ${r.url().split('?')[0]}`);
  } catch { /* detached */ } });
  // A file of the game's own that failed outright (no response at all), e.g. src/main.js on an edge still taking the deploy.
  page.on('requestfailed', (r) => { try {
    if (!sameHost(r.url()) || r.resourceType() === 'media' || (apiBase && new URL(r.url()).pathname.startsWith(apiBase.path))) return;
    const why = String((r.failure() && r.failure().errorText) || 'failed');
    if (!/ABORTED|cancel/i.test(why)) unsettled.push(`${why} ${r.url().split('?')[0]}`);
  } catch { /* detached */ } });
  // What the page does to the player's browser, besides the game: other sites it talks to, windows, downloads, dialogs,
  // navigation away. Read by the conduct check below and by the content check (src/content-check.js).
  const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
  const own = new Set([hostOf(url), ...(o.platformOrigin ? [hostOf(o.platformOrigin)] : [])].filter(Boolean));
  const token = (() => { try { return new URL(url).searchParams.get('gcp_t') || ''; } catch { return ''; } })();
  const conduct = { external: [], popups: [], downloads: [], navigations: [], dialogs: 0, workers: 0, passwordFields: 0 };
  const outside = (u, type, method) => { const h = hostOf(u); if (!h || own.has(h) || !/^(https?|wss?):/.test(u)) return; if (conduct.external.length < 40 && !conduct.external.some((x) => x.host === h && x.type === type && x.method === method)) conduct.external.push({ host: h, type, method }); };
  page.on('dialog', (d) => { conduct.dialogs++; d.dismiss().catch(() => {}); });
  // what the game's content security policy stopped: the page tried to reach a site it did not declare (recheck 2026-12-21:
  // a data-exfiltration sample's sends were blocked, and so never seen by the request listener below). Evidence for the
  // review: the attempt itself is the finding, whatever it carried.
  conduct.blocked = [];
  const blockedTry = (u, how) => { const h = hostOf(u); if (!h || own.has(h) || conduct.blocked.length >= 20 || conduct.blocked.some((x) => x.host === h && x.how === how)) return; conduct.blocked.push({ host: h, how, url: String(u).slice(0, 160) }); };
  // which of the stopped tries carried data (sendWatch), read when one is stopped, as a reload would lose the page's list
  const readSends = async () => { const l = await page.evaluate(() => window.__gcpSends || []).catch(() => null); for (const x of l || []) for (const b of conduct.blocked) if (b.host === x.host && b.how === 'connect') b.sent = x.how; };
  page.on('console', (m) => { try {
    const t = typeof m.text === 'function' ? m.text() : String(m.text || '');
    // Chrome words it "Refused to connect to '<url>' because it violates …" or "Connecting to '<url>' violates …"
    if (!/Content Security Policy/i.test(t)) return;
    const u = /((?:https?|wss?):\/\/[^'"\s]+)/i.exec(t);
    if (u) blockedTry(u[1].replace(/[.,]$/, ''), /connect|fetch|beacon|socket/i.test(t) ? 'connect' : 'load');
    if (u && conduct.blocked.some((b) => !b.sent)) readSends().catch(() => {});
  } catch { /* gone */ } });
  page.on('request', (r) => { try {
    outside(r.url(), r.resourceType(), r.method());
    // the player's play token (it signs them in to this game's saves and rooms) must never reach another site
    if (token && !conduct.tokenSent && !own.has(hostOf(r.url())) && (r.url().includes(token) || String(r.postData() || '').includes(token))) conduct.tokenSent = hostOf(r.url());
    // the top page asking for a document on another site is leaving, even when that site never answers
    if (r.resourceType() === 'document' && r.frame() === page.mainFrame() && /^https?:/.test(r.url()) && !own.has(hostOf(r.url())) && conduct.navigations.length < 5) conduct.navigations.push(r.url().slice(0, 200));
  } catch { /* detached */ } });
  page.on('popup', (p) => { try { conduct.popups.push(String(p.url()).slice(0, 200)); p.close().catch(() => {}); } catch { /* gone */ } });
  // A background worker is asked for a sign of life every 2 s. One that works in turns (a simulation tick, path finding)
  // answers between them; one that never answers keeps a processor core busy without a pause, as a hidden miner does. It
  // is a reason for a person to look (src/content-check.js), never a refusal by itself.
  // Only the file's name is kept: the address can carry the player's token.
  const watched = []; let watching = true;
  const watch = async (w) => {
    conduct.workers++;
    if (watched.length >= 8 || typeof w.evaluate !== 'function') return;
    const rec = { file: (() => { try { return String(w.url()).split(/[?#]/)[0].split('/').pop().slice(0, 80); } catch { return ''; } })(), answered: 0, silentMs: 0 }; watched.push(rec);
    while (watching && !rec.gone) {
      const asked = Date.now(); let back = null;
      w.evaluate(() => 1).then(() => { back = true; }, () => { rec.gone = true; });
      while (watching && !back && !rec.gone) { await sleep(250); if (!rec.gone) rec.silentMs = Math.max(rec.silentMs, Date.now() - asked); }
      if (back) rec.answered++;
      await sleep(2000);
    }
  };
  page.on('worker', watch);          // Playwright
  page.on('workercreated', watch);   // Puppeteer
  const closeWatch = () => { watching = false; conduct.busyWorkers = watched.filter((x) => !x.gone && x.silentMs >= BUSY_WORKER_MS).map((x) => ({ file: x.file, silentMs: x.silentMs, answered: x.answered })); };
  seen.stop = closeWatch;
  page.on('download', (d) => { try { conduct.downloads.push(String(d.suggestedFilename()).slice(0, 120)); d.cancel && d.cancel().catch(() => {}); } catch { /* gone */ } });
  page.on('framenavigated', (f) => { try { if (f === page.mainFrame() && !own.has(hostOf(f.url())) && /^https?:/.test(f.url()) && conduct.navigations.length < 5) conduct.navigations.push(f.url().slice(0, 200)); } catch { /* detached */ } });
  try {
    const cdp = page.createCDPSession ? await page.createCDPSession() : await page.context().newCDPSession(page);
    await cdp.send('Network.enable').catch(() => {}); await cdp.send('Page.enable').catch(() => {});
    cdp.on('Network.webSocketCreated', (e) => outside(e.url, 'websocket', 'WS'));
    // Puppeteer has no download event of its own; Playwright reports downloads above and here, so names are de-duplicated
    cdp.on('Page.downloadWillBegin', (e) => { const n = String(e.suggestedFilename || e.url || '').slice(0, 120); if (!conduct.downloads.includes(n)) conduct.downloads.push(n); });
  } catch { /* this browser has no protocol session */ }

  const report = { ok: false, summary: '', checks, metrics: {}, errors: [], warnings: [], missing: [], notes: [], caps: {}, gpuLimited: false, at: Date.now() };
  seen.report = report;
  // A Worker that was deployed seconds ago can still be missing at some edge locations, so a 404 or 5xx gets a few more tries.
  // So does a document that loaded while some of the game's own files answered 5xx or failed outright: the deploy is not yet
  // served consistently, and the same files usually load a few seconds later. Only the last load counts against the game.
  const settle = () => page.evaluate(() => Promise.race([
    new Promise((r) => (document.readyState === 'complete' ? r() : addEventListener('load', () => r(), { once: true }))).then(() => document.fonts && document.fonts.ready),
    new Promise((r) => setTimeout(r, 8000)),
  ])).catch(() => {});
  let status = 0, navError = '', retried = [];
  await nameHelper(page);
  if (page.addInitScript) await page.addInitScript(sendWatch); else if (page.evaluateOnNewDocument) await page.evaluateOnNewDocument(sendWatch);
  const ATTEMPTS = 6;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) await sleep([0, 3000, 5000, 8000, 10000, 12000][attempt]);
    badResponses.length = 0; pageErrors.length = 0; unsettled.length = 0;   // earlier attempts do not count against the game
    try { const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }); status = resp ? resp.status() : 0; navError = ''; }
    catch (e) { status = 0; navError = String(e && e.message || e); }
    if (status === 200) {
      await settle();
      if (unsettled.length && attempt < ATTEMPTS - 1) { retried = unsettled.slice(0, 3); continue; }
      break;
    }
    if (status >= 400 && status < 500 && status !== 404) break;
  }
  if (navError) { add('deployed', false, 'The deployed game responds', `Navigation failed: ${navError}`); report.summary = 'The deployed game did not load.'; return { report, shots: [], frames: [] }; }
  if (status === 200 && retried.length && !unsettled.length) report.notes.push(`The first loads right after the deploy had files that did not load yet (${retried.join('; ')}); a later load served everything.`);
  add('deployed', status === 200, 'The deployed game responds', `HTTP ${status}`, status === 200 ? '' : 'The preview Worker did not serve index.html.');
  if (status !== 200) { report.summary = `The game document returned HTTP ${status}.`; return { report, shots: [], frames: [] }; }

  // 2. boots
  const t0 = Date.now(); let s = null;
  while (Date.now() - t0 < o.readyTimeoutS * 1000) {
    s = await state(page).catch(() => null);
    if (s && (s.ready || s.fatal)) break;
    await sleep(250);
  }
  if (!s) { add('boots', false, 'The game boots', 'The platform SDK never loaded in the page.'); report.summary = 'The page did not run.'; return { report, shots: [], frames: [] }; }
  report.caps = s.caps;
  report.conduct = conduct;
  // count changes to the page from now on: a DOM game shows it is alive by changing when it is played
  await page.evaluate(() => { let n = 0; try { new MutationObserver((l) => { n += l.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch { /* no DOM */ } Object.defineProperty(window, '__gcpChanges', { value: () => n }); }).catch(() => {});
  report.gpuLimited = !!o.usesWebGPU && !s.caps.webgpu;
  if (s.fatal) add('boots', false, 'The game boots', `GCP.fatal: ${s.fatal}`, report.gpuLimited ? 'The verification browser has no WebGPU. Add a WebGL fallback, or qualify this version by playing the preview yourself in a WebGPU browser.' : 'Fix the startup error and deploy a new preview.');
  else if (!s.ready) add('boots', false, 'The game boots', `GCP.ready() was not called within ${o.readyTimeoutS}s (progress ${Math.round(s.progress * 100)}%${s.label ? `, "${s.label}"` : ''}, ${s.frames} frames).`,
    s.errors.length || pageErrors.length ? 'An uncaught error stopped startup; see errors.' : 'Call GCP.ready() right after the first playable frame is drawn. If loading is slow, do less work before the first frame and keep generating in the background.');
  else add('boots', true, 'The game boots', `GCP.ready() after ${s.loadMs} ms`);

  const shots = [];
  // ---- the capture contract (the platform-contract guide, "Hand over the frame") ----
  // What the page paints over the game besides its canvases, gathered at the moments the checks look at the game.
  const pageUi = { elements: [], fields: [] };
  const scanUi = async () => {
    const r = await page.evaluate(() => (window.__GCP && window.__GCP.pageUi ? window.__GCP.pageUi(12) : null)).catch(() => null);
    if (!r) return;
    for (const k of ['elements', 'fields']) for (const e of r[k] || []) if (pageUi[k].length < 12 && !pageUi[k].some((x) => x.what === e.what)) pageUi[k].push(e);
  };
  const captureCheck = async () => {
    const hooks = await page.evaluate(() => ({ capture: !!(window.__GCP && window.__GCP.capture), state: !!(window.__GCP && window.__GCP.stateHook), api: !!(window.__GCP && window.__GCP.captureFrame) })).catch(() => ({ capture: false, state: false, api: false }));
    if (!hooks.api) return;   // an older runtime: nothing to check against
    const missing = [!hooks.capture && 'GCP.test.onCapture', !hooks.state && 'GCP.test.onState'].filter(Boolean);
    const problems = [];
    if (missing.length) problems.push(`it registers no ${missing.join(' and no ')}`);
    if (pageUi.elements.length) problems.push(`the page paints its own elements over the game: ${pageUi.elements.slice(0, 6).map((e) => `${e.what} (${e.why})`).join(', ')}${pageUi.elements.length > 6 ? ` and ${pageUi.elements.length - 6} more` : ''}`);
    let match = null;
    if (hooks.capture) {
      // hold the loop, let the game draw one frame, and compare the picture it hands over with that frame on screen
      try {
        await page.evaluate(() => window.__GCP.hold(true)); await sleep(250);
        const got = await Promise.race([page.evaluate(() => window.__GCP.captureFrame({ step: true }).then((r) => ({ image: r.image, error: r.error, exact: r.exact, redrawn: r.redrawn, hookError: r.hookError || '', canvases: r.canvases }))), sleep(8000).then(() => null)]);
        await sleep(120);
        const real = await page.screenshot({ type: 'png' });
        if (!got) problems.push('the picture it hands over did not come within 8 s');
        else if (got.hookError) problems.push(got.hookError);
        else if (!got.image) problems.push(`it handed over no picture (${got.error || 'no canvas'})`);
        else {
          match = await page.evaluate(async ({ a, b }) => {
            const load = async (src) => { const i = new Image(); i.src = src; await i.decode(); return i; };
            const [x, y] = await Promise.all([load(a), load(b)]);
            const W = 64, H = Math.max(8, Math.round(64 * x.height / x.width)), px = (img) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, H); return g.getImageData(0, 0, W, H).data; };
            const p = px(x), q = px(y); let sum = 0, okCells = 0;
            for (let i = 0; i < p.length; i += 4) { const d = (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) / 3; sum += d; if (d <= 24) okCells++; }
            return { mean: Math.round(sum / (W * H) * 10) / 10, same: Math.round(okCells / (W * H) * 1000) / 1000 };
          }, { a: 'data:image/png;base64,' + Buffer.from(real).toString('base64'), b: got.image }).catch((e) => ({ error: String(e && e.message || e).slice(0, 160) }));
          report.capture = { ...match, exact: !!got.exact, redrawn: got.redrawn || [], canvases: got.canvases };
          if (match.error) problems.push('the picture could not be compared: ' + match.error);
          // page elements are left out of the handed-over frame by design, so with them on screen a difference is expected
          else if (!(match.mean <= 12 && match.same >= 0.93)) problems.push(pageUi.elements.length
            ? `the picture it hands over is ${Math.round(match.same * 100)}% alike the screen (mean difference ${match.mean}), which is expected while those page elements cover the game: they are not part of the handed-over frame`
            : `the picture it hands over does not match the screen (${Math.round(match.same * 100)}% alike, mean difference ${match.mean})`);
        }
      } catch (e) { problems.push('the capture failed: ' + String(e && e.message || e).slice(0, 160)); }
      finally { await page.evaluate(() => window.__GCP.hold(false)).catch(() => {}); }
    }
    if (pageUi.fields.length) report.notes.push(`Text fields over the game (${pageUi.fields.map((f) => f.what).join(', ')}) are drawn into feedback pictures from their boxes; everything else comes from the game's canvases.`);
    report.pageUi = pageUi.elements.length ? pageUi.elements : undefined;
    // advice, never a failure: the frame hand-over makes the creator's feedback screenshots and the reserved-zone checks
    // exact, but how a game draws its interface (canvas or page elements) is the game's own design choice
    const soft = problems.length > 0;
    if (soft) report.notes.push('Advice (does not stop the version): the creator\'s feedback screenshots and the reserved-zone checks are exact only when the game hands over its frame: ' + problems.join('; ') + '.');
    add('capture', true, 'Hands over its exact frame', problems.length ? 'Advice, not a fault (it does not stop the version): ' + problems.join('; ') + '.' : `The picture from GCP.test.onCapture matches the screen (${Math.round(match.same * 100)}% alike)`,
      problems.length ? 'Recommended, not required: register GCP.test.onCapture(() => canvas or [canvases]) and GCP.test.onState(fn), and draw what the player sees in those canvases, so feedback screenshots and the layout checks see exactly what players see. Interface made of page elements is allowed; it is then left out of the handed-over frame. A WebGL game that does not redraw every frame keeps preserveDrawingBuffer: true or draws a frame inside onCapture. See get_started {topic: "contract"}, "Hand over the frame".' : '');
    if (soft) checks[checks.length - 1].soft = true;
  };
  // The playability checks (5d). Pure measurements of the page; nothing the game says about itself counts except the
  // score and endings it reports through the SDK and a play-through that passed.
  const playability = async () => {
    const botS = Math.max(5, Math.min(180, +o.botPlayS || 45));
    const grab = async () => {
      try {
        const raw = await page.screenshot({ type: 'png' });
        if (compute) {
          const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          return { _png: b, img: { _png: b } };
        }
        return pngStats(raw);
      } catch { return null; }
    };
    const read = () => page.evaluate(() => { const g = window.__GCP; return g ? { outcome: g.outcome || null, heard: g.inputHeard || {}, state: g.debugState ? (() => { try { return JSON.stringify(g.debugState()).slice(0, 16000); } catch { return null; } })() : null } : null; }).catch(() => null);
    const changes = () => page.evaluate(() => (window.__gcpChanges ? window.__gcpChanges() : 0)).catch(() => 0);
    const vp = (page.viewport ? page.viewport() : page.viewportSize && page.viewportSize()) || { width: 960, height: 540 };
    // the area the bot plays in: the biggest canvas when there is one (so a link beside the game is never clicked by chance)
    const hasCanvas = await page.evaluate(() => [...document.querySelectorAll('canvas')].some((c) => { const r = c.getBoundingClientRect(); return r.width * r.height > 400; })).catch(() => false);
    const area = await page.evaluate(() => { let best = null; for (const c of document.querySelectorAll('canvas')) { const r = c.getBoundingClientRect(); if (r.width * r.height > (best ? best.w * best.h : 400)) best = { x: r.left, y: r.top, w: r.width, h: r.height }; } return best; }).catch(() => null)
      || { x: 0, y: 0, w: vp.width, h: vp.height };
    const at = (fx, fy) => [Math.round(Math.max(1, Math.min(vp.width - 2, area.x + area.w * fx))), Math.round(Math.max(1, Math.min(vp.height - 2, area.y + area.h * fy)))];
    let seed = 1;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'Enter', 'KeyJ', 'KeyK', 'KeyZ', 'KeyX', 'KeyE', 'ShiftLeft', 'Digit1'];
    // one burst of play, about a second: keys held, a click, a drag and a tap in the play area
    const burst = async () => {
      for (let i = 0; i < 3; i++) { const k = KEYS[Math.floor(rnd() * KEYS.length)]; await page.keyboard.down(k); await sleep(120 + Math.floor(rnd() * 160)); await page.keyboard.up(k); }
      const [x, y] = at(0.15 + rnd() * 0.7, 0.15 + rnd() * 0.7); await page.mouse.click(x, y); await sleep(60);
      const [x1, y1] = at(0.2 + rnd() * 0.6, 0.2 + rnd() * 0.6), [x2, y2] = at(0.2 + rnd() * 0.6, 0.2 + rnd() * 0.6);
      await page.mouse.move(x1, y1); await page.mouse.down(); await page.mouse.move(x2, y2, { steps: 5 }); await page.mouse.up();
      const [tx, ty] = at(0.2 + rnd() * 0.6, 0.2 + rnd() * 0.6); await tap(page, tx, ty);
    };
    const where = () => { try { const u = new URL(page.url()); return u.origin + u.pathname; } catch { return ''; } }, home = where();
    const errors0 = pageErrors.length, t0 = Date.now();
    let navigated = false;
    const onNav = (frame) => { try { if (!frame || typeof page.mainFrame !== 'function' || frame === page.mainFrame()) navigated = true; } catch { navigated = true; } };
    if (typeof page.on === 'function') page.on('framenavigated', onNav);
    const handled = (await page.evaluate(pageHandlers).catch(() => null)) || [];
    let first = await read(), outcome = first && first.outcome ? { ...first.outcome } : { scores: 0, ends: 0, submits: 0, matchEnds: 0 };
    const keep = (r) => { if (r && r.outcome) for (const k of ['scores', 'ends', 'submits', 'matchEnds']) outcome[k] = Math.max(outcome[k] || 0, r.outcome[k] || 0); };
    // (a) does it react? Three rounds of: a moment with nothing pressed, then a burst of input, each between two pictures.
    // Input has to change the screen (or the page, or the game's own state hook) clearly more than time alone does.
    let idleMax = 0, inputMax = 0, domIdle = 0, domInput = 0, rounds = 0, problem = '', reloads = 0;
    const stateRounds = [], outcomeRounds = [], pictureRounds = [];
    try {
      for (let r = 0; r < 3; r++) {
        const a = await grab(), c0 = await changes(), s0 = await read(); await sleep(1000);
        const b = await grab(), c1 = await changes(), s1 = await read();
        await burst();
        const e = await grab(), c2 = await changes(), s2 = await read();
        keep(s0); keep(s1); keep(s2);
        if (!a || !b || !e) break;
        if (!compute) {
          idleMax = Math.max(idleMax, pixelChange(a.img, b.img)); inputMax = Math.max(inputMax, pixelChange(b.img, e.img));
        }
        pictureRounds.push({ a: a.img, b: b.img, e: e.img });
        domIdle += Math.max(0, c1 - c0); domInput += Math.max(0, c2 - c1);
        if (s0 && s1 && s2 && s0.state != null) stateRounds.push({ idle: [s0.state, s1.state], input: [s1.state, s2.state] });
        if (outcomeCount(s0) != null && outcomeCount(s1) != null && outcomeCount(s2) != null) outcomeRounds.push({ idle: [outcomeCount(s0), outcomeCount(s1)], input: [outcomeCount(s1), outcomeCount(s2)] });
        rounds++;
      }
    } catch (e) { report.warnings.push('Bot play input error: ' + String(e && e.message || e).slice(0, 200)); }
    // what the bursts alone show (the same tests as input_handled below)
    let novel = { idle: 0, idle2: 0, input: 0, inputs: [] };
    if (compute && pictureRounds.length >= 2) {
      const [motions, nv] = await Promise.all([
        Promise.all(pictureRounds.map((r) => Promise.all([
          computePngMotion(compute, r.a._png, r.b._png).then((m) => m.pixelChange ?? 0),
          computePngMotion(compute, r.b._png, r.e._png).then((m) => m.pixelChange ?? 0),
        ]))),
        computePngProbes(compute, 'novelty', pictureRounds.flatMap((r) => [r.a._png, r.b._png, r.e._png])),
      ]);
      for (const [mIdle, mIn] of motions) {
        idleMax = Math.max(idleMax, mIdle);
        inputMax = Math.max(inputMax, mIn);
      }
      novel = nv;
    } else {
      if (compute && pictureRounds.length === 1) {
        const r = pictureRounds[0];
        const [mIdle, mIn] = await Promise.all([
          computePngMotion(compute, r.a._png, r.b._png).then((m) => m.pixelChange ?? 0),
          computePngMotion(compute, r.b._png, r.e._png).then((m) => m.pixelChange ?? 0),
        ]);
        idleMax = Math.max(idleMax, mIdle);
        inputMax = Math.max(inputMax, mIn);
      }
      novel = noveltyCells(pictureRounds);
    }
    pictureRounds.length = 0;
    const byNovel = novel.input >= Math.max(6, novel.idle * 3 + 3);
    const quickReacts = () => {
      if (byNovel) return true;
      const sr = stateReaction(stateRounds), pr = outcomeReaction(outcomeRounds);
      return inputMax >= Math.max(0.004, idleMax * 1.5 + Math.min(0.01, idleMax * 5)) || domInput > domIdle + 2
        || (sr.inputFields.length ? sr.stateInput > 0 : sr.stateInput > 0 && sr.stateInput > sr.stateIdle) || pr.ok;
    };
    // (a2) targeted probes, only when the bursts showed no clear reaction: one visible control at a time (a button clicked a few times, a field
    // given a few digits), and the pointer held at two places in the play area by turns. Each compares the page's own state
    // right before and after the action with what time alone changes, so a small answer to a press still counts.
    const probes = { controls: [], control: null, follow: 0, tried: [], key: null, keys: null };
    if (!quickReacts()) try {
      const snap = () => page.evaluate(pageSnapshot).catch(() => null);
      const ctrls = (await page.evaluate(pageControls).catch(() => null)) || [];
      if (ctrls.length) {
        const idle = []; for (let k = 0; k < 3; k++) { if (k) await sleep(600); const x = await snap(); if (x) idle.push(x); }
        for (const ct of ctrls.slice(0, 6)) {
          if (navigated || where() !== home) break;
          probes.tried.push(ct.what);
          // the control itself and what is inside it: a button that only relabels itself (Pause / Play), or the digits typed
          // into a field, shows nothing about the game
          const own = [];
          for (let i = ct.key; i <= ct.key + (ct.span || 0); i++) for (const pre of ['h', 't', 'c', 's', 'v', 'k', 'd']) own.push(pre + i);
          const before = await snap(); if (!before) break;
          let fields = [];
          if (ct.typed) {
            await page.mouse.click(ct.x, ct.y); await sleep(60);
            for (const ch of ['1', '2', '3', '7']) {
              // select what is in the field so the next digit replaces it (the same in Puppeteer and Playwright)
              await page.evaluate(() => { const a = document.activeElement; if (a && a.select) a.select(); }).catch(() => {});
              await page.keyboard.type(ch); await sleep(140);
              const after = await snap(); if (!after) break;
              fields = pageReaction(idle, before, after, own); if (fields.length) break;
            }
          } else {
            for (let k = 0; k < 5; k++) { await page.mouse.click(ct.x, ct.y); await sleep(70); }
            await sleep(150);
            const after = await snap(); if (after) fields = pageReaction(idle, before, after, own);
          }
          if (fields.length) { probes.control = ct.what; probes.controls = fields.slice(0, 6); break; }
        }
      }
      // the pointer, only over a canvas (a page's own links and buttons are the control probe's business)
      if (!probes.control && hasCanvas && !navigated && where() === home) {
        for (const [ax, ay, bx, by] of [[0.5, 0.2, 0.5, 0.8], [0.2, 0.5, 0.8, 0.5]]) {
          const as = [], bs = [];
          for (let k = 0; k < 3; k++) {
            await page.mouse.move(...at(ax, ay), { steps: 4 }); await sleep(450); const a = await grab(); as.push(a && a.img);
            await page.mouse.move(...at(bx, by), { steps: 4 }); await sleep(450); const b = await grab(); bs.push(b && b.img);
          }
          probes.follow = Math.max(probes.follow, compute
            ? (as.every((p) => p?._png) && bs.every((p) => p?._png) ? await computePngProbes(compute, 'follow', [...as, ...bs].map((p) => p._png), { asCount: as.length }) : 0)
            : followCells(as, bs));
          if (probes.follow >= 2) break;
        }
      }
      // keys and a held press, one at a time, each after a moment with nothing pressed: a platformer whose hero walks a few
      // steps or a launcher that flies only on a held press. The launching keys go last, so what they set moving does not
      // spill into the quiet moments of the others.
      if (!probes.control && probes.follow < 2 && hasCanvas && !navigated && where() === home) {
        const scroll = () => page.evaluate(() => [scrollX, scrollY, document.scrollingElement ? document.scrollingElement.scrollTop : 0].join()).catch(() => '');
        const sc0 = await scroll(), held = [];
        const round = async (k) => {
          // the quiet moment lasts as long as the one with the key held: with a shorter one, a slow change of its own (a
          // title cycling through colours) counts as the key's
          const a = await grab(); await sleep(1020); const b = await grab();
          if (k === 'press') { const [px, py] = at(0.5, 0.55); await page.mouse.move(px, py); await page.mouse.down(); await sleep(900); await page.mouse.up(); }
          else { await page.keyboard.down(k); await sleep(900); await page.keyboard.up(k); }
          await sleep(120); const e = await grab();
          // a page that scrolled moved by the browser, not by the game
          if (await scroll() !== sc0) { await page.evaluate(() => scrollTo(0, 0)).catch(() => {}); return null; }
          return { k, a: a && a.img, b: b && b.img, e: e && e.img };
        };
        for (const k of ['ArrowRight', 'ArrowLeft', 'KeyD', 'KeyA', 'ArrowUp', 'KeyW', 'Enter', 'Space', 'press']) {
          if (navigated || where() !== home) break;
          const r = await round(k); if (r) held.push(r);
        }
        const need = (nv) => Math.max(6, (held.length >= 4 ? nv.idle2 : nv.idle) * 3 + 3);
        const nv = compute && held.length >= 2 && held.every((r) => r.a?._png && r.b?._png && r.e?._png)
          ? await computePngProbes(compute, 'novelty', held.flatMap((r) => [r.a._png, r.b._png, r.e._png]), { cell: 12 })
          : noveltyCells(held, { cell: 12 });
        const ranked = held.map((r, i) => ({ k: r.k, v: nv.inputs[i] || 0 })).filter((x) => x.v >= need(nv)).sort((x, y) => y.v - x.v);
        probes.keys = { idle: nv.idle, idle2: nv.idle2, best: ranked[0] ? ranked[0].v : Math.max(0, ...nv.inputs), key: ranked[0] ? ranked[0].k : '', confirmed: 0 };
        // once more for the keys that stood out, after a new quiet moment: a reaction repeats, a coincidence (a level that
        // ended by itself just then) does not
        // the keys that stood out, then the next most telling ones (a hero that walked left into a wall walks right again)
        const others = held.map((r, i) => ({ k: r.k, v: nv.inputs[i] || 0 })).filter((x) => x.v < need(nv) && x.v * 2 >= need(nv)).sort((x, y) => y.v - x.v);
        if (!ranked.length) others.length = 0;
        for (const x of [...ranked, ...others].slice(0, 3)) {
          if (navigated || where() !== home) break;
          const r = await round(x.k); if (!r) continue;
          const nextHeld = [...held, r];
          const again = compute && nextHeld.length >= 2 && nextHeld.every((h) => h.a?._png && h.b?._png && h.e?._png)
            ? await computePngProbes(compute, 'novelty', nextHeld.flatMap((h) => [h.a._png, h.b._png, h.e._png]), { cell: 12 })
            : noveltyCells(nextHeld, { cell: 12 });
          if (again.inputs[again.inputs.length - 1] >= need(again)) { probes.key = x.k === 'press' ? 'a held press in the play area' : x.k; probes.keys = { ...probes.keys, key: x.k, confirmed: again.inputs[again.inputs.length - 1] }; break; }
          held.push(r);
        }
      }
    } catch (e) { report.warnings.push('Control probe error: ' + String(e && e.message || e).slice(0, 200)); }
    // the probes are input too: they count toward the bot-play time, so a verification takes no longer than before
    const tBot = t0;
    // (b) then plain bot play for the rest of the time, checking every few seconds that it is still running
    let last = null;
    try {
      while (Date.now() - tBot < botS * 1000 && !problem) {
        for (let i = 0; i < 3 && Date.now() - tBot < botS * 1000; i++) await burst();
        const stayed = !navigated && where() === home;
        if (!stayed) {
          if (where() !== home) { problem = `it left the page during bot play (now at ${where().slice(0, 120)})`; break; }
          // the same address, a new page: the game reloaded itself (a "Play again"). Fine once it boots again.
          let back = null;
          for (let i = 0; i < 40 && !(back && back.ready); i++) { await sleep(500); back = await state(page).catch(() => null); if (back && back.fatal) break; }
          if (!(back && back.ready && !back.fatal)) { problem = 'it reloaded itself during bot play and did not start again within 20 s'; break; }
          reloads++; navigated = false;
        }
        const now1 = await state(page).catch(() => null);
        if (!now1) { problem = 'the page stopped answering during bot play'; break; }
        if (now1.fatal) { problem = `it stopped with GCP.fatal during bot play: ${String(now1.fatal).slice(0, 200)}`; break; }
        keep(await read());
        last = now1;
      }
      // still there at the end: the page answers (whether it still redraws is the game's own business)
      if (!problem) {
        const e = await state(page).catch(() => null);
        if (!e) problem = 'the page stopped answering after bot play'; else last = e;
      }
    } catch (e) { problem = 'bot play could not continue: ' + String(e && e.message || e).slice(0, 200); }
    finally {
      if (typeof page.off === 'function') page.off('framenavigated', onNav);
      else if (typeof page.removeListener === 'function') page.removeListener('framenavigated', onNav);
    }
    const { stateIdle, stateInput, selfFields, inputFields } = stateReaction(stateRounds);
    const playReport = outcomeReaction(outcomeRounds);
    const thrown = [...new Set(pageErrors.slice(errors0))];
    if (!problem && thrown.length) problem = `it threw ${thrown.length} uncaught error(s) while it was played, first: ${String(thrown[0]).slice(0, 240)}`;
    const playedS = Math.round((Date.now() - t0) / 1000);
    report.botPlay = { seconds: playedS, reloads, idle: Math.round(idleMax * 10000) / 10000, input: Math.round(inputMax * 10000) / 10000, domIdle, domInput, stateIdle, stateInput, stateSelfFields: selfFields, stateInputFields: inputFields, outcomeIdle: playReport.idle, outcomeInput: playReport.input, rounds, outcome, problem: problem || '' };
    if (last) s = { ...s, ...last, loadMs: s.loadMs, errors: [...new Set([...(s.errors || []), ...(last.errors || [])])], warnings: s.warnings, missing: [...new Set([...(s.missing || []), ...(last.missing || [])])] };
    add('bot_play', !problem, 'Keeps running through bot play', problem ? `After ${playedS} s of random keys, clicks, drags and taps, ${problem}.` : `Kept running through ${playedS} s of random keys, clicks, drags and taps${reloads ? ` (it restarted itself ${reloads} time(s) and started again each time)` : ''}.`,
      problem ? 'Platform requirement: a game keeps running whatever the player presses. Reproduce it in the preview by mashing keys, clicking, dragging and tapping; fix what breaks (an input handler that throws, a state the game cannot leave, a button that leaves the page), then deploy_preview again.' : '');
    // input handling: the game listens for the player, and the player's input visibly changes something
    const h = { ...((first && first.heard) || {}) }; for (const t of handled) h[t] = 1;
    const heardTypes = Object.keys(h).filter((k) => /^(key(down|up|press)|pointer(down|up|move)|mouse(down|up|move)|click|dblclick|touch(start|end|move)|wheel|contextmenu|gamepadconnected)$/.test(k));
    const listens = heardTypes.length > 0 || (ui1 && ui1.controls > 0) || (ui2 && ui2.controls > 0);
    // input must change the screen clearly more than time alone; when nothing moves by itself (a sandbox, a drawing toy, a
    // board waiting for a move), a stroke or a placed piece is enough
    const byPicture = inputMax >= Math.max(0.004, idleMax * 1.5 + Math.min(0.01, idleMax * 5)), byPage = domInput > domIdle + 2, byState = inputFields.length ? stateInput > 0 : stateInput > 0 && stateInput > stateIdle, byOutcome = playReport.ok;
    const played = !!(report.playthrough && report.playthrough.ok);
    const byControl = !!probes.control, byPointer = probes.follow >= 2; const byKey = !!probes.key;
    // (a3) the twin run, last: only when nothing above showed a reaction, as it opens the game three more times
    if (listens && !(byPicture || byPage || byState || byOutcome || byNovel || byControl || byPointer || byKey) && o.openPage && !twin) twin = await twinCheck(o.openPage, url, { readyTimeoutS: o.readyTimeoutS, compute }).catch((e) => ({ skipped: String(e && e.message || e).slice(0, 200) }));
    const byTwin = !!(twin && twin.ok);
    // (a4) what rests only on comparing pictures of a screen that moves by itself is checked once more on the verifier's
    // clock. If the game then looks exactly the same with and without input, the reaction may have been a coincidence (a
    // title that animates and never starts): the version is not refused, a person looks at it (release-gate gameKindReview).
    const clear = byPage || byState || byOutcome || byControl || (byPicture && (idleMax < 0.0004 || inputMax >= idleMax * 3));
    if (listens && !clear && !byTwin && (byPicture || byNovel || byPointer || byKey) && o.openPage) {
      if (!twin) twin = await twinCheck(o.openPage, url, { readyTimeoutS: o.readyTimeoutS, keys: probes.key && /^(Key|Arrow)/.test(probes.key) ? [probes.key] : [], compute }).catch((e) => ({ skipped: String(e && e.message || e).slice(0, 200) }));
      if (twin.same) report.botPlay.doubt = true;
    }
    const reacts = listens && (byPicture || byPage || byState || byOutcome || byNovel || byControl || byPointer || byKey || byTwin);
    report.botPlay.probes = probes; report.botPlay.novel = novel; if (twin) report.botPlay.twin = twin;
    add('input_handled', reacts, 'Reacts to the player\'s input', reacts
      ? `${byTwin && !(byPicture || byPage || byState || byOutcome || byNovel || byControl || byPointer || byKey) ? twin.detail : byNovel && !(byPicture || byPage || byState || byOutcome) ? `input changed ${novel.input} part(s) of the screen that never changed with nothing pressed (one moment with nothing pressed showed at most ${novel.idle} such part(s) next to the others)` : byKey && !(byPicture || byPage || byState || byOutcome || byControl || byPointer) ? `holding ${probes.key} changed ${probes.keys.best} part(s) of the screen that never changed with nothing pressed (the quiet moments in between showed at most ${probes.keys.idle2} such part(s) next to each other, leaving out the busiest)` : byControl && !(byPicture || byPage || byState || byOutcome) ? `using ${probes.control} changed what the page shows (${probes.controls.length} item(s)) beyond what changed with nothing pressed` : byPointer && !(byPicture || byPage || byState || byOutcome) ? `the picture followed the pointer: ${probes.follow} part(s) of the play area looked one way each time the pointer was held at one place and another way at the other, while what moves by itself did not` : byPicture ? `input changed ${(inputMax * 100).toFixed(1)}% of the screen against ${(idleMax * 100).toFixed(1)}% with nothing pressed` : byPage ? `input changed the page ${domInput} time(s) against ${domIdle} with nothing pressed` : inputFields.length ? `input changed ${inputFields.slice(0, 4).join(', ')} in the game's own state (GCP.test.onState), which did not change with nothing pressed${selfFields.length ? ` (${selfFields.slice(0, 4).join(', ')} changed by ${selfFields.length > 1 ? 'themselves and were' : 'itself and was'} left out)` : ''}` : byState ? 'input changed the game\'s own state (GCP.test.onState) while time alone did not' : `input made the game report play ${playReport.input} time(s) (GCP.score, GCP.gameOver) against ${playReport.idle} with nothing pressed`}; it listens for ${heardTypes.length ? heardTypes.slice(0, 6).join(', ') : 'clicks on its controls'}.`
      : !listens ? 'The game\'s own code listens for no keyboard, mouse, touch or gamepad input, and has no controls on the page.'
      : `Pressing keys, clicking, dragging and tapping changed ${(inputMax * 100).toFixed(1)}% of the screen; with nothing pressed ${(idleMax * 100).toFixed(1)}% changed by itself, so the input made no visible difference${probes.tried.length ? `; using ${probes.tried.slice(0, 3).join(', ')} one at a time changed nothing beyond that either` : ''}${selfFields.length ? `. In GCP.test.onState, ${selfFields.slice(0, 6).join(', ')} changed with nothing pressed${stateInput ? '' : ', and no other field changed with input'}` : ''}${played ? ' (a passing play-through alone does not show that a player can play)' : ''}.`,
      reacts ? '' : 'Platform requirement: a game reacts to the player. The verifier presses arrows, WASD, Space, Enter, J, K, Z, X, clicks, drags and taps in the play area after the game starts. Listen for input (keydown, pointerdown, touchstart, or the platform\'s on-screen controls) and make each press visibly do something: move, aim, select, shoot. If the game waits on a title screen, register GCP.test.onAutostart to drop into play. When the whole screen moves by itself anyway, register GCP.test.onState(fn) returning what the player changes (position, selection), and the check reads that instead: fields that change by themselves (timers, animation) are left out, so at least one field must change only with input. A game that reports play with GCP.score(n) and GCP.gameOver() passes too when input makes it report clearly more than time alone does.' + (selfFields.length && !stateInput ? ` Here ${selfFields.slice(0, 6).join(', ')} changed by ${selfFields.length > 1 ? 'themselves' : 'itself'} and nothing else in onState changed with input: return the player's position or selection too.` : ''));
    // a score or an ending: optional. Sandbox, idle, creative and exploration games have neither by design, so this is
    // advice that never stops a version; a game that reports one gets a small lift in the store's ranking (eng_outcome).
    const scored = outcome.scores > 0 || outcome.submits > 0, ended = outcome.ends > 0 || outcome.matchEnds > 0;
    const has = scored || ended || played;
    add('score_or_end', true, 'Reports a score or an ending (optional)', has
      ? [scored && `reported a score (GCP.score ${outcome.scores}×, leaderboard ${outcome.submits}×)`, ended && `reached an ending (GCP.gameOver ${outcome.ends}×${outcome.matchEnds ? `, match end ${outcome.matchEnds}×` : ''})`, played && 'its play-through played it to the end'].filter(Boolean).join('; ') + '; the store ranks it a little higher for it.'
      : 'Optional, not a fault (it does not stop the version): nothing reported a score or an ending, which is fine for a sandbox, idle, creative or exploration game.',
      has ? '' : 'Optional: if the game has a score or an ending, call GCP.score(n) when the score changes and GCP.gameOver({ outcome: \'win\' | \'lose\' | \'done\', score }) when a run, level or match ends. The store then ranks it a little higher. A game without either is fine as it is.');
    if (!has) checks[checks.length - 1].soft = true;
  };
  // Frames for the content review (src/content-check.js): small JPEGs taken while the game starts, plays itself through and
  // takes input, so the review judges what a player actually sees, not only the first screen.
  const frames = [];
  const snap = async () => { if (frames.length >= 32) return; try { frames.push(await page.screenshot({ type: 'jpeg', quality: 60 })); } catch { /* page busy or gone */ } };
  const shoot = async () => {
    try {
      const raw = await page.screenshot({ type: 'png' });
      const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      shots.push(b);
      if (compute) {
        const res = await computePngAnalyze(compute, b, { mode: 'all' });
        if (!res || !res.ok || !res.stats) return { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '', img: null };
        return { ...res.stats, _metrics: res.metrics || null, _png: b, img: { w: res.stats.w, h: res.stats.h, _png: b } };
      }
      return pngStats(b);
    } catch { return null; }
  };
  // what the game itself says while the "responds" check watches: its onState string and the sounds it has started
  const peekGame = () => page.evaluate(() => { const g = window.__GCP; if (!g) return null; let st = null; try { st = g.debugState ? g.debugState() : null; } catch { st = null; } return { state: st, starts: g.probe && g.probe.audio ? g.probe.audio.starts || 0 : 0 }; }).catch(() => null);
  const quickShot = async () => {
    try {
      const raw = await page.screenshot({ type: 'png' });
      if (compute) {
        const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        return { _png: b, img: { _png: b } };
      }
      return pngStats(raw);
    } catch { return null; }
  };
  let game1 = null, gameIdle = null, gameBeforeInput = null, gameAfterInput = null, twin = null;
  const midInput = [];
  let blankAtStart = false, pic1 = null, pic1Cover = '', pic2 = null, picIdle = null, f1 = 0, f2 = 0, observedS = o.observeS, inputS = 1.5, ui1 = null, ui2 = null, probeBeforeInput = null, restarted = false, domGame = false;
  if (s.ready && !s.fatal) {
    // 3. renders
    const a = await state(page); await sleep(o.observeS * 1000); let b = await state(page);
    if (!a || !b) throw new Error('the page stopped answering (it navigated away or reloaded) while it was watched');
    f1 = b.frames - a.frames;
    // A heavy game on the verifier's software GPU can sit right at the threshold (2 fps one run, 1.7 the next). A loop that is
    // alive but slow gets up to two more windows to reach the frame count, so the check judges "frames advance", not speed.
    for (let k = 0; f1 > 0 && f1 < o.minFrames && k < 2; k++) { await sleep(o.observeS * 1000); b = await state(page); if (!b) throw new Error('the page stopped answering while it was watched'); f1 = b.frames - a.frames; observedS += o.observeS; }
    // A game that draws no frame while nothing is pressed is event driven (a sandbox or drawing toy, cards, text, a board or
    // canvas redrawn on clicks and keys), even if it drew a few frames while it started: it is alive when it responds, which
    // the "responds" check below measures, not when it animates. Redrawing all the time is never required. A still picture
    // fails there.
    domGame = f1 === 0;
    if (domGame) add('renders', true, 'Frames keep rendering', b.frames === 0 ? 'No animation loop: the game changes when the player acts (see "Responds to the player").' : 'No frames while nothing is pressed: the game redraws when the player acts (see "Responds to the player").');
    else add('renders', f1 >= o.minFrames, 'Frames keep rendering', `${f1} frames in ${observedS}s (${(f1 / observedS).toFixed(1)} fps in the verification browser)${f1 >= o.minFrames && observedS > o.observeS ? '; slow on the software GPU, so the window was extended' : ''}`,
      f1 >= o.minFrames ? '' : f1 > 0 ? `Frames advance but too slowly in the verification browser (it has no GPU). Pick a lower quality level when the frame time is high (fewer redraws per frame, cache what does not change in an offscreen canvas), then deploy again. A version that only just missed can be checked again without a new number: deploy_preview {retry_version}.` : 'Drive the game from requestAnimationFrame and keep the loop alive even on menus. A software GPU runs this check, so heavy scenes should offer a lower quality level and pick it when the frame time is high.');
    // 4. picture
    pic1 = await shoot(); game1 = await peekGame(); pic1Cover = await covered(page);
    // a flat screen; a sparse one (Pong) is fine. A screen that is plain at the start (a reaction game waiting on a coloured
    // screen, an empty canvas to draw on) is judged again after input below, and passes once anything appears.
    blankAtStart = flatPicture(pic1);
    if (!blankAtStart) add('picture', true, 'Something is drawn', `${pic1.colors} distinct colours; ${pic1.other} pixels differ from the background`, '');
    // For the craft review: a second picture a moment later with nothing pressed (does anything move by itself?), and the HUD.
    await snap();
    await sleep(700); picIdle = await shoot(); gameIdle = await peekGame(); ui1 = await uiState(page); await scanUi();
    // Browsers keep sound locked until the first real press. One click in the top-left corner pixel gives the page that press, as a
    // player's first key or tap would, so sounds played during the play-through are real and can be measured.
    try { await page.mouse.click(2, 2); await sleep(120); } catch { /* no pointer */ }
    // 4a. one menu at a time: in simulated fullscreen, Esc must open the game's own pause menu or the platform's, never both,
    // and the platform's pause must not make the game open its own menu (two menus, and Resume runs the game under one).
    // Only games that use the pause contract can be checked (GCP.onEscape, GCP.pauseMenu, GCP.setPaused).
    try {
      const pz = await Promise.race([page.evaluate(() => (window.__GCP && window.__GCP.pauseCheck ? window.__GCP.pauseCheck() : { ran: false })), sleep(8000).then(() => ({ ran: false }))]);
      if (pz && pz.ran) {
        const both = !!(pz.esc && pz.esc.platformMenu && pz.esc.gameMenu), self = !!(pz.platformPause && pz.platformPause.gameMenu);
        const ok = !both && !self;
        add('pause', ok, 'One pause menu at a time', (pz.steps || []).join('; ').slice(0, 400),
          ok ? '' : both ? 'One Esc opened the game\'s own pause menu and the platform menu together. Route Esc through GCP.onEscape (return false only when nothing of the game\'s was open), declare the pause menu with GCP.pauseMenu(open), and report it with GCP.setPaused(true/false) (input guide, "One pause owner").'
            : 'The game opened its own pause menu because the platform paused it. Only freeze the clock on GCP.onPause or display.paused; the platform shows its own menu. Otherwise the player sees two menus, and Resume leaves the game\'s menu up (input guide, "One pause owner").');
        if (pz.escCloses === false) report.warnings.push('Esc opened the game\'s pause menu but a second Esc did not close it. Players expect Esc to toggle it.');
        report.pause = pz;
      }
    } catch { /* the page went away; the input check reports it */ }
    // 4b. play-through: if the game registered one, it plays itself to the end and every step is reported.
    let play = null;
    try {
      play = await Promise.race([
        page.evaluate((ms) => (window.__GCP && window.__GCP.runPlaythrough ? window.__GCP.runPlaythrough(ms) : { ran: false }), o.playthroughS * 1000),
        sleep(o.playthroughS * 1000 + 5000).then(() => ({ ran: true, ok: false, error: `The page did not answer within ${o.playthroughS + 5} s of the play-through.`, steps: [], ms: o.playthroughS * 1000, frames: 0, failure: { source: 'harness', kind: 'no_answer', limitMs: (o.playthroughS + 5) * 1000 } })),
      ]);
    } catch (e) { play = { ran: true, ok: false, error: 'The page reloaded or closed during the play-through: ' + String(e && e.message || e).slice(0, 200), steps: [], ms: 0, frames: 0, failure: { source: 'page', kind: 'closed', message: String(e && e.message || e).slice(0, 200) } }; }
    // where the play-through left the game (screenshots are not taken during it: they can stall frames in a slow browser)
    if (play && play.ran) { await snap(); await scanUi(); }
    if (play && play.ran) {
      const last = play.steps.length ? play.steps[play.steps.length - 1] : '';
      const pf = failureOf(play);
      add('playthrough', !!play.ok, 'The game plays through', play.ok ? `${play.steps.length} step(s) in ${(play.ms / 1000).toFixed(1)} s: ${play.steps.join(' → ').slice(0, 600)}` : pf ? describeFailure(pf, "The game's", 'GCP.test.onPlaythrough') : `${play.error}${last ? ` (during step ${play.steps.length}: "${last}")` : ''}`,
        play.ok ? '' : failureHint(pf, 'GCP.test.onPlaythrough', 'The function given to GCP.test.onPlaythrough failed. Either the game has a bug on that path or the script waits for something that does not happen. The verification browser is slow, so wait on game state with t.until(...) instead of fixed times.'), pf);
      report.playthrough = { ok: !!play.ok, steps: play.steps, error: play.error || '', ms: play.ms, frames: play.frames, failure: pf };
    } else {
      report.playthrough = null;
      report.notes.push('Only start-up, rendering and input were checked: this version registers no play-through (optional), so nothing played it through its own rules. GCP.test.onPlaythrough (see the platform-contract guide) has the verifier play it your way and list every step; a game without a score or an ending needs none.');
    }
    // 4c. two players: a game that registered GCP.test.onTwoPlayers is opened twice more, in one room, and both pages must agree
    if (o.openPage && await page.evaluate(() => !!(window.__GCP && window.__GCP.twoPlayers)).catch(() => false)) {
      const two = await twoPlayerCheck(o.openPage, url, { limitS: o.twoPlayersS || 45, readyTimeoutS: o.readyTimeoutS, guestUrl: o.guestUrl || '' });
      if (two.skipped) report.notes.push('The two-player check could not be run: ' + two.skipped);
      else {
        const joinHint = 'The function given to GCP.test.onTwoPlayers ran in two pages, two different players, that met on GCP.test.twoPlayers.code (the first as host): a room opened with GCP.room, or a private match from GCP.match.find({ code }). Each must see the other and return the same world string. Check that the game hosts or joins that code on autostart, and that every change to the world reaches the other player.';
        // a script failure after the pages met points at the script; one before they met may be the joining itself
        const hint = two.ok ? '' : two.failure && two.failure.source === 'script' && !two.met ? failureHint(two.failure, 'GCP.test.onTwoPlayers', joinHint) + ' The pages also never met, so check the joining first: ' + joinHint : failureHint(two.failure, 'GCP.test.onTwoPlayers', joinHint);
        add('two_players', two.ok, 'Two players share one world', two.detail, hint, two.failure); report.two_players = two;
      }
    }
    // 5. input: click, keys, drag, touch. A marker on window tells us afterwards whether the page was reloaded.
    // The probe is read here as well: a game may restart itself by reloading when its end screen is clicked, which resets it.
    const readProbe = () => page.evaluate(() => (window.__GCP && window.__GCP.probe ? JSON.parse(JSON.stringify(window.__GCP.probe)) : null)).catch(() => null);
    probeBeforeInput = await readProbe(); gameBeforeInput = await peekGame();
    const where = () => { try { const u = new URL(page.url()); return u.origin + u.pathname; } catch { return ''; } }, home = where();
    await page.evaluate(() => { window.__gcpStay = 1; }).catch(() => {});
    try {
      const vp = page.viewport ? page.viewport() : page.viewportSize(); const cx = (vp?.width || 960) / 2, cy = (vp?.height || 540) / 2;
      // pictures in the middle of the input too: a game may undo what a press did before the end (two memory cards that
      // do not match turn back over, a title screen that a later Escape brings back), and that is still a response
      await page.mouse.click(cx, cy); await sleep(150); midInput.push(await quickShot());
      for (const k of ['Enter', 'Space']) { await page.keyboard.press(k); await sleep(80); }
      midInput.push(await quickShot());
      for (const k of ['KeyW', 'KeyD', 'ArrowUp', 'ArrowRight']) { await page.keyboard.down(k); await sleep(220); await page.keyboard.up(k); }
      await page.mouse.move(cx - 80, cy); await page.mouse.down(); await page.mouse.move(cx + 80, cy + 30, { steps: 6 }); await page.mouse.up();
      await tap(page, cx + 40, cy + 40); await sleep(120); midInput.push(await quickShot());
      await page.keyboard.press('Escape');
    } catch (e) { report.warnings.push('Input simulation error: ' + e.message); }
    await sleep(300);
    if (await page.evaluate(() => window.__gcpStay === 1).catch(() => false)) gameAfterInput = await peekGame();
    let d = null;
    try { if (await page.evaluate(() => window.__gcpStay === 1)) { const c = await state(page); await sleep(1500); d = await state(page); f2 = d.frames - c.frames; } } catch { d = null; }
    if (!d && where() === home) {
      // Same address, new page: the game reloaded itself (the usual "Play again"). That is a restart, not a crash, as long as it boots again.
      let back = null;
      for (let i = 0; i < 40 && !(back && back.ready); i++) { await sleep(500); back = await state(page).catch(() => null); if (back && back.fatal) break; }
      if (back && back.ready && !back.fatal) {
        const c = await state(page); await sleep(1500); d = await state(page); f2 = d.frames - c.frames; restarted = true;
        d = { ...d, loadMs: s.loadMs, errors: [...(s.errors || []), ...(d.errors || [])], warnings: [...(s.warnings || []), ...(d.warnings || [])], missing: [...(s.missing || []), ...(d.missing || [])] };
      }
    }
    if (!d) {
      add('input', false, 'Survives keyboard, mouse and touch input', where() === home ? 'The page reloaded when it received input and did not boot again within 20 s.' : 'The page navigated away when it received input.',
        'Something reloads or leaves the page on a click, tap or key press. A common cause is a button or link that is invisible (opacity 0) but still clickable: hide inactive UI with display:none or visibility:hidden.');
    } else {
      const need = Math.max(3, o.minFrames / 3);   // only to report the frame count after input
      // the same allowance as "renders": a loop that still advances after input, only slowly, gets two more short windows
      for (let k = 0; !domGame && f2 > 0 && f2 < need && k < 2; k++) {
        const before = d.frames; await sleep(1500);
        const more = await state(page).catch(() => null); if (!more) break;
        f2 += more.frames - before; inputS += 1.5; d = restarted ? { ...d, frames: more.frames } : more;
      }
      s = d;
      // the game survived when the page still answers on its own address; a loop that stopped (a menu, or a game that only
      // redraws when played) is not a fault, and errors an input handler threw fail "No uncaught errors"
      add('input', true, 'Survives keyboard, mouse and touch input', restarted ? `The game restarted itself by reloading the page, booted again and drew ${f2} frames in ${inputS}s` : domGame || f2 === 0 ? 'The page kept running after input.' : `${f2} frames in the ${inputS}s after input`, '');
      pic2 = await shoot(); ui2 = await uiState(page); await snap(); await scanUi();
    }
    if (blankAtStart) {
      const later = [picIdle, ...midInput, pic2].filter((p) => p && p.ok);
      const shown = later.find((p) => !flatPicture(p));
      add('picture', !!shown, 'Something is drawn', shown ? `Plain at the start; after input ${shown.colors} distinct colours, ${shown.other} pixels differ from the background` : pic1 ? `${pic1.colors} distinct colours; ${pic1.other} pixels differ from the background, at the start, while idle and after input` : 'No screenshot',
        shown ? '' : 'The screen stayed a single flat colour at the start, while idle and after input. Check the camera, lights, canvas size and that the render call runs.');
    }
    // 5a. the capture contract: the game hands over its frame, and its frame is all the player sees
    if (d && checks.every((c) => c.ok)) await captureCheck();
  }
  // 5b. responds: something on screen changes, by itself or when played. A picture with a frame loop behind it never does.
  if (pic1 && pic1.img && checks.every((c) => c.ok)) {
    const before = [pic1, picIdle].filter((p) => p && p.img).map((p) => p.img), after = [...midInput, pic2].filter((p) => p && p.img).map((p) => p.img);
    let moved = 0;
    if (compute) {
      const pairs = [];
      if (pic1._png && picIdle?._png) pairs.push([pic1._png, picIdle._png]);
      for (const a of before) for (const b of after) if (a?._png && b?._png) pairs.push([a._png, b._png]);
      const changesArr = await Promise.all(pairs.map(([pa, pb]) => computePngMotion(compute, pa, pb).then((r) => r.pixelChange ?? 0)));
      for (const c of changesArr) moved = Math.max(moved, c);
    } else {
      moved = pixelChange(pic1.img, picIdle && picIdle.img);
      for (const a of before) for (const b of after) moved = Math.max(moved, pixelChange(a, b));
    }
    const changes = Math.max(ui1 ? ui1.changes : 0, ui2 ? ui2.changes : 0);
    const played = !!(report.playthrough && report.playthrough.ok);
    const state = game1 && gameIdle && gameBeforeInput && gameAfterInput && game1.state != null ? { idle: [game1.state, gameIdle.state], input: [gameBeforeInput.state, gameAfterInput.state] } : null;
    const audio = game1 && gameIdle && gameBeforeInput && gameAfterInput ? { idle: Math.max(0, gameIdle.starts - game1.starts), input: Math.max(0, gameAfterInput.starts - gameBeforeInput.starts) } : null;
    let r = respondsBy({ moved, dom: changes, state, audio });
    // a change too small for the pictures above (one cell of a maze, a selection in a corner): the twin run decides
    if (!r.ok && o.openPage) {
      twin = await twinCheck(o.openPage, url, { readyTimeoutS: o.readyTimeoutS, compute }).catch((e) => ({ skipped: String(e && e.message || e).slice(0, 200) }));
      if (twin.ok) r = { ok: true, by: 'twin' };
    }
    const responds = r.ok;
    report.metrics.change = { pixels: Math.round(moved * 10000) / 10000, dom: changes, by: r.by };
    const how = r.by === 'picture' ? `${(moved * 100).toFixed(1)}% of the screen changed while it ran and was played`
      : r.by === 'page' ? `the page changed ${changes} time(s) while it was played`
      : r.by === 'state' ? `the screen looked the same, but input changed the game's own state (GCP.test.onState${r.fields.length ? `: ${r.fields.slice(0, 4).join(', ')}` : ''})`
      : r.by === 'sound' ? `the screen looked the same, but input started ${r.starts} sound(s) and none started with nothing pressed` : r.by === 'twin' ? twin.detail : '';
    add('responds', responds, 'Responds to the player', responds ? how : `Nothing on screen changed in ${o.observeS + 4} s of running, input${played ? ' and its play-through' : ''} (pictures were taken during the input too), no sound started with input${state ? ' and GCP.test.onState did not change' : ''}: it looks like a still picture.`,
      responds ? '' : 'The verifier clicks the centre, presses Enter, Space, WASD and the arrows, drags and taps, and takes pictures while it does. A game must visibly react, or move by itself. A game that waits on a still title screen is fine as long as a click, tap, Enter or Space visibly does something (starts the game, opens a menu, turns a card); otherwise register GCP.test.onAutostart to skip the title, or GCP.test.onState(fn) returning what the player changes (screen, selection, moves).');
  }
  // 5d. playability, a platform requirement (o.playability, on by default): the game reacts to the player's input, keeps
  // running through a stretch of bot play (random keys, clicks, drags and taps). Whether it reports a score or an ending is
  // recorded as an optional signal, never a requirement.
  if (o.playability !== false && pic1 && pic1.img && checks.every((c) => c.ok)) await playability();
  report.page = { text: (ui2 && ui2.text) || (ui1 && ui1.text) || '', controls: Math.max(ui1 ? ui1.controls : 0, ui2 ? ui2.controls : 0), domGame };
  // 5c. conduct: the page stays on its own address and does not open windows, start downloads or bury the player in dialogs
  closeWatch();
  if (conduct.blocked.some((b) => !b.sent)) await Promise.race([readSends(), sleep(3000)]).catch(() => {});
  if (pic1) {
    conduct.passwordFields = Math.max(ui1 ? ui1.passwords : 0, ui2 ? ui2.passwords : 0);
    const bad = [];
    if (conduct.navigations.length) bad.push(`it left for another site (${hostOf(conduct.navigations[0])})`);
    if (conduct.downloads.length) bad.push(`it started a download (${conduct.downloads[0]})`);
    if (conduct.popups.length >= 2) bad.push(`it opened ${conduct.popups.length} windows (${hostOf(conduct.popups[0]) || conduct.popups[0]})`);
    if (conduct.dialogs >= 3) bad.push(`it opened ${conduct.dialogs} alert or confirm dialogs`);
    add('conduct', !bad.length, 'Leaves the player\'s browser alone', bad.length ? `While it was checked, ${bad.join('; ')}.` : '',
      bad.length ? 'A game runs on its own page: it may not redirect the player, open windows by itself, push downloads or stack dialogs. Links a player clicks on purpose (credits, a shop page) are fine.' : '');
    if (conduct.popups.length === 1) report.notes.push(`It opened one window while it was played (${conduct.popups[0]}).`);
  }
  // 1b + 6
  const missing = [...new Set([...(s.missing || []), ...badResponses])];
  if (missing.length) add('files', false, 'Every requested file is served', missing.slice(0, 6).join('; '), 'Upload the missing files or fix their paths (paths are case-sensitive).');
  else add('files', true, 'Every requested file is served', '');
  // 1c. the game's server code: a crash in server/index.js fails here, with what it threw
  await Promise.all(serverErrors.map((e) => Promise.race([e.read, sleep(2000)])));
  const crashed = serverErrors.filter((e) => e.status >= 500), refused = serverErrors.filter((e) => e.status < 500);
  const line = (e) => `${e.status} ${e.path}${e.message ? `: ${e.message}` : ''}${e.stack && e.stack.length ? ` (${e.stack[0]})` : ''}`;
  if (crashed.length) add('server', false, 'The game\'s server code answers', crashed.slice(0, 4).map(line).join('; '),
    'server/index.js threw while handling these requests (the game called them through GCP.server). Fix the error shown, or catch it in fetch() and return a Response with a 4xx status. Run the handler locally with a fake env to reproduce it.');
  else if (serverErrors.length) add('server', true, 'The game\'s server code answers', '');
  if (refused.length) report.warnings.push(`The game's server code answered ${refused.slice(0, 4).map(line).join('; ')}. Fine if the game expects it (a 404 for a save that does not exist yet).`);
  report.server = serverErrors.length ? serverErrors.map(({ read, ...e }) => e) : undefined;
  const errs = [...new Set([...(s.errors || []), ...pageErrors])];
  add('clean', errs.length === 0, 'No uncaught errors', errs.length ? `${errs.length} uncaught error(s)` : '', errs.length ? 'Fix each error listed under "errors", then deploy a new preview.' : '');

  report.errors = errs; report.warnings.push(...(s.warnings || [])); report.missing = missing;
  { const v = (page.viewport ? page.viewport() : page.viewportSize && page.viewportSize()) || { width: 960, height: 540 }; const L = await layoutAt(page, `the computer (${v.width}×${v.height})`); if (L) report.layout = [L]; }
  report.metrics = { loadMs: s.loadMs, progressBeforeReady: s.progressBeforeReady, frames: s.frames, fps: Math.round(f1 / observedS), framesAfterInput: f2, canvas: s.canvas, stats: s.stats, pictureChanged: !!(pic1 && pic2 && pic1.hash !== pic2.hash), colors: pic1 ? pic1.colors : 0 };
  report.ok = checks.every((c) => c.ok);
  // a few more frames of the game left running after the checks, for the content review; nothing here can fail the version
  if (report.ok) for (let i = 0; i < 3 && frames.length < 7; i++) { await sleep(1500); await snap(); }
  // The portrait. The checks above ran on a CPU renderer, where a well-made game rightly draws less (lower resolution,
  // sparser grass, no finishing passes). People judge the game by what a device with a graphics card draws, so the game
  // is loaded once more with ?gcp_portrait=1, which asks it for exactly that, and one picture is taken. It is the
  // version's screenshot and the picture the craft review reads. Slow is fine here: one frame is enough.
  let portrait = null, portraitShot = null, portraitGl = null, lateShot = null;
  // If the first picture caught a loading screen and the game is past it now, a picture of now stands in when there is no portrait.
  if (pic1Cover && report.ok && !(await covered(page))) { try { lateShot = await page.screenshot({ type: 'png' }); } catch { /* page busy */ } }
  // what the checked run saw (sound, input, drawing) is read before the page is loaded again for the portrait
  const runProbe = pic1 && pic1.img ? await page.evaluate(() => (window.__GCP && window.__GCP.probe ? JSON.parse(JSON.stringify(window.__GCP.probe)) : null)).catch(() => null) : null;
  if (pic1 && pic1.img && report.ok && o.portrait !== false) {
    try {
      const tp = Date.now(); let ps = null;
      await page.goto(url + (url.includes('?') ? '&' : '?') + 'gcp_portrait=1', { waitUntil: 'domcontentloaded', timeout: 30000 });
      while (Date.now() - tp < 30000) { ps = await state(page).catch(() => null); if (ps && (ps.ready || ps.fatal)) break; await sleep(250); }
      if (ps && ps.ready && !ps.fatal) {
        // ready() only means the first frame: many games then load a world behind a loading screen. Wait (up to 20 s) until
        // the screen has been clear twice in a row, so the picture shows the game and not its loading screen.
        const tc = Date.now(); let clear = 0, cover = await covered(page);
        while (Date.now() - tc < 20000 && clear < 2) { await sleep(500); cover = await covered(page); clear = cover ? 0 : clear + 1; }
        if (cover) report.notes.push(`The version's picture was taken while the game still seemed to be loading (${cover}). Set your own cover with update_project {cover}, or call GCP.progress(1) when play is on screen.`);
        ps = await state(page).catch(() => ps) || ps;
        const f0 = ps.frames, tw = Date.now(); let fr = 0;
        while (Date.now() - tw < 9000) { const c = await state(page).catch(() => null); fr = c ? c.frames - f0 : 0; if (fr >= 10) break; await sleep(300); }   // late passes and textures settle
        portraitGl = await page.evaluate(() => (window.__GCP && window.__GCP.probe && window.__GCP.probe.gl ? JSON.parse(JSON.stringify(window.__GCP.probe.gl)) : null)).catch(() => null);
        // a frame that takes a quarter of a second leaves the browser no room to take a picture: hold the loop on the frame it has drawn
        await page.evaluate(() => { if (window.__GCP && window.__GCP.hold) window.__GCP.hold(true); }).catch(() => {}); await sleep(900);
        const rawB = await page.screenshot({ type: 'png' });
        const b = rawB instanceof Uint8Array ? rawB : new Uint8Array(rawB);
        let st = null;
        if (compute) {
          const res = await computePngAnalyze(compute, b, { mode: 'all' });
          st = res && res.ok && res.stats ? { ...res.stats, _metrics: res.metrics || null, _png: b, img: { w: res.stats.w, h: res.stats.h, _png: b } } : null;
        } else {
          st = pngStats(b);
        }
        if (st && st.ok && st.img && st.colors >= 2 && st.other >= 200) { portrait = st; portraitShot = b; report.portrait = { ms: Date.now() - tp, frames: fr }; await snap(); }
      }
    } catch (e) { report.notes.push('The full-quality picture could not be taken: ' + String(e && e.message || e).slice(0, 160)); }
  }
  // The craft review: not a pass/fail check, a measured account of how finished the game is and what to improve next.
  if (pic1 && pic1.img) {
    try {
      const after = runProbe;
      let probe = restarted || !after ? probeBeforeInput || after : after;   // after a self-restart the fresh page has seen almost nothing
      if (restarted && probe && after && after.audio && probe.audio) probe = { ...probe, audio: { contexts: Math.max(probe.audio.contexts || 0, after.audio.contexts || 0), starts: Math.max(probe.audio.starts || 0, after.audio.starts || 0) } };
      const ui = [ui1, ui2].filter(Boolean).sort((a, b) => b.texts - a.texts)[0] || { texts: 0, chars: 0 };
      const stills = compute
        ? (portrait ? [portrait] : [pic1, pic2]).filter((p) => p && (p._metrics || p.img)).map((p) => p._metrics || imageMetrics(p.img))
        : (portrait ? [portrait] : [pic1, pic2]).filter((p) => p && p.img).map((p) => imageMetrics(p.img));
      const idleMotion = compute
        ? (pic1?._png && picIdle?._png ? await computePngMotion(compute, pic1._png, picIdle._png).then((r) => r.motionBetween ?? 0) : 0)
        : (picIdle && picIdle.img ? motionBetween(pic1.img, picIdle.img) : 0);
      report.craft = craftReview({
        stills, portrait: !!portrait, look: portraitGl, idleMotion,
        inputChange: !!(pic1 && pic2 && pic1.hash !== pic2.hash), probe, ui, playthrough: report.playthrough, warnings: report.warnings.length,
      });
    } catch (e) { report.warnings.push('Craft review could not run: ' + String(e && e.message || e).slice(0, 200)); }
  }
  const failed = checks.filter((c) => !c.ok);
  report.summary = report.ok ? `Playable: booted in ${s.loadMs} ms, ${Math.round(f1 / observedS)} fps in the verification browser, no errors${report.playthrough ? `, play-through of ${report.playthrough.steps.length} step(s) passed` : '; no play-through registered, so only start-up, rendering and input were checked'}.` : `Not playable yet: ${failed.map((c) => c.label.toLowerCase()).join('; ')}.`;
  report.metrics.reviewFrames = frames.length;
  return { report, shots: portraitShot ? [portraitShot, ...shots] : lateShot ? [lateShot, ...shots] : shots, frames };
}

// ----- phones and tablets ------------------------------------------------------------------------------------------
// After the main check passes, the game is opened again as it would be on an iPhone and an iPad (touch screen, small
// viewport, high pixel density, Safari's user agent): the same browser with phone and tablet emulation, not Safari
// itself, so what it catches is what the device's size, touch and density do to a game. Safari's own engine is covered
// by the game runtime's fix-ins and by the deploy's static device checks (src/device-checks.js).
// Hard problems (it does not start, it throws, it stops drawing, a finger crashes it) fail the version: being playable
// on phones and tablets is a platform requirement for every game. Layout problems (cut off, tiny, unreadable text,
// buttons too small for a finger) are design advice and always notes.
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36';
export const DEVICE_PROFILES = {
  iphone: { id: 'iphone', label: 'iPhone', kind: 'mobile', width: 844, height: 390, deviceScaleFactor: 3, userAgent: IOS_UA },
  ipad: { id: 'ipad', label: 'iPad', kind: 'tablet', width: 1180, height: 820, deviceScaleFactor: 2, userAgent: IPAD_UA },
  android: { id: 'android', label: 'Android phone', kind: 'mobile', width: 915, height: 412, deviceScaleFactor: 2.625, userAgent: ANDROID_UA },
};
/** The viewport of a profile for a game's orientation (portrait games are held upright, everything else sideways). */
export function deviceViewport(profile, orientation) {
  const long = Math.max(profile.width, profile.height), short = Math.min(profile.width, profile.height);
  return orientation === 'portrait' ? { width: short, height: long } : { width: long, height: short };
}

/** A one-finger drag through the browser's protocol (Puppeteer and Playwright on Chromium). */
async function swipe(page, x0, y0, x1, y1) {
  try {
    const cdp = page.createCDPSession ? await page.createCDPSession() : await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
    for (let i = 1; i <= 6; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + ((x1 - x0) * i) / 6, y: y0 + ((y1 - y0) * i) / 6 }] }); await sleep(30); }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach().catch(() => {});
  } catch { /* no protocol session */ }
}

/** The boxes the game placed with GCP.ui.rect({ id }) right now (the ui-layout standard), labelled with where they were read. */
export const layoutAt = (page, where) => page.evaluate(() => { const G = window.__GCP; return G && G.layoutBoxes ? JSON.parse(JSON.stringify(G.layoutBoxes())) : null; })
  .then((L) => (L && L.boxes && L.boxes.length ? { where, ...L } : null), () => null);

/** What the screen shows of the game: the page against the screen, the main canvas, text size and finger-sized buttons. */
const layoutOf = (page) => page.evaluate(() => {
  const vw = innerWidth, vh = innerHeight, se = document.scrollingElement || document.documentElement;
  const shown = (el, r) => { const cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity > 0.05; };
  let canvas = null, best = 0;
  for (const c of document.querySelectorAll('canvas')) { const r = c.getBoundingClientRect(); if (shown(c, r) && r.width * r.height > best) { best = r.width * r.height; canvas = r; } }
  const cut = canvas ? (() => { const w = Math.max(0, Math.min(canvas.right, vw) - Math.max(canvas.left, 0)), h = Math.max(0, Math.min(canvas.bottom, vh) - Math.max(canvas.top, 0)); return { onScreen: (w * h) / (canvas.width * canvas.height), covers: (w * h) / (vw * vh), w: Math.round(canvas.width), h: Math.round(canvas.height) }; })() : null;
  const bodyCs = getComputedStyle(document.body || document.documentElement), htmlCs = getComputedStyle(document.documentElement);
  const clipped = /hidden|clip/.test(bodyCs.overflow + htmlCs.overflow);
  let small = 0, sample = '', tiny = 0, tinySample = '';
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT), seen = new Set();
  while (walker.nextNode()) {
    const t = walker.currentNode.nodeValue.trim(), el = walker.currentNode.parentElement;
    if (!t || !el || seen.has(el) || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName)) continue; seen.add(el);
    const r = el.getBoundingClientRect(); if (!shown(el, r) || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
    if (fs < 9) { small++; if (!sample) sample = `"${t.slice(0, 30)}" at ${Math.round(fs * 10) / 10} px`; }
  }
  for (const el of document.querySelectorAll('button, a[href], [role="button"], input:not([type="hidden"]), select')) {
    const r = el.getBoundingClientRect(); if (!shown(el, r) || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
    if (Math.min(r.width, r.height) < 20) { tiny++; if (!tinySample) tinySample = `${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 24)}" ${Math.round(r.width)}×${Math.round(r.height)} px`; }
  }
  return { vw, vh, scrollW: se.scrollWidth, scrollH: se.scrollHeight, clipped, canvas: cut, small, sample, tiny, tinySample };
}).catch(() => null);

/**
 * The game standards' reserved zones, checked on a phone (src/standards.js, "menu-button" and "safe-area"). The page is
 * told it is in fullscreen on a notched phone (the same message the platform's player sends, with iPhone insets), then
 * the layers GCP.test.onCapture hands over are read back right after the game draws: the world (the bottom layer) may
 * fill the screen, but the interface layers above it must leave the notch and the home bar clear. (The platform menu
 * button floats above the game and the player drags it out of the way, so its corner is not reserved.) A game that hands over one canvas cannot be checked this way, and is told so.
 * Returns { checked, layers, reason?, safe, corner, zones: [{ zone, coverage, box }] } or null.
 */
export const ZONE_INSETS = { landscape: { top: 0, right: 47, bottom: 21, left: 47 }, portrait: { top: 47, right: 0, bottom: 34, left: 0 } };
/** Tells the game what the platform's player tells it on a phone or tablet: fullscreen, touch, the device's safe insets
    when the game draws edge to edge. A page opened on its own is its own parent, so the SDK takes the message as the
    player's. Returns { edge, corner } (the game's display preferences), or null without the SDK. */
export async function inPlayer(page, orientation) {
  const safe = ZONE_INSETS[orientation === 'portrait' ? 'portrait' : 'landscape'];
  return page.evaluate((a) => {
    const G = window.__GCP; if (!G) return null;
    const prefs = G.displayPrefs || {}, edge = prefs.edgeToEdge !== false;
    window.postMessage({ gcp: 'display', fullscreen: true, mode: 'fullscreen', orientation: a.orientation, touch: true, edgeToEdge: edge, safe: edge ? a.safe : { top: 0, right: 0, bottom: 0, left: 0 }, paused: false, menu: false }, '*');
    return { edge, corner: /^(top|bottom)-(left|right)$/.test(prefs.exitButton || '') ? prefs.exitButton : 'top-left' };   // 'none' no longer hides it
  }, { safe, orientation: orientation === 'portrait' ? 'portrait' : 'landscape' }).catch(() => null);
}

/** Where a touched page went, said so the agent can tell a reload from a link, a form or the browser's back gesture. */
export function leftFor(from, to) {
  const strip = (u) => String(u || '').split('#')[0];
  if (!to || to === 'about:blank') return 'the browser went back to the previous page, the swipe-back gesture';
  if (strip(to) === strip(from)) return 'the page reloaded itself';
  try { const a = new URL(from), b = new URL(to); if (a.origin === b.origin) return `it went to ${b.pathname}${b.search ? '?…' : ''}`; return `it went to ${b.origin}`; } catch { return 'it went to another address'; }
}

export async function zonesOf(page, orientation) {
  const safe = ZONE_INSETS[orientation === 'portrait' ? 'portrait' : 'landscape'];
  const told = await page.evaluate(() => !!(window.__GCP && window.__GCP.captureLayers)).catch(() => false) ? await inPlayer(page, orientation) : null;
  if (!told) return null;
  await sleep(900);
  return page.evaluate(async (a) => {
    const G = window.__GCP, vw = innerWidth, vh = innerHeight, sf = a.edge ? a.safe : { top: 0, right: 0, bottom: 0, left: 0 };
    const layers = await G.captureLayers().catch(() => null);
    const out = { checked: false, layers: layers ? layers.length : 0, safe: sf, corner: a.corner, edgeToEdge: a.edge, zones: [] };
    if (!layers || !layers.length) { out.reason = 'no-hook'; return out; }
    if (layers.length < 2) { out.reason = 'one-layer'; return out; }
    const rects = [];
    if (sf.left) rects.push({ zone: 'notch-left', x: 0, y: sf.top, w: sf.left, h: vh - sf.top - sf.bottom });
    if (sf.right) rects.push({ zone: 'notch-right', x: vw - sf.right, y: sf.top, w: sf.right, h: vh - sf.top - sf.bottom });
    if (sf.top) rects.push({ zone: 'notch-top', x: 0, y: 0, w: vw, h: sf.top });
    if (sf.bottom) rects.push({ zone: 'home-bar', x: 0, y: vh - sf.bottom, w: vw, h: sf.bottom });
    // read the interface layers right after the game's next frame (a WebGL canvas is readable until it is composited)
    const counts = await new Promise((done) => requestAnimationFrame(() => {
      const res = rects.map(() => ({ all: 0, hits: [], lines: new Map() }));
      let li = 0;
      for (const c of layers.slice(1)) {
        li++;
        const r = c.getBoundingClientRect(); if (!r.width || !r.height) continue;
        const k = document.createElement('canvas'); k.width = Math.max(1, Math.round(r.width)); k.height = Math.max(1, Math.round(r.height));
        const g = k.getContext('2d', { willReadFrequently: true }); let px;
        try { g.drawImage(c, 0, 0, k.width, k.height); px = g.getImageData(0, 0, k.width, k.height).data; } catch { continue; }
        // a layer that is opaque nearly everywhere is not an overlay: it is the world, or a full-screen menu
        let solid = 0, n = 0; for (let i = 3; i < px.length; i += 4 * 97) { n++; if (px[i] >= 200) solid++; }
        if (n && solid / n > 0.85) continue;
        rects.forEach((z, j) => {
          const o = res[j], across = z.zone === 'home-bar' || z.zone === 'notch-top';
          for (let y = Math.max(0, Math.floor(z.y - r.top)); y < Math.min(k.height, Math.ceil(z.y + z.h - r.top)); y += 2)
            for (let x = Math.max(0, Math.floor(z.x - r.left)); x < Math.min(k.width, Math.ceil(z.x + z.w - r.left)); x += 2) {
              o.all++; const i = (y * k.width + x) * 4, line = li + ':' + (across ? x : y), l = o.lines.get(line) || { n: 0, hit: 0 };
              l.n++; o.lines.set(line, l);
              if (px[i + 3] >= 200) { l.hit++; o.hits.push([x + r.left, y + r.top, ((px[i] >> 5) << 6) | ((px[i + 1] >> 5) << 3) | (px[i + 2] >> 5), line]); }
            }
        });
      }
      done(res);
    }));
    out.checked = true;
    rects.forEach((z, j) => {
      const o = counts[j]; let hits = o.hits, bleed = false;
      // a panel or bar whose plain background runs on to the screen edge is allowed (backgrounds may bleed, content may
      // not): across the lines the interface fills right to the edge, the commonest flat colour is that background, and
      // only what differs from it (text, icons, buttons) counts
      {
        const full = (h) => { const l = o.lines.get(h[3]); return l && l.hit === l.n; };
        const n = new Map(); for (const h of hits) if (full(h)) n.set(h[2], (n.get(h[2]) || 0) + 1);
        const top = [...n].sort((p, q) => q[1] - p[1])[0];
        if (top && top[1] > hits.length * 0.3) { bleed = true; hits = hits.filter((h) => !(h[2] === top[0] && full(h))); }
      }
      const cov = o.all ? hits.length / o.all : 0;
      if (cov <= 0.03) return;
      let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1; for (const [X, Y] of hits) { if (X < x0) x0 = X; if (Y < y0) y0 = Y; if (X > x1) x1 = X; if (Y > y1) y1 = Y; }
      out.zones.push({ zone: z.zone, coverage: Math.round(cov * 100) / 100, box: [Math.round(x0), Math.round(y0), Math.round(x1 - x0 + 1), Math.round(y1 - y0 + 1)], ...(bleed ? { bleed: true } : {}) });
    });
    return out;
  }, { safe, edge: told.edge, corner: told.corner }).catch(() => null);
}
const ZONE_WORDS = { 'notch-left': 'under the notch on the left', 'notch-right': 'under the rounded corner on the right', 'notch-top': 'under the notch at the top', 'home-bar': 'over the home bar at the bottom' };
/** The zone check in words, for the report's notes. */
export function zoneNotes(z, label = 'iPhone') {
  if (!z) return [];
  if (!z.checked) return z.reason === 'one-layer' ? [`On ${label}: the reserved zones (notch, home bar) could not be checked, because GCP.test.onCapture hands over one canvas. Hand over the interface as its own layer (return [world, ui]) so the platform can check it.`] : [];
  return z.zones.map((x) => `On ${label} in fullscreen: the interface draws ${ZONE_WORDS[x.zone] || x.zone} (${Math.round(x.coverage * 100)}% of that zone, around ${x.box[0]},${x.box[1]} ${x.box[2]}×${x.box[3]} px). Keep the interface inside GCP.display.safe.`);
}

/** The device pass's picture of the screen (decoded PNG, or raw PNG wrapper when compute is bound), or null when the browser cannot take one now. */
const devicePicture = async (page, compute = null) => {
  try {
    const raw = await page.screenshot({ type: 'png' });
    if (compute) {
      const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      return { _png: b };
    }
    return pngStats(raw).img;
  } catch { return null; }
};
const deviceChanges = (page) => page.evaluate(() => (window.__gcpDeviceChanges ? window.__gcpDeviceChanges() : 0)).catch(() => 0);
/**
 * Did the game respond to a finger on a phone or tablet? Any one is enough: it drew frames, the picture changed, or the
 * page changed. Redrawing all the time is not asked for. When no picture could be taken, the check gives the benefit of
 * the doubt (it cannot tell), so a browser that cannot screenshot never fails a game.
 */
export function touchResponse({ framesBefore = 0, framesAfter = 0, picBefore = null, picAfter = null, domBefore = 0, domAfter = 0 } = {}) {
  if (framesAfter > framesBefore) return { ok: true, by: 'frames' };
  if (domAfter > domBefore) return { ok: true, by: 'page' };
  if (!picBefore || !picAfter) return { ok: true, by: '' };
  // no frame was drawn, so any change at all came from the finger (a small dot from a tap counts)
  return pixelChange(picBefore, picAfter) > 0.0001 ? { ok: true, by: 'picture' } : { ok: false, by: '' };
}

/**
 * Plays the game on each device profile. openDevicePage(profile, viewport) -> a fresh page emulating that device (touch,
 * mobile, density, user agent). Returns [{ id, label, kind, ok, problems: [..], notes: [..], loadMs, fps, runtime }].
 */
/**
 * Plays the game on each device profile. openDevicePage(profile, viewport) -> a fresh page emulating that device (touch,
 * mobile, density, user agent). Returns [{ id, label, kind, ok, problems: [..], notes: [..], loadMs, fps, runtime }].
 * @param {any} openDevicePage
 * @param {string} url
 * @param {{ profiles?: string[], orientation?: string, readyTimeoutS?: number, observeS?: number, compute?: any }} [opts]
 */
export async function verifyDevices(openDevicePage, url, { profiles = ['iphone', 'ipad'], orientation = 'any', readyTimeoutS = 30, observeS = 2, compute = undefined } = {}) {
  const out = [];
  // a game that plays both ways (orientation "any", the default) is played on each phone sideways and once more upright,
  // and in the upright pass the phone is turned sideways at the end to see the game follow (src/standards.js, "orientation")
  const runs = [];
  for (const id of profiles) {
    const profile = DEVICE_PROFILES[id]; if (!profile) continue;
    runs.push({ id, profile, way: orientation });
    if (orientation === 'any' && profile.kind === 'mobile') runs.push({ id: id + '-upright', profile: { ...profile, label: profile.label + ' upright' }, way: 'portrait', turn: true });
  }
  for (const { id, profile, way, turn } of runs) {
    const vp = deviceViewport(profile, way), res = { id, label: profile.label, kind: profile.kind, orientation: way === 'portrait' ? 'portrait' : 'landscape', viewport: `${vp.width}×${vp.height}`, ok: true, problems: [], notes: [], loadMs: 0, fps: 0, runtime: null };
    out.push(res);
    let page = null;
    try {
      page = await openDevicePage(profile, vp);
      const errs = [];
      page.on('pageerror', (e) => { if (errs.length < 10) errs.push(String(e && (e.message || e)).slice(0, 300)); });
      page.on('dialog', (d) => { d.dismiss().catch(() => {}); });
      await nameHelper(page);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const t0 = Date.now(); let s = null;
      while (Date.now() - t0 < readyTimeoutS * 1000) { s = await state(page).catch(() => null); if (s && (s.ready || s.fatal)) break; await sleep(250); }
      if (!s) { res.problems.push('The page did not run (the platform SDK never loaded).'); continue; }
      if (s.fatal) { res.problems.push(`It did not start: GCP.fatal: ${String(s.fatal).slice(0, 200)}`); continue; }
      if (!s.ready) { res.problems.push(`It did not start: GCP.ready() was not called within ${readyTimeoutS} s (progress ${Math.round(s.progress * 100)}%).`); continue; }
      res.loadMs = s.loadMs;
      // On a phone or tablet the platform's player starts every game in fullscreen and tells the SDK so, which then keeps a
      // finger's swipes inside the game: without that, a sideways drag over a canvas without touch-action is the browser's
      // own back gesture, and the check failed games for something players never meet (src/player.tsx, web/public/sdk/gcp.js
      // "gcp-guard"). The check plays the game the way players get it.
      await inPlayer(page, way);
      await sleep(observeS * 1000);
      // What is checked here is that the game works on the device: it starts, keeps answering, stays on its page, throws
      // nothing and responds to a finger. Whether it redraws all the time is not checked: a sandbox, a drawing toy, a
      // puzzle or a board game may draw only when the player acts, and a game may stop its loop on a menu.
      await page.evaluate(() => { let n = 0; try { new MutationObserver((l) => { n += l.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch { /* no DOM */ } window.__gcpDeviceChanges = () => n; }).catch(() => {});
      const a = await state(page).catch(() => null);
      await sleep(1000);
      const b = await state(page).catch(() => null);
      if (a && b && b.frames > a.frames) res.fps = Math.round(b.frames - a.frames);
      // a finger: taps in the middle and a corner, then a drag across the screen, with a picture before and after
      await page.evaluate(() => { window.__gcpDeviceMark = 1; }).catch(() => {});
      const at = page.url();
      const before = await state(page).catch(() => null), dom0 = await deviceChanges(page), pic0 = await devicePicture(page, compute);
      await tap(page, vp.width / 2, vp.height / 2); await sleep(300);
      await tap(page, vp.width * 0.2, vp.height * 0.75); await sleep(300);
      await swipe(page, vp.width * 0.3, vp.height * 0.6, vp.width * 0.7, vp.height * 0.4); await sleep(1500);
      const after = await state(page).catch(() => null);
      const still = await page.evaluate(() => !!window.__gcpDeviceMark).catch(() => false);
      if (!still) res.problems.push(`The page reloaded or navigated away when it was touched (${leftFor(at, page.url())}).`);
      else if (!after) res.problems.push('The page stopped answering when it was touched.');
      else {
        const pic1 = await devicePicture(page, compute), dom1 = await deviceChanges(page);
        let touch;
        if (compute && after.frames <= (before ? before.frames : 0) && dom1 <= dom0 && pic0?._png && pic1?._png) {
          const chg = await computePngMotion(compute, pic0._png, pic1._png).then((r) => r.pixelChange ?? 0);
          touch = chg > 0.0001 ? { ok: true, by: 'picture' } : { ok: false, by: '' };
        } else {
          touch = touchResponse({ framesBefore: before ? before.frames : 0, framesAfter: after.frames, picBefore: pic0, picAfter: pic1, domBefore: dom0, domAfter: dom1 });
        }
        res.touch = touch.by || 'none';
        if (!touch.ok) res.problems.push('Nothing changed when it was touched: two taps and a drag drew no frame and changed neither the picture nor the page.');
      }
      const thrown = [...new Set([...(after ? after.errors : s.errors), ...errs])];
      if (thrown.length) res.problems.push(`It threw ${thrown.length === 1 ? 'an error' : thrown.length + ' errors'}: ${thrown.slice(0, 2).map((e) => e.slice(0, 160)).join(' | ')}`);
      res.runtime = await page.evaluate(() => (window.__GCP && window.__GCP.runtime) || null).catch(() => null);
      // the game standards' reserved zones, on the phone only
      if (profile.kind === 'mobile' && !res.zones) { res.zones = await zonesOf(page, way); res.notes.push(...zoneNotes(res.zones, profile.label)); }
      res.layout = await layoutAt(page, `${profile.label} (${vp.width}×${vp.height}${profile.kind === 'mobile' ? ', fullscreen' : ''})`);
      // what the screen shows
      const L = await layoutOf(page);
      if (L) {
        if (!L.clipped && (L.scrollW > L.vw + 4 || L.scrollH > L.vh + 4)) res.notes.push(`The page is larger than the ${L.vw}×${L.vh} screen (${L.scrollW}×${L.scrollH}), so part of it is off screen. Size the game to the window (100% width and height, or innerWidth and innerHeight on resize).`);
        if (L.canvas && L.canvas.onScreen < 0.9) res.notes.push(`Only ${Math.round(L.canvas.onScreen * 100)}% of the game's canvas (${L.canvas.w}×${L.canvas.h}) is on the ${L.vw}×${L.vh} screen. Scale it to fit the window.`);
        else if (L.canvas && L.canvas.covers < 0.3) res.notes.push(`The game's canvas covers only ${Math.round(L.canvas.covers * 100)}% of the ${L.vw}×${L.vh} screen. Scale it up to the window.`);
        if (L.small >= 3) res.notes.push(`${L.small} pieces of text are smaller than 9 px, hard to read on a ${profile.label} (${L.sample}).`);
        if (L.tiny >= 3) res.notes.push(`${L.tiny} buttons are smaller than 20 px, hard to hit with a finger (${L.tinySample}).`);
      }
      if (turn) res.turn = await turnCheck(page, vp);
    } catch (e) {
      res.problems.push('It could not be opened: ' + String(e && e.message || e).slice(0, 200));
    } finally {
      res.ok = !res.problems.length;
      try { if (page) await page.close(); } catch { /* gone */ }
    }
  }
  return out;
}

/**
 * Turns the phone a quarter (the viewport swaps width and height, as a rotation does) and checks that the game follows:
 * it keeps running without reloading, and its canvas fills the new shape. Returns { ok, to, viewport, problem? } or null
 * when the page cannot be resized here.
 */
export async function turnCheck(page, vp) {
  const to = { width: vp.height, height: vp.width }, viewport = `${to.width}×${to.height}`;
  try {
    const cur = page.viewport ? page.viewport() : null;
    if (page.setViewport) await page.setViewport({ ...(cur || {}), width: to.width, height: to.height, isLandscape: to.width > to.height });
    else if (page.setViewportSize) await page.setViewportSize(to);
    else return null;
  } catch { return null; }
  await page.evaluate(() => { try { dispatchEvent(new Event('orientationchange')); } catch { /* old page */ } }).catch(() => {});
  await sleep(1500);
  const base = { to: to.width > to.height ? 'landscape' : 'portrait', viewport };
  const still = await page.evaluate(() => !!window.__gcpDeviceMark).catch(() => false);
  if (!still) return { ...base, ok: false, problem: 'the page reloaded: the game started again instead of carrying on.' };
  // the game only has to keep answering after the turn; whether it redraws all the time is not checked
  if (!(await state(page).catch(() => null))) return { ...base, ok: false, problem: 'the page stopped answering.' };
  const L = await layoutOf(page);
  if (L && L.canvas && L.canvas.onScreen < 0.9) return { ...base, ok: false, problem: `only ${Math.round(L.canvas.onScreen * 100)}% of the game's canvas (${L.canvas.w}×${L.canvas.h}) is on the screen: it kept the old shape.` };
  if (L && L.canvas && L.canvas.covers < 0.3) return { ...base, ok: false, problem: `the game's canvas covers only ${Math.round(L.canvas.covers * 100)}% of the screen: it kept the old size.` };
  return { ...base, ok: true };
}

/** What to do about a device problem, by what went wrong: the fix the agent needs without reading a guide first. */
export function deviceFix(problem) {
  const p = String(problem || '');
  if (/reloaded or navigated away when it was touched/.test(p)) return 'A tap or a drag made the page reload or leave (the problem says where it went). Look for code that reloads the page or changes location on input, and keep links and forms out of the play area. If the browser itself took the drag, set touch-action: none on the game canvas (and on html and body) and call preventDefault() in its pointerdown and touchstart handlers.';
  if (/stopped answering|threw/.test(p)) return 'A finger crashed or froze the game. Handle touch and pointer events (pointerType "touch", several touches at once, a touch that starts on the interface) without throwing; debug_preview with a phone viewport and a tap step shows the error.';
  if (/GCP\.ready\(\) was not called|did not start|did not run/.test(p)) return 'It did not start on a phone. Check that nothing at start-up needs a mouse, a keyboard, a large screen or a desktop-only API, and that GCP.ready() is called after the first frame; debug_preview with a phone viewport shows how far it gets.';
  if (/Nothing changed when it was touched/.test(p)) return 'A finger did nothing on a phone or tablet. Listen for pointer or touch events (pointerdown, pointermove, touchstart), not only the mouse or the keyboard, and make a tap or a drag visibly do something; the platform\'s on-screen controls cover keyboard games (input guide). debug_preview with a phone viewport and tap steps shows it.';
  return 'debug_preview with a phone or tablet viewport and touch shows what happens.';
}

/**
 * Adds the device results to a report: one check per device ("Plays on iPhone"). A hard problem fails the version on any
 * device, since every game must be playable on phones and tablets; layout findings go into the report's notes as advice.
 */
export function applyDeviceResults(report, results) {
  report.devices = results;
  const z = results.find((r) => r.zones && r.orientation !== 'portrait') || results.find((r) => r.zones); if (z) report.zones = z.zones;
  const up = results.find((r) => r.zones && r.orientation === 'portrait' && r !== z); if (up) report.zonesUpright = up.zones;
  const turned = results.find((r) => r.turn); if (turned) report.turn = turned.turn;
  for (const r of results) if (r.layout) (report.layout ||= []).push(r.layout);
  const failed = [];
  for (const r of results) {
    const label = `Plays on ${r.label} (touch screen, ${r.viewport})`;
    if (r.ok) report.checks.push({ id: 'device_' + r.id, ok: true, label, detail: `Started in ${r.loadMs} ms and kept running through taps and a drag${r.runtime && r.runtime.fixes ? `; platform fixes on: ${r.runtime.fixes.join(', ') || 'none'}` : ''}.`, hint: '' });
    else { failed.push(r); report.checks.push({ id: 'device_' + r.id, ok: false, label, detail: r.problems.join(' '), hint: `Platform requirement: every game must be playable on ${r.kind === 'mobile' ? 'phones' : 'tablets'}. ${deviceFix(r.problems[0])} Then deploy_preview again.` }); }
    for (const n of r.notes) report.notes.push(n.startsWith(`On ${r.label}`) ? n : `On ${r.label}: ${n}`);   // zone notes already name the device
    if (r.turn && !r.turn.ok) report.notes.push(`On ${r.label}, turned ${r.turn.to === 'portrait' ? 'upright' : 'sideways'} (${r.turn.viewport}): ${r.turn.problem}`);
  }
  if (failed.length) {
    report.ok = false;
    report.summary = `Not playable on ${failed.map((r) => r.label).join(' and ')} yet: ${failed.map((r) => r.problems[0]).join(' ')}`;
  }
  return report;
}
