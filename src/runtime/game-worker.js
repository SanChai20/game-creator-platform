// Entry module of every game Worker. The platform uploads this file unchanged for each game and
// binds: PREFIX (where this version's files live), PLATFORM (platform origin), GAME_ID, SLUG, TITLE, VERSION,
// ENV ("preview" | "live"), MANIFEST (JSON), PLAY_KEY (secret), STORE_KEY (secret), and MATCH (the GameMatch Durable
// Object namespace of this script).
// It gates the game document behind a platform play token, injects the SDK, serves the bundle,
// forwards /api/* to the game's optional server module, and runs server-run matches (server/match.js) in GameMatch.
// The same script runs as a standard Worker or as a user Worker in a Workers for Platforms dispatch namespace (src/hosting.ts):
// it reads nothing host-specific (no request.cf, no Cache API), and it is deployed with disallow_importable_env so the
// game's server modules only ever see the narrow env handed to them below, never these bindings.
//
// The game's server modules share this isolate, so nothing bound here may reach beyond this one game: a game Worker
// has no bucket binding (the bundle is read through the platform's /api/rt/file route with this game's store key, which
// only opens this game's own versions), and both keys are derived for this game alone. If the game's code ever got hold
// of this env, it would get nothing its creator does not already control. Only the local driver and tests hand in a
// FILES binding of their own.
// gcp-intrinsics.js must stay the FIRST import: modules are evaluated in import order, so it captures the built-ins
// and claimFetch() claims ownFetch synchronously before any game server modules (loaded lazily below) can execute.
import { I, hexOf, claimFetch } from './gcp-intrinsics.js';
import { MatchCore, normalizeDef } from './match-core.js';

const ownFetch = claimFetch();
let userServerPromise, userMatchPromise;
const getUserServer = () => (userServerPromise ??= import('./server/index.js').then((m) => m.default));
const getUserMatch = () => (userMatchPromise ??= import('./server/match.js').then((m) => m.default));

// The Content-Type of each logical extension: the same map as src/asset-path.js (tests/asset-path.mjs checks it), with
// a charset on text. Kept here because this module runs on its own in a game's Worker.
const TEXT_TYPE = (t) => t + '; charset=utf-8';
const MAX_DECLARED_ORIGINS = 16;
function isPrivateHost(rawHost) {
  const h = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (h.includes(':')) {
    const v4m = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4m) return isPrivateHost(v4m[1]);
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]), b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return !h.includes('.');
}

function validExternalOrigin(o, env) {
  try {
    const u = new URL(String(o || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return '';
    if (u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) return '';
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (isPrivateHost(host)) return '';
    const platHosts = [];
    for (const raw of [env && env.PLATFORM, ...String((env && env.FRAMERS) || '').split(/\s+/)]) {
      if (!raw) continue;
      try {
        const ph = new URL(raw).hostname.toLowerCase().replace(/\.+$/, '');
        if (ph) {
          platHosts.push(ph);
          const bare = ph.replace(/^(?:www|creator|admin|sandbox|creator-sandbox|admin-sandbox)\./, '');
          if (bare.includes('.')) platHosts.push(bare);
          if (bare === 'hearthcade.com') platHosts.push('hearthcade.app');
        }
      } catch {}
    }
    for (const ph of platHosts) {
      if (host === ph || host.endsWith('.' + ph)) return '';
    }
    return u.origin;
  } catch { return ''; }
}

function gameCsp(env) {
  let manifest = {};
  try { manifest = JSON.parse(env.MANIFEST || '{}'); } catch {}
  const declared = [...new Set([
    ...(Array.isArray(manifest.network?.connect) ? manifest.network.connect : []),
    ...(Array.isArray(manifest.network?.origins) ? manifest.network.origins : []),
    ...(Array.isArray(manifest.externalOrigins) ? manifest.externalOrigins : []),
    ...(Array.isArray(manifest.connectOrigins) ? manifest.connectOrigins : []),
  ].map((o) => validExternalOrigin(o, env)).filter(Boolean))].slice(0, MAX_DECLARED_ORIGINS);
  const rawPlatform = String(env.PLATFORM || '').trim();
  let plat = '';
  try {
    if (rawPlatform) {
      const pu = new URL(rawPlatform);
      if ((pu.protocol === 'http:' || pu.protocol === 'https:') && pu.origin !== 'null') plat = pu.origin;
    }
  } catch {}
  const wsPlatform = plat ? plat.replace(/^http/i, 'ws') : '';
  const httpsDeclared = declared.filter((o) => o.startsWith('https://'));
  const uniq = (list) => [...new Set(list.filter(Boolean))].join(' ');
  const frameAncestors = [
    "'self'",
    plat,
    ...framers(env).map((o) => {
      try {
        const u = new URL(String(o || '').trim());
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== 'null' ? u.origin : '';
      } catch { return ''; }
    }),
  ];
  return [
    `default-src ${uniq(["'self'", plat, 'blob:', 'data:'])}`,
    `script-src ${uniq(["'self'", plat, 'blob:', 'data:', "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'"])}`,
    `worker-src ${uniq(["'self'", plat, 'blob:', 'data:'])}`,
    `style-src ${uniq(["'self'", plat, "'unsafe-inline'", 'blob:', 'data:'])}`,
    `font-src ${uniq(["'self'", plat, 'blob:', 'data:'])}`,
    `img-src ${uniq(["'self'", plat, 'blob:', 'data:', ...httpsDeclared])}`,
    `media-src ${uniq(["'self'", plat, 'blob:', 'data:', ...httpsDeclared])}`,
    `connect-src ${uniq(["'self'", plat, wsPlatform, 'blob:', 'data:', ...declared])}`,
    "frame-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'self'",
    `frame-ancestors ${uniq(frameAncestors)}`,
    "form-action 'self'",
  ].join('; ');
}

const TYPES = {
  html: TEXT_TYPE('text/html'), htm: TEXT_TYPE('text/html'), js: TEXT_TYPE('text/javascript'), mjs: TEXT_TYPE('text/javascript'), cjs: TEXT_TYPE('text/javascript'), css: TEXT_TYPE('text/css'),
  json: TEXT_TYPE('application/json'), webmanifest: 'application/manifest+json', importmap: 'application/importmap+json', map: 'application/json',
  txt: TEXT_TYPE('text/plain'), md: TEXT_TYPE('text/markdown'), xml: TEXT_TYPE('application/xml'), csv: TEXT_TYPE('text/csv'), ini: TEXT_TYPE('text/plain'), yaml: TEXT_TYPE('text/yaml'), yml: TEXT_TYPE('text/yaml'),
  ron: TEXT_TYPE('text/plain'), toml: TEXT_TYPE('text/plain'), svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', ico: 'image/x-icon',
  bmp: 'image/bmp', ktx: 'image/ktx', ktx2: 'image/ktx2', exr: 'image/x-exr',
  wasm: 'application/wasm', glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', mtl: 'model/mtl', stl: 'model/stl',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  flac: 'audio/flac', caf: 'audio/x-caf', mp4: 'video/mp4', webm: 'video/webm',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  wgsl: TEXT_TYPE('text/plain'), glsl: TEXT_TYPE('text/plain'), vert: TEXT_TYPE('text/plain'), frag: TEXT_TYPE('text/plain'), vs: TEXT_TYPE('text/plain'), fs: TEXT_TYPE('text/plain'),
};
export { TYPES as RUNTIME_TYPES };
/** The logical extension and transfer encoding of a requested file: Build/game.wasm.br is wasm, sent with
    Content-Encoding: br; archive/game.arcd0 is arcd. */
export function assetOf(path) {
  let name = String(path).split('/').pop() || '', encoding = null;
  const last = (n) => (n.match(/\.([a-z0-9_]+)$/i) || [])[1]?.toLowerCase() || '';
  const outer = last(name);
  if (outer === 'br' || outer === 'gz') { encoding = outer === 'br' ? 'br' : 'gzip'; name = name.slice(0, -(outer.length + 1)); }
  const ext = last(name).replace(/^(arcd|arci|dmanifest|projectc|der)\d+$/, '$1');
  return { ext, encoding };
}
// Added to the end of the preview's worker scripts (a request the browser marks Sec-Fetch-Dest: worker), so the creator's
// feedback pictures can show a canvas the game draws in a Web Worker: the page cannot read such a canvas, only the worker
// can. The helper notes the OffscreenCanvas objects the page hands over, says hello to the SDK (which hides that from the
// game, web/public/sdk/gcp.js), gets a private channel back, and on a request answers with a copy of each canvas, taken
// right after the worker's next draw call on it (a WebGL canvas holds its picture only until the frame is shown). It sees
// the game's messages before the game does but never changes them, and hides only its own channel's hello. Only on the
// preview, where pictures are taken; live games are served unchanged. At the end of the file, so line numbers in the
// game's errors stay as they are; a listener registered in the capturing phase still runs before the game's own.
export const WORKER_HELPER = `
;(function () {
  try {
    var G = self;
    if (G.__gcpw || typeof G.postMessage !== 'function' || typeof OffscreenCanvas !== 'function' || typeof WeakMap !== 'function') return;
    G.__gcpw = 1;
    var offs = [], ctxs = new WeakMap(), port = null, want = null;
    var gc = OffscreenCanvas.prototype.getContext;
    var calls = 0, got = 0, seen = [], hook = function () { var c = gc.apply(this, arguments); calls++; try { if (c) { got++; if (!ctxs.has(this)) { ctxs.set(this, c); seen.push(this); } } } catch (e) {} return c; };
    OffscreenCanvas.prototype.getContext = hook;
    function walk(v, out, b, d) {
      if (!v || typeof v !== 'object' || d > 4 || ++b.n > 300 || out.length > 8) return;
      if (v instanceof OffscreenCanvas) { out.push(v); return; }
      if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer || (typeof MessagePort === 'function' && v instanceof MessagePort) || (typeof ImageBitmap === 'function' && v instanceof ImageBitmap) || (typeof Blob === 'function' && v instanceof Blob) || v instanceof Date || v instanceof RegExp || (typeof Map === 'function' && v instanceof Map) || (typeof Set === 'function' && v instanceof Set)) return;
      if (Array.isArray(v)) { for (var i = 0; i < v.length && i < 64; i++) walk(v[i], out, b, d + 1); return; }
      var ks = Object.keys(v); for (var j = 0; j < ks.length && j < 64; j++) walk(v[ks[j]], out, b, d + 1);
    }
    var DRAW = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'clear'];
    var GLS = [G.WebGLRenderingContext, G.WebGL2RenderingContext].filter(Boolean);
    // a copy of the canvas: drawn into a 2D canvas, or, where the browser cannot draw a WebGL canvas that way, read back
    // from its frame (the frame is still there: this runs right after the game's draw call)
    function snap(c, max) {
      var w = c.width, h = c.height; if (!w || !h) return null;
      var k = Math.min(1, max / Math.max(w, h)), o = new OffscreenCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))), og = o.getContext('2d'), err = null;
      try { og.drawImage(c, 0, 0, o.width, o.height); if (!blank(og, o)) return o.transferToImageBitmap(); } catch (e) { err = e; }
      var g = ctxs.get(c), full = g && typeof g.readPixels === 'function' ? pixels(g, w, h) : null;
      if (!full) { if (err) throw err; return o.transferToImageBitmap(); }
      og.clearRect(0, 0, o.width, o.height); og.drawImage(full, 0, 0, o.width, o.height); return o.transferToImageBitmap();
    }
    // nothing at all drawn (every pixel clear): a browser that copies a WebGL canvas as empty
    function blank(og, o) { var d = og.getImageData(0, 0, o.width, o.height).data, step = Math.max(4, (d.length / 4096 | 0) * 4); for (var i = 3; i < d.length; i += step) if (d[i]) return false; return true; }
    function pixels(g, w, h) {
      var fb = g.getParameter(g.FRAMEBUFFER_BINDING), px = new Uint8Array(w * h * 4), row = w * 4;
      if (fb) g.bindFramebuffer(g.FRAMEBUFFER, null);
      try { g.readPixels(0, 0, w, h, g.RGBA, g.UNSIGNED_BYTE, px); } finally { if (fb) g.bindFramebuffer(g.FRAMEBUFFER, fb); }
      var full = new OffscreenCanvas(w, h), fg = full.getContext('2d'), id = fg.createImageData(w, h);
      for (var y = 0; y < h; y++) id.data.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
      fg.putImageData(id, 0, 0); return full;
    }
    // a browser can hand the game a different object for the same canvas than the one this helper saw in the message:
    // the canvas with a context, not seen in a message, of the same size
    function twin(c) { if (!c) return null; for (var i = 0; i < seen.length; i++) if (offs.indexOf(seen[i]) < 0 && seen[i].width === c.width && seen[i].height === c.height) return seen[i]; return null; }
    function reply(r) {
      if (want !== r) return; want = null; clearTimeout(r.t);
      for (var s = 0; s < r.saved.length; s++) r.saved[s][0][r.saved[s][1]] = r.saved[s][2];
      var frames = [], give = [], why = null;
      for (var i = 0; i < offs.length; i++) { var b = null; try { var oc = ctxs.has(offs[i]) ? offs[i] : twin(offs[i]); if (oc) b = snap(oc, r.max); else why = why || 'no context (calls ' + calls + ', contexts ' + got + ', seen ' + seen.length + ', canvases ' + offs.length + ')'; } catch (e) { why = why || String(e && e.message || e).slice(0, 160); } frames.push(b); if (b) give.push(b); }
      if (!offs.length) why = 'no canvas';
      try { port.postMessage({ cap: r.id, frames: frames, why: why }, give); } catch (e) { try { port.postMessage({ cap: r.id, frames: [], why: String(e && e.message || e).slice(0, 160) }); } catch (x) {} }
    }
    function needsDraw(c) { var g = ctxs.get(c) || ctxs.get(twin(c)), a = null; if (!g) return false; if (typeof G.GPUCanvasContext === 'function' && g instanceof G.GPUCanvasContext) return true; if (typeof g.getContextAttributes !== 'function') return false; try { a = g.getContextAttributes(); } catch (e) {} return !!a && !a.preserveDrawingBuffer; }
    function ask(e) {
      var d = e.data || {}; if (!d.cap) return;
      if (want) reply(want);
      var r = want = { id: d.cap, max: Math.max(64, Math.min(4096, +d.max || 1600)), saved: [], queued: false, t: 0 };
      if (!offs.some(needsDraw)) { reply(r); return; }
      GLS.forEach(function (GL) {
        DRAW.forEach(function (n) {
          var f = GL.prototype[n]; if (typeof f !== 'function') return;
          r.saved.push([GL.prototype, n, f]);
          GL.prototype[n] = function () {
            var out = f.apply(this, arguments);
            try { if (want === r && !r.queued && (offs.indexOf(this.canvas) >= 0 || seen.indexOf(this.canvas) >= 0) && !this.getParameter(this.FRAMEBUFFER_BINDING)) { r.queued = true; Promise.resolve().then(function () { reply(r); }); } } catch (x) {}
            return out;
          };
        });
      });
      // WebGPU: the frame is in the canvas from the queue submit that draws it until it is shown
      if (G.GPUQueue && typeof G.GPUQueue.prototype.submit === 'function') {
        var sub = G.GPUQueue.prototype.submit; r.saved.push([G.GPUQueue.prototype, 'submit', sub]);
        G.GPUQueue.prototype.submit = function () { var out = sub.apply(this, arguments); if (want === r && !r.queued) { r.queued = true; Promise.resolve().then(function () { reply(r); }); } return out; };
      }
      r.t = setTimeout(function () { reply(r); }, 800);
    }
    G.addEventListener('message', function (e) {
      var d = e.data;
      if (d && d.__gcpw === 2 && d.port) { e.stopImmediatePropagation(); if (!port) { port = d.port; port.onmessage = ask; } return; }
      try { var l = []; walk(d, l, { n: 0 }, 0); for (var i = 0; i < l.length; i++) if (offs.indexOf(l[i]) < 0) offs.push(l[i]); } catch (x) {}
    }, true);
    G.postMessage({ __gcpw: 1 });
  } catch (e) {}
})();
`;

const b64u = (buf) => { const u = new I.Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return I.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => { const b = I.atob(s.replace(/-/g, '+').replace(/_/g, '/')), u = new I.Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The payload of a play token signed for this game and environment, or null. A token past its end is null, unless
 * graceS is given: then a token that ended less than graceS ago comes back marked stale, and only the platform can say
 * whether its session goes on (renewedToken).
 */
export async function verifyPlayToken(token, key, gameId, envName, graceS = 0) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const k = await I.importKey('raw', I.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (!(await I.verify('HMAC', k, unb64u(sig), I.encode(body)))) return null;
    const raw = I.parse(I.decode(unb64u(body)));
    if (!raw || typeof raw !== 'object') return null;
    const p = I.own(raw), t = Date.now() / 1000;
    if (p.g !== gameId || p.e !== envName || !(p.x > t - graceS)) return null;
    if (!(p.x > t)) p.stale = true;
    return p;
  } catch { return null; }
}

// Play tokens last 30 minutes (src/routes/rt.ts) and the SDK renews them as they run out, but a token already sits in
// addresses the page resolved earlier: the /~t/<token>/ path of its <base>, its module scripts, its workers, a CSS file's
// url()s. Where the browser keeps no cookie for the game (third-party cookies refused), a level, a sound or a module
// loaded late in a long session still carries the first token. Such a stale token is taken for up to STALE_GRACE_S after
// it ended, and only while the platform still renews its session (signed in, not signed out, still owning a paid game,
// not a trial that ran out): so a refund or a sign-out stops new file reads within minutes, and a copied address stops
// working with the session it was copied from.
export const STALE_GRACE_S = 12 * 3600;
const RENEWED_MS = 5 * 60 * 1000, REFUSED_MS = 60 * 1000, UNREACHED_MS = 30 * 1000;
const renewals = new Map();
/** A fresh token for a stale one's session (a string), null when the platform refused it, undefined when it could not be
    reached. Answers are kept a few minutes per session, so a page loading many files asks once. */
export function renewedToken(env, token, p) {
  const key = `${p.g}:${p.e}:${p.s}:${p.u}`, t = Date.now(), hit = renewals.get(key);
  if (hit && hit.until > t) return hit.answer;
  if (renewals.size > 5000) renewals.clear();
  const entry = { until: t + UNREACHED_MS, answer: null };
  const h = new I.Headers();
  I.hSet(h, 'content-type', 'text/plain');
  entry.answer = platformFetch(env)(`${env.PLATFORM}/api/rt/renew`, I.nullObj({ method: 'POST', headers: h, body: I.stringify(I.nullObj({ t: token })), signal: AbortSignal.timeout(4000) }))
    .then(async (r) => {
      if (r.status === 401 || r.status === 402 || r.status === 409 || r.status === 404) { entry.until = Date.now() + REFUSED_MS; return null; }
      const j = r.ok ? await r.json() : null;
      if (j && typeof j.token === 'string') { entry.until = Date.now() + RENEWED_MS; return j.token; }
      return undefined;
    }, () => undefined);
  renewals.set(key, entry);
  return entry.answer;
}
/** Whether a token verified with the grace may be used: a current one always, a stale one while its session is renewed. */
async function current(env, token, p) {
  if (!p) return false;
  if (!p.stale) return true;
  // only a clear renewal: with the platform out of reach a stale token opens nothing (a fresh one still does)
  return typeof (await renewedToken(env, token, p)) === 'string';
}
export async function signPlayToken(payload, key) {
  const body = b64u(I.encode(I.stringify(I.nullObj(payload))));
  const k = await I.importKey('raw', I.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return body + '.' + b64u(await I.sign('HMAC', k, I.encode(body)));
}

// Calls to the platform use the fetch captured before the game's code ran. Tests hand in their own through env (the env
// object belongs to the runtime; game code never receives it, so it cannot set this). Only an own property counts: a
// getter the game's code put on Object.prototype must never run with `this` set to the runtime's env.
const platformFetch = (env) => (I.hasOwn(env, '__testFetch') && typeof env.__testFetch === 'function' ? env.__testFetch : ownFetch);

// The request headers a file read passes on, so ranges and revalidation work the same through the platform.
const READ_HEADERS = ['range', 'if-none-match', 'if-match', 'if-modified-since', 'if-unmodified-since'];
/**
 * Reads one file of this version's bundle (path relative to the bundle root). Returns an object shaped like an R2
 * object (body, size, httpEtag, httpMetadata, range, text()), an object without a body for a conditional request that
 * matched (304) or failed a precondition (412), or null when there is no such file. A FILES binding is only ever present
 * in the local driver and tests; a deployed game Worker reads through the platform, which only opens this game's own files.
 */
// Debug source maps (<name>.js.map, .css.map, precompressed too) are the original source when they carry sourcesContent:
// never served to players, only to the game's owner in the preview (src/player-build.js keeps the same pattern).
export const DEBUG_MAP = /\.(?:m?js|cjs|css)\.map(?:\.(?:gz|br))?$/i;
// Source maps under another name (game.wasm.map, main.ts.map), found by their content at deploy (manifest.debugMaps,
// audit 2026-12-06 F-05): held back the same way. Parsed once per manifest.
let mapsOf = { manifest: null, set: new Set() };
function debugMapsOf(env) {
  if (mapsOf.manifest !== env.MANIFEST) {
    let set = new Set();
    try { const m = I.parse(env.MANIFEST || '{}'); if (m && Array.isArray(m.debugMaps)) set = new Set(m.debugMaps.filter((p) => typeof p === 'string')); } catch { /* none */ }
    mapsOf = { manifest: env.MANIFEST, set };
  }
  return mapsOf.set;
}
// The files this version serves as player copies (minified, or without inline source maps; src/player-build.js): read from the
// player copies instead of the files as uploaded. Parsed once per manifest.
let copiesOf = { manifest: null, set: new Set() };
function playerCopies(env) {
  if (copiesOf.manifest !== env.MANIFEST) {
    let set = new Set();
    try { const m = I.parse(env.MANIFEST || '{}'); if (m && m.min && Array.isArray(m.min.files)) set = new Set(m.min.files.map((f) => f && f.path)); } catch { /* none */ }
    copiesOf = { manifest: env.MANIFEST, set };
  }
  return copiesOf.set;
}

function parseHttpDate(v) {
  const s = String(v || '').trim();
  if (!s || /^\d+$/.test(s)) return undefined;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

function parseEtags(v) {
  const s = String(v || '').trim();
  if (!s) return [];
  return s.match(/(?:[Ww]\/)?"[^"]*"|\*|[^\s,]+/g) || [];
}

function readOptions(h) {
  const out = {};
  const tag = (v) => { const t = String(v || '').trim(); return !t || t === '*' ? '' : t.replace(/^[Ww]\//, '').replace(/^"|"$/g, ''); };
  const ifNoneMatch = I.hGet(h, 'if-none-match'), ifMatch = I.hGet(h, 'if-match');
  const noneItems = parseEtags(ifNoneMatch), matchItems = parseEtags(ifMatch);
  const none = noneItems.length === 1 && noneItems[0] !== '*' ? tag(noneItems[0]) : '';
  const match = matchItems.length === 1 && matchItems[0] !== '*' && !/^[Ww]\//.test(matchItems[0]) ? tag(matchItems[0]) : '';
  const hasNone = String(ifNoneMatch || '').trim() !== '', hasMatch = String(ifMatch || '').trim() !== '';
  const modSince = hasNone ? undefined : parseHttpDate(I.hGet(h, 'if-modified-since'));
  const unmodSince = hasMatch ? undefined : parseHttpDate(I.hGet(h, 'if-unmodified-since'));
  if (none || match || modSince || unmodSince) {
    out.onlyIf = {
      ...(none ? { etagDoesNotMatch: none } : {}),
      ...(match ? { etagMatches: match } : {}),
      ...(modSince ? { uploadedAfter: modSince } : {}),
      ...(unmodSince ? { uploadedBefore: unmodSince } : {}),
      ...(modSince || unmodSince ? { secondsGranularity: true } : {}),
    };
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(I.hGet(h, 'range') || '').trim());
  if (m && (m[1] || m[2])) {
    if (!m[1]) out.range = { suffix: Number(m[2]) };
    else out.range = m[2] ? { offset: Number(m[1]), length: Math.max(0, Number(m[2]) - Number(m[1]) + 1) } : { offset: Number(m[1]) };
  }
  return out;
}

function conditionalStatus(h, obj) {
  const curRaw = String(obj.httpEtag ?? obj.etag ?? '').trim();
  const isWeak = (s) => /^[Ww]\//.test(s);
  const strongTag = (s) => (isWeak(s) ? null : s.replace(/^"|"$/g, ''));
  const weakTag = (s) => s.replace(/^[Ww]\//, '').replace(/^"|"$/g, '');
  const uploadedMs = obj.uploaded instanceof Date ? obj.uploaded.getTime()
    : typeof obj.uploaded === 'number' ? obj.uploaded
    : typeof obj.uploaded === 'string' ? Date.parse(obj.uploaded)
    : NaN;
  const uploadedSec = Number.isFinite(uploadedMs) ? Math.floor(uploadedMs / 1000) : NaN;

  const ifMatch = String(I.hGet(h, 'if-match') || '').trim();
  if (ifMatch) {
    const items = parseEtags(ifMatch);
    if (!items.includes('*')) {
      const cur = curRaw ? strongTag(curRaw) : null;
      const matched = cur !== null && items.some((item) => strongTag(item) === cur);
      if (!matched) return 412;
    }
  } else {
    const unmod = parseHttpDate(I.hGet(h, 'if-unmodified-since'));
    if (unmod && Number.isFinite(uploadedSec) && uploadedSec > Math.floor(unmod.getTime() / 1000)) {
      return 412;
    }
  }

  const ifNoneMatch = String(I.hGet(h, 'if-none-match') || '').trim();
  if (ifNoneMatch) {
    const items = parseEtags(ifNoneMatch);
    if (items.includes('*')) return 304;
    if (curRaw) {
      const cur = weakTag(curRaw);
      if (items.some((item) => weakTag(item) === cur)) return 304;
    }
    return null;
  }

  const mod = parseHttpDate(I.hGet(h, 'if-modified-since'));
  if (mod && Number.isFinite(uploadedSec) && uploadedSec <= Math.floor(mod.getTime() / 1000)) {
    return 304;
  }

  return null;
}

function preconditionStatus(h, obj) {
  return conditionalStatus(h, obj) === 412 ? 412 : 304;
}

async function readFile(env, path, request, copy = false) {
  if (I.hasOwn(env, 'FILES') && env.FILES) {
    const key = (copy ? String(env.PREFIX).replace(/^v\//, 'pv/') : env.PREFIX) + path;
    if (!request) return env.FILES.get(key);
    const opts = readOptions(request.headers);
    try { return await env.FILES.get(key, opts); }
    catch (e) {
      if (!opts.onlyIf && !opts.range) throw e;
      console.warn('file read retried without conditions', key, String((e && e.message) || e));
      return env.FILES.get(key);
    }
  }
  const headers = I.own({ 'x-gcp-game': env.GAME_ID, 'x-gcp-env': env.ENV, 'x-gcp-key': env.STORE_KEY || '' });
  if (request) for (const h of READ_HEADERS) { const v = I.hGet(request.headers, h); if (v) headers[h] = v; }
  const enc = path.split('/').map((s) => encodeURIComponent(s)).join('/');
  const r = await platformFetch(env)(`${env.PLATFORM}/api/rt/file/${encodeURIComponent(env.VERSION)}/${enc}${copy ? '?copy=player' : ''}`, I.nullObj({ method: 'GET', headers }));
  if (r.status === 404) return null;
  const etag = r.headers.get('etag') || '', size = Number(r.headers.get('x-gcp-size')) || 0;
  const base = { size, httpEtag: etag, httpMetadata: { contentType: r.headers.get('x-gcp-type') || undefined } };
  if (r.status === 304 || r.status === 412) return { ...base, status: r.status };
  if (!r.ok) throw new Error(`file read failed: ${r.status}`);
  const cr = /^bytes (\d+)-(\d+)\//.exec(r.headers.get('content-range') || '');
  return { ...base, body: r.body, range: cr ? { offset: Number(cr[1]), length: Number(cr[2]) - Number(cr[1]) + 1 } : undefined, text: () => r.text() };
}

function cookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}

function gate(env) {
  const link = `${env.PLATFORM}/g/${encodeURIComponent(env.SLUG)}?play=1`;
  // Opened by itself (a bookmark, a shared link, a reload after the session ended): straight on to the game's page, which
  // starts it at once for whoever is signed in there (or asks them to sign in first). Inside the platform's player, the page around the
  // game is told instead, so it can start a fresh session for the right account.
  const go = `try{if(window.top===window)location.replace(${JSON.stringify(link).replace(/</g, '\\u003c')});else parent.postMessage({gcp:'session_ended',reason:'expired'},'*')}catch(e){}`;
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${esc(env.TITLE)}</title>
<style>html,body{height:100%;margin:0;background:#0b0d0f;color:#e8e4da;font:15px/1.5 system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif}
main{height:100%;display:grid;place-items:center;text-align:center;padding:24px}h1{font-size:28px;margin:0 0 8px}p{color:rgba(232,228,218,.64);margin:0 0 20px}
a{display:inline-block;background:#ffb347;color:#1b1203;font-weight:700;text-decoration:none;padding:11px 20px;border-radius:10px}</style>
<main><div><h1>${esc(env.TITLE)}</h1><p>This game is played from its page on the platform.</p><a href="${esc(link)}" target="_top">Play on the game page</a></div></main><script>${go}</script>`,
    { status: 401, headers: { 'content-type': TYPES.html, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', ...isolationHeaders(env, true) } });
}

/**
 * Asks the platform whether a token this origin kept in a cookie is still bound to the player it names (the player may
 * have signed out or switched accounts since). Only a clear "no" refuses; if the platform cannot be reached the page is
 * served and every service call is checked there anyway.
 */
async function stillBound(env, token) {
  try {
    const h = new I.Headers();
    I.hSet(h, 'content-type', 'text/plain');
    const r = await platformFetch(env)(`${env.PLATFORM}/api/rt/check`, I.nullObj({ method: 'POST', headers: h, body: I.stringify(I.nullObj({ t: token })), signal: AbortSignal.timeout(2500) }));
    return r.status !== 401 && r.status !== 402;
  } catch { return true; }
}

// A free-trial session's files are served only while the platform still counts the session (review 2026-12-20 F1): once
// the page closed it, or a newer trial session replaced it, its token opens nothing more, though it is signed until the
// trial's end. Unlike stillBound this fails closed: only a clear yes from the platform serves a trial's file, so a slow
// or unreachable check never lets a closed session load more of a paid game. A yes is kept TRIAL_OPEN_MS per session; a
// refusal is kept for good (a closed session never reopens under the same token); no answer is not kept, so the next
// file asks again.
const TRIAL_OPEN_MS = 15 * 1000;
const trialChecks = new Map();
export function trialStillOpen(env, token, p) {
  const key = `${p.g}:${p.e}:${p.s}:${p.u}`, t = Date.now(), hit = trialChecks.get(key);
  if (hit && (hit.refused || hit.until > t)) return hit.answer;
  if (trialChecks.size > 5000) trialChecks.clear();
  const entry = { until: t + TRIAL_OPEN_MS, refused: false, answer: null };
  const h = new I.Headers();
  I.hSet(h, 'content-type', 'text/plain');
  entry.answer = platformFetch(env)(`${env.PLATFORM}/api/rt/check`, I.nullObj({ method: 'POST', headers: h, body: I.stringify(I.nullObj({ t: token })), signal: AbortSignal.timeout(2500) }))
    .then((r) => {
      if (r.status === 200) return true;
      if (r.status === 401 || r.status === 402) entry.refused = true; else trialChecks.delete(key);
      return false;
    }, () => { trialChecks.delete(key); return false; });
  trialChecks.set(key, entry);
  return entry.answer;
}

function tokenCookie(token, base, secure, maxAge) {
  // Over HTTPS the cookie is __Host- prefixed: games on one games domain are same-site with each other, and the prefix
  // stops one game from planting or shadowing another game's token cookie with Domain=<games domain>.
  return secure
    ? `__Host-gcp_t=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`
    : `gcp_t=${token}; Path=${base || '/'}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
}

// Import maps are frozen with the platform origin of the day they were built. When the platform moved (its old
// workers.dev address is switched off), platform-hosted modules (/vendor/, /kits/) must follow it or the game never loads.
const PLATFORM_PATH = /^\/(vendor|kits)\//;
function rehome(imports, platform, target = platform) {
  let p, t;
  try { p = new URL(platform); } catch { return imports; }
  try { t = new URL(target); } catch { t = p; }
  const out = {};
  for (const [k, v] of Object.entries(imports || {})) {
    let u = null;
    try { u = typeof v === 'string' ? new URL(v) : null; } catch { /* relative or bare: leave it */ }
    const platformHosted = u && PLATFORM_PATH.test(u.pathname)
      && (u.origin === p.origin || /^game-creator-platform\.[a-z0-9-]+\.workers\.dev$/i.test(u.hostname) || u.hostname === 'www.' + p.hostname);
    out[k] = platformHosted && u.origin !== t.origin ? t.origin + u.pathname + u.search : v;
  }
  return out;
}

const FONT_FILE = /\.(woff2|woff|ttf|otf)$/i;
/** The fonts a game page loads up front (the FONTS binding, from the version's file list): its font files, woff2 only
    when it has any, none from server code, at most 8 and 1.5 MB together, smallest first. A big font (a whole CJK face)
    is left to load when the game asks for it, so the page is never held back by it. */
export function fontPreloads(files) {
  let all = [];
  try { all = JSON.parse(files || '[]'); } catch { all = []; }
  if (!Array.isArray(all)) return [];
  all = all.filter((f) => f && typeof f.path === 'string' && FONT_FILE.test(f.path) && !/^(server|shared)\//.test(f.path) && !f.path.includes('..'));
  const woff2 = all.filter((f) => /\.woff2$/i.test(f.path));
  const pick = (woff2.length ? woff2 : all).filter((f) => (+f.size || 0) <= 600_000).sort((a, b) => (+a.size || 0) - (+b.size || 0) || a.path.localeCompare(b.path));
  const out = []; let bytes = 0;
  for (const f of pick) { if (out.length >= 8 || bytes + (+f.size || 0) > 1_500_000) break; out.push(f.path); bytes += +f.size || 0; }
  return out;
}

/** Where the version's fonts are served from, as this page will ask for them (the FONTS binding holds the bundle paths
    fontPreloads chose). */
function fontHrefs(env, base) {
  let list = [];
  try { list = JSON.parse(env.FONTS || '[]'); } catch { list = []; }
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p && !p.includes('..')).slice(0, 8).map((p) => `${base}/${encodeURI(p.replace(/^\/+/, ''))}`) : [];
}

/** The engine adapters an export that never calls GCP.ready() gets (manifest.engine.autoAdapt, set at deploy): the shared
    part, then the engine's own hooks where there are any (web/public/sdk/adapters/). They run before the engine's scripts. */
export const ADAPTERS = ['unity', 'godot', 'cocos', 'construct', 'defold', 'gamemaker', 'playcanvas'];
export function adapterScripts(engine, platform) {
  if (!engine || !engine.autoAdapt) return '';
  const own = ADAPTERS.includes(engine.id) ? `<script src="${platform}/sdk/adapters/${engine.id}.js"></script>` : '';
  return `<script src="${platform}/sdk/adapters/generic-webgl.js"></script>${own}`;
}

/** The folder of a page path, with its slashes: '/index.html' → '/', '/sub/game.html' → '/sub/'. */
function dirOf(path) { const p = String(path || '/'); return p.slice(0, p.lastIndexOf('/') + 1) || '/'; }

function inject(html, env, auth, token, base, page = '/', reqOrigin = '') {
  const plat = env.PLATFORM_SAME_ORIGIN === '1' && reqOrigin ? reqOrigin : env.PLATFORM;
  const manifest = JSON.parse(env.MANIFEST || '{}');
  if (manifest.imports) manifest.imports = rehome(manifest.imports, env.PLATFORM, plat);
  const isVerify = auth.k === 'verify';
  const cfg = {
    api: plat, sites: framers(env), token, gameId: env.GAME_ID, slug: env.SLUG, title: env.TITLE, version: Number(env.VERSION), env: env.ENV, base,
    player: { id: auth.u, name: auth.n, guest: String(auth.u).startsWith('guest_') }, kind: isVerify ? 'player' : auth.k, session: auth.s,
  };
  // An engine export sees its address without the play token (the SDK's stable-url fix); the token path goes in <base>,
  // so every relative address still carries it. Only when the page has no <base> of its own (the first one wins).
  const engine = manifest.engine && typeof manifest.engine.id === 'string' ? manifest.engine.id : null;
  const tokenBase = engine && /\/~t\/[^/]+$/.test(base) && !/<base[\s>]/i.test(html) ? `${base}${dirOf(page)}` : null;
  if (engine) cfg.engine = engine;
  // The game's fonts start downloading with the page instead of when its code first draws text, and the SDK keeps the
  // page out of sight until they are in (the runtime's font-ready fix), so a loading screen is never drawn in a stand-in
  // font first and then again in the game's own once it arrives.
  const fonts = fontHrefs(env, base);
  if (fonts.length) cfg.fonts = fonts;
  const vCap = isVerify ? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('') : '';
  let head = (tokenBase ? `<base href="${esc(tokenBase)}">` : '') + fonts.map((h) => `<link rel="preload" as="font" href="${esc(h)}" crossorigin data-gcp-font>`).join('')
    + `<script>window.__GCP_CONFIG=${JSON.stringify(cfg).replace(/</g, '\\u003c')}${vCap ? `;window.__GCP_V=${JSON.stringify(vCap)}` : ''}</script><script src="${plat}/sdk/gcp.js"${vCap ? ` data-v="${vCap}"` : ''}></script>`
    + adapterScripts(manifest.engine, plat);
  // One import map for the whole page. If the game wrote its own, leave it alone (browsers only honour the first).
  if (manifest.imports && Object.keys(manifest.imports).length && !/<script[^>]+type=["']importmap["']/i.test(html)) {
    head += `<script type="importmap">${JSON.stringify({ imports: manifest.imports }).replace(/</g, '\\u003c')}</script>`;
  }
  const m = html.match(/<head[^>]*>/i);
  if (m) return html.slice(0, m.index + m[0].length) + head + html.slice(m.index + m[0].length);
  const d = html.match(/<!doctype[^>]*>/i);
  return d ? html.slice(0, d.index + d[0].length) + head + html.slice(d.index + d[0].length) : head + html;
}

// A small client for the platform's game data service, handed to the game's server code. It authenticates with
// STORE_KEY, which is only good for this game's store in this environment (never PLAY_KEY, which signs play tokens), and
// it goes through the captured fetch, so server code that replaced globalThis.fetch never sees the key.
// `caller` is the play token of the player whose request this is (or ''): the platform counts the store calls against that
// session (audit 2026-12-06 M-03) and takes it as the default player of env.leaderboard, env.stats and env.achievements.
// `ip` is the address the request came from: the platform also counts calls per network (audit 2026-12-06 F-02).
const gameHeaders = (env, caller, ip = '') => {
  const h = new I.Headers();
  I.hSet(h, 'content-type', 'application/json');
  I.hSet(h, 'x-gcp-game', env.GAME_ID);
  I.hSet(h, 'x-gcp-env', env.ENV);
  I.hSet(h, 'x-gcp-key', env.STORE_KEY || '');
  if (caller) I.hSet(h, 'x-gcp-play', caller);
  if (ip) I.hSet(h, 'x-gcp-ip', ip);
  return h;
};
function storeClient(env, caller = '', ip = '') {
  const call = async (op, body) => {
    const r = await platformFetch(env)(`${env.PLATFORM}/api/rt/server-store`, I.nullObj({ method: 'POST', headers: gameHeaders(env, caller, ip), body: I.stringify(I.nullObj({ op, ...body })) }));
    if (!r.ok) throw new Error(`store ${op} failed: ${r.status}`);
    return r.json();
  };
  return {
    get: async (key, opts = {}) => (await call('get', { key, player: opts.player || '' })).value,
    // with { ifMatch }: written only while the key still holds that value (null: only while it does not exist); true
    // when written, false when another request changed it first (read it again and decide again)
    set: async (key, value, opts = {}) => {
      if (!I.hasOwn(opts, 'ifMatch')) { await call('set', { key, value, player: opts.player || '' }); return true; }
      return (await call('set', { key, value, player: opts.player || '', ifMatch: opts.ifMatch === undefined ? null : opts.ifMatch })).written === true;
    },
    delete: async (key, opts = {}) => { await call('delete', { key, player: opts.player || '' }); },
    list: async (prefix = '', opts = {}) => (await call('list', { prefix, player: opts.player || '' })).keys,
  };
}

// Leaderboards, stats and achievements written by the game's server code, after it checked the run (audit 2026-12-06
// H-02; src/server-services.js). Boards, stats and achievements gcp.json "services" declares server-only are written here
// and nowhere else. opts.player: another player of this game (default: the player whose request this is).
class ServiceError extends Error {
  constructor(status, j) { super((j && j.error) || `failed: ${status}`); this.status = status; this.code = j && j.code; }
}
function servicesClient(env, caller = '', ip = '') {
  const call = async (op, body) => {
    const r = await platformFetch(env)(`${env.PLATFORM}/api/rt/server-services`, I.nullObj({ method: 'POST', headers: gameHeaders(env, caller, ip), body: I.stringify(I.nullObj({ op, ...body })) }));
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new ServiceError(r.status, j);
    return j;
  };
  const who = (opts) => (opts && opts.player ? String(opts.player) : '');
  const stat = (op) => (name, value, opts = {}) => call('stat', { stat: op, name, value, player: who(opts) });
  return {
    leaderboard: {
      // submit(board, score, { player, order: 'asc' for lowest-wins on a new board }) -> { ok, best, verified: true, daily? }
      submit: (board, score, opts = {}) => call('score', { board, score, order: opts.order === 'asc' ? 'asc' : 'desc', player: who(opts) }),
    },
    stats: { add: stat('add'), set: stat('set'), max: stat('max'), min: stat('min'), get: (name, opts = {}) => call('stat', { stat: 'get', name, player: who(opts) }) },
    achievements: { unlock: (ids, opts = {}) => call('unlock', { ids, player: who(opts) }) },
  };
}

/** Asks the platform whether this caller may run the game's server code now (per-player limits, audit 2026-12-06 M-03),
    and whether its token's session is still bound to its player (F-07): { limited, unbound }. Only a clear 429 refuses:
    if the platform cannot be reached, the store calls are still limited and checked there. */
async function serverCallCheck(env, caller, ip) {
  if (!env.STORE_KEY || !env.PLATFORM) return { limited: false, unbound: false };
  try {
    const r = await platformFetch(env)(`${env.PLATFORM}/api/rt/server-call`, I.nullObj({ method: 'POST', headers: gameHeaders(env, caller, ip), signal: AbortSignal.timeout(2500) }));
    return { limited: r.status === 429, unbound: !!caller && r.headers.get('x-gcp-unbound') === '1' };
  } catch { return { limited: false, unbound: false }; }
}

/** True for any request path that names a file under the bundle's server/ folder. */
export function isServerPath(path) {
  const parts = [];
  for (const seg of String(path).split('/')) { if (!seg || seg === '.') continue; if (seg === '..') parts.pop(); else parts.push(seg); }
  return parts[0] === 'server';
}

export async function handle(request, env, ctx, base = '') {
  env = I.own(env);
  const url = new I.URL(request.url);
  let path;
  // Files are stored under composed names (NFC, src/asset-path.js); a page written on a Mac may ask with the decomposed
  // spelling of the same name (é as e + accent, Hangul as its parts), which is the same file.
  try { path = (decodeURIComponent(url.pathname.slice(base.length)) || '/').normalize('NFC'); } catch { return new Response('Bad path', { status: 400 }); }
  if (path.includes('..') || path.includes('\0')) return new Response('Bad path', { status: 400 });
  if (path === '/__gcp/health' || path === '/__gcp/match/health') return Response.json({ ok: true, game: env.GAME_ID, version: Number(env.VERSION), env: env.ENV });
  if (path === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
    return new Response(request.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-robots-tag': 'noindex, nofollow' },
    });
  }

  // The play token also travels in the path: /~t/<token>/index.html, and so in every relative address the page, its
  // scripts, workers and stylesheets resolve from there. The game is framed by the platform's page on another site, and
  // browsers that refuse third-party cookies (Safari on iPhone and iPad, some versions even with Partitioned) never send
  // the cookie below, so without this every file after the page itself was refused and the game never started.
  let pathToken = null; const root = base;
  const tm = path.match(/^\/~t\/([A-Za-z0-9_.-]{16,4096})(\/.*)?$/);
  if (tm) { pathToken = tm[1]; path = tm[2] || '/'; base = base + '/~t/' + pathToken; }
  // A browser says who made it send a request (Sec-Fetch-Site). The token cookie counts only for this game's own requests
  // (or one the player typed or bookmarked): another game on the games domain, or any other site, can make the browser
  // send it, and must never act or read as the player with it. Requests without the header come from outside a browser,
  // where nobody holds the player's cookie but the player.
  const site = I.hGet(request.headers, 'sec-fetch-site');
  const ownSite = !site || site === 'same-origin' || site === 'none';
  const fromUrl = I.spGet(url.searchParams, 'gcp_t'), fromCookie = ownSite ? cookie(request, url.protocol === 'https:' ? '__Host-gcp_t' : 'gcp_t') : null;
  // A path token stops working when it expires; a renewed one the SDK handed over may be in the cookie (where cookies work).
  const token = fromUrl || (pathToken && (fromCookie === pathToken || !fromCookie || await verifyPlayToken(pathToken, env.PLAY_KEY, env.GAME_ID, env.ENV)) ? pathToken : fromCookie || pathToken);
  // The SDK hands over a renewed token so a reload later in a long session still opens (POST, same origin, signed token only).
  if (path === '/__gcp/token' && request.method === 'POST') {
    const next = String(await request.text().catch(() => '')).trim(), ok = await verifyPlayToken(next, env.PLAY_KEY, env.GAME_ID, env.ENV);
    // the one this origin holds may have run out while the page slept: the new one is checked in full, this one only for who it is
    const cur = await verifyPlayToken(token, env.PLAY_KEY, env.GAME_ID, env.ENV, STALE_GRACE_S);
    // only a token for the same player and session as the one this origin already holds: a page cannot swap players
    if (!ok || !cur || ok.u !== cur.u || ok.s !== cur.s) return Response.json({ ok: false }, { status: 400, headers: { 'cache-control': 'no-store' } });
    return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store', 'set-cookie': tokenCookie(next, root, url.protocol === 'https:', Math.max(60, Math.floor(ok.x - Date.now() / 1000))) } });
  }
  if (path === '/__gcp/match') return matchRoute(request, env, url);
  if (path.startsWith('/api/')) {
    const userServer = await getUserServer();
    if (!userServer || typeof userServer.fetch !== 'function') return Response.json({ error: 'This game has no server code.' }, { status: 404 });
    // The game's server code is only for the game's own page: a call another game or site made a player's browser send
    // is refused before the creator's code runs, whatever it carries.
    const origin = I.hGet(request.headers, 'origin');
    if (!ownSite || (origin && origin !== url.origin)) return Response.json({ error: 'Calls from other sites are refused.' }, { status: 403, headers: { 'cache-control': 'no-store' } });
    // Only a token the caller names (GCP.server's x-gcp-token header, or the address) says who the player is, never the
    // cookie: a cookie is sent by the browser whoever asked it to.
    const asker = I.hGet(request.headers, 'x-gcp-token') || fromUrl || pathToken;
    let auth = await verifyPlayToken(asker, env.PLAY_KEY, env.GAME_ID, env.ENV, STALE_GRACE_S);
    if (auth && !(await current(env, asker, auth))) auth = null;
    let caller = auth ? asker : '';
    const ip = I.hGet(request.headers, 'cf-connecting-ip') || '';
    // limited per player before any of the creator's code runs: one player cannot use up the game's allowance
    const check = await serverCallCheck(env, caller, ip);
    if (check.limited) return Response.json({ error: 'Too many calls. Slow down and try again in a minute.', code: 'rate_limited' }, { status: 429, headers: { 'retry-after': '60', 'cache-control': 'no-store' } });
    // a token whose session ended (signed out, refunded, banned) is nobody's: the request runs as one without a player
    if (check.unbound) { auth = null; caller = ''; }
    const services = servicesClient(env, caller, ip);
    const safeEnv = { GAME: { id: env.GAME_ID, slug: env.SLUG, version: Number(env.VERSION), env: env.ENV }, player: auth ? { id: auth.u, name: auth.n, guest: String(auth.u).startsWith('guest_') } : null, store: storeClient(env, caller, ip), leaderboard: services.leaderboard, stats: services.stats, achievements: services.achievements };
    const cleanUrl = new I.URL(url.href);
    if (tm) cleanUrl.pathname = (root || '') + path;
    const sp = new I.URLSearchParams(cleanUrl.search);
    I.spDel(sp, 'gcp_t');
    const qs = I.spStr(sp);
    cleanUrl.search = qs ? '?' + qs : '';
    const cleanHeaders = new I.Headers();
    I.hEach(request.headers, (v, k) => {
      const lk = String(k).toLowerCase();
      if (lk !== 'x-gcp-token' && lk !== 'cookie') I.hSet(cleanHeaders, k, v);
    });
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body != null;
    const cleanInit = I.nullObj(hasBody ? { method: request.method, headers: cleanHeaders, body: request.body, duplex: 'half' } : { method: request.method, headers: cleanHeaders });
    const cleanReq = new I.Request(cleanUrl.href, cleanInit);
    try { return await userServer.fetch(cleanReq, safeEnv, ctx); }
    catch (e) {
      // Marked so the verifier reports it as the game's server code failing, not as a missing file. A preview also says where.
      const where = env.ENV === 'preview' ? String(e && e.stack || '').split('\n').slice(1, 4).map((l) => l.trim()).filter(Boolean) : [];
      return Response.json({ error: 'Game server error', message: String(e && e.message || e), ...(where.length ? { stack: where } : {}) }, { status: 500, headers: { 'x-gcp-server-error': '1' } });
    }
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  // The game's server code (server/ in the bundle) runs here and is never served as a file: it may hold logic or data the
  // creator does not want players to read. Checked on the storage key, so '//server/…' or '/./server/…' cannot get around it.
  if (isServerPath(path)) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  const asked = path;
  if (path.endsWith('/')) path += 'index.html';
  const ext = (path.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  const rel = path.slice(1);

  if (ext === 'html' || ext === 'htm') {   // a page, whichever way its name is written: it gets the runtime and the sign-in gate
    const auth = await verifyPlayToken(token, env.PLAY_KEY, env.GAME_ID, env.ENV, STALE_GRACE_S);
    if (!auth) return gate(env);
    // A page opened again (a reload, a second page of the game) with a token that has run out: on with a fresh one, in
    // the address and the cookie, while the platform renews the session; the game page's prompt otherwise.
    if (auth.stale) {
      const fresh = await renewedToken(env, token, auth);
      if (typeof fresh !== 'string') return gate(env);
      const q = new URLSearchParams(url.search); q.delete('gcp_t');
      const to = `${root}/~t/${fresh}${encodeURI(asked)}${q.toString() ? '?' + q : ''}`;
      const life = (await verifyPlayToken(fresh, env.PLAY_KEY, env.GAME_ID, env.ENV))?.x - Date.now() / 1000;
      return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': tokenCookie(fresh, root, url.protocol === 'https:', Math.max(60, Math.floor(life || 60))), ...isolationHeaders(env, true) } });
    }
    // A token from the address bar was signed a moment ago for this launch. One kept in this origin's cookie (a reload, a
    // second page of the game) may be from before the player signed out or switched accounts: the platform decides.
    // A guest's token is checked every time, even fresh from the address bar: guest play exists only while the platform
    // allows it, and a link handed out before "Require login to play" was switched on must not open the game.
    const guest = String(auth.u).startsWith('guest_');
    if ((guest || !fromUrl) && auth.k !== 'verify' && !(await (auth.tr ? trialStillOpen(env, token, auth) : stillBound(env, token)))) return gate(env);
    const secure = url.protocol === 'https:';
    // A launch (?gcp_t=) moves to the address that carries the token, so the page's own files load without the cookie.
    // The cookie is still set for browsers that keep it (a renewed token reaches later loads that way).
    if (fromUrl) {
      const q = new URLSearchParams(url.search); q.delete('gcp_t');
      const to = `${root}/~t/${fromUrl}${encodeURI(asked)}${q.toString() ? '?' + q : ''}`;
      // a frame of an isolated page refuses a step without the isolation headers, the redirect included
      return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': tokenCookie(fromUrl, root, secure, Math.max(60, Math.floor(auth.x - Date.now() / 1000))), ...isolationHeaders(env, true) } });
    }
    // a page with an inline source map in its own <script> or <style> is served from its player copy (src/player-build.js)
    const obj = await readFile(env, rel, null, playerCopies(env).has(rel));
    if (!obj || typeof obj.text !== 'function') return new Response('Not found', { status: 404 });
    const headers = new Headers({
      'content-type': TYPES.html, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      // Its own agent cluster, so Chrome gives the game a process of its own even though the platform page that frames it
      // is on the same site (both on <account>.workers.dev): a game busy loading no longer freezes the page around it.
      'origin-agent-cluster': '?1',
      // the platform's own sites may frame it, and network/form targets stay restricted to platform + declared origins
      'content-security-policy': gameCsp(env),
      // The token lives only as long as it is valid; the address-bar copy is removed by the SDK and never sent on.
      'set-cookie': tokenCookie(token, root, secure, Math.max(60, Math.floor(auth.x - Date.now() / 1000))),
      'referrer-policy': 'strict-origin-when-cross-origin',
      ...isolationHeaders(env, true),
    });
    return new Response(inject(await obj.text(), env, auth, token, base, encodeURI(path), url.origin), { headers });
  }

  // Every other file needs the same play token as the page (the page's cookie comes along with its own requests), so a
  // paid game's code and assets cannot be fetched without a session, and a trial that ended stops loading them.
  const fileAuth = await verifyPlayToken(token, env.PLAY_KEY, env.GAME_ID, env.ENV, STALE_GRACE_S);
  if (!(await current(env, token, fileAuth)) || (fileAuth.tr && !(await trialStillOpen(env, token, fileAuth)))) return new Response('A play session is needed.', { status: 401, headers: { 'cache-control': 'no-store' } });
  if ((DEBUG_MAP.test(rel) || debugMapsOf(env).has(rel)) && !(env.ENV === 'preview' && fileAuth.k === 'owner')) return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  const copy = playerCopies(env).has(rel);
  const asset = assetOf(path);
  // a worker script of the preview: whole, with the feedback-picture helper at its end (see WORKER_HELPER). The browser
  // marks a worker's script Sec-Fetch-Dest: worker; the SDK also adds ?__gcpw=1 to the scripts the page starts workers
  // with, for browsers that leave the header out. Never a precompressed file (text added to a compressed stream breaks
  // it), an audio or paint worklet, or an engine's thread worker (an Emscripten pthread starts with its own handshake).
  const dest = request.headers.get('sec-fetch-dest') || '';
  const asWorker = (dest === 'worker' || url.searchParams.get('__gcpw') === '1') && !/worklet/i.test(dest) && !/worklet/i.test(path);
  if (env.ENV === 'preview' && !asset.encoding && (ext === 'js' || ext === 'mjs') && asWorker && request.method !== 'HEAD') {
    const whole = await readFile(env, rel, null, copy);
    if (!whole || typeof whole.text !== 'function') return new Response('Not found: ' + path, { status: 404 });
    const text = await whole.text();
    const helper = /ENVIRONMENT_IS_PTHREAD|\bpthread\b|emscripten/i.test(text) ? '' : WORKER_HELPER;
    return new Response(text + helper, { headers: { 'content-type': TYPES[ext], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'cookie, sec-fetch-dest', ...isolationHeaders(env, false) } });
  }
  // A precompressed file is sent as stored with its Content-Encoding, whole: a range of a compressed stream cannot be
  // decoded on its own, so ranges are only for files stored as they are.
  const obj = await readFile(env, rel, asset.encoding ? withoutRange(request) : request, copy);
  if (!obj) return new Response('Not found: ' + path, { status: 404 });
  const headers = new Headers({
    'content-type': TYPES[asset.ext] || obj.httpMetadata?.contentType || 'application/octet-stream', etag: obj.httpEtag,
    'cache-control': env.ENV === 'live' ? 'private, max-age=300' : 'no-cache', 'x-content-type-options': 'nosniff',
    vary: env.ENV === 'preview' && (ext === 'js' || ext === 'mjs') ? 'cookie, sec-fetch-dest' : asset.encoding ? 'accept-encoding, cookie' : 'cookie',
    ...isolationHeaders(env, false),
  });
  if (asset.encoding) headers.set('content-encoding', asset.encoding);
  else headers.set('accept-ranges', 'bytes');
  if (obj.status === 412 || obj.status === 304) return new Response(null, { status: obj.status, headers });
  if (!('body' in obj) || !obj.body) return new Response(null, { status: preconditionStatus(request.headers, obj), headers });
  const cond = conditionalStatus(request.headers, obj);
  if (cond !== null) {
    if (typeof obj.body.cancel === 'function') Promise.resolve(obj.body.cancel()).catch(() => {});
    return new Response(null, { status: cond, headers });
  }
  // encodeBody "manual": the bytes are already encoded, so Cloudflare must pass them on as they are instead of encoding
  // them again (or decoding them) on the way out. Ignored outside Workers.
  const init = (status) => (asset.encoding ? { status, headers, encodeBody: 'manual' } : { status, headers });
  if (!asset.encoding && obj.range && request.headers.has('range')) {
    const off = obj.range.offset ?? 0, len = obj.range.length ?? obj.size - off;
    headers.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
    return new Response(obj.body, init(206));
  }
  return new Response(request.method === 'HEAD' ? null : obj.body, init(200));
}

/** The request without its Range header (a precompressed file is always sent whole). */
function withoutRange(request) {
  if (!I.hHas(request.headers, 'range')) return request;
  const h = new I.Headers(request.headers); I.hDel(h, 'range');
  return new I.Request(request.url, I.nullObj({ method: request.method, headers: h }));
}

/** Cross-origin isolation for a game that needs threads (env.ISOLATION = "require-corp", from the version's manifest).
    The page gets COOP and COEP, which make it cross-origin isolated (SharedArrayBuffer) inside a frame whose page is
    isolated too; every file gets CORP, so an isolated page of the platform may embed it. Nothing for other games. */
/** The platform origins that may frame a game page and talk to it: PLATFORM, and its other sites (FRAMERS, space
    separated: the Creator site the console and the Workbench preview run on). Only http(s) origins. */
export function framers(env) {
  const out = [env.PLATFORM];
  for (const o of String(env.FRAMERS || '').split(/\s+/)) if (/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o) && !out.includes(o)) out.push(o);
  return out;
}

export function isolationHeaders(env, page) {
  if (!env || env.ISOLATION !== 'require-corp') return {};
  return page
    ? { 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp', 'cross-origin-resource-policy': 'cross-origin' }
    : { 'cross-origin-resource-policy': 'cross-origin' };
}

// ----- server-run matches -------------------------------------------------------------------------------------------
// The platform's matchmaker (src/matchmaker.ts) groups players and signs one ticket per player with a key derived from
// this game's play key. A ticket names the match, the player, the roster and the region; it cannot be used as a play
// token (different key) and a play token cannot be used as a ticket. Each match is one GameMatch Durable Object, named
// by the match id and created in the players' region, running the creator's server/match.js through MatchCore.
const REGIONS = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);
/** The key match tickets are signed with: HMAC(play key, "match-ticket"), the same derivation as the platform's. */
export async function matchKey(playKey) {
  const k = await I.importKey('raw', I.encode(playKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hexOf(await I.sign('HMAC', k, I.encode('match-ticket')));
}
export async function verifyTicket(ticket, env) {
  const p = await verifyPlayToken(ticket, await matchKey(env.PLAY_KEY), env.GAME_ID, env.ENV);
  if (!p || p.typ !== 'match' || typeof p.m !== 'string' || !/^[a-f0-9]{16,40}$/.test(p.m) || !Array.isArray(p.r) || !p.r.some((r) => r && r.id === p.u)) return null;
  return p;
}

async function matchRoute(request, env, url) {
  const json = (status, error, code) => Response.json({ error, code }, { status, headers: { 'cache-control': 'no-store' } });
  if (I.hGet(request.headers, 'upgrade') !== 'websocket') return json(426, 'Expected a WebSocket.', 'upgrade_required');
  // on the shared host the match code runs in the platform's match object (env.MATCH.remote), not in this isolate
  if (!(env.MATCH && env.MATCH.remote) && !(await getUserMatch())) return json(404, 'This game has no server/match.js.', 'no_match_code');
  if (!env.MATCH) return json(501, 'Server-run matches are not available for this deployment. Deploy the game again (deploy_preview) on a platform with matches enabled.', 'matches_unavailable');
  const p = await verifyTicket(I.spGet(url.searchParams, 't'), env);
  if (!p) return json(401, 'The match ticket is not valid or has expired. Find a match again.', 'bad_ticket');
  const hint = REGIONS.has(p.h) ? { locationHint: p.h } : undefined;
  return env.MATCH.get(env.MATCH.idFromName(p.m), hint).fetch(request);
}

/** One server-run match. Plain Durable Object class (no imports), so the runtime stays loadable in Node for tests. */
export class GameMatch {
  constructor(state, env) {
    this.state = state; this.env = I.own(env); this.core = null; this.coreInit = null; this.sockets = new Map(); this.timer = 0; this.checkTimer = 0;
    this.banned = new Map(); this.ended = false;   // banned: player -> the play session of theirs that ended
  }

  /** Single-flight cold-start initialization so concurrent first joins never construct duplicate MatchCore instances (RUN-3). */
  async ensureCore(p) {
    if (this.core) return { ok: true };
    // A ticket for coming back (GCP.match.rejoin, signed by /api/rt/match-current) leads only into a match that is
    // running here (or currently starting). It never starts a new match on its own.
    if (!this.coreInit && p.rj) return { ok: false, code: 4004, reason: 'This match is over.' };
    if (!this.coreInit) {
      const init = async () => {
        if (this.core) return;
        const userMatch = await getUserMatch();
        const def = normalizeDef(userMatch);
        if (this.core) return;
        this.core = new MatchCore(def, { id: p.m, roster: p.r, seed: p.seed, queue: p.q, options: p.o, minPlayers: p.min }, {
          now: () => Date.now(),
          send: (id, text) => { const ws = this.sockets.get(id); if (ws) try { ws.send(text); } catch { /* closing */ } },
          close: (id, code, reason) => { const ws = this.sockets.get(id); if (ws) try { ws.close(code, reason); } catch { /* closed */ } },
          report: (result) => this.report(result),
          log: (msg) => console.log(I.stringify(I.nullObj({ match: p.m, log: msg }))),
        });
        this.sessions = new Map();
      };
      const run = typeof this.state?.blockConcurrencyWhile === 'function'
        ? this.state.blockConcurrencyWhile(init)
        : init();
      this.coreInit = Promise.resolve(run).finally(() => { this.coreInit = null; });
    }
    try { await this.coreInit; } catch (e) { return { ok: false, code: 4500, reason: String(e && e.message || e) }; }
    return this.core ? { ok: true } : { ok: false, code: 4004, reason: 'This match is over.' };
  }

  async fetch(request) {
    const url = new I.URL(request.url);
    const p = await verifyTicket(I.spGet(url.searchParams, 't'), this.env);
    if (!p) return new Response('Bad ticket', { status: 401 });
    if (this.ended || (await this.state.storage.get('ended'))) return this.refuse(4004, 'This match is over.');
    // A play session that ended stays out. The same player with a new session (they opened the game again, and the
    // platform signed a ticket for that session after checking it: GCP.match.rejoin) is welcome back.
    if (this.banned.has(p.u)) { if (this.banned.get(p.u) === p.s || !p.rj) return this.refuse(4001, 'Your play session ended.'); this.banned.delete(p.u); }
    const init = await this.ensureCore(p);
    if (!init.ok) return this.refuse(init.code, init.reason);
    if (this.ended || !this.core || this.core.id !== p.m) return this.refuse(4004, 'This match is over.');
    const pair = new WebSocketPair(), ws = pair[1];
    ws.accept();
    const old = this.sockets.get(p.u);
    this.sockets.set(p.u, ws);
    if (old) try { old.close(4002, 'Opened in another tab'); } catch { /* closed */ }
    this.sessions.set(p.u, { u: p.u, s: p.s, k: p.k, px: p.px, tr: p.tr });
    if (!this.core.connect(p.u)) { this.sockets.delete(p.u); try { ws.close(4003, 'You are not in this match.'); } catch { /* closed */ } return new Response(null, { status: 101, webSocket: pair[0] }); }
    ws.addEventListener('message', (ev) => { if (this.sockets.get(p.u) === ws && this.core) this.core.message(p.u, typeof ev.data === 'string' ? ev.data : null); });
    const gone = () => { if (this.sockets.get(p.u) === ws) { this.sockets.delete(p.u); if (this.core) this.core.disconnect(p.u); } };
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
    this.loop();
    if (!this.checkTimer) this.checkTimer = setInterval(() => this.checkSessions(), 30_000);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  refuse(code, reason) {
    const pair = new WebSocketPair();
    pair[1].accept(); pair[1].close(code, reason.slice(0, 120));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Runs the match's steps on a timer. Called again on each connection, so a match that just started (the last player
      arrived) ticks at once instead of after the slower waiting-room timer. */
  loop() {
    if (!this.core) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
    const run = () => {
      this.timer = 0;
      if (!this.core) return;
      const wait = this.core.step();
      if (wait === Infinity) return this.wrapUp();
      this.timer = setTimeout(run, Math.max(1, Math.min(wait, 250)));
    };
    run();
  }

  wrapUp() {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.checkTimer); this.checkTimer = 0;
    this.state.storage.put('ended', Date.now()).catch(() => {});
    // the end message went out with the last tick; close whatever is still open a moment later
    setTimeout(() => { for (const ws of this.sockets.values()) try { ws.close(1000, 'Match over'); } catch { /* closed */ } this.sockets.clear(); this.core = null; }, 2000);
  }

  /** Players whose play session ended since they joined (signed out, suspended, trial over) are disconnected for good. */
  async checkSessions() {
    if (!this.core || !this.sessions.size) return;
    try {
      const players = [];
      for (const s of this.sessions.values()) players[players.length] = s;
      const r = await platformFetch(this.env)(`${this.env.PLATFORM}/api/rt/match-check`, I.nullObj({
        method: 'POST', headers: gameHeaders(this.env, '', ''),
        body: I.stringify(I.nullObj({ match: this.core.id, players })), signal: AbortSignal.timeout(5000),
      }));
      if (!r.ok) return;
      const j = await r.json();
      for (const u of Array.isArray(j.ended) ? j.ended : []) {
        this.banned.set(u, (this.sessions.get(u) || {}).s);
        const ws = this.sockets.get(u);
        if (ws) { try { ws.send(I.stringify(I.nullObj({ t: 'error', code: 'session_ended', message: 'Your play session ended.' }))); ws.close(4001, 'Session ended'); } catch { /* closed */ } }
        this.sockets.delete(u); if (this.core) this.core.disconnect(u);
      }
    } catch { /* the platform is unreachable: try again next time */ }
  }

  async report(result) {
    try {
      await platformFetch(this.env)(`${this.env.PLATFORM}/api/rt/match-result`, I.nullObj({
        method: 'POST', headers: gameHeaders(this.env, '', ''),
        body: I.stringify(I.nullObj({ match: this.core ? this.core.id : '', result })), signal: AbortSignal.timeout(10_000),
      }));
    } catch (e) { console.log(I.stringify(I.nullObj({ match: this.core && this.core.id, log: 'result report failed: ' + (e && e.message) }))); }
  }
}

export default { fetch: (request, env, ctx) => handle(request, env, ctx, '') };
