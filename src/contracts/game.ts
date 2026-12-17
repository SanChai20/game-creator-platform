// Canonical shared game & platform domain contracts:
// - Operator & brand constants (formerly web/src/operator.ts)
// - Browser & device compatibility rules (formerly web/src/compat.ts)
// - On-screen touch controls detection & layout (formerly web/src/touch-controls.ts)
// - Game languages & store listing selection (formerly web/src/languages.ts)
// - Game metadata, genres, age rating, mature classification (formerly web/src/gamemeta.ts)
// - Platform tags & publish-readiness checklists (formerly web/src/tags.ts)
//
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals).
import { LANGS, matchLang, type Lang } from './langs.ts';

// =============================================================================================
// 1. Operator & Brand
// =============================================================================================
export const OPERATOR = {
  /** The contracting party for the Terms and the data controller for the Privacy Policy. */
  name: 'Horylo LLC',
  /** Where it is organised; also the governing law of the Terms. */
  jurisdiction: 'Wyoming',
  url: 'https://horylo.com',
  /** Mailing address for legal notices (privacy, copyright, contracts). */
  address: '30 N Gould St, Ste N, Sheridan, WY 82801, United States',
  /** The designated agent for copyright notices (17 U.S.C. §512(c)(2)), as registered in the US Copyright Office's DMCA
   *  Designated Agent Directory. Keep it the same as the directory: change both together, and renew every 3 years. */
  copyrightAgent: 'Copyright Agent, Horylo LLC',
  copyrightPhone: '+852 5274 7611',
  dmcaRegistration: 'DMCA-1089284',
  /** Legal notices, privacy requests and questions about the Terms. */
  legalEmail: 'legal@horylo.com',
  /** General contact shown in the footer. */
  contactEmail: 'hello@horylo.com',
  /** Player and creator support (refunds, account help) when the admin has not set support_email. */
  supportEmail: 'support@hearthcade.com',
} as const;

/** The product's name when the admin console has none. */
export const DEFAULT_BRAND = 'HearthCade';

// =============================================================================================
// 2. Game Compatibility (requirements, bundle detection, browser probe evaluation)
// =============================================================================================
export type Graphics = 'none' | 'canvas' | 'webgl' | 'webgl2' | 'webgpu';
export type Input = 'keyboard' | 'mouse' | 'touch' | 'gamepad';
export type Device = 'desktop' | 'tablet' | 'mobile';
export type Orientation = 'any' | 'landscape' | 'portrait';
export type BrowserId = 'chrome' | 'edge' | 'firefox' | 'safari' | 'samsung' | 'opera';
export type OsId = 'windows' | 'macos' | 'linux' | 'chromeos' | 'android' | 'ios';

/** The graphics APIs, weakest first. A game names the weakest one it can run with. */
export const GRAPHICS: readonly Graphics[] = ['none', 'canvas', 'webgl', 'webgl2', 'webgpu'];
export const INPUTS: readonly Input[] = ['keyboard', 'mouse', 'touch', 'gamepad'];
export const DEVICES: readonly Device[] = ['desktop', 'tablet', 'mobile'];
export const ORIENTATIONS: readonly Orientation[] = ['any', 'landscape', 'portrait'];
export const BROWSERS: readonly BrowserId[] = ['chrome', 'edge', 'firefox', 'safari', 'samsung', 'opera'];
export const OSES: readonly OsId[] = ['windows', 'macos', 'linux', 'chromeos', 'android', 'ios'];

/** Browser features a game can need. `platform: false` means the platform cannot give it to games today. */
export const FEATURES = {
  'webassembly': { label: 'WebAssembly', platform: true },
  'wasm-simd': { label: 'WebAssembly SIMD', platform: true },
  'wasm-threads': { label: 'WebAssembly threads (SharedArrayBuffer)', platform: true },
  'webgpu': { label: 'WebGPU', platform: true },
  'web-audio': { label: 'Web Audio', platform: true },
  'audio-worklet': { label: 'Audio worklets', platform: true },
  'pointer-lock': { label: 'Pointer lock', platform: true },
  'fullscreen': { label: 'Fullscreen', platform: true },
  'web-workers': { label: 'Web workers', platform: true },
  'offscreen-canvas': { label: 'OffscreenCanvas', platform: true },
  'indexeddb': { label: 'IndexedDB', platform: true },
  'webxr': { label: 'WebXR (VR/AR)', platform: true },
  'webrtc': { label: 'WebRTC', platform: true },
  'es-modules': { label: 'JavaScript modules', platform: true },
  'import-maps': { label: 'Import maps', platform: true },
  'device-motion': { label: 'Motion sensors', platform: true },
} as const;
export type Feature = keyof typeof FEATURES;
export const FEATURE_IDS = Object.keys(FEATURES) as Feature[];

export interface KnownIssue { browser?: BrowserId; os?: OsId; severity: 'broken' | 'degraded'; note: string }

/** What one version of a game needs. Every field is always present once normalised. */
export interface Requirements {
  graphics: Graphics;                       // the weakest graphics API the game runs with
  gpu: 'any' | 'hardware';                  // hardware: needs a real GPU, not a software renderer
  features: Feature[];                      // must have
  optional: Feature[];                      // used when present, works without (e.g. WebGPU with a WebGL 2 fallback)
  input: Input[];                           // what the game can be played with; any one is enough
  devices: Device[];                        // the kinds of device it plays on: all of them, a platform requirement
  orientation: Orientation;
  memory_gb: number | null;                 // minimum device memory, when the game is heavy
  browsers: Partial<Record<BrowserId, number>>; // minimum major versions, when the creator knows them
  known_issues: KnownIssue[];               // browsers or systems where it is known not to work well
  notes: string;                            // anything else, in the creator's words
  notes_i18n?: NotesI18n;                   // the notes in other platform languages, shown to players reading in them
}

/** The platform languages a creator's note can be given in (src/contracts/langs.ts). */
export const NOTE_LANGS = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es'] as const;
export type NotesI18n = Partial<Record<(typeof NOTE_LANGS)[number], string>>;
/** Reads {"zh": "…", "ja": "…"}: a note per platform language, each up to 300 characters. */
export function parseNotesI18n(raw: unknown, field: string, e: (field: string, message: string, hint?: string) => void): NotesI18n | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) { e(field, `${field} must be an object of platform language to note.`, 'Example: {"zh": "鼠标或触屏。"}'); return undefined; }
  const out: NotesI18n = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lang = NOTE_LANGS.find((l) => l.toLowerCase() === k.toLowerCase());
    if (!lang) { e(field, `"${k}" is not a platform language.`, `Languages: ${NOTE_LANGS.join(', ')}.`); continue; }
    const n = String(v ?? '').trim();
    if (n.length > 300) e(field, `${field}.${k} must be 300 characters or fewer.`);
    if (n) out[lang] = n.slice(0, 300);
  }
  return Object.keys(out).length ? out : undefined;
}

/** What is stored with a version (manifest.compat) and served to the store page. */
export interface Compat {
  v: 1;
  requirements: Requirements;               // what the store page shows and players are checked against
  declared: boolean;                        // the creator declared requirements (otherwise: all detected)
  detected: Requirements;                   // what the platform found in the code on its own
  evidence: Record<string, string>;         // why each detected item was detected ("webgl2": "three.js (src/main.js)")
  download_bytes: number;
}

export interface CompatIssue { level: 'error' | 'warning'; field: string; message: string; hint?: string }

const uniq = <T,>(a: T[]) => [...new Set(a)];
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []);
const ALIASES: Record<string, string> = {
  webgl1: 'webgl', 'webgl 1': 'webgl', 'webgl 2': 'webgl2', 'webgl2.0': 'webgl2', 'webgl 2.0': 'webgl2', canvas2d: 'canvas', '2d': 'canvas', dom: 'none', css: 'none',
  wasm: 'webassembly', simd: 'wasm-simd', threads: 'wasm-threads', sharedarraybuffer: 'wasm-threads', 'shared-memory': 'wasm-threads', webaudio: 'web-audio', audio: 'web-audio',
  audioworklet: 'audio-worklet', pointerlock: 'pointer-lock', workers: 'web-workers', 'web-worker': 'web-workers', offscreencanvas: 'offscreen-canvas', modules: 'es-modules',
  importmap: 'import-maps', 'import-map': 'import-maps', xr: 'webxr', vr: 'webxr', accelerometer: 'device-motion', gyroscope: 'device-motion',
  phone: 'mobile', phones: 'mobile', tablets: 'tablet', pc: 'desktop', computer: 'desktop', controller: 'gamepad', pointer: 'mouse', keyboards: 'keyboard',
  both: 'any', 'landscape and portrait': 'any', 'portrait and landscape': 'any',
  mac: 'macos', osx: 'macos', iphone: 'ios', ipad: 'ios', ipados: 'ios', win: 'windows', 'chrome os': 'chromeos', 'mobile safari': 'safari', 'samsung internet': 'samsung',
};
const norm = (v: unknown) => { const s = String(v ?? '').trim().toLowerCase(); return ALIASES[s] ?? s; };

export function emptyRequirements(): Requirements {
  return { graphics: 'canvas', gpu: 'any', features: [], optional: [], input: ['keyboard', 'mouse'], devices: [...DEVICES], orientation: 'any', memory_gb: null, browsers: {}, known_issues: [], notes: '' };
}

/** Checks a declared requirements object (gcp.json "requirements" or the MCP tool's argument). Returns what it understood and what was wrong. */
export function parseRequirements(raw: unknown): { value: Partial<Requirements>; issues: CompatIssue[] } {
  const issues: CompatIssue[] = [], value: Partial<Requirements> = {};
  const err = (field: string, message: string, hint?: string) => issues.push({ level: 'error', field, message, hint });
  if (raw === undefined || raw === null) return { value, issues };
  if (typeof raw !== 'object' || Array.isArray(raw)) { err('requirements', 'requirements must be an object.', 'Example: {"graphics": "webgl2", "input": ["keyboard", "mouse", "touch"], "devices": ["desktop", "tablet", "mobile"]}'); return { value, issues }; }
  const r = raw as Record<string, unknown>;
  const known = ['graphics', 'gpu', 'features', 'optional', 'input', 'devices', 'orientation', 'memory_gb', 'browsers', 'known_issues', 'notes', 'notes_i18n'];
  for (const k of Object.keys(r)) if (!known.includes(k)) err(k, `Unknown field "${k}".`, `Fields: ${known.join(', ')}.`);
  if (r.graphics !== undefined) {
    const g = norm(r.graphics) as Graphics;
    if (GRAPHICS.includes(g)) value.graphics = g; else err('graphics', `graphics "${r.graphics}" is not one of ${GRAPHICS.join(', ')}.`, 'Name the weakest graphics API the game still runs with: a WebGPU game with a WebGL 2 fallback is "webgl2" with "webgpu" under optional.');
  }
  if (r.gpu !== undefined) { const g = norm(r.gpu); if (g === 'any' || g === 'hardware') value.gpu = g; else err('gpu', 'gpu must be "any" or "hardware".', '"hardware" means the game is unplayable with a software renderer (no GPU acceleration).'); }
  for (const key of ['features', 'optional'] as const) {
    if (r[key] === undefined) continue;
    const got: Feature[] = [];
    for (const f of list(r[key])) { const id = norm(f) as Feature; if (FEATURE_IDS.includes(id)) got.push(id); else err(key, `Unknown feature "${f}".`, `Features: ${FEATURE_IDS.join(', ')}.`); }
    value[key] = uniq(got);
  }
  if (value.features && value.optional) { const both = value.features.filter((f) => value.optional!.includes(f)); if (both.length) err('optional', `${both.join(', ')} cannot be both required and optional.`); }
  if (value.features?.includes('webgpu') && value.graphics && value.graphics !== 'webgpu') err('features', '"webgpu" is required under features but graphics is not "webgpu".', 'Set graphics to "webgpu" when the game cannot run without it, or move "webgpu" to optional.');
  for (const f of value.features || []) if (!FEATURES[f].platform) err('features', `${FEATURES[f].label} is not available to games on this platform: games are not served cross-origin isolated, so SharedArrayBuffer does not exist in the page.`, 'Build without threads (Emscripten: no -pthread; Godot 4: export with threads off; Unity: leave Native C/C++ Multithreading off).');
  if (r.input !== undefined) {
    const got: Input[] = [];
    for (const f of list(r.input)) { const id = norm(f) as Input; if (INPUTS.includes(id)) got.push(id); else err('input', `Unknown input "${f}".`, `Input: ${INPUTS.join(', ')}.`); }
    if (!got.length && !issues.some((i) => i.field === 'input')) err('input', 'input must name at least one way to play.', `One or more of ${INPUTS.join(', ')}.`);
    value.input = uniq(got);
  }
  if (r.devices !== undefined) {
    const got: Device[] = [];
    for (const f of list(r.devices)) { const id = norm(f) as Device; if (DEVICES.includes(id)) got.push(id); else err('devices', `Unknown device "${f}".`, `Devices: ${DEVICES.join(', ')}.`); }
    if (!got.length && !issues.some((i) => i.field === 'devices')) err('devices', 'devices must name at least one kind of device.', `One or more of ${DEVICES.join(', ')}.`);
    value.devices = uniq(got);
  }
  if (r.orientation !== undefined) { const o = norm(r.orientation) as Orientation; if (ORIENTATIONS.includes(o)) value.orientation = o; else err('orientation', 'orientation must be "landscape", "portrait" or "both" ("any" means both).', 'game_standards {action: "get", id: "orientation"} has the rules for each.'); }
  if (r.memory_gb !== undefined && r.memory_gb !== null) { const m = Number(r.memory_gb); if (Number.isFinite(m) && m >= 0.5 && m <= 64) value.memory_gb = Math.round(m * 2) / 2; else err('memory_gb', 'memory_gb must be a number from 0.5 to 64.', 'Leave it out unless the game needs a lot of memory; browsers report device memory only roughly.'); }
  else if (r.memory_gb === null) value.memory_gb = null;
  if (r.browsers !== undefined) {
    const b: Partial<Record<BrowserId, number>> = {};
    if (!r.browsers || typeof r.browsers !== 'object' || Array.isArray(r.browsers)) err('browsers', 'browsers must map a browser to its minimum major version, e.g. {"safari": 17, "chrome": 113}.');
    else for (const [k, v] of Object.entries(r.browsers as Record<string, unknown>)) {
      const id = norm(k) as BrowserId, n = Number(v);
      if (!BROWSERS.includes(id)) err('browsers', `Unknown browser "${k}".`, `Browsers: ${BROWSERS.join(', ')}.`);
      else if (!Number.isInteger(n) || n < 1 || n > 999) err('browsers', `${k}: the minimum version must be a whole major version number.`);
      else b[id] = n;
    }
    value.browsers = b;
  }
  if (r.known_issues !== undefined) {
    const out: KnownIssue[] = [];
    const items = list(r.known_issues);
    if (items.length > 12) err('known_issues', 'At most 12 known issues.');
    for (const it of items.slice(0, 12)) {
      if (!it || typeof it !== 'object') { err('known_issues', 'Each known issue is an object: {"browser": "safari", "os": "ios", "severity": "broken", "note": "…"}.'); continue; }
      const x = it as Record<string, unknown>, browser = x.browser !== undefined ? norm(x.browser) as BrowserId : undefined, os = x.os !== undefined ? norm(x.os) as OsId : undefined;
      const sev = x.severity === undefined ? 'degraded' : norm(x.severity), note = String(x.note ?? '').trim();
      if (browser && !BROWSERS.includes(browser)) { err('known_issues', `Unknown browser "${x.browser}".`, `Browsers: ${BROWSERS.join(', ')}.`); continue; }
      if (os && !OSES.includes(os)) { err('known_issues', `Unknown os "${x.os}".`, `Systems: ${OSES.join(', ')}.`); continue; }
      if (!browser && !os) { err('known_issues', 'A known issue names a browser, an os, or both.'); continue; }
      if (sev !== 'broken' && sev !== 'degraded') { err('known_issues', 'severity is "broken" (does not work there) or "degraded" (works, but worse).'); continue; }
      if (!note) { err('known_issues', 'Each known issue needs a short note for players.'); continue; }
      out.push({ ...(browser ? { browser } : {}), ...(os ? { os } : {}), severity: sev, note: note.slice(0, 200) });
    }
    value.known_issues = out;
  }
  if (r.notes !== undefined) { const n = String(r.notes ?? '').trim(); if (n.length > 300) err('notes', 'notes must be 300 characters or fewer.'); value.notes = n.slice(0, 300); }
  if (r.notes_i18n !== undefined) { const n = parseNotesI18n(r.notes_i18n, 'notes_i18n', err); if (n) value.notes_i18n = n; }
  return { value, issues };
}

export interface DetectInput { texts: Map<string, string> | Record<string, string>; paths: string[]; bareImports?: boolean; orientation?: string }

const COMPAT_RX = {
  webgpu: /navigator\s*\.\s*gpu\b|\brequestAdapter\s*\(/,
  threeWebgpu: /three\/webgpu|WebGPURenderer/,
  three: /from\s*["']three(?:\/[^"']*)?["']|import\(\s*["']three["']\s*\)|\bTHREE\.(?:WebGLRenderer|Scene)\b|three(?:\.module)?(?:\.min)?\.js/,
  gl2: /getContext\(\s*["']webgl2["']/,
  gl1: /getContext\(\s*["'](?:webgl|experimental-webgl)["']/,
  glEngine: /\bBABYLON\.Engine\b|from\s*["']@babylonjs\/|\bpc\.Application\b|from\s*["']playcanvas["']|\bPIXI\.(?:Application|Renderer)\b|from\s*["']pixi\.js["']/,
  unity: /createUnityInstance\s*\(/,
  godot: /GODOT_CONFIG|new\s+Engine\s*\(\s*GODOT|godot\.(?:tools\.)?js/,
  phaser: /Phaser\.(?:Game|AUTO|WEBGL|CANVAS)\b|from\s*["']phaser["']/,
  canvas2d: /getContext\(\s*["']2d["']/,
  canvasTag: /<canvas\b|createElement\(\s*["']canvas["']/,
  wasm: /WebAssembly\s*\.\s*(?:instantiate|instantiateStreaming|compile|compileStreaming|Module)\b/,
  threads: /\bSharedArrayBuffer\b|\bAtomics\s*\.\s*wait\b/,
  audio: /\b(?:webkit)?AudioContext\b/,
  worklet: /audioWorklet\s*\.\s*addModule|\bAudioWorkletNode\b/,
  pointerLock: /requestPointerLock\s*\(/,
  workers: /new\s+(?:Shared)?Worker\s*\(/,
  offscreen: /\bOffscreenCanvas\b|transferControlToOffscreen\s*\(/,
  idb: /\bindexedDB\s*\.\s*open\s*\(/,
  xr: /navigator\s*\.\s*xr\b|requestSession\s*\(\s*["']immersive-/,
  rtc: /\bRTCPeerConnection\b/,
  motion: /\bDevice(?:Motion|Orientation)Event\b|["']device(?:motion|orientation)["']/,
  module: /<script[^>]+type=["']module["']|^\s*(?:import|export)\s/m,
  keyboard: /["']key(?:down|up|press)["']|\bonkey(?:down|up)\b|\bKeyboardEvent\b|\.keyboard\b|isKeyDown\s*\(/,
  mouse: /["'](?:mouse(?:down|up|move)|click|dblclick|contextmenu|wheel|pointer(?:down|up|move))["']|\bonmouse(?:down|move)\b|\bonclick\b|\.(?:activePointer|mousePointer)\b/,
  touch: /["']touch(?:start|end|move)["']|\bontouchstart\b|["']pointer(?:down|up|move)["']|\bTouchEvent\b|maxTouchPoints|\.(?:activePointer|pointer1)\b/,
  gamepad: /getGamepads\s*\(|["']gamepadconnected["']|\.gamepad\b/,
};

const KIT_IMPORT = /(?:@gcp\/|\/kits\/v\d+\/)([a-z0-9-]+)\.js/g;
const ALL_INPUT: Input[] = ['keyboard', 'mouse', 'touch', 'gamepad'];
const KITS: Record<string, { graphics?: Graphics; input?: Input[]; features?: Feature[] }> = {
  input: { input: ALL_INPUT }, craft: { graphics: 'webgl2', input: ALL_INPUT }, 'three-kit': { graphics: 'webgl2' }, materials: { graphics: 'webgl2' },
  canvas2d: { graphics: 'canvas' }, craft2d: { graphics: 'canvas' }, audio: { features: ['web-audio'] }, sound: { features: ['web-audio'] },
};

/** What a bundle's code shows it needs, with the reason for each item. Pattern-based: a creator's declaration overrides it. */
export function detectRequirements(input: DetectInput): { requirements: Requirements; evidence: Record<string, string>; warnings: CompatIssue[] } {
  const texts = input.texts instanceof Map ? input.texts : new Map(Object.entries(input.texts));
  const ev: Record<string, string> = {}, warnings: CompatIssue[] = [];
  const firstFile = (rx: RegExp) => { for (const [f, s] of texts) if (!f.startsWith('server/') && rx.test(s)) return f; return null; };
  const hit = (key: string, rx: RegExp, why: string) => { const f = firstFile(rx); if (f && !ev[key]) ev[key] = `${why} (${f})`; return !!f; };
  const r = emptyRequirements(); r.input = [];
  const kits = new Map<string, string>();
  for (const [f, src] of texts) if (!f.startsWith('server/')) for (const m of src.matchAll(KIT_IMPORT)) if (KITS[m[1]] && !kits.has(m[1])) kits.set(m[1], f);
  const kitWhy = (k: string) => `@gcp/${k}.js (${kits.get(k)})`;
  const kitGraphics = [...kits.keys()].map((k) => KITS[k].graphics).filter(Boolean) as Graphics[];

  const webgpu = hit('webgpu', COMPAT_RX.webgpu, 'navigator.gpu'), threeGpu = hit('webgpu', COMPAT_RX.threeWebgpu, 'three.js WebGPURenderer');
  const three = hit('webgl2', COMPAT_RX.three, 'three.js (needs WebGL 2 since r163)'), unity = hit('engine', COMPAT_RX.unity, 'Unity web export'), godot = hit('engine', COMPAT_RX.godot, 'Godot web export');
  const gl2 = hit('webgl2', COMPAT_RX.gl2, 'getContext("webgl2")'), gl1 = hit('webgl', COMPAT_RX.gl1, 'getContext("webgl")'), glEngine = hit('webgl', COMPAT_RX.glEngine, 'a WebGL engine (Babylon.js, PlayCanvas or PixiJS)');
  const phaser = hit('canvas', COMPAT_RX.phaser, 'Phaser'), c2d = hit('canvas', COMPAT_RX.canvas2d, 'getContext("2d")'), ctag = hit('canvas', COMPAT_RX.canvasTag, 'a <canvas>');
  if (godot) ev.webgl2 ??= ev.engine;
  for (const k of kits.keys()) { const g = KITS[k].graphics; if (g) ev[g] ??= kitWhy(k); }
  const kitGL2 = kitGraphics.includes('webgl2'), kitCanvas = kitGraphics.includes('canvas');
  if (unity) ev.webgl ??= ev.engine;
  if (webgpu && !threeGpu && !three && !gl2 && !gl1 && !glEngine && !unity && !godot && !phaser && !c2d) r.graphics = 'webgpu';
  else if (gl1 || glEngine || unity) r.graphics = 'webgl';
  else if (three || threeGpu || gl2 || godot || kitGL2) r.graphics = 'webgl2';
  else if (phaser || c2d || ctag || kitCanvas) r.graphics = 'canvas';
  else r.graphics = 'none';
  if (r.graphics === 'webgl' && (three || threeGpu) && !gl1 && !glEngine && !unity) r.graphics = 'webgl2';
  if ((webgpu || threeGpu) && r.graphics !== 'webgpu') r.optional.push('webgpu');

  const need = (f: Feature, rx: RegExp, why: string) => { if (hit(f, rx, why)) r.features.push(f); };
  if (input.paths.some((p) => p.endsWith('.wasm')) || unity || godot) { r.features.push('webassembly'); ev.webassembly = ev.engine || `a .wasm file (${input.paths.find((p) => p.endsWith('.wasm'))})`; }
  else need('webassembly', COMPAT_RX.wasm, 'WebAssembly.instantiate');
  if (hit('wasm-threads', COMPAT_RX.threads, 'SharedArrayBuffer')) warnings.push({ level: 'warning', field: 'features', message: `The code mentions SharedArrayBuffer (${ev['wasm-threads']}). Games are not served cross-origin isolated, so it does not exist in the page.`, hint: 'Fine if the code only checks for it. A build that needs threads will not start: rebuild it single-threaded.' });
  need('web-audio', COMPAT_RX.audio, 'AudioContext');
  for (const k of kits.keys()) for (const f of KITS[k].features || []) { r.features.push(f); ev[f] ??= kitWhy(k); }
  need('audio-worklet', COMPAT_RX.worklet, 'an audio worklet');
  need('pointer-lock', COMPAT_RX.pointerLock, 'requestPointerLock()');
  need('web-workers', COMPAT_RX.workers, 'new Worker()');
  need('offscreen-canvas', COMPAT_RX.offscreen, 'OffscreenCanvas');
  need('indexeddb', COMPAT_RX.idb, 'indexedDB.open()');
  need('webxr', COMPAT_RX.xr, 'navigator.xr');
  need('webrtc', COMPAT_RX.rtc, 'RTCPeerConnection');
  need('device-motion', COMPAT_RX.motion, 'device motion events');
  need('es-modules', COMPAT_RX.module, 'JavaScript modules');
  if (input.bareImports) { r.features.push('import-maps'); ev['import-maps'] = 'bare imports resolved by the platform import map'; if (!r.features.includes('es-modules')) r.features.push('es-modules'); }
  if (r.features.includes('pointer-lock')) { r.features = r.features.filter((f) => f !== 'pointer-lock'); r.optional.push('pointer-lock'); }

  for (const i of INPUTS) if (hit(`input:${i}`, COMPAT_RX[i], i === 'mouse' ? 'mouse or pointer events' : i === 'touch' ? 'touch or pointer events' : `${i} events`)) r.input.push(i);
  for (const k of kits.keys()) for (const i of KITS[k].input || []) if (!r.input.includes(i)) { r.input.push(i); ev[`input:${i}`] ??= kitWhy(k); }
  r.input = INPUTS.filter((i) => r.input.includes(i));
  if (!r.input.length) { r.input = unity || godot || phaser ? ['keyboard', 'mouse'] : ['mouse']; }
  r.devices = [...DEVICES];
  if (input.orientation === 'landscape' || input.orientation === 'portrait') r.orientation = input.orientation;
  r.features = uniq(r.features); r.optional = uniq(r.optional).filter((f) => !r.features.includes(f));
  delete ev.engine;
  return { requirements: r, evidence: ev, warnings };
}

/**
 * The requirements a version goes out with: the creator's declaration where they gave one, detected values where they did not.
 * Required features the code uses but the declaration never mentions are added (the creator can list them under optional).
 * Where the declaration claims less than the code seems to need, the declaration stands and a warning says so.
 */
export function mergeRequirements(declared: Partial<Requirements> | null, detected: Requirements): { requirements: Requirements; issues: CompatIssue[] } {
  const issues: CompatIssue[] = [];
  const warn = (field: string, message: string, hint?: string) => issues.push({ level: 'warning', field, message, hint });
  if (!declared || !Object.keys(declared).length) {
    warn('requirements', 'No requirements are declared, so the store page shows what the platform detected in the code.', 'Check them with the compatibility tool (action "check") and declare them (action "declare"), so players see exactly what the game needs. The tool writes gcp.json for you; you never need to create it.');
    return { requirements: { ...detected, features: [...detected.features], optional: [...detected.optional] }, issues };
  }
  const r: Requirements = { ...emptyRequirements(), ...detected, ...declared } as Requirements;
  r.features = [...(declared.features ?? [])]; r.optional = [...(declared.optional ?? [])];
  const mentioned = new Set([...r.features, ...r.optional]);
  const added = detected.features.filter((f) => !mentioned.has(f)), addedOpt = detected.optional.filter((f) => !mentioned.has(f));
  if (added.length) { r.features.push(...added); warn('features', `The code uses ${added.map((f) => FEATURES[f].label).join(', ')}, which the declaration does not mention, so they were added as required.`, 'Declare them under features, or under optional if the game works without them.'); }
  if (addedOpt.length) r.optional.push(...addedOpt);
  if (declared.graphics && GRAPHICS.indexOf(declared.graphics) < GRAPHICS.indexOf(detected.graphics))
    warn('graphics', `Declared graphics "${declared.graphics}", but the code looks like it needs "${detected.graphics}".`, `If the game has no fallback to ${declared.graphics}, declare "${detected.graphics}" so players without it are told before they launch.`);
  if (declared.input && detected.input.length) {
    const extra = declared.input.filter((i) => !detected.input.includes(i));
    if (extra.length) warn('input', `Declared input ${extra.join(', ')}, but no code for it was found.`, 'Make sure it really works with that input before promising it to players.');
  }
  if (r.graphics === 'webgpu' && r.optional.includes('webgpu')) r.optional = r.optional.filter((f) => f !== 'webgpu');
  r.features = uniq(r.features); r.optional = uniq(r.optional).filter((f) => !r.features.includes(f));
  return { requirements: r, issues };
}

/** Builds the stored compatibility record of a version. */
export function buildCompat(declaredRaw: unknown, detect: DetectInput, downloadBytes: number): { compat: Compat; issues: CompatIssue[] } {
  const parsed = parseRequirements(declaredRaw), found = detectRequirements(detect);
  const declared = declaredRaw === undefined || declaredRaw === null ? null : parsed.value;
  const merged = mergeRequirements(declared, found.requirements);
  return {
    compat: { v: 1, requirements: merged.requirements, declared: !!declared && Object.keys(parsed.value).length > 0, detected: found.requirements, evidence: found.evidence, download_bytes: downloadBytes },
    issues: [...parsed.issues, ...merged.issues, ...found.warnings],
  };
}

export type Tri = boolean | null;   // null: the browser cannot tell
export interface Probe {
  graphics: Record<Exclude<Graphics, 'none'>, Tri>;
  gpu: 'hardware' | 'software' | null;  // from the WebGL renderer string
  renderer: string;
  features: Partial<Record<Feature, Tri>>;
  input: Record<Input, Tri>;
  device: Device;
  browser: { id: BrowserId | null; name: string; version: number | null };
  os: OsId | null;
  memory_gb: number | null;           // navigator.deviceMemory (Chromium only, capped at 8)
  orientation: 'landscape' | 'portrait';
}

export type RowState = 'ok' | 'no' | 'unknown' | 'info';
export interface Row { id: string; kind: 'graphics' | 'gpu' | 'feature' | 'optional' | 'input' | 'device' | 'orientation' | 'memory' | 'browser' | 'issue' | 'download'; state: RowState; need: string; have?: string; issue?: KnownIssue }
export interface Verdict { verdict: 'ok' | 'maybe' | 'no'; rows: Row[]; blockers: Row[]; doubts: Row[] }

/** Parses a user agent into a browser, its major version and the operating system. */
export function parseUA(ua: string, touchPoints = 0): { browser: Probe['browser']; os: OsId | null } {
  const m = (rx: RegExp) => { const x = ua.match(rx); return x ? Number(x[1]) : null; };
  let id: BrowserId | null = null, name = 'Unknown browser', version: number | null = null;
  if (/SamsungBrowser\//.test(ua)) { id = 'samsung'; name = 'Samsung Internet'; version = m(/SamsungBrowser\/(\d+)/); }
  else if (/\bEdg(?:e|A|iOS)?\//.test(ua)) { id = 'edge'; name = 'Edge'; version = m(/\bEdg(?:e|A|iOS)?\/(\d+)/); }
  else if (/\bOPR\//.test(ua)) { id = 'opera'; name = 'Opera'; version = m(/\bOPR\/(\d+)/); }
  else if (/Firefox\/|FxiOS\//.test(ua)) { id = 'firefox'; name = 'Firefox'; version = m(/(?:Firefox|FxiOS)\/(\d+)/); }
  else if (/Chrome\/|CriOS\//.test(ua)) { id = 'chrome'; name = 'Chrome'; version = m(/(?:Chrome|CriOS)\/(\d+)/); }
  else if (/Safari\//.test(ua) && /Version\//.test(ua)) { id = 'safari'; name = 'Safari'; version = m(/Version\/(\d+)/); }
  const os: OsId | null = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1) ? 'ios' : /Android/.test(ua) ? 'android' : /CrOS/.test(ua) ? 'chromeos'
    : /Windows/.test(ua) ? 'windows' : /Mac OS X|Macintosh/.test(ua) ? 'macos' : /Linux/.test(ua) ? 'linux' : null;
  return { browser: { id, name, version }, os };
}

const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(n >= 104857600 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Compares a game's requirements with what this browser has. */
export function evaluate(req: Requirements, p: Probe, downloadBytes = 0): Verdict {
  const rows: Row[] = [];
  const tri = (v: Tri): RowState => (v === true ? 'ok' : v === false ? 'no' : 'unknown');
  if (req.graphics !== 'none') {
    const have = (GRAPHICS.slice(1) as Exclude<Graphics, 'none'>[]).filter((g) => p.graphics[g]).pop();
    rows.push({ id: req.graphics, kind: 'graphics', state: tri(p.graphics[req.graphics]), need: req.graphics, have: have || 'none' });
  }
  if (req.gpu === 'hardware') rows.push({ id: 'gpu', kind: 'gpu', state: p.gpu === 'hardware' ? 'ok' : p.gpu === 'software' ? 'no' : 'unknown', need: 'hardware', have: p.renderer || undefined });
  for (const f of req.features) rows.push({ id: f, kind: 'feature', state: f === 'webgpu' ? tri(p.graphics.webgpu) : tri(p.features[f] ?? null), need: f });
  for (const f of req.optional) rows.push({ id: f, kind: 'optional', state: (f === 'webgpu' ? p.graphics.webgpu : p.features[f] ?? null) === true ? 'ok' : 'info', need: f });
  const ins = req.input.map((i) => p.input[i]);
  rows.push({ id: 'input', kind: 'input', state: ins.some((x) => x === true) ? 'ok' : ins.every((x) => x === false) ? 'no' : 'unknown', need: req.input.join(','), have: INPUTS.filter((i) => p.input[i]).join(',') });
  rows.push({ id: 'device', kind: 'device', state: req.devices.includes(p.device) ? 'ok' : 'no', need: req.devices.join(','), have: p.device });
  if (req.orientation !== 'any') rows.push({ id: 'orientation', kind: 'orientation', state: p.device === 'desktop' || p.orientation === req.orientation ? 'ok' : 'info', need: req.orientation, have: p.orientation });
  if (req.memory_gb) rows.push({ id: 'memory', kind: 'memory', state: p.memory_gb == null ? 'unknown' : p.memory_gb >= req.memory_gb || p.memory_gb >= 8 ? 'ok' : 'no', need: String(req.memory_gb), have: p.memory_gb == null ? undefined : String(p.memory_gb) });
  const minV = p.browser.id ? req.browsers[p.browser.id] : undefined;
  if (minV) rows.push({ id: 'browser', kind: 'browser', state: p.browser.version == null ? 'unknown' : p.browser.version >= minV ? 'ok' : 'no', need: `${p.browser.id} ${minV}`, have: p.browser.version == null ? undefined : `${p.browser.name} ${p.browser.version}` });
  for (const k of req.known_issues) {
    const hits = (!k.browser || k.browser === p.browser.id) && (!k.os || k.os === p.os);
    if (hits) rows.push({ id: `issue:${k.browser || ''}:${k.os || ''}`, kind: 'issue', state: k.severity === 'broken' ? 'no' : 'unknown', need: k.note, issue: k });
  }
  if (downloadBytes) rows.push({ id: 'download', kind: 'download', state: 'info', need: fmtBytes(downloadBytes) });
  const blockers = rows.filter((r) => r.state === 'no'), doubts = rows.filter((r) => r.state === 'unknown');
  return { verdict: blockers.length ? 'no' : doubts.length ? 'maybe' : 'ok', rows, blockers, doubts };
}

/** One line per requirement, for agents and the console. */
export function describeRequirements(r: Requirements): string[] {
  const G: Record<Graphics, string> = { none: 'No graphics API (DOM and CSS)', canvas: 'Canvas 2D', webgl: 'WebGL 1', webgl2: 'WebGL 2', webgpu: 'WebGPU' };
  return [
    `Graphics: ${G[r.graphics]} or better${r.gpu === 'hardware' ? ', with a hardware GPU' : ''}`,
    ...(r.features.length ? [`Needs: ${r.features.map((f) => FEATURES[f].label).join(', ')}`] : []),
    ...(r.optional.length ? [`Uses when available: ${r.optional.map((f) => FEATURES[f].label).join(', ')}`] : []),
    `Input: ${r.input.join(', ')}`, `Devices: ${r.devices.join(', ')}`,
    ...(r.orientation !== 'any' ? [`Orientation: ${r.orientation}`] : []),
    ...(r.memory_gb ? [`Memory: ${r.memory_gb} GB or more`] : []),
    ...(Object.keys(r.browsers).length ? [`Browsers: ${Object.entries(r.browsers).map(([b, v]) => `${b} ${v}+`).join(', ')}`] : []),
    ...r.known_issues.map((k) => `Known issue (${[k.browser, k.os].filter(Boolean).join(' on ')}, ${k.severity}): ${k.note}`),
    ...(r.notes ? [`Notes: ${r.notes}`] : []),
  ];
}

/**
 * Requirements the workspace declares (gcp.json) that a version does not carry, because it was deployed before they were
 * declared: build fields are frozen with a version, so publishing it shows the older values on the store page.
 */
export function requirementsDrift(declared: Partial<Requirements>, version: Requirements): { field: string; declared: string; version: string }[] {
  const show = (k: string, v: unknown) => k === 'orientation' && v === 'any' ? 'both' : Array.isArray(v) ? [...v].map(String).sort().join(', ') || 'none' : v == null ? 'none' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const out: { field: string; declared: string; version: string }[] = [];
  for (const k of ['orientation', 'devices', 'input', 'graphics', 'gpu', 'features', 'optional', 'memory_gb'] as const) {
    if (declared[k] === undefined) continue;
    const a = show(k, declared[k]), b = show(k, version[k]);
    if (a !== b) out.push({ field: k, declared: a, version: b });
  }
  return out;
}

// =============================================================================================
// 3. Touch Controls
// =============================================================================================
export type Stick = 'wasd' | 'arrows' | 'both';
export interface TouchButton { code: string; key: string; keyCode: number; label: string }
export interface TouchControls {
  v: 1;
  source: 'declared' | 'detected';
  mode: 'auto' | 'overlay' | 'none';
  show: boolean;
  stick: Stick | null;
  buttons: TouchButton[];
  gamepad: boolean;
  own_touch: boolean;
  evidence: string;
}
export interface ControlsIssue { level: 'error' | 'warning'; field: string; message: string; hint?: string }

export const MAX_BUTTONS = 6;

const KEYS: Record<string, [key: string, keyCode: number, label: string]> = {
  Space: [' ', 32, 'Space'], Enter: ['Enter', 13, 'Enter'], ShiftLeft: ['Shift', 16, 'Shift'], ShiftRight: ['Shift', 16, 'Shift'],
  ControlLeft: ['Control', 17, 'Ctrl'], AltLeft: ['Alt', 18, 'Alt'], Tab: ['Tab', 9, 'Tab'], Backspace: ['Backspace', 8, '⌫'], Escape: ['Escape', 27, 'Esc'],
  ArrowUp: ['ArrowUp', 38, '↑'], ArrowDown: ['ArrowDown', 40, '↓'], ArrowLeft: ['ArrowLeft', 37, '←'], ArrowRight: ['ArrowRight', 39, '→'],
};
for (let c = 65; c <= 90; c++) { const l = String.fromCharCode(c); KEYS['Key' + l] = [l.toLowerCase(), c, l]; }
for (let d = 0; d <= 9; d++) KEYS['Digit' + d] = [String(d), 48 + d, String(d)];
export const KEY_CODES = Object.keys(KEYS);

export function keyInfo(code: string, label?: string): TouchButton | null {
  const k = KEYS[code]; if (!k) return null;
  return { code, key: k[0], keyCode: k[1], label: (label || k[2]).slice(0, 12) };
}

const PRIORITY = ['Space', 'Enter', 'ShiftLeft', 'KeyE', 'KeyF', 'KeyJ', 'KeyK', 'KeyZ', 'KeyX', 'KeyC', 'KeyQ', 'KeyR', 'KeyV', 'KeyL', 'KeyI', 'KeyU',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'KeyG', 'KeyH', 'KeyT', 'KeyB', 'KeyN', 'KeyO', 'KeyY', 'Tab', 'KeyP', 'KeyM', 'ControlLeft', 'AltLeft'];
const NEVER = new Set(['Escape', 'ShiftRight', 'Backspace']);
const WASD = ['KeyW', 'KeyA', 'KeyS', 'KeyD'], ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

export const LIBRARY_PATH = /(^|\/)(vendor|vendors|lib|libs|third[-_]?party|node_modules|external|deps)\/|\.min\.m?js$|(^|\/)(three|pixi|phaser|babylon|playcanvas|howler|tone|matter|cannon|ammo|rapier|p5|kaboom|excalibur|melonjs|gsap|lodash|react|vue)[\w.-]*\.m?js$/i;

const CODE_RX = /["'`](Key[A-Z]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|Enter|NumpadEnter|Shift(?:Left|Right)|Control(?:Left|Right)|Alt(?:Left|Right)|Tab|Escape)["'`]/g;
const PROP_RX = /[\w\]]\.(Key[A-Z]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|ShiftLeft|ShiftRight)\b/g;
const OBJKEY_RX = /[{,]\s*(Key[A-Z]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|Enter|ShiftLeft|ShiftRight)\s*:/g;
const KEYVAL_RX = /\.key\s*(?:\.toLowerCase\(\)\s*|\.toUpperCase\(\)\s*)?(?:===?|!==?)\s*["'`]([A-Za-z0-9 ]|Shift|Enter|Tab|Escape|Esc|Spacebar|Up|Down|Left|Right)["'`]/g;
const KEYCASE_RX = /\bcase\s+["'`]([A-Za-z0-9 ])["'`]\s*:/g;
const KEYMAP_RX = /[{,]\s*["'`]?([a-zA-Z])["'`]?\s*:\s*\[?\s*["'`]?(?:up|down|left|right|jump|fire|shoot|attack|dash|interact|use|action)/gi;
const KEYCODE_RX = /\b(?:keyCode|which)\s*(?:===?|!==?)\s*(\d{1,3})\b/g;
const KEYCODE_CASE_RX = /\bcase\s+(\d{1,3})\s*:/g;
const OWN_TOUCH_RX = /["']touch(?:start|end|move)["']|\bontouchstart\b|pointerType\s*[!=]==?\s*["']touch["']|["']touch["']\s*[!=]==?\s*\w+\.pointerType|\(\s*pointer\s*:\s*coarse\s*\)|maxTouchPoints|\bdisplay\.touch\b|\bGCP\.display\b[^;]{0,40}\btouch\b|\.(?:activePointer|pointer1)\b|(?:@gcp\/|\/kits\/v\d+\/)(?:input|craft|craft2d)\.js/;
const GAMEPAD_RX = /getGamepads\s*\(|["']gamepadconnected["']/;
const KEYBOARD_RX = /["'](?:keydown|keyup|keypress)["']|\bonkey(?:down|up|press)\b/;

const VAL_TO_CODE: Record<string, string> = { ' ': 'Space', Spacebar: 'Space', Enter: 'Enter', Shift: 'ShiftLeft', Tab: 'Tab', Escape: 'Escape', Esc: 'Escape', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight' };
const valueToCode = (v: string) => VAL_TO_CODE[v] ?? (/^[a-z]$/i.test(v) ? 'Key' + v.toUpperCase() : /^\d$/.test(v) ? 'Digit' + v : null);
const KEYCODE_TO_CODE: Record<number, string> = { 32: 'Space', 13: 'Enter', 16: 'ShiftLeft', 17: 'ControlLeft', 18: 'AltLeft', 9: 'Tab', 27: 'Escape', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' };
for (let c = 65; c <= 90; c++) KEYCODE_TO_CODE[c] = 'Key' + String.fromCharCode(c);
for (let d = 0; d <= 9; d++) KEYCODE_TO_CODE[48 + d] = 'Digit' + d;

export interface ControlsInput { texts: Map<string, string> | Record<string, string>; declared?: unknown; declaredInput?: string[] | null }

export function detectKeys(texts: Map<string, string> | Record<string, string>): { keys: string[]; files: string[] } {
  const map = texts instanceof Map ? texts : new Map(Object.entries(texts));
  const count = new Map<string, number>(), files: string[] = [];
  const bump = (code: string | null | undefined) => { if (code && KEYS[code]) count.set(code, (count.get(code) || 0) + 1); };
  for (const [f, src] of map) {
    if (f.startsWith('server/') || !/\.(m?js|html?)$/i.test(f) || LIBRARY_PATH.test(f) || src.length > 3_000_000) continue;
    if (!KEYBOARD_RX.test(src) && !/\.(?:code|key|keyCode)\b/.test(src)) continue;
    const before = count.size;
    if (KEYBOARD_RX.test(src)) { for (const m of src.matchAll(PROP_RX)) bump(m[1]); for (const m of src.matchAll(OBJKEY_RX)) bump(m[1]); }
    for (const m of src.matchAll(CODE_RX)) bump(m[1] === 'NumpadEnter' ? 'Enter' : m[1] === 'ControlRight' ? 'ControlLeft' : m[1] === 'AltRight' ? 'AltLeft' : m[1]);
    if (/\.key\b/.test(src)) {
      for (const m of src.matchAll(KEYVAL_RX)) bump(valueToCode(m[1]));
      for (const m of src.matchAll(KEYCASE_RX)) bump(valueToCode(m[1]));
      for (const m of src.matchAll(KEYMAP_RX)) bump(valueToCode(m[1]));
    }
    if (/\b(?:keyCode|which)\b/.test(src)) {
      for (const m of src.matchAll(KEYCODE_RX)) bump(KEYCODE_TO_CODE[+m[1]]);
      if (/switch\s*\(\s*[\w.]*\b(?:keyCode|which)\s*\)/.test(src)) for (const m of src.matchAll(KEYCODE_CASE_RX)) bump(KEYCODE_TO_CODE[+m[1]]);
    }
    if (count.size > before || [...src.matchAll(CODE_RX)].length) files.push(f);
  }
  const keys = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return { keys, files };
}

export function layoutFor(keys: string[]): { stick: Stick | null; buttons: TouchButton[] } {
  const has = (k: string) => keys.includes(k);
  const wasd = WASD.every(has), arrows = ARROWS.every(has);
  const stick: Stick | null = wasd && arrows ? 'both' : wasd ? 'wasd' : arrows ? 'arrows' : null;
  const moving = new Set(stick === 'both' ? [...WASD, ...ARROWS] : stick === 'wasd' ? WASD : stick === 'arrows' ? ARROWS : []);
  const rest = keys.filter((k) => !moving.has(k) && !NEVER.has(k) && !(stick && ARROWS.includes(k)));
  const ranked = [...PRIORITY.filter((k) => rest.includes(k)), ...rest.filter((k) => !PRIORITY.includes(k) && !ARROWS.includes(k)), ...ARROWS.filter((k) => rest.includes(k))];
  return { stick, buttons: ranked.slice(0, MAX_BUTTONS).map((k) => keyInfo(k)!).filter(Boolean) };
}

export function parseControls(raw: unknown): { value: { mode: TouchControls['mode']; stick?: Stick | null; buttons?: TouchButton[] } | null; issues: ControlsIssue[] } {
  const issues: ControlsIssue[] = [];
  if (raw == null) return { value: null, issues };
  if (typeof raw === 'string') raw = { touch: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) { issues.push({ level: 'error', field: 'controls', message: 'controls must be an object.', hint: 'Example: {"touch": "overlay", "stick": "wasd", "buttons": [{"key": "Space", "label": "Jump"}]}' }); return { value: null, issues }; }
  const r = raw as Record<string, unknown>;
  const known = ['touch', 'stick', 'buttons'];
  for (const k of Object.keys(r)) if (!known.includes(k)) issues.push({ level: 'warning', field: 'controls', message: `Unknown field "${k}" in controls.`, hint: `Known fields: ${known.join(', ')}.` });
  const modeRaw = String(r.touch ?? 'auto').toLowerCase();
  const mode = (['auto', 'overlay', 'none'] as const).find((m) => m === modeRaw) ?? (modeRaw === 'own' || modeRaw === 'off' || modeRaw === 'false' ? 'none' : modeRaw === 'on' || modeRaw === 'true' ? 'overlay' : null);
  if (!mode) issues.push({ level: 'error', field: 'controls.touch', message: `controls.touch must be "auto", "overlay" or "none", not "${modeRaw}".`, hint: '"none" when the game has touch controls of its own, "overlay" to always offer the platform\'s stick and buttons on touch screens.' });
  const out: { mode: TouchControls['mode']; stick?: Stick | null; buttons?: TouchButton[] } = { mode: mode ?? 'auto' };
  if (r.stick !== undefined) {
    const s = String(r.stick).toLowerCase();
    if (s === 'none' || s === 'false' || r.stick === null) out.stick = null;
    else if (s === 'wasd' || s === 'arrows' || s === 'both') out.stick = s;
    else issues.push({ level: 'error', field: 'controls.stick', message: `controls.stick must be "wasd", "arrows", "both" or "none", not "${s}".` });
  }
  if (r.buttons !== undefined) {
    if (!Array.isArray(r.buttons)) issues.push({ level: 'error', field: 'controls.buttons', message: 'controls.buttons must be a list.', hint: 'Example: [{"key": "Space", "label": "Jump"}, {"key": "KeyE", "label": "Use"}]' });
    else {
      const got: TouchButton[] = [];
      for (const b of r.buttons) {
        const o = (typeof b === 'string' ? { key: b } : b) as { key?: unknown; label?: unknown } | null;
        const name = String(o?.key ?? '');
        const code = KEYS[name] ? name : valueToCode(name) ?? (KEYS['Key' + name.toUpperCase()] ? 'Key' + name.toUpperCase() : null);
        if (!code) { issues.push({ level: 'error', field: 'controls.buttons', message: `Unknown key "${name}".`, hint: 'Name keys by KeyboardEvent.code: Space, Enter, ShiftLeft, KeyE, Digit1, ArrowUp…' }); continue; }
        if (code === 'Escape') { issues.push({ level: 'warning', field: 'controls.buttons', message: 'Escape is left out: the platform\'s menu button already sends it.' }); continue; }
        const info = keyInfo(code, typeof o?.label === 'string' && o.label.trim() ? o.label.trim() : undefined);
        if (info && !got.some((g) => g.code === code)) got.push(info);
      }
      if (got.length > MAX_BUTTONS) issues.push({ level: 'warning', field: 'controls.buttons', message: `Only the first ${MAX_BUTTONS} buttons are shown.` });
      out.buttons = got.slice(0, MAX_BUTTONS);
    }
  }
  return { value: out, issues };
}

export function buildControls(input: ControlsInput): { controls: TouchControls; issues: ControlsIssue[] } {
  const map = input.texts instanceof Map ? input.texts : new Map(Object.entries(input.texts));
  const { value: decl, issues } = parseControls(input.declared);
  const own = [...map].find(([f, s]) => !f.startsWith('server/') && !LIBRARY_PATH.test(f) && /\.(m?js|html?)$/i.test(f) && OWN_TOUCH_RX.test(s));
  const pads = [...map].some(([f, s]) => !f.startsWith('server/') && /\.(m?js|html?)$/i.test(f) && GAMEPAD_RX.test(s));
  const { keys, files } = detectKeys(map);
  const auto = layoutFor(keys);
  const stick = decl && decl.stick !== undefined ? decl.stick : auto.stick;
  const buttons = decl && decl.buttons !== undefined ? decl.buttons : auto.buttons;
  const any = !!stick || buttons.length > 0;
  const gamepad = !any && pads && !own;
  const declaredTouch = !!input.declaredInput?.includes('touch');
  const mode = decl?.mode ?? 'auto';
  const show = mode === 'overlay' ? (any || gamepad) : mode === 'none' ? false : (any || gamepad) && !own && !declaredTouch;
  const why = decl ? 'declared in gcp.json controls'
    : own ? `the game has touch controls of its own (${own[0]})`
    : declaredTouch ? 'requirements.input lists touch'
    : any ? `keys found in ${files.slice(0, 3).join(', ')}` : gamepad ? 'the game reads gamepads' : 'no keys found in the game\'s code';
  return {
    controls: { v: 1, source: decl ? 'declared' : 'detected', mode, show, stick: stick ?? null, buttons: gamepad ? padButtons() : buttons, gamepad, own_touch: !!own, evidence: why },
    issues,
  };
}

function padButtons(): TouchButton[] { return ['A', 'B', 'X', 'Y'].map((l, i) => ({ code: 'Pad' + i, key: '', keyCode: 0, label: l })); }

export function sanitizeControls(c: unknown): TouchControls | null {
  if (!c || typeof c !== 'object') return null;
  const o = c as Partial<TouchControls>;
  if (o.v !== 1) return null;
  const buttons = Array.isArray(o.buttons) ? o.buttons.slice(0, MAX_BUTTONS).map((b) => (b && /^Pad[0-3]$/.test(String(b.code)) ? { code: String(b.code), key: '', keyCode: 0, label: String(b.label || '').slice(0, 12) } : keyInfo(String(b?.code), typeof b?.label === 'string' ? b.label : undefined))).filter(Boolean) as TouchButton[] : [];
  const stick = o.stick === 'wasd' || o.stick === 'arrows' || o.stick === 'both' ? o.stick : null;
  return { v: 1, source: o.source === 'declared' ? 'declared' : 'detected', mode: o.mode === 'overlay' || o.mode === 'none' ? o.mode : 'auto', show: !!o.show, stick, buttons, gamepad: !!o.gamepad, own_touch: !!o.own_touch, evidence: String(o.evidence || '').slice(0, 200) };
}

// =============================================================================================
// 4. Game Languages & Listings
// =============================================================================================
export interface GameLanguage { code: string; interface: boolean; audio: boolean; subtitles: boolean }
export interface Languages {
  default: string;
  supported: GameLanguage[];
  follows_platform: boolean;
  notes: string;
  notes_i18n?: NotesI18n;
}
export interface LanguagesRecord { v: 1; languages: Languages; declared: boolean; detected: Languages; evidence: Record<string, string> }
export interface LangIssue { level: 'error' | 'warning'; field: string; message: string; hint?: string }

export const LANGUAGE_NAMES: Record<string, [string, string]> = {
  en: ['English', 'English'], 'zh-hans': ['Chinese (Simplified)', '简体中文'], 'zh-hant': ['Chinese (Traditional)', '繁體中文'], zh: ['Chinese', '中文'],
  ja: ['Japanese', '日本語'], ko: ['Korean', '한국어'], es: ['Spanish', 'Español'], 'es-419': ['Spanish (Latin America)', 'Español (Latinoamérica)'],
  fr: ['French', 'Français'], de: ['German', 'Deutsch'], it: ['Italian', 'Italiano'], pt: ['Portuguese', 'Português'], 'pt-br': ['Portuguese (Brazil)', 'Português (Brasil)'],
  ru: ['Russian', 'Русский'], uk: ['Ukrainian', 'Українська'], pl: ['Polish', 'Polski'], nl: ['Dutch', 'Nederlands'], sv: ['Swedish', 'Svenska'], da: ['Danish', 'Dansk'],
  nb: ['Norwegian', 'Norsk'], fi: ['Finnish', 'Suomi'], cs: ['Czech', 'Čeština'], hu: ['Hungarian', 'Magyar'], ro: ['Romanian', 'Română'], el: ['Greek', 'Ελληνικά'],
  tr: ['Turkish', 'Türkçe'], ar: ['Arabic', 'العربية'], he: ['Hebrew', 'עברית'], fa: ['Persian', 'فارسی'], hi: ['Hindi', 'हिन्दी'], bn: ['Bengali', 'বাংলা'],
  th: ['Thai', 'ไทย'], vi: ['Vietnamese', 'Tiếng Việt'], id: ['Indonesian', 'Bahasa Indonesia'], ms: ['Malay', 'Bahasa Melayu'], fil: ['Filipino', 'Filipino'],
};

const CODE = /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/;
export function normLang(raw: unknown): string | null {
  let c = String(raw ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!c) return null;
  const alias: Record<string, string> = { 'zh-cn': 'zh-hans', 'zh-sg': 'zh-hans', 'zh-tw': 'zh-hant', 'zh-hk': 'zh-hant', 'zh-mo': 'zh-hant', 'zh-hans-cn': 'zh-hans', 'zh-hant-tw': 'zh-hant', 'zh-hant-hk': 'zh-hant', 'pt-pt': 'pt', 'no': 'nb', 'tl': 'fil', 'iw': 'he', 'in': 'id', english: 'en', japanese: 'ja', korean: 'ko', spanish: 'es', chinese: 'zh', french: 'fr', german: 'de' };
  c = alias[c] ?? c;
  return CODE.test(c) ? c : null;
}
export const languageName = (code: string): [string, string] => LANGUAGE_NAMES[code] ?? LANGUAGE_NAMES[code.split('-')[0]] ?? [code, code];

export function platformLangOf(code: string): Lang | null {
  if (code === 'zh-hans') return 'zh';
  if (code === 'zh-hant') return 'zh-TW';
  return matchLang(code);
}
export const PLATFORM_CODES: Record<Lang, string> = { en: 'en', zh: 'zh-hans', 'zh-TW': 'zh-hant', ja: 'ja', ko: 'ko', es: 'es' };

export function parseLanguages(raw: unknown): { value: Languages | null; issues: LangIssue[] } {
  const issues: LangIssue[] = [];
  const err = (field: string, message: string, hint?: string) => issues.push({ level: 'error', field, message, hint });
  if (raw === undefined || raw === null) return { value: null, issues };
  let r = raw as Record<string, unknown>;
  if (Array.isArray(raw)) r = { supported: raw };
  if (!r || typeof r !== 'object') { err('languages', 'languages must be an object or a list of language codes.', 'Example: {"default": "en", "supported": [{"code": "en", "interface": true, "audio": true}, {"code": "ja", "interface": true, "subtitles": true}]} or simply ["en", "ja"].'); return { value: null, issues }; }
  for (const k of Object.keys(r)) if (!['default', 'supported', 'follows_platform', 'notes', 'notes_i18n'].includes(k)) err(k, `Unknown field "${k}".`, 'Fields: default, supported, follows_platform, notes, notes_i18n.');
  const items = Array.isArray(r.supported) ? r.supported : [];
  if (!items.length) err('supported', 'supported must list at least one language.');
  if (items.length > 60) err('supported', 'At most 60 languages.');
  const out: GameLanguage[] = [], seen = new Set<string>();
  for (const it of items.slice(0, 60)) {
    const o = (typeof it === 'string' ? { code: it, interface: true } : it) as Record<string, unknown>;
    const code = normLang(o?.code);
    if (!code) { err('supported', `"${o?.code}" is not a language code.`, 'Use BCP 47 codes such as "en", "ja", "ko", "es", "zh-Hans" (Simplified Chinese), "zh-Hant" (Traditional Chinese), "pt-BR".'); continue; }
    if (seen.has(code)) { err('supported', `${code} is listed twice.`); continue; }
    for (const k of Object.keys(o)) if (!['code', 'interface', 'audio', 'subtitles'].includes(k)) err('supported', `${code}: unknown field "${k}".`, 'Each language is {code, interface, audio, subtitles}.');
    const g: GameLanguage = { code, interface: o.interface === undefined ? true : !!o.interface, audio: !!o.audio, subtitles: !!o.subtitles };
    if (!g.interface && !g.audio && !g.subtitles) { err('supported', `${code}: say what is in that language: interface, audio or subtitles.`); continue; }
    seen.add(code); out.push(g);
  }
  const def = r.default === undefined ? out[0]?.code : normLang(r.default);
  if (r.default !== undefined && !def) err('default', `"${r.default}" is not a language code.`);
  else if (def && !seen.has(def)) err('default', `The default language ${def} is not in supported.`);
  if (r.notes !== undefined && String(r.notes).length > 300) err('notes', 'notes must be 300 characters or fewer.');
  if (issues.length) return { value: null, issues };
  const sorted = [...out.filter((x) => x.code === def), ...out.filter((x) => x.code !== def)];
  const notesI18n = parseNotesI18n(r.notes_i18n, 'notes_i18n', err);
  return { value: { default: def!, supported: sorted, follows_platform: !!r.follows_platform, notes: String(r.notes ?? '').trim().slice(0, 300), ...(notesI18n ? { notes_i18n: notesI18n } : {}) }, issues };
}

const LOCALE_PATH = /(?:^|\/)(?:locales?|i18n|lang|langs|languages|translations?|l10n|strings)\/(?:([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)(?:\/|\.(?:json|js|mjs|po|ya?ml|txt|csv|xml|properties))|[^/]*?[._-]([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\.(?:json|js|po|ya?ml|txt))$/;
const SCRIPTS: [string, RegExp][] = [['ko', /[가-힯]/g], ['ja', /[぀-ヿ]/g], ['zh', /[一-鿿]/g], ['ru', /[Ѐ-ӿ]/g], ['ar', /[؀-ۿ]/g], ['he', /[֐-׿]/g], ['th', /[฀-๿]/g], ['hi', /[ऀ-ॿ]/g], ['el', /[Ͱ-Ͽ]/g]];
function playerText(path: string, src: string): string {
  if (/\.html?$/.test(path)) return src.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]+>/g, ' ');
  if (/\.(?:json|txt|csv|po|ya?ml)$/.test(path)) return src;
  return (src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').match(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g) || []).join(' ');
}

export function detectLanguages(texts: Map<string, string> | Record<string, string>, paths: string[]): { languages: Languages; evidence: Record<string, string> } {
  const t = texts instanceof Map ? texts : new Map(Object.entries(texts));
  const ev: Record<string, string> = {}, found = new Map<string, GameLanguage>();
  const add = (code: string | null, why: string) => { if (!code || found.has(code)) return; found.set(code, { code, interface: true, audio: false, subtitles: false }); ev[code] = why; };
  for (const p of paths) { const m = p.match(LOCALE_PATH); if (m) add(normLang(m[1] || m[2]), `translation file ${p}`); }
  const html = t.get('index.html') || '', htmlLang = normLang(html.match(/<html[^>]*\slang=["']([^"']+)["']/i)?.[1]);
  const counts = new Map<string, number>(); let latin = 0;
  for (const [p, src] of t) {
    if (p.startsWith('server/') || src.length > 400_000 || /(?:^|\/)(?:vendor|lib|libs|node_modules)\/|\.min\.js$/.test(p)) continue;
    const text = playerText(p, src);
    for (const [code, rx] of SCRIPTS) counts.set(code, (counts.get(code) || 0) + (text.match(rx)?.length || 0));
    latin += text.match(/\b[A-Za-z]{3,}\b/g)?.length || 0;
  }
  if ((counts.get('ja') || 0) >= 10) add('ja', 'Japanese text in the game');
  if ((counts.get('ko') || 0) >= 10) add('ko', 'Korean text in the game');
  if ((counts.get('zh') || 0) >= 20 && (counts.get('ja') || 0) < 10) add(found.has('zh-hant') ? 'zh-hant' : 'zh-hans', 'Chinese text in the game');
  for (const code of ['ru', 'ar', 'he', 'th', 'hi', 'el']) if ((counts.get(code) || 0) >= 20) add(code, `${languageName(code)[0]} text in the game`);
  if (htmlLang) add(htmlLang, `<html lang="${htmlLang}">`);
  if (!found.size || (latin >= 20 && !found.has('en') && ![...found.keys()].some((c) => /^(?:es|fr|de|it|pt|nl)/.test(c)) && !htmlLang)) add('en', 'English text in the game');
  const def = htmlLang && found.has(htmlLang) ? htmlLang : found.has('en') ? 'en' : [...found.keys()][0];
  const follows = [...t.values()].some((s) => /\bGCP\s*\.\s*lang\b/.test(s));
  if (follows) ev.follows_platform = 'reads GCP.lang';
  const supported = [...found.values()];
  return { languages: { default: def, supported: [...supported.filter((x) => x.code === def), ...supported.filter((x) => x.code !== def)], follows_platform: follows, notes: '' }, evidence: ev };
}

export function buildLanguages(declaredRaw: unknown, texts: Map<string, string> | Record<string, string>, paths: string[]): { record: LanguagesRecord; issues: LangIssue[] } {
  const parsed = parseLanguages(declaredRaw), det = detectLanguages(texts, paths), issues: LangIssue[] = [...parsed.issues];
  const warn = (field: string, message: string, hint?: string) => issues.push({ level: 'warning', field, message, hint });
  if (declaredRaw === undefined || declaredRaw === null) {
    warn('languages', `No languages are declared, so the store page shows what the platform detected: ${det.languages.supported.map((l) => l.code).join(', ')}.`, 'Declare them with game_metadata {action: "declare", languages}, so players see exactly which languages the game offers. The tool writes gcp.json for you; you never need to create it.');
  } else if (parsed.value) {
    const declared = new Set(parsed.value.supported.map((l) => l.code));
    const missing = det.languages.supported.filter((l) => !declared.has(l.code) && !declared.has(l.code.split('-')[0]));
    if (missing.length) warn('languages', `The bundle looks like it also has ${missing.map((l) => `${l.code} (${det.evidence[l.code]})`).join(', ')}, which the declaration does not list.`, 'List every language players can choose, or ignore this if that text is not player-facing.');
    if (det.languages.follows_platform && !parsed.value.follows_platform) warn('follows_platform', 'The game reads GCP.lang but follows_platform is not set.', 'Set follows_platform: true so the store page tells players the game opens in their language.');
    if (parsed.value.follows_platform && !det.languages.follows_platform) warn('follows_platform', 'follows_platform is set but the code never reads GCP.lang.', 'Start the game in GCP.lang when it is one of your languages, or turn follows_platform off.');
  }
  const value = parsed.value ?? det.languages;
  return { record: { v: 1, languages: value, declared: !!parsed.value, detected: det.languages, evidence: det.evidence }, issues };
}

export interface Listing { title?: string; tagline?: string; description?: string; controls?: string }
export const LISTING_LIMITS: Record<keyof Listing, number> = { title: 80, tagline: 140, description: 5000, controls: 1000 };

export function parseListings(raw: unknown): { value: Partial<Record<Lang, Listing | null>>; issues: LangIssue[] } {
  const issues: LangIssue[] = [], value: Partial<Record<Lang, Listing | null>> = {};
  const err = (field: string, message: string, hint?: string) => issues.push({ level: 'error', field, message, hint });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { err('listing_translations', 'listing_translations must map a platform language to {title, tagline, description, controls}.'); return { value, issues }; }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lang = (k === 'zh-hans' || k === 'zh-Hans' ? 'zh' : k === 'zh-hant' || k === 'zh-Hant' ? 'zh-TW' : LANGS.find((l) => l.code.toLowerCase() === k.toLowerCase())?.code) as Lang | undefined;
    if (!lang) { err('listing_translations', `"${k}" is not one of the platform languages.`, `Platform languages: ${LANGS.map((l) => l.code).join(', ')}.`); continue; }
    if (v === null) { value[lang] = null; continue; }
    if (!v || typeof v !== 'object') { err('listing_translations', `${k} must be {title, tagline, description, controls}.`); continue; }
    const out: Listing = {};
    for (const [f, s] of Object.entries(v as Record<string, unknown>)) {
      if (!(f in LISTING_LIMITS)) { err('listing_translations', `${k}: unknown field "${f}".`, 'Fields: title, tagline, description, controls.'); continue; }
      const text = String(s ?? '').trim(), max = LISTING_LIMITS[f as keyof Listing];
      if (text.length > max) { err('listing_translations', `${k}.${f} is longer than ${max} characters.`); continue; }
      if (text) out[f as keyof Listing] = text;
    }
    value[lang] = out;
  }
  return { value, issues };
}

export interface LanguageRow { code: string; platform: Lang | null; interface: boolean; audio: boolean; subtitles: boolean; store: boolean; isDefault: boolean }
export function languageRows(l: Languages, listings: Lang[]): LanguageRow[] {
  const rows = new Map<string, LanguageRow>();
  for (const g of l.supported) rows.set(g.code, { code: g.code, platform: platformLangOf(g.code), interface: g.interface, audio: g.audio, subtitles: g.subtitles, store: false, isDefault: g.code === l.default });
  for (const lang of listings) {
    const hit = [...rows.values()].find((r) => r.platform === lang);
    if (hit) hit.store = true;
    else rows.set(PLATFORM_CODES[lang], { code: PLATFORM_CODES[lang], platform: lang, interface: false, audio: false, subtitles: false, store: true, isDefault: false });
  }
  const order = (r: LanguageRow) => (r.isDefault ? -1 : r.platform ? LANGS.findIndex((x) => x.code === r.platform) : 100);
  return [...rows.values()].sort((a, b) => order(a) - order(b) || a.code.localeCompare(b.code));
}

export function inYourLanguage(l: Languages, lang: Lang): { ok: boolean; row: GameLanguage | null; partial: boolean } {
  const row = l.supported.find((g) => platformLangOf(g.code) === lang) ?? null;
  return { ok: !!row && row.interface, row, partial: !!row && !row.interface };
}

export function platformLangsOf(l: Languages | null | undefined): Lang[] {
  const out: Lang[] = [];
  for (const g of l?.supported || []) { const p = platformLangOf(g.code); if (p && (g.interface || g.subtitles) && !out.includes(p)) out.push(p); }
  return out;
}

export function guessListingLang(text: string): string {
  const s = String(text || '');
  if (/[가-힯]/.test(s)) return 'ko';
  if (/[぀-ヿ]/.test(s)) return 'ja';
  if (/[一-鿿]/.test(s)) return /[們這說會國與為產開關時應從點擊將對]/.test(s) ? 'zh-TW' : 'zh';
  if (/[áéíóúñ¿¡]/i.test(s) && /\b(el|la|los|las|una?|de|del|y|en|tu|con|para)\b/i.test(s)) return 'es';
  return 'en';
}

export function listingLangCode(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const n = normLang(s);
  if (!n) return null;
  return platformLangOf(n) || matchLang(s) || n;
}

export function baseListingLang(p: { listing_lang?: string | null; title?: string | null; tagline?: string | null; description?: string | null }): string {
  return (p.listing_lang && listingLangCode(p.listing_lang)) || guessListingLang(`${p.title || ''} ${p.tagline || ''} ${(p.description || '').slice(0, 400)}`);
}

export const PLATFORM_LANGS: readonly Lang[] = LANGS.map((l) => l.code);

export function offeredListings(base: string, translated: readonly string[], _supported?: readonly Lang[] | null | undefined): Lang[] {
  const out: Lang[] = [];
  const b = matchLang(base);
  if (b) out.push(b);
  for (const k of translated) if (isLangCode(k) && !out.includes(k)) out.push(k);
  return out;
}
const isLangCode = (k: string): k is Lang => LANGS.some((l) => l.code === k);

export function pickListing(viewer: Lang, base: string, offered: readonly Lang[]): string {
  if (offered.includes(viewer)) return viewer;
  if (offered.includes('en')) return 'en';
  return matchLang(base) || base;
}

export function listingGaps(_own: Listing, tr: Listing | null | undefined): (keyof Listing)[] {
  const need: (keyof Listing)[] = ['title', 'tagline', 'description', 'controls'];
  return need.filter((f) => !String(tr?.[f] || '').trim());
}

export function missingListings(own: Listing & { lang: string }, translations: Record<string, Listing | undefined>, targetLangs: readonly Lang[] = PLATFORM_LANGS): { lang: Lang; fields: (keyof Listing)[] }[] {
  const base = matchLang(own.lang), out: { lang: Lang; fields: (keyof Listing)[] }[] = [];
  for (const l of targetLangs) {
    if (l === base) continue;
    const gaps = listingGaps(own, translations[l]);
    if (gaps.length) out.push({ lang: l, fields: gaps });
  }
  return out;
}

// =============================================================================================
// 5. Game Metadata, Genres, Age Rating & Mature Gate
// =============================================================================================
export type MetaIssue = LangIssue;

export const GENRES = [
  'action', 'adventure', 'arcade', 'board', 'card', 'casual', 'fighting', 'idle', 'music', 'platformer', 'puzzle', 'racing',
  'rpg', 'roguelike', 'sandbox', 'shooter', 'simulation', 'sports', 'strategy', 'survival', 'tower-defense', 'word', 'horror', 'educational',
] as const;
export type Genre = typeof GENRES[number];
const GENRE_ALIAS: Record<string, Genre> = {
  'role-playing': 'rpg', 'role playing': 'rpg', 'action-rpg': 'rpg', 'rogue-like': 'roguelike', 'roguelite': 'roguelike', 'rogue-lite': 'roguelike', 'platform': 'platformer',
  'platformers': 'platformer', 'puzzles': 'puzzle', 'shoot-em-up': 'shooter', 'shmup': 'shooter', 'fps': 'shooter', 'td': 'tower-defense', 'tower defense': 'tower-defense',
  'rhythm': 'music', 'trivia': 'word', 'quiz': 'word', 'clicker': 'idle', 'incremental': 'idle', 'sim': 'simulation', 'management': 'simulation', 'farming': 'simulation',
  'card game': 'card', 'board game': 'board', 'party': 'casual', 'hyper-casual': 'casual', 'beat-em-up': 'fighting', 'education': 'educational', 'learning': 'educational',
  'open-world': 'sandbox', 'building': 'sandbox', 'rts': 'strategy', 'tactics': 'strategy', 'turn-based': 'strategy', 'racer': 'racing', 'driving': 'racing',
};
export function normGenre(v: unknown): Genre | null {
  const s = String(v ?? '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  if ((GENRES as readonly string[]).includes(s)) return s as Genre;
  return GENRE_ALIAS[s] ?? GENRE_ALIAS[s.replace(/-/g, ' ')] ?? null;
}
export function genreTags(primary: Genre, secondary: Genre[], tags: string[]): string[] {
  const out: string[] = [primary, ...secondary.filter((g) => g !== primary).slice(0, 2)];
  const cap = out.length + 8;
  for (const t of tags) if (!out.includes(t) && !(GENRES as readonly string[]).includes(t) && out.length < cap) out.push(t);
  return out;
}
export function genresOf(tags: string[]): { primary: Genre | null; secondary: Genre[] } {
  const primary = tags[0] && (GENRES as readonly string[]).includes(tags[0]) ? tags[0] as Genre : null;
  return { primary, secondary: primary ? tags.slice(1, 3).filter((t): t is Genre => (GENRES as readonly string[]).includes(t)) : [] };
}

export const MODES = ['single', 'coop-local', 'coop-online', 'pvp-local', 'pvp-online'] as const;
export type Mode = typeof MODES[number];
export interface Players { min: number; max: number; modes: Mode[] }
export interface Progress { cloud_saves: boolean; leaderboards: boolean; offline: boolean }
export const ACCESSIBILITY = ['remappable-controls', 'colorblind-modes', 'subtitles', 'adjustable-difficulty', 'reduced-motion', 'scalable-text', 'one-handed', 'pause-anytime', 'no-time-pressure', 'visual-sound-cues'] as const;
export type Access = typeof ACCESSIBILITY[number];
export interface Content {
  violence: 'none' | 'cartoon' | 'fantasy' | 'realistic' | 'graphic';
  blood: boolean;
  language: 'none' | 'mild' | 'strong';
  fear: 'none' | 'mild' | 'intense';
  sexual: 'none' | 'suggestive' | 'nudity' | 'explicit';
  drugs: boolean;
  gambling: 'none' | 'simulated';
  flashing_lights: boolean;
  player_chat: boolean;
  adult_themes: boolean;
}
export const CONTENT_CHOICES: { [K in keyof Content]: readonly (Content[K] & (string | boolean))[] } = {
  violence: ['none', 'cartoon', 'fantasy', 'realistic', 'graphic'], blood: [false, true], language: ['none', 'mild', 'strong'], fear: ['none', 'mild', 'intense'],
  sexual: ['none', 'suggestive', 'nudity', 'explicit'], drugs: [false, true], gambling: ['none', 'simulated'], flashing_lights: [false, true], player_chat: [false, true],
  adult_themes: [false, true],
};
export type Age = 3 | 7 | 12 | 16 | 18;

export function ageRating(c: Content): { age: Age; reasons: (keyof Content | `${keyof Content}:${string}`)[] } {
  const hits: [Age, string][] = [];
  if (c.violence === 'graphic') hits.push([18, 'violence:graphic']);
  else if (c.violence === 'realistic') hits.push([c.blood ? 18 : 16, 'violence:realistic']);
  else if (c.violence === 'fantasy') hits.push([12, 'violence:fantasy']);
  else if (c.violence === 'cartoon') hits.push([7, 'violence:cartoon']);
  if (c.blood && c.violence !== 'realistic' && c.violence !== 'graphic') hits.push([12, 'blood']);
  if (c.language === 'strong') hits.push([16, 'language:strong']); else if (c.language === 'mild') hits.push([12, 'language:mild']);
  if (c.fear === 'intense') hits.push([16, 'fear:intense']); else if (c.fear === 'mild') hits.push([7, 'fear:mild']);
  if (c.sexual === 'explicit') hits.push([18, 'sexual:explicit']);
  else if (c.sexual === 'nudity') hits.push([18, 'sexual:nudity']);
  else if (c.sexual === 'suggestive') hits.push([16, 'sexual:suggestive']);
  if (c.drugs) hits.push([16, 'drugs']);
  if (c.gambling === 'simulated') hits.push([12, 'gambling:simulated']);
  if (c.adult_themes) hits.push([18, 'adult_themes']);
  const age = hits.reduce<number>((a, [n]) => Math.max(a, n), 3) as Age;
  return { age, reasons: hits.map(([, r]) => r) as never };
}

export type MatureCategory = 'sexual' | 'violence' | 'other';
export const MATURE_AGE = 18;
export function matureOf(c: Content | null | undefined): { mature: boolean; categories: MatureCategory[] } {
  if (!c) return { mature: false, categories: [] };
  const cats: MatureCategory[] = [];
  if (c.sexual === 'nudity' || c.sexual === 'explicit') cats.push('sexual');
  if (c.violence === 'graphic' || (c.violence === 'realistic' && c.blood)) cats.push('violence');
  if (!cats.length && ageRating(c).age >= MATURE_AGE) cats.push('other');
  return { mature: cats.length > 0, categories: cats };
}

export interface BuildMeta {
  players: Players | null;
  session_minutes: number | null;
  progress: Progress;
  accessibility: Access[] | null;
  content: Content | null;
}
export interface MetaRecord {
  v: 1;
  meta: BuildMeta;
  declared: (keyof BuildMeta | 'languages')[];
  detected: { multiplayer: boolean; progress: Progress; evidence: Record<string, string> };
  rating: { age: Age; reasons: string[] } | null;
  languages: LanguagesRecord;
}

const e = (issues: MetaIssue[], field: string, message: string, hint?: string) => issues.push({ level: 'error', field, message, hint });
const w = (issues: MetaIssue[], field: string, message: string, hint?: string) => issues.push({ level: 'warning', field, message, hint });

export function parsePlayers(raw: unknown, issues: MetaIssue[]): Players | null {
  if (raw === undefined || raw === null) return null;
  const r = (typeof raw === 'number' ? { min: 1, max: raw, modes: raw > 1 ? [] : ['single'] } : raw) as Record<string, unknown>;
  if (!r || typeof r !== 'object' || Array.isArray(r)) { e(issues, 'players', 'players must be {min, max, modes}.', 'Example: {"min": 1, "max": 4, "modes": ["single", "coop-online"]}.'); return null; }
  for (const k of Object.keys(r)) if (!['min', 'max', 'modes'].includes(k)) e(issues, 'players', `Unknown field "${k}".`, 'Fields: min, max, modes.');
  const min = Number(r.min ?? 1), max = Number(r.max ?? min);
  if (!Number.isInteger(min) || min < 1 || min > 100) e(issues, 'players.min', 'min must be a whole number from 1 to 100.');
  if (!Number.isInteger(max) || max < min || max > 1000) e(issues, 'players.max', 'max must be a whole number, at least min, at most 1000.');
  const modes: Mode[] = [];
  for (const m of Array.isArray(r.modes) ? r.modes : r.modes ? [r.modes] : []) { const s = String(m).toLowerCase().replace(/[_\s]/g, '-'); const id = ({ solo: 'single', 'single-player': 'single', coop: 'coop-online', 'co-op': 'coop-online', 'co-op-online': 'coop-online', 'co-op-local': 'coop-local', pvp: 'pvp-online', versus: 'pvp-online', 'couch-coop': 'coop-local', 'local-coop': 'coop-local', 'local-pvp': 'pvp-local', 'online-pvp': 'pvp-online', 'online-coop': 'coop-online' } as Record<string, Mode>)[s] ?? s; if ((MODES as readonly string[]).includes(id)) { if (!modes.includes(id as Mode)) modes.push(id as Mode); } else e(issues, 'players.modes', `Unknown mode "${m}".`, `Modes: ${MODES.join(', ')}.`); }
  if (!modes.length) e(issues, 'players.modes', 'modes must name at least one way to play.', `Modes: ${MODES.join(', ')}.`);
  if (modes.length === 1 && modes[0] === 'single' && max > 1) e(issues, 'players.max', 'A single-player-only game has max 1.', 'Add the multiplayer modes, or set max to 1.');
  if (!modes.includes('single') && min === 1 && max > 1 && modes.every((m) => m.endsWith('-local'))) w(issues, 'players.min', 'Only local multiplayer modes are listed but min is 1.', 'If one person can play alone, add "single".');
  return { min: Number.isInteger(min) ? min : 1, max: Number.isInteger(max) ? max : 1, modes };
}

export function parseContent(raw: unknown, issues: MetaIssue[]): Content | null {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { e(issues, 'content', 'content must be an object of descriptors.', 'Example: {"violence": "cartoon", "language": "none", "fear": "none"}. Every descriptor you leave out means none.'); return null; }
  const r = raw as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const k of Object.keys(r)) if (!(k in CONTENT_CHOICES)) e(issues, 'content', `Unknown descriptor "${k}".`, `Descriptors: ${Object.keys(CONTENT_CHOICES).join(', ')}.`);
  for (const [k, choices] of Object.entries(CONTENT_CHOICES) as [keyof Content, readonly (string | boolean)[]][]) {
    const v = r[k];
    if (v === undefined) { out[k] = choices[0]; continue; }
    const val = typeof choices[0] === 'boolean' ? (v === true || v === 'true' || v === 'yes') ? true : (v === false || v === 'false' || v === 'no' || v === 'none') ? false : v : String(v).toLowerCase();
    if (!choices.includes(val as string | boolean)) { e(issues, `content.${k}`, `${k} must be one of ${choices.join(', ')}.`); out[k] = choices[0]; } else out[k] = val;
  }
  return out as unknown as Content;
}

export function parseAccessibility(raw: unknown, issues: MetaIssue[]): Access[] | null {
  if (raw === undefined || raw === null) return null;
  const out: Access[] = [];
  for (const a of Array.isArray(raw) ? raw : [raw]) { const id = String(a).toLowerCase().replace(/[_\s]/g, '-').replace(/^colou?r-?blind.*/, 'colorblind-modes').replace(/^remap.*/, 'remappable-controls'); if ((ACCESSIBILITY as readonly string[]).includes(id)) { if (!out.includes(id as Access)) out.push(id as Access); } else if (id !== 'none') e(issues, 'accessibility', `Unknown accessibility feature "${a}".`, `Features: ${ACCESSIBILITY.join(', ')}. Use [] when there are none.`); }
  return out;
}

const META_RX = {
  local: /\blocalStorage\b|\bindexedDB\b/,
  fetch: /\bfetch\s*\(|\bWebSocket\s*\(/,
};
const SDK_GLOBAL = String.raw`(?:(?:window|globalThis|self)\s*\.\s*)?GCP\b`;
const reEsc = (x: string) => x.replace(/[$]/g, '\\$&');

function sdkNames(texts: Iterable<string>): { objs: string[]; members: Set<string> } {
  const objs = new Set(['GCP', 'G', 'gcp']), members = new Set<string>(), all = [...texts];
  const alias = new RegExp(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:\(\s*)?${SDK_GLOBAL}(?:\s*\|\|[^;\n]*)?\s*\)?\s*(?=[;,)\n]|$)`, 'g');
  const destructure = new RegExp(String.raw`\{([^{}]*)\}\s*=\s*${SDK_GLOBAL}(?!\s*\??\.)`, 'g');
  const helperArrow = new RegExp(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(\s*\)|[A-Za-z_$][\w$]*)\s*=>\s*\(?\s*${SDK_GLOBAL}(?!\s*\??\.)`, 'g');
  const helperFn = new RegExp(String.raw`\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*return\s+\(?\s*${SDK_GLOBAL}(?!\s*\??\.)`, 'g');
  const helpers = new Set<string>();
  for (const s of all) {
    for (const m of s.matchAll(alias)) if (!['window', 'globalThis', 'self'].includes(m[1])) objs.add(m[1]);
    for (const m of s.matchAll(destructure)) for (const part of m[1].split(',')) { const k = part.split(':')[0].trim(); if (k) members.add(k); }
    for (const m of [...s.matchAll(helperArrow), ...s.matchAll(helperFn)]) helpers.add(m[1]);
  }
  if (helpers.size) {
    const names = [...helpers].map(reEsc).join('|');
    const viaHelper = new RegExp(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:${names})\s*\(\s*\)`, 'g');
    for (const s of all) for (const m of s.matchAll(viaHelper)) objs.add(m[1]);
  }
  return { objs: [...[...objs].map(reEsc), ...[...helpers].map((h) => String.raw`${reEsc(h)}\s*\(\s*\)`)], members };
}

const sdkUse = (objs: string[], services: string[], call = String.raw`\s*\??\.`) =>
  new RegExp(String.raw`(?<![\w$])(?:${objs.join('|')})\s*\??\.\s*(?:${services.join('|')})\b${call}|(?<![\w$])(?:${objs.join('|')})\s*\[\s*['"\`](?:${services.join('|')})['"\`]\s*\]`);

const CHAT_WORD = /\bchat|\bsendMessage\b|\bsendChat\b/i;
const NOT_CHAT_FIELD = /\b(?:type\s*=\s*["']?(?:hidden|number|range|checkbox|radio|color|file|password|email|search|button|submit))|code|room|lobby|join|name|seed|\bpin\b/i;
const SHORT_FIELD = 12;
function freeTextField(s: string): boolean {
  for (const m of s.matchAll(/<textarea\b[^>]*>|<input\b[^>]*>/gi)) {
    if (NOT_CHAT_FIELD.test(m[0])) continue;
    const ml = m[0].match(/maxlength\s*=\s*["']?(\d+)/i);
    if (ml && Number(ml[1]) <= SHORT_FIELD) continue;
    return true;
  }
  if (/contenteditable/i.test(s) || /createElement\(\s*['"`]textarea/i.test(s)) return true;
  if (/createElement\(\s*['"`]input/i.test(s)) {
    const lens = [...s.matchAll(/maxLength\s*=\s*(\d+)|setAttribute\(\s*['"`]maxlength['"`]\s*,\s*['"`]?(\d+)/gi)].map((x) => Number(x[1] || x[2]));
    if (!lens.length || lens.some((n) => n > SHORT_FIELD)) return true;
  }
  return false;
}

export function buildMeta(gcp: Record<string, unknown>, texts: Map<string, string> | Record<string, string>, paths: string[]): { record: MetaRecord; issues: MetaIssue[] } {
  const t = texts instanceof Map ? texts : new Map(Object.entries(texts));
  const issues: MetaIssue[] = [], ev: Record<string, string> = {};
  const find = (rx: RegExp, key: string, why: string) => { for (const [f, s] of t) if (rx.test(s)) { ev[key] = `${why} (${f})`; return true; } return false; };
  const chatLike = () => { const word = [...t].find(([, s]) => CHAT_WORD.test(s)), field = [...t].find(([, s]) => freeTextField(s)); if (word && field) ev.chat = `chat-like code (${word[0]}) and a free-text field (${field[0]})`; return !!(word && field); };
  const { objs, members } = sdkNames(t.values());
  const used = (services: string[], key: string, why: string, call?: string) => services.some((x) => members.has(x)) ? (ev[key] = `${why} (taken from GCP by name)`, true) : find(sdkUse(objs, services, call), key, why);
  const multiplayer = used(['room'], 'multiplayer', 'GCP.room', String.raw`\s*\(`) || used(['match'], 'multiplayer', 'GCP.match.find', String.raw`\s*\??\.\s*find\b`)
    || find(/@gcp\/net\.js/, 'multiplayer', '@gcp/net.js');
  const saves = used(['save', 'playerStats'], 'cloud_saves', 'GCP.save or GCP.playerStats'), boards = used(['leaderboard'], 'leaderboards', 'GCP.leaderboard');
  const network = find(META_RX.fetch, 'network', 'fetch or WebSocket');
  const detectedProgress: Progress = { cloud_saves: saves, leaderboards: boards, offline: !multiplayer && !network };
  const declared: MetaRecord['declared'] = [];

  const players = parsePlayers(gcp.players, issues);
  if (players) declared.push('players');
  if (players && multiplayer && players.modes.every((m) => m === 'single' || m.endsWith('-local'))) w(issues, 'players.modes', 'The game plays online (GCP.room or GCP.match.find) but no online mode is declared.', 'Add coop-online or pvp-online.');
  if (players && !multiplayer && players.modes.some((m) => m.endsWith('-online'))) w(issues, 'players.modes', 'An online mode is declared but the game never opens a room (GCP.room) or finds a match (GCP.match.find).', 'Online play on this platform goes through GCP.room or GCP.match.find; check the mode list.');

  let session: number | null = null;
  if (gcp.session_minutes !== undefined && gcp.session_minutes !== null) {
    const n = Number(gcp.session_minutes);
    if (!Number.isFinite(n) || n < 1 || n > 600) e(issues, 'session_minutes', 'session_minutes is the length of a typical session in minutes, from 1 to 600.'); else { session = Math.round(n); declared.push('session_minutes'); }
  }

  let progress = detectedProgress;
  if (gcp.progress !== undefined && gcp.progress !== null) {
    const p = gcp.progress as Record<string, unknown>;
    if (!p || typeof p !== 'object') e(issues, 'progress', 'progress must be {cloud_saves, leaderboards, offline}.');
    else {
      for (const k of Object.keys(p)) if (!['cloud_saves', 'leaderboards', 'offline'].includes(k)) e(issues, 'progress', `Unknown field "${k}".`);
      progress = { cloud_saves: p.cloud_saves === undefined ? saves : !!p.cloud_saves, leaderboards: p.leaderboards === undefined ? boards : !!p.leaderboards, offline: p.offline === undefined ? detectedProgress.offline : !!p.offline };
      if (progress.cloud_saves && !saves) w(issues, 'progress.cloud_saves', 'Cloud saves are declared but the game never calls GCP.save.', 'Saves only follow the player across devices through GCP.save.');
      declared.push('progress');
    }
  }
  const accessibility = parseAccessibility(gcp.accessibility, issues);
  if (accessibility) declared.push('accessibility');
  const content = parseContent(gcp.content, issues);
  if (content) declared.push('content');
  if (content && multiplayer && !content.player_chat && chatLike()) w(issues, 'content.player_chat', 'The game plays online and has chat-like code, but player_chat is false.', 'Set player_chat: true if players can send each other text.');
  const langs = buildLanguages(gcp.languages, t, paths);
  issues.push(...langs.issues);
  if (langs.record.declared) declared.push('languages');
  const rating = content ? ageRating(content) : null;
  return { record: { v: 1, meta: { players, session_minutes: session, progress, accessibility, content }, declared, detected: { multiplayer, progress: detectedProgress, evidence: ev }, rating, languages: langs.record }, issues };
}

export function missingForPublish(meta: MetaRecord | null | undefined, compatDeclared: boolean, tags: string[]): string[] {
  const miss: string[] = [];
  if (!genresOf(tags).primary) miss.push(`genre (update_project {genre}: one of ${GENRES.join(', ')})`);
  if (!compatDeclared) miss.push('requirements (what the game needs from the browser)');
  if (!meta?.declared.includes('languages')) miss.push('languages');
  if (!meta?.declared.includes('players')) miss.push('players ({min, max, modes})');
  if (!meta?.declared.includes('content')) miss.push('content (descriptors for the age rating; {} when the game has none of them)');
  return miss;
}

export const sessionBucket = (m: number) => (m < 5 ? '<5' : m <= 15 ? '5-15' : m <= 30 ? '15-30' : m <= 60 ? '30-60' : '60+');
export const MANIFEST = 'gcp.json';
export const BUILD_FIELDS = ['requirements', 'languages', 'players', 'session_minutes', 'progress', 'accessibility', 'content'] as const;

export function mergeManifest(workspace: Uint8Array, incoming: Uint8Array): { bytes: Uint8Array; carried: string[] } | null {
  const parse = (b: Uint8Array) => { try { const j = JSON.parse(new TextDecoder().decode(b)); return j && typeof j === 'object' && !Array.isArray(j) ? j as Record<string, unknown> : null; } catch { return null; } };
  const old = parse(workspace), next = parse(incoming);
  if (!old || !next) return null;
  const carried = BUILD_FIELDS.filter((f) => old[f] !== undefined && next[f] === undefined);
  if (!carried.length) return null;
  const out: Record<string, unknown> = { ...next };
  for (const f of carried) out[f] = old[f];
  return { bytes: new TextEncoder().encode(JSON.stringify(out, null, 2) + '\n'), carried };
}

// =============================================================================================
// 6. Platform Tags
// =============================================================================================
export const TAG_GROUPS = {
  theme: [
    'fantasy', 'sci-fi', 'space', 'cyberpunk', 'steampunk', 'post-apocalyptic', 'medieval', 'historical', 'mythology', 'military',
    'western', 'pirates', 'ninja', 'superheroes', 'zombies', 'monsters', 'dinosaurs', 'animals', 'robots', 'aliens', 'magic',
    'nature', 'ocean', 'farming', 'cooking', 'city', 'school', 'detective', 'mystery', 'dungeon', 'vehicles',
  ],
  mood: [
    'relaxing', 'cozy', 'cute', 'funny', 'wholesome', 'family-friendly', 'dark', 'atmospheric', 'spooky', 'emotional',
    'story-rich', 'fast-paced', 'challenging', 'competitive', 'satisfying',
  ],
  gameplay: [
    'physics', 'procedural', 'crafting', 'building', 'base-building', 'exploration', 'open-world', 'stealth', 'turn-based',
    'real-time', 'deck-building', 'match-3', 'hidden-object', 'endless', 'bullet-hell', 'hack-and-slash', 'twin-stick',
    'metroidvania', 'point-and-click', 'management', 'tycoon', 'trading', 'collecting', 'upgrades', 'loot', 'permadeath',
    'boss-fights', 'level-editor', 'choices-matter', 'character-customization', 'tactics', 'auto-battler', 'merge', 'logic',
    'minigames', 'typing', 'drawing', 'math', 'one-button', 'short-sessions',
  ],
  players: ['multiplayer', 'co-op', 'pvp', 'local-multiplayer', 'asynchronous'],
  style: [
    'pixel-art', 'low-poly', 'voxel', 'hand-drawn', 'cartoon', 'realistic', 'minimalist', 'retro', 'neon', '2d', '3d',
    'isometric', 'top-down', 'side-view', 'first-person', 'third-person',
  ],
} as const;
export type TagGroup = keyof typeof TAG_GROUPS;
export type Tag = typeof TAG_GROUPS[TagGroup][number];
export const TAGS: readonly Tag[] = Object.values(TAG_GROUPS).flat() as Tag[];
export const MAX_TAGS = 8;
export const MIN_TAGS = 2;

const ALIAS: Record<string, Tag> = {
  'multi-player': 'multiplayer', online: 'multiplayer', 'online-multiplayer': 'multiplayer', mmo: 'multiplayer', coop: 'co-op', cooperative: 'co-op', 'co-operative': 'co-op',
  'online-co-op': 'co-op', versus: 'pvp', 'player-vs-player': 'pvp', 'pv-p': 'pvp', 'local-co-op': 'local-multiplayer', 'couch-co-op': 'local-multiplayer', 'split-screen': 'local-multiplayer',
  'hot-seat': 'local-multiplayer', hotseat: 'local-multiplayer', 'pass-and-play': 'local-multiplayer', async: 'asynchronous', 'play-by-mail': 'asynchronous', 'turn-based-multiplayer': 'asynchronous',
  scifi: 'sci-fi', 'science-fiction': 'sci-fi', 'sci fi': 'sci-fi', futuristic: 'sci-fi', 'outer-space': 'space', galaxy: 'space', planets: 'space', 'space-exploration': 'space',
  'post-apocalypse': 'post-apocalyptic', apocalypse: 'post-apocalyptic', knights: 'medieval', castle: 'medieval', history: 'historical', myths: 'mythology', gods: 'mythology',
  war: 'military', army: 'military', cowboys: 'western', 'wild-west': 'western', pirate: 'pirates', samurai: 'ninja', superhero: 'superheroes', zombie: 'zombies', undead: 'zombies',
  monster: 'monsters', dinosaur: 'dinosaurs', animal: 'animals', pets: 'animals', cats: 'animals', dogs: 'animals', robot: 'robots', mechs: 'robots', alien: 'aliens',
  wizard: 'magic', witch: 'magic', spells: 'magic', dragons: 'fantasy', 'high-fantasy': 'fantasy', forest: 'nature', garden: 'nature', underwater: 'ocean', sea: 'ocean', fishing: 'ocean',
  farm: 'farming', food: 'cooking', restaurant: 'cooking', urban: 'city', 'crime': 'detective', investigation: 'detective', dungeons: 'dungeon', 'dungeon-crawler': 'dungeon',
  cars: 'vehicles', trucks: 'vehicles', driving: 'vehicles', relax: 'relaxing', relaxed: 'relaxing', chill: 'relaxing', calm: 'relaxing', zen: 'relaxing', comfy: 'cozy',
  kawaii: 'cute', adorable: 'cute', comedy: 'funny', humor: 'funny', humour: 'funny', silly: 'funny', wholesome: 'wholesome', family: 'family-friendly', kids: 'family-friendly',
  'kid-friendly': 'family-friendly', grim: 'dark', gloomy: 'dark', moody: 'atmospheric', ambient: 'atmospheric', scary: 'spooky', creepy: 'spooky', halloween: 'spooky',
  story: 'story-rich', narrative: 'story-rich', 'story-driven': 'story-rich', fast: 'fast-paced', frantic: 'fast-paced', hard: 'challenging', difficult: 'challenging',
  'skill-based': 'challenging', 'high-score': 'competitive', 'score-attack': 'competitive', esports: 'competitive', 'physics-based': 'physics', ragdoll: 'physics',
  'procedural-generation': 'procedural', procgen: 'procedural', generated: 'procedural', random: 'procedural', craft: 'crafting', build: 'building', construction: 'building',
  'base-builder': 'base-building', colony: 'base-building', explore: 'exploration', 'open-world': 'open-world', openworld: 'open-world', sneaking: 'stealth', 'turn based': 'turn-based',
  'turn-based-strategy': 'turn-based', realtime: 'real-time', deckbuilder: 'deck-building', 'deck-builder': 'deck-building', deckbuilding: 'deck-building', match3: 'match-3',
  'match-three': 'match-3', 'hidden-objects': 'hidden-object', 'endless-runner': 'endless', runner: 'endless', infinite: 'endless', 'bullet hell': 'bullet-hell', danmaku: 'bullet-hell',
  'hack-n-slash': 'hack-and-slash', 'hack and slash': 'hack-and-slash', 'twin-stick-shooter': 'twin-stick', 'point and click': 'point-and-click', 'point-click': 'point-and-click',
  manager: 'management', 'resource-management': 'management', business: 'tycoon', economy: 'trading', merchant: 'trading', shop: 'trading', collect: 'collecting', collectibles: 'collecting',
  progression: 'upgrades', 'upgrade': 'upgrades', items: 'loot', 'loot-based': 'loot', 'perma-death': 'permadeath', bosses: 'boss-fights', 'boss-battles': 'boss-fights',
  'level-editor': 'level-editor', 'user-levels': 'level-editor', choices: 'choices-matter', 'multiple-endings': 'choices-matter', 'branching-story': 'choices-matter',
  customization: 'character-customization', 'character-creator': 'character-customization', tactical: 'tactics', autobattler: 'auto-battler', 'auto-chess': 'auto-battler',
  merging: 'merge', brain: 'logic', 'brain-teaser': 'logic', 'logic-puzzle': 'logic', minigame: 'minigames', 'mini-games': 'minigames', 'party-games': 'minigames',
  typing: 'typing', keyboard: 'typing', paint: 'drawing', painting: 'drawing', art: 'drawing', maths: 'math', numbers: 'math', 'one-tap': 'one-button', 'one-touch': 'one-button',
  'tap': 'one-button', quick: 'short-sessions', short: 'short-sessions', 'bite-sized': 'short-sessions', pixel: 'pixel-art', pixelart: 'pixel-art', '8-bit': 'pixel-art',
  '16-bit': 'pixel-art', lowpoly: 'low-poly', voxels: 'voxel', 'hand drawn': 'hand-drawn', handdrawn: 'hand-drawn', toon: 'cartoon', cel: 'cartoon', 'cel-shaded': 'cartoon',
  photorealistic: 'realistic', minimal: 'minimalist', simple: 'minimalist', 'retro-style': 'retro', 'old-school': 'retro', oldschool: 'retro', vintage: 'retro', synthwave: 'neon',
  vaporwave: 'neon', glow: 'neon', '2-d': '2d', '3-d': '3d', isometric: 'isometric', topdown: 'top-down', 'top down': 'top-down', overhead: 'top-down', 'side-scroller': 'side-view',
  sidescroller: 'side-view', 'side-scrolling': 'side-view', 'side scroller': 'side-view', 'first person': 'first-person', fp: 'first-person', 'third person': 'third-person',
};

const slug = (v: unknown) => String(v ?? '').toLowerCase().trim().replace(/[_]+/g, '-').replace(/[^\p{L}\p{N}\- ]/gu, '').replace(/\s+/g, ' ').slice(0, 40);
const isTag = (s: string): s is Tag => (TAGS as readonly string[]).includes(s);

export function normTag(v: unknown): Tag | null {
  const s = slug(v);
  if (!s) return null;
  if (isTag(s)) return s;
  if (ALIAS[s]) return ALIAS[s];
  const dashed = s.replace(/ /g, '-');
  if (isTag(dashed)) return dashed;
  if (ALIAS[dashed]) return ALIAS[dashed];
  if (dashed.endsWith('s') && isTag(dashed.slice(0, -1))) return dashed.slice(0, -1) as Tag;
  return null;
}

export function tagGroup(tag: string): TagGroup | 'genre' | null {
  if ((GENRES as readonly string[]).includes(tag)) return 'genre';
  for (const [g, list] of Object.entries(TAG_GROUPS)) if ((list as readonly string[]).includes(tag)) return g as TagGroup;
  return null;
}

export function suggestTags(v: unknown, n = 3): string[] {
  const s = slug(v).replace(/ /g, '-');
  if (!s) return [];
  const dist = (a: string, b: string) => {
    const d = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) { let prev = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; } }
    return d[b.length];
  };
  const all = [...TAGS, ...GENRES] as string[];
  return all.map((x) => [x, x.includes(s) || s.includes(x) ? 0 : dist(s, x)] as [string, number]).filter(([, d]) => d <= Math.max(2, Math.floor(s.length / 3))).sort((a, b) => a[1] - b[1]).slice(0, n).map(([x]) => x);
}

export interface TagIssue { word: string; suggestions: string[] }
export interface TagReading { word: string; as: string; kind: 'tag' | 'genre' }

export function parseTags(raw: unknown): { tags: Tag[]; genres: Genre[]; unknown: TagIssue[]; read_as: TagReading[] } {
  const tags: Tag[] = [], genres: Genre[] = [], unknown: TagIssue[] = [], read_as: TagReading[] = [];
  for (const w of Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw]) {
    const g = (GENRES as readonly string[]).includes(slug(w).replace(/ /g, '-')) ? slug(w).replace(/ /g, '-') as Genre : null;
    const tag = g ? null : normTag(w), genre = g ?? (tag ? null : normGenre(w));
    const word = String(w).slice(0, 40);
    if (tag) { if (!tags.includes(tag)) tags.push(tag); if (tag !== word) read_as.push({ word, as: tag, kind: 'tag' }); }
    else if (genre) { if (!genres.includes(genre)) genres.push(genre); read_as.push({ word, as: genre, kind: 'genre' }); }
    else unknown.push({ word, suggestions: suggestTags(w) });
  }
  return { tags, genres, unknown, read_as };
}

export function tagNotes(read: TagReading[], stored: string[]): string[] {
  return read.map((r) => r.kind === 'tag' ? `"${r.word}" was stored as the platform tag "${r.as}".`
    : stored.includes(r.as) ? `"${r.word}" is a genre, not a tag: it was stored as ${stored[0] === r.as ? 'the primary genre' : 'a secondary genre'} "${r.as}".`
      : `"${r.word}" is a genre, not a tag, and was not kept: a game has one primary and up to two secondary genres (genre and genres).`);
}

export function normalizeStoredTags(stored: unknown): string[] {
  const out: string[] = [];
  for (const w of Array.isArray(stored) ? stored : []) {
    const s = slug(w).replace(/ /g, '-');
    const v = (GENRES as readonly string[]).includes(s) ? s : normTag(w) ?? normGenre(w);
    if (v && !out.includes(v)) out.push(v);
  }
  const gs = out.filter((x) => tagGroup(x) === 'genre').slice(0, 3), ts = out.filter((x) => tagGroup(x) !== 'genre').slice(0, MAX_TAGS);
  return [...gs, ...ts];
}

export const tagsOnly = (tags: string[]) => tags.filter((t) => tagGroup(t) !== 'genre');

export function missingTags(stored: string[]): string | null {
  const known = tagsOnly(normalizeStoredTags(stored)), off = stored.filter((w) => tagGroup(String(w)) === null);
  if (off.length) return `tags (${off.map((w) => `"${w}"`).join(', ')} ${off.length === 1 ? 'is' : 'are'} not on the platform list: choose tags with game_metadata {tags})`;
  if (known.length < MIN_TAGS) return `tags (at least ${MIN_TAGS} from the platform list; ${known.length} so far)`;
  return null;
}

export function missingToPublish(meta: MetaRecord | null | undefined, compatDeclared: boolean, tags: string[]): string[] {
  const t = missingTags(tags);
  return [...missingForPublish(meta, compatDeclared, tags), ...(t ? [t] : [])];
}
