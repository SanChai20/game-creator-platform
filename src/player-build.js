// What players download, when it differs from what the creator uploaded. Two things, both about keeping a game's source
// on the creator's side:
//
//   1. Debug source maps (game.js.map, style.css.map, and their .gz/.br) are never served to players: a map with
//      sourcesContent is the original source, word for word. They stay in the version for the creator (pull_version) and
//      are served in the preview to the game's owner only, for the browser's developer tools. Always on. A file that is
//      only called .map (a tile map, game.map) is the game's own data and is served as before.
//   2. With gcp.json "publish": { "minify": true }, the game's own JavaScript is minified for players. The version keeps
//      the files as uploaded (pull_version, diff_versions, merges and the release checks see them); the minified copies
//      sit beside it under pv/<project>/<version>/ and the game host serves them in their place. Verification plays the
//      copies, so what is verified is what players get.
//   3. Inline source maps (//# sourceMappingURL=data:…, the original source inside the script itself) are taken out of
//      what players get, with or without minify, by the same player copies. A file whose bytes must stay as uploaded (an
//      integrity hash pins it, or a .br file) cannot be cleaned: the static check and the version's report name it, to be
//      rebuilt without the map.
//
// Plain JavaScript so the pipeline, the static checks and node tests share it.
import { parse } from 'acorn';

/** A debug source map by its name: <name>.js.map, .mjs.map, .cjs.map, .css.map, optionally precompressed. The game Worker
    (src/runtime/game-worker.js, DEBUG_MAP) keeps a copy of this pattern; tests/player-build.mjs checks they agree. */
export const DEBUG_MAP = /\.(?:m?js|cjs|css)\.map(?:\.(?:gz|br))?$/i;
export const isDebugMap = (path) => DEBUG_MAP.test(String(path || ''));

export const playerKey = (pid, n, path) => `pv/${pid}/${n}/${path}`;
export const MAX_FILE = 3 * 1024 * 1024;      // a larger script is a library or an engine build: left as it is
export const MAX_TOTAL = 4 * 1024 * 1024;     // what one version minifies at most (the pipeline's CPU time)
// Engines whose builds are the engine's own minified output: their games are left alone. Code libraries (three, pixi,
// phaser, babylon) and plain games are the creator's own code around a library, and are minified.
const CODE_ENGINES = new Set(['custom', 'three', 'pixi', 'phaser', 'babylon']);

/** Whether this version asks for minifying and can have it. */
export function wantsMinify(manifest) {
  return !!(manifest && manifest.minify === true && (!manifest.engine || CODE_ENGINES.has(manifest.engine.id)));
}

/** The files to make player copies of: the game's own scripts, never server code (never served) or a vendored copy. */
export function candidates(files) {
  return files.filter((f) => /\.(?:m?js|cjs)(?:\.gz)?$/i.test(f.path) && !/^server\//.test(f.path) && !/(?:^|\/)(?:vendor|node_modules)\//.test(f.path)
    && !/\.min\.m?js(?:\.gz)?$/i.test(f.path) && f.size > 0 && f.size <= MAX_FILE);
}

/** Text that is already minified (a library's build, an earlier minify): long lines, few of them. */
export function looksMinified(text) {
  if (text.length < 4000) return false;
  const lines = text.split('\n').length;
  return text.length / lines > 400;
}

/** Whether the script uses import/export (an ES module), so its top level is its own and may be renamed. */
export function isModule(text) {
  try {
    const ast = parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return ast.body.some((n) => /^(?:Import|Export)/.test(n.type)) || usesImportMeta(ast);
  } catch { return false; }
}
/** import.meta in the code itself (not in a comment or a string): a MetaProperty node anywhere in the tree. */
function usesImportMeta(node) {
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'MetaProperty' && n.meta && n.meta.name === 'import') return true;
    for (const k in n) { const v = n[k]; if (v && typeof v === 'object') stack.push(v); }
  }
  return false;
}

const SOURCE_MAP_COMMENT = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm;
/**
 * Minifies one script for players. Keeps: import and export names and every module address (minifiers never rewrite
 * them), license comments (/*! … *\/, @license, @preserve), function and class names (games read Function.name and
 * constructor.name), and the top level of a classic script (other scripts and the page call its names). Drops comments,
 * whitespace and source map references. Returns null when it would not be smaller or the script does not parse.
 */
export async function minifyScript(text) {
  const module = isModule(text);
  let out;
  try {
    // loaded when a version is minified, not when the platform starts
    const { minify: terser } = await import('terser');
    out = await terser(text, {
      module, ecma: 2020, sourceMap: false,
      compress: { passes: 1, keep_fargs: true, unsafe: false, pure_getters: false },
      mangle: { keep_classnames: true, keep_fnames: true },
      keep_classnames: true, keep_fnames: true,
      format: { comments: /^!|@license|@preserve|@cc_on/i, ascii_only: false },
    });
  } catch { return null; }
  const code = String(out && out.code || '').replace(SOURCE_MAP_COMMENT, '');
  if (!code || code.length >= text.length) return null;
  return code;
}

const enc = new TextEncoder(), dec = new TextDecoder();
async function through(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
/** Inflates gzip up to `max` bytes; null past it (a small file that expands without end never fills memory). */
async function gunzipAtMost(bytes, max) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader(), parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(n); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

/**
 * Scripts a page pins with Subresource Integrity (<script integrity=…>, <link rel=modulepreload integrity=…>, an import
 * map's "integrity" section): their bytes must stay as uploaded, or the browser refuses to run them. Paths from the
 * bundle root, resolved against the page's folder.
 */
export function pinnedScripts(pages) {
  const out = new Set();
  const ORIGIN = 'https://game.invalid';
  const add = (base, ref) => {
    let u;
    try { u = new URL(String(ref || '').trim(), base); } catch { return; }
    if (u.origin !== ORIGIN) return;   // another site's file is not ours to change
    let p = u.pathname.replace(/^\/+/, '');
    try { p = decodeURIComponent(p); } catch { /* keep as written */ }
    out.add(p);
    out.add(p + '.gz');   // a precompressed twin is served for the same URL
  };
  for (const { path, text } of pages) {
    // references resolve against the page's own <base href>, as the browser resolves them
    let base = `${ORIGIN}/${path}`;
    const b = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(text);
    if (b) { try { base = new URL((b[1] ?? b[2] ?? b[3]).trim(), base).href; } catch { /* ignored, as browsers do */ } }
    for (const m of text.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/\bintegrity\s*=/i.test(tag)) continue;
      const ref = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      if (ref) add(base, ref[1] ?? ref[2] ?? ref[3]);
    }
    for (const m of text.matchAll(/<script\b[^>]*type\s*=\s*["']?importmap["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
      try { for (const k of Object.keys(JSON.parse(m[1]).integrity || {})) add(base, k); } catch { /* not JSON */ }
    }
  }
  return out;
}

// Inline source maps: //# sourceMappingURL=data:… in a script (/*# … */ in a stylesheet) carries the original source
// inside the file itself, so hiding .map files does not hide it. Every published version is checked for them, minify or not.
export const MAX_SCAN_FILE = 16 * 1024 * 1024;   // a larger file is not read: listed as left unchecked
export const MAX_SCAN_TOTAL = 64 * 1024 * 1024;  // what one version reads looking for inline maps
const INLINE_MAP = /[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:/;
const INLINE_MAP_LINE = /^[ \t]*(?:\/\/[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:[^\r\n]*|\/\*[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:[\s\S]*?\*\/)[ \t]*(?:\r?\n|$)/gm;
export const hasInlineMap = (text) => INLINE_MAP.test(String(text || ''));
/** The text without its inline source map comments; still matching hasInlineMap when one is not on a line of its own. */
export const stripInlineMaps = (text) => String(text).replace(INLINE_MAP_LINE, '');
/** The files checked for inline maps: every script and stylesheet players can download (server code never is). */
export const scanned = (files) => files.filter((f) => /\.(?:m?js|cjs|css)(?:\.gz|\.br)?$/i.test(f.path) && !/^server\//.test(f.path) && f.size > 0);

/**
 * Makes the player copies of one version. read(path) gives a file's bytes (Uint8Array), write(path, bytes) stores a copy.
 * Always: a script or stylesheet with an inline source map gets a copy without it. With minify (gcp.json "publish":
 * { "minify": true }): the game's own scripts get minified copies. Returns the copies made ({ path, size }), the scripts
 * not minified and why, the files players still get with an inline map (or that could not be checked) and why, and the
 * bytes saved.
 */
export async function buildPlayerCopies(files, read, write, { minify = true } = {}) {
  const made = [], skipped = [], kept = [];
  let total = 0, scanTotal = 0, saved = 0;
  const pages = [];
  for (const f of files) if (/\.html?$/i.test(f.path) && f.size <= MAX_FILE) { const b = await read(f.path); if (b) pages.push({ path: f.path, text: dec.decode(b) }); }
  const pinned = pinnedScripts(pages);
  const want = new Set(minify ? candidates(files).map((f) => f.path) : []);
  for (const f of scanned(files)) {
    const gz = /\.gz$/i.test(f.path), br = /\.br$/i.test(f.path), candidate = want.has(f.path);
    if (candidate && pinned.has(f.path)) skipped.push({ path: f.path, why: 'pinned by an integrity hash' });
    if (br) { kept.push({ path: f.path, why: 'brotli files are served as uploaded and cannot be checked' }); continue; }
    if (f.size > MAX_SCAN_FILE || scanTotal + f.size > MAX_SCAN_TOTAL) {
      if (candidate && !pinned.has(f.path)) skipped.push({ path: f.path, why: 'over the amount one version minifies' });
      kept.push({ path: f.path, why: 'too large to check' }); continue;
    }
    scanTotal += f.size;
    let bytes = await read(f.path);
    if (!bytes) { if (candidate) skipped.push({ path: f.path, why: 'missing' }); continue; }
    if (gz) {
      try { bytes = await gunzipAtMost(bytes, MAX_SCAN_FILE); } catch { if (candidate) skipped.push({ path: f.path, why: 'not valid gzip' }); continue; }
      if (!bytes) { if (candidate && !pinned.has(f.path)) skipped.push({ path: f.path, why: 'too large once inflated' }); kept.push({ path: f.path, why: 'too large to check' }); continue; }
    }
    const text = dec.decode(bytes), mapped = hasInlineMap(text);
    if (pinned.has(f.path)) {
      // its bytes must stay as uploaded: the creator rebuilds it without the inline map
      if (mapped) kept.push({ path: f.path, why: 'pinned by an integrity hash: rebuild it without an inline source map' });
      continue;
    }
    let code = null;
    if (candidate) {
      // counted at its inflated size: the minifier's CPU time goes by the text it reads
      if (total + bytes.byteLength > MAX_TOTAL || bytes.byteLength > MAX_FILE) skipped.push({ path: f.path, why: 'over the amount one version minifies' });
      else if (looksMinified(text)) skipped.push({ path: f.path, why: 'already minified' });
      else {
        total += bytes.byteLength;
        code = await minifyScript(text);
        if (code == null) skipped.push({ path: f.path, why: 'not smaller, or not parsed' });
      }
    }
    if (code == null && mapped) {
      code = stripInlineMaps(text);
      if (hasInlineMap(code)) { kept.push({ path: f.path, why: 'its inline source map is not on a line of its own: rebuild it without one' }); continue; }
    }
    if (code == null) continue;
    let out = enc.encode(code);
    if (gz) out = await through(out, new CompressionStream('gzip'));
    await write(f.path, out);
    made.push({ path: f.path, size: out.byteLength });
    saved += Math.max(0, f.size - out.byteLength);
  }
  return { made, skipped, kept, saved };
}
