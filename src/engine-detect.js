// Which engine exported a game, and what that means for the platform: the engine's own runtime files (never parsed by
// the static checks, never counted as the creator's work by the originality check), its compression, whether it needs
// threads (cross-origin isolation), a service worker, WebAssembly, and what to tell the creator. One source of truth
// for the static checks (src/projects.ts), the originality check, compatibility and the runtime adapters. Plain
// JavaScript so the Worker, the web app and node tests share it.
//
// Detection goes by the files an export writes (names are reliable; most engines' code is minified or compressed)
// and, where it helps, by index.html and a few small text files.

/** @typedef {{ level: 'info' | 'warning', code: string, message: string, hint?: string }} EngineDiagnostic */
/**
 * @typedef {{
 *   id: string, name: string, majorVersion?: string, confidence: 'high' | 'medium', evidence: string[],
 *   compression: string[], needsThreads: boolean, usesServiceWorker: boolean, usesWasm: boolean, wasmBytes: number,
 *   vendorPaths: Set<string>, entryHtml: string, adapterEligible: boolean, diagnostics: EngineDiagnostic[]
 * }} EngineProfile
 */

const base = (p) => p.split('/').pop() || '';
const dir = (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i + 1); };
const strip = (p) => p.replace(/\.(br|gz|unityweb)$/i, '');
const isWasm = (p) => /\.wasm(\.(br|gz|unityweb))?$/i.test(p) || /\.wasm\.unityweb$/i.test(p);

/** Engines whose export the platform knows, with the files that name them and the files that are the engine's own. */
const ENGINES = [
  {
    id: 'unity', name: 'Unity',
    match: (P, T) => P.some((p) => /(^|\/)Build\/[^/]+\.loader\.js$/i.test(p) || /(^|\/)Build\/UnityLoader\.js$/i.test(p) || /\.framework\.js(\.(br|gz|unityweb))?$/i.test(p)) || /createUnityInstance\s*\(/.test(T.html),
    vendor: (p) => /(^|\/)Build\/[^/]+\.(loader|framework)\.js(\.(br|gz|unityweb))?$/i.test(p) || /(^|\/)Build\/UnityLoader\.js$/i.test(p)
      || /(^|\/)Build\/[^/]+\.wasm(\.(br|gz|unityweb))?$/i.test(p) || /(^|\/)TemplateData\//.test(p),
    version: (P) => (P.some((p) => /UnityLoader\.js$/.test(p)) ? 'Unity 2019 or older' : 'Unity 2020 or newer'),
    threads: (P, T) => P.some((p) => /(^|\/)Build\/[^/]+\.worker\.js/i.test(p)) || /PThread\b/.test(T.framework),
  },
  {
    id: 'godot', name: 'Godot',
    match: (P, T) => /GODOT_CONFIG|\$GODOT_|new Engine\(/.test(T.html) || (P.some((p) => /\.pck(\.(br|gz))?$/.test(p)) && P.some((p) => isWasm(p))),
    vendor: (p, ctx) => { const b = ctx.godotBase; if (!b) return false; const n = strip(p); return n === `${b}.js` || n === `${b}.wasm` || n === `${b}.side.wasm` || n === `${b}.worker.js` || n === `${b}.service.worker.js` || n === `${b}.offline.html` || /\.audio(\.position)?\.worklet\.js$/.test(n) && n.startsWith(b) || n === `${b}.icon.png` || n === `${b}.apple-touch-icon.png`; },
    version: (P, T) => (/ensureCrossOriginIsolationHeaders|emscriptenPoolSize|GODOT_THREADS_ENABLED/.test(T.html) || P.some((p) => /\.audio\.position\.worklet\.js$/.test(p)) ? 'Godot 4' : /gdnativeLibs|GODOT_CONFIG/.test(T.html) ? 'Godot 3' : undefined),
    // 4.3+: GODOT_THREADS_ENABLED says; 4.0–4.2 and threaded 3.x builds ship a .worker.js
    threads: (P, T) => /GODOT_THREADS_ENABLED\s*=\s*true/.test(T.html) || (!/GODOT_THREADS_ENABLED\s*=\s*false/.test(T.html) && P.some((p) => /\.worker\.js$/.test(p) && !/service\.worker/.test(p))),
  },
  {
    id: 'cocos', name: 'Cocos Creator',
    match: (P, T) => P.some((p) => /^cocos-js\//.test(p) || /(^|\/)cocos2d-js(-min)?\.js$/.test(p)) || (P.includes('application.js') && P.includes('src/settings.json')) || /cocos|cc\.game\.run/i.test(T.html) && P.some((p) => /^assets\/(internal|main)\//.test(p)),
    vendor: (p) => /^cocos-js\//.test(p) || /(^|\/)cocos2d-js(-min)?\.js$/.test(p) || /^src\/(system\.bundle|polyfills\.bundle)\.js$/.test(p) || /^src\/chunks\//.test(p) || /^assets\/internal\//.test(p) || /^physics-.*\.js$/.test(p),
    // its boot files (application.js, index.js, main.js) have names any game can use: they are checked as the game's own
    version: (P) => (P.some((p) => /^cocos-js\//.test(p)) ? 'Cocos Creator 3' : P.some((p) => /cocos2d-js/.test(p)) ? 'Cocos Creator 2' : undefined),
  },
  {
    id: 'construct', name: 'Construct',
    match: (P) => P.some((p) => /(^|\/)scripts\/c3runtime\.js$/.test(p) || /(^|\/)c2runtime\.js$/.test(p)),
    vendor: (p) => /(^|\/)scripts\/(c3runtime|c3main|main|dispatchworker|jobworker|workermain|offlineclient|register-sw|supportcheck)\.js$/.test(p) || /(^|\/)scripts\/[^/]+\.wasm$/.test(p) || /(^|\/)c2runtime\.js$/.test(p) || p === 'sw.js' || /^workermain\.js$/.test(p),
    version: (P) => (P.some((p) => /c3runtime/.test(p)) ? 'Construct 3' : 'Construct 2'),
  },
  {
    id: 'gamemaker', name: 'GameMaker',
    match: (P) => P.some((p) => /^html5game\//.test(p)) || (P.some((p) => /(^|\/)runner\.wasm/.test(p)) && P.some((p) => /\.unx$/.test(p))),
    vendor: (p) => /^html5game\/sound\/worklets\//.test(p) || /(^|\/)runner\.(js|wasm)(\.(br|gz))?$/.test(p) || /(^|\/)audio-worklet\.js$/.test(p),
    version: (P) => (P.some((p) => /runner\.wasm/.test(p)) ? 'GameMaker (GX / WASM)' : 'GameMaker (HTML5)'),
  },
  {
    id: 'defold', name: 'Defold',
    match: (P) => P.some((p) => /(^|\/)dmloader\.js$/.test(p)) || P.some((p) => /(^|\/)archive\/[^/]+\.(arcd|arci|dmanifest)\d+$/.test(p)),
    vendor: (p) => /(^|\/)dmloader\.js$/.test(p) || /_wasm\.js$/.test(p) || /_asmjs\.js$/.test(p) || (/\.wasm(\.(br|gz))?$/.test(p) && !p.includes('/')),
  },
  {
    id: 'playcanvas', name: 'PlayCanvas',
    match: (P) => P.some((p) => /(^|\/)playcanvas[^/]*\.js$/.test(p)) && P.some((p) => /(^|\/)__start__\.js$/.test(p)),
    vendor: (p) => /(^|\/)playcanvas[^/]*\.js$/.test(p) || /(^|\/)__start__\.js$/.test(p) || /(^|\/)__modules__\.js$/.test(p),
  },
  {
    id: 'laya', name: 'LayaAir',
    // the engine's own library, not a scene file alone: an empty .ls must not make a whole libs/ folder the engine's
    match: (P) => P.some((p) => /(^|\/)libs\/(min\/)?laya\.[^/]+\.js$/.test(p)),
    vendor: (p) => /(^|\/)libs\/(?:min\/)?laya\.[^/]+\.js$/i.test(p),
  },
  {
    id: 'egret', name: 'Egret',
    match: (P) => P.some((p) => /(^|\/)libs\/modules\/egret\//.test(p)),
    vendor: (p) => /(^|\/)libs\/modules\/egret\//.test(p),
  },
  {
    id: 'rpgmaker', name: 'RPG Maker',
    match: (P) => P.some((p) => /^js\/(rmmz|rpg)_[a-z]+\.js$/.test(p)),
    vendor: (p) => /^js\/libs\//.test(p) || /^js\/(rmmz|rpg)_[a-z]+\.js$/.test(p),   // js/main.js is the game's to check
    version: (P) => (P.some((p) => /^js\/rmmz_/.test(p)) ? 'RPG Maker MZ' : 'RPG Maker MV'),
  },
  {
    id: 'gdevelop', name: 'GDevelop',
    match: (P, T) => P.some((p) => /(^|\/)pixi-renderers\//.test(p)) || /gdjs\./.test(T.html),
    vendor: (p) => p === 'gd.js' || /(^|\/)(pixi-renderers|Extensions)\/[^/]+\.js$/i.test(p) || /^(runtimegame|runtimescene|runtimeobject|[a-z]+-tools)[^/]*\.js$/i.test(p),
  },
  {
    id: 'bevy', name: 'Bevy',
    match: (P, T) => P.some((p) => /_bg\.wasm(\.(br|gz))?$/.test(p)) && /bevy/i.test(T.html + T.small),
    vendor: () => false,
  },
  {
    id: 'emscripten', name: 'Emscripten (C/C++)',
    match: (P, T) => /\bModule\b[\s\S]{0,4000}(canvas|locateFile|onRuntimeInitialized)|emscripten/i.test(T.html) && P.some((p) => isWasm(p)),
    vendor: () => false,
    threads: (P, T) => P.some((p) => /\.worker\.js$/.test(p)) && /pthread|SharedArrayBuffer/i.test(T.html + T.small),
  },
];

/** Web-native frameworks: the game's own code calls the platform; named for the report and the stats only. */
const FRAMEWORKS = [
  ['phaser', 'Phaser', /(^|\/)phaser(\.min)?\.js$/i, /\bPhaser\.Game\b/],
  ['babylon', 'Babylon.js', /(^|\/)babylon[^/]*\.js$/i, /\bBABYLON\.Engine\b/],
  ['pixi', 'PixiJS', /(^|\/)pixi(\.min)?\.m?js$/i, /\bPIXI\.Application\b/],
  ['three', 'Three.js', /(^|\/)three(\.module)?(\.min)?\.m?js$/i, /from\s+["']three["']/],
];

/**
 * The engine profile of a bundle.
 * @param {{ path: string, size: number }[]} files
 * @param {Map<string, string> | Record<string, string>} texts  the text files read so far (index.html at least)
 * @param {{ isolation?: unknown, auto_adapt?: unknown }} [declared]  gcp.json "engine"
 * @returns {EngineProfile}
 */
export function detectEngine(files, texts, declared = {}) {
  const P = files.map((f) => f.path);
  const get = (k) => (texts instanceof Map ? texts.get(k) : texts?.[k]) || '';
  const html = get('index.html');
  const fw = P.find((p) => /\.framework\.js(\.(br|gz))?$/.test(p));   // read by the caller, precompressed or not (src/projects.ts)
  const small = P.filter((p) => /\.(m?js|html)$/.test(p) && p !== 'index.html').slice(0, 12).map(get).join('\n').slice(0, 400000);
  const T = { html, framework: fw ? get(fw).slice(0, 2_000_000) : '', small };
  const pck = P.find((p) => /\.pck(\.(br|gz))?$/.test(p) && !p.includes('/'));
  const ctx = { godotBase: pck ? strip(pck).replace(/\.pck$/, '') : (P.find((p) => /^[^/]+\.wasm(\.(br|gz))?$/.test(p)) || '').replace(/\.wasm(\.(br|gz))?$/, '') || null };
  const wasm = files.filter((f) => isWasm(f.path));
  const compression = [...new Set(P.map((p) => (/\.br$/i.test(p) ? 'br' : /\.gz$/i.test(p) ? 'gz' : /\.unityweb$/i.test(p) ? 'unityweb' : null)).filter(Boolean))];
  const usesServiceWorker = P.some((p) => /(^|\/)(sw|service-?worker|[^/]+\.service\.worker)\.js$/i.test(p)) || /serviceWorker\s*\.\s*register\s*\(/.test(html);
  const hit = ENGINES.find((e) => e.match(P, T));
  const fwHit = !hit && FRAMEWORKS.find(([, , file, code]) => P.some((p) => file.test(p)) || code.test(html + small));
  const id = hit ? hit.id : fwHit ? fwHit[0] : 'custom';
  const vendorPaths = new Set(hit ? P.filter((p) => hit.vendor(p, ctx)) : []);
  const evidence = hit ? P.filter((p) => vendorPaths.has(p)).slice(0, 5) : fwHit ? P.filter((p) => fwHit[2].test(p)).slice(0, 3) : [];
  const auto = declared && typeof declared === 'object' ? declared : {};
  const declaredIso = auto.isolation === true || auto.isolation === 'require-corp' ? 'require-corp' : auto.isolation === false || auto.isolation === 'none' ? 'none' : 'auto';
  const detectedThreads = !!(hit?.threads && hit.threads(P, T));
  const needsThreads = declaredIso === 'require-corp' || (declaredIso === 'auto' && detectedThreads);
  const hasCanvas = /<canvas\b/i.test(html) || /createElement\(\s*["']canvas["']\s*\)/.test(small);
  const profile = {
    id, name: hit ? hit.name : fwHit ? fwHit[1] : 'Custom', ...(hit?.version && hit.version(P, T) ? { majorVersion: hit.version(P, T) } : {}),
    confidence: hit || fwHit ? 'high' : 'medium', evidence,
    compression: compression.length ? compression : ['none'], needsThreads, usesServiceWorker,
    usesWasm: wasm.length > 0, wasmBytes: wasm.reduce((n, f) => n + f.size, 0), vendorPaths, entryHtml: 'index.html',
    adapterEligible: auto.auto_adapt !== false && (!!hit || wasm.length > 0 || hasCanvas),
    diagnostics: [],
  };
  profile.diagnostics = diagnose(profile, files, T, { detectedThreads, declaredIso });
  return profile;
}

/** What to tell the creator about an engine export, as advice with the fix. Never blocks. */
function diagnose(e, files, T, o) {
  const out = [];
  const add = (level, code, message, hint) => out.push({ level, code, message, ...(hint ? { hint } : {}) });
  const bigRaw = files.filter((f) => /\.wasm$/.test(f.path) && f.size > 10 * 1024 * 1024);
  if (bigRaw.length) add('warning', 'wasm_uncompressed', `${bigRaw.map((f) => `${f.path} (${Math.round(f.size / 1048576)} MB)`).join(', ')} ${bigRaw.length > 1 ? 'are' : 'is'} uncompressed.`, 'Upload it precompressed instead (Brotli as .wasm.br, or gzip as .wasm.gz): the platform serves it with its Content-Encoding, players download 60–75% less, and it counts at its compressed size against storage. Unity: Compression Format Brotli. Godot, Emscripten, Defold: brotli -k the file (or gzip -k) and upload that instead.');
  if (e.id === 'unity' && /not supported on mobile|unityShowBanner/.test(T.html) && /isMobile|Mobi|Android/.test(T.html)) add('info', 'unity_mobile_banner', 'The Unity template warns that WebGL builds are not supported on mobile devices.', 'The platform hides that banner (real errors still show). Test the game on a phone with debug_preview: Unity WebGL runs on recent phones, but large builds can run out of memory there.');
  if (e.id === 'godot' && o.detectedThreads) add(o.declaredIso === 'none' ? 'warning' : 'info', 'godot_threads', `This ${e.majorVersion || 'Godot'} export uses threads${o.declaredIso === 'none' ? ', but gcp.json "engine": {"isolation": "none"} turns cross-origin isolation off, so it will not start' : ': the game is served cross-origin isolated (SharedArrayBuffer), which works in current Chrome, Edge, Firefox and Safari'}.`, 'For the widest reach (older iPhones, embeds), export with Thread Support off (Godot 4.3+).');
  if (e.usesServiceWorker) add('info', 'service_worker', 'The export registers a service worker (offline support).', 'On the platform the game is cached by the platform, and a game\'s own service worker would keep expired sessions and stale versions, so the runtime does not install it. Nothing to do; you can switch the engine\'s PWA or offline option off.');
  const roots = [...new Set([...T.html.matchAll(/(?:src|href)\s*=\s*["']\/(?!\/)([^"'?#]+)/g)].map((m) => m[1]))].slice(0, 5);
  if (roots.length) add('warning', 'root_paths', `index.html loads files by root-relative paths (${roots.map((r) => '/' + r).join(', ')}).`, 'Use relative paths ("Build/game.js", not "/Build/game.js"; Vite: base: "./"). The runtime rewrites the common cases, but a relative path always works.');
  const names = new Set(files.map((f) => f.path.split('/').pop()));
  const refs = [...new Set([...T.html.matchAll(/["'`/]([\w.\-]+\.(?:br|gz|unityweb))["'`]/g)].map((m) => m[1]))];
  const missing = refs.filter((r) => !names.has(r));
  if (missing.length) add('warning', 'compressed_missing', `index.html refers to ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not in the upload.`, 'Upload the export folder as it is (the compressed files included) with the sync_command from create_upload_url. File names are case-sensitive.');
  return out;
}

/** True for a path the originality check must not count as the creator's own: the engine's runtime and stock files. */
export const isEngineVendor = (profile, path) => !!profile && profile.vendorPaths.has(path);

/** The profile in the shape a version's manifest keeps (manifest.engine). */
export function engineRecord(profile, autoAdapt) {
  return {
    id: profile.id, name: profile.name, ...(profile.majorVersion ? { majorVersion: profile.majorVersion } : {}),
    autoAdapt: !!autoAdapt, isolation: profile.needsThreads ? 'require-corp' : 'none', usesWasm: profile.usesWasm,
    compression: profile.compression, usesServiceWorker: profile.usesServiceWorker, wasmBytes: profile.wasmBytes,
  };
}
