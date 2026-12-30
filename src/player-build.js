// What players download, when it differs from what the creator uploaded. Two things, both about keeping a game's source
// on the creator's side:
//
//   1. Debug source maps (game.js.map, style.css.map, and their .gz/.br) are never served to players: a map with
//      sourcesContent is the original source, word for word. They stay in the version for the creator (pull_version) and
//      are served in the preview to the game's owner only, for the browser's developer tools. Always on. A file that is
//      only called .map is told apart by what it holds: a source map (game.wasm.map, main.ts.map) is held back the same
//      way (the deploy lists it in the manifest, debugMaps), the game's own data (a tile map, game.map) is served as before.
//   2. The game's own JavaScript is minified for players: on for every version deployed since 2026-12-06 (audit F-04),
//      off with gcp.json "publish": { "minify": false }; the deploy records the choice in the manifest. The version keeps
//      the files as uploaded (pull_version, diff_versions, merges and the release checks see them); the minified copies
//      sit beside it under pv/<project>/<version>/ and the game host serves them in their place. Verification plays the
//      copies, so what is verified is what players get.
//   3. Inline source maps (//# sourceMappingURL=data:…, the original source inside the script itself) are taken out of
//      what players get, with or without minify, by the same player copies. A file whose bytes must stay as uploaded (an
//      integrity hash pins it, or a .br file) cannot be cleaned: the static check and the version's report name it, to be
//      rebuilt without the map.
//
// Plain JavaScript so the pipeline, the static checks and node tests share it.
import { inflateStart } from './upload-check.js';
import { cspPinsInline, dataUrlText, docBase, inlineCode, integrityRefs, resolveRef, scanHtml, scriptKind } from './html-scan.js';
import {
  checkBundleLocalSync,
  cleanInlineMapsLocalSync,
  computeCleanInlineMaps,
  computeIntegrityUse,
  computeMinifyClean,
  computeScanHtml,
  computeSriScan,
  integrityUseLocalSync,
  minifyCleanLocalSync,
  sriScanLocalSync,
} from './compute-client.js';

/** A debug source map by its name: <name>.js.map, .mjs.map, .cjs.map, .css.map, optionally precompressed. The game Worker
    (src/runtime/game-worker.js, DEBUG_MAP) keeps a copy of this pattern; tests/player-build.mjs checks they agree. */
export const DEBUG_MAP = /\.(?:m?js|cjs|css)\.map(?:\.(?:gz|br))?$/i;
export const isDebugMap = (path) => DEBUG_MAP.test(String(path || ''));
/** Any other file named .map (game.wasm.map, main.ts.map, app.bundle.map, main.map, precompressed too): a source map or
    the game's own data (a tile map). Told apart by what it holds (audit 2026-12-06 F-05): isSourceMapText. */
export const OTHER_MAP = /\.map(?:\.(?:gz|br))?$/i;
/** The start of a file is a source map (JSON with "version": 3 and its sources, mappings or sections), with or without
    the )]}' prefix some tools write. A source map lists "sources" (and sourcesContent) before "mappings" as a rule, so
    the first 64 KB tell. */
export function isSourceMapText(text) {
  const t = String(text || '').slice(0, 65536).replace(/^\uFEFF/, '').replace(/^\)\]\}'[^\n]*\n/, '').trimStart();
  return t.startsWith('{') && /"version"\s*:\s*3\b/.test(t) && /"(?:sources|mappings|sections)"\s*:/.test(t);
}
/** A file under the bundle's server/ folder, which the game Worker never serves (src/runtime/game-worker.js, isServerPath). */
export function isServerPath(path) {
  const parts = [];
  for (const seg of String(path).split('/')) { if (!seg || seg === '.') continue; if (seg === '..') parts.pop(); else parts.push(seg); }
  return parts[0] === 'server';
}

export const playerKey = (pid, n, path) => `pv/${pid}/${n}/${path}`;
export const MAX_FILE = 3 * 1024 * 1024;      // a larger script is a library or an engine build: left as it is
export const MAX_TOTAL = 4 * 1024 * 1024;     // what one version minifies at most (the pipeline's CPU time)
// Engines whose builds are the engine's own minified output: their games are left alone. Code libraries (three, pixi,
// phaser, babylon) and plain games are the creator's own code around a library, and are minified.
const CODE_ENGINES = new Set(['custom', 'three', 'pixi', 'phaser', 'babylon']);

/** Whether this version is minified for players and can be (manifest.minify is recorded at deploy: true unless gcp.json
    says "minify": false; older versions without it stay as they were). */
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
  const res = checkBundleLocalSync({
    files: [{ path: 'check.js', text: String(text ?? ''), kind: 'mjs', sourceType: 'module' }],
    allPaths: [],
  });
  const js = res && res.jsResults && res.jsResults[0];
  return Boolean(js && js.parsed && js.isModule);
}

/**
 * Minifies one script for players. Keeps: import and export names and every module address (minifiers never rewrite
 * them), license comments (/*! … *\/, @license, @preserve), function and class names (games read Function.name and
 * constructor.name), and the top level of a classic script (other scripts and the page call its names). Drops comments,
 * whitespace and source map references. Returns null when it would not be smaller or the script does not parse.
 */
export async function minifyScript(text, opts = {}) {
  const src = String(text ?? '');
  const req = { files: [{ path: 'script.js', text: src, kind: 'js', minify: true, cleanInlineMap: true }] };
  const res = opts && opts.compute ? await computeMinifyClean(opts.compute, req) : minifyCleanLocalSync(req);
  const item = res && res.results && res.results[0];
  return item && item.minified && item.text ? item.text : null;
}

// a byte-order mark stays in the text, so a file's text gives back its bytes (its integrity digest) exactly
const enc = new TextEncoder(), dec = new TextDecoder('utf-8', { ignoreBOM: true });
async function through(bytes, stream) { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()); }
/**
 * Scripts a page pins with Subresource Integrity (<script integrity=…>, <link rel=modulepreload integrity=…>, an import
 * map's "integrity" section): their bytes must stay as uploaded, or the browser refuses to run them. Paths from the
 * bundle root, resolved against the page's folder.
 */
export function pinnedScripts(pages) {
  /** @type {Set<string> & { tooDeep?: boolean }} */
  const out = new Set();
  // resolved as the browser resolves them: the document's <base href>, then the page's address (src/html-scan.js); an
  // iframe's srcdoc page counts from its parent's base, and its own tags pin files just the same
  const walk = (base, els, depth) => {
    for (const ref of integrityRefs(els)) {
      const p = resolveRef(base, els, ref);
      if (p == null) continue;   // another site's file is not ours to change
      out.add(p);
      out.add(p + '.gz');   // a precompressed twin is served for the same URL
      out.add(p + '.br');
    }
    if (depth >= MAX_FRAME_DEPTH) { if (els.some((e) => e.tag === 'iframe' && Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc'))) out.tooDeep = true; return; }
    const inner = docBase(base, els);
    if (inner == null) return;
    for (const e of els) if (e.tag === 'iframe' && Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc')) walk(inner, scanHtml(e.attrs.srcdoc), depth + 1);
  };
  for (const { path, text, els } of pages) walk(path, els || scanHtml(text), 0);
  return out;
}

async function pinnedScriptsAsync(pages, compute) {
  if (!compute) return pinnedScripts(pages);
  /** @type {Set<string> & { tooDeep?: boolean }} */
  const out = new Set();
  const walk = async (base, els, depth) => {
    for (const ref of integrityRefs(els)) {
      const p = resolveRef(base, els, ref);
      if (p == null) continue;
      out.add(p);
      out.add(p + '.gz');
      out.add(p + '.br');
    }
    if (depth >= MAX_FRAME_DEPTH) { if (els.some((e) => e.tag === 'iframe' && Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc'))) out.tooDeep = true; return; }
    const inner = docBase(base, els);
    if (inner == null) return;
    for (const e of els) if (e.tag === 'iframe' && Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc')) await walk(inner, await computeScanHtml(compute, e.attrs.srcdoc), depth + 1);
  };
  for (const { path, text, els } of pages) await walk(path, els || await computeScanHtml(compute, text), 0);
  return out;
}

/**
 * Where code may set an integrity hash at run time, which pins a file no page names: null when it provably cannot,
 * else { line, what }. The default is to keep: every use of an "integrity" property, attribute or key must be one
 * that can only give a number or a flag, or the version keeps its bytes. Allowed, and nothing else:
 *   - reading it (hull.integrity > 0, show(hull.integrity));
 *   - setting it to a constant number, flag or nothing ({ integrity: 90 }, hull.integrity = false), to arithmetic
 *     (hull.integrity = hull.integrity - dmg, hull.integrity -= 5: always a number), a comparison or a negation;
 *   - a variable of that name, used only as a variable.
 * Anything else counts, wherever the element, the request or the value comes from: a string ("intact" is not a hash,
 * but nothing tells it apart from one), a variable or a parameter (it may hold a hash however it is assigned), a
 * key held as a string ("integrity" alone), code that does not parse. Text without the word is not parsed at all.
 */
export function integrityUse(text) {
  text = String(text || '');
  if (!/integrity/i.test(text)) return null;
  return integrityUseLocalSync(text);
}
async function integrityUseAsync(text, compute) {
  text = String(text || '');
  if (!/integrity/i.test(text)) return null;
  return compute ? computeIntegrityUse(compute, text) : integrityUseLocalSync(text);
}
/** Whether code may set an integrity hash at run time (integrityUse). */
export function setsIntegrityAtRunTime(text) { return integrityUse(text) != null; }

/**
 * gcp.json "publish": { "keep": ["levels/*.js", "boot.js", "levels/**\u002f*.js"] }: files players get byte for byte.
 * "*" is any part of one folder or file name, "**" any number of folders, none included (levels/**\u002f*.js matches
 * levels/1.js and levels/a/b/1.js). Matched segment by segment, without regular expressions, so a pattern costs time in
 * proportion to its length times the path's. A precompressed twin (.gz, .br) goes with its file.
 */
function segMatch(pat, s) {
  // one segment with * wildcards: the classic two-pointer match, linear in practice and never exponential
  let p = 0, i = 0, star = -1, mark = 0;
  while (i < s.length) {
    if (p < pat.length && pat[p] !== '*' && pat[p] === s[i]) { p++; i++; }
    else if (p < pat.length && pat[p] === '*') { star = p++; mark = i; }
    else if (star !== -1) { p = star + 1; i = ++mark; }
    else return false;
  }
  while (p < pat.length && pat[p] === '*') p++;
  return p === pat.length;
}
export function globMatch(glob, path) {
  // the file's own name (levels/1.js.gz) matches, and so does its name without the compression (levels/*.js)
  path = String(path);
  return globMatchOne(glob, path) || (/\.(?:gz|br)$/i.test(path) && globMatchOne(glob, path.replace(/\.(?:gz|br)$/i, '')));
}
function globMatchOne(glob, path) {
  const g = String(glob).trim().replace(/^\.?\/+/, '').split('/').filter((x, i, a) => x !== '' || i === a.length - 1);
  const t = path.split('/');
  // reachable[j]: the pattern so far can end having used the first j segments of the path
  let reach = new Array(t.length + 1).fill(false); reach[0] = true;
  for (const seg of g) {
    const next = new Array(t.length + 1).fill(false);
    if (seg === '**') { let on = false; for (let j = 0; j <= t.length; j++) { on = on || reach[j]; next[j] = on; } }
    else for (let j = 0; j < t.length; j++) if (reach[j] && segMatch(seg, t[j])) next[j + 1] = true;
    reach = next;
  }
  return reach[t.length];
}
/** A matcher for publish.keep, and the patterns that match none of `paths` (a typo would otherwise drop protection). */
export function keepMatcher(globs, paths = null) {
  const list = (Array.isArray(globs) ? globs : []).filter((g) => typeof g === 'string' && g.trim());
  const has = (path) => list.some((g) => globMatch(g, path));
  has.unmatched = paths ? list.filter((g) => !paths.some((p) => globMatch(g, p))) : [];
  return has;
}

// Inline source maps: //# sourceMappingURL=data:… in a script (/*# … */ in a stylesheet, either inside an HTML page's
// own <script> or <style>) carries the original source inside the file itself, so hiding .map files does not hide it.
// Every published version is checked for them, minify or not. They are found and taken out by the real comment
// boundaries of the language (oxc's parser/lexer for JavaScript, a CSS tokenizer that knows strings and url()), and a
// cleaned script must give the same tokens as the original, so only the comment itself ever goes. The static check
// (src/projects.ts) asks the same question of the same function, so what deploy_preview says is what the build does.
export const MAX_SCAN_FILE = 16 * 1024 * 1024;   // a larger file is not read: listed as left unchecked
export const MAX_SCAN_TOTAL = 64 * 1024 * 1024;  // what one version reads looking for inline maps
const LOOSE_MAP = /[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:/;
/** Text that may carry an inline map: a cheap first look before the real one. */
export const mayHaveInlineMap = (text) => LOOSE_MAP.test(String(text || ''));
/** What kind of text a file is, by name: 'js', 'css', 'html' or null (precompressed names count by their inner name). */
export const textKind = (path) => { const m = /\.(m?js|cjs|css|html?)(?:\.(?:gz|br))?$/i.exec(String(path || '')); return m ? (/^htm/i.test(m[1]) ? 'html' : /css/i.test(m[1]) ? 'css' : 'js') : null; };

/**
 * One script's or stylesheet's text without its inline source maps: { found, text, left }. found: it carries one. text: the
 * cleaned text, or null when it cannot be cleaned safely (it does not parse, or taking the comment out would change
 * the code). Only the map comments go; every other byte stays.
 */
export function cleanInlineMaps(text, kind) {
  text = String(text);
  const k = kind || 'js';
  if (k !== 'html' && !mayHaveInlineMap(text)) return { found: false, text, left: [] };
  return cleanInlineMapsLocalSync(text, k);
}

async function batchCleanInlineMaps(items, compute) {
  const out = new Map();
  const todo = [];
  for (const it of items) {
    if (it.kind !== 'html' && !mayHaveInlineMap(it.text)) {
      out.set(it.path, { found: false, text: it.text, left: [] });
    } else if (!compute) {
      out.set(it.path, cleanInlineMapsLocalSync(it.text, it.kind || 'js'));
    } else {
      todo.push(it);
    }
  }
  if (todo.length && compute) {
    const BATCH_MAX_BYTES = 6 * 1024 * 1024;
    let cur = [];
    let curBytes = 0;
    const flush = async () => {
      if (!cur.length) return;
      const res = await computeMinifyClean(compute, {
        files: cur.map((x) => ({ path: x.path, text: x.text, kind: x.kind || 'js', minify: false, cleanInlineMap: true })),
      });
      for (const r of (res && res.results) || []) {
        out.set(r.path, r.inlineMap || { found: false, text: r.text ?? null, left: [] });
      }
      cur = [];
      curBytes = 0;
    };
    for (const x of todo) {
      const sz = x.text.length;
      if (cur.length && curBytes + sz > BATCH_MAX_BYTES) await flush();
      cur.push(x);
      curBytes += sz;
    }
    await flush();
  }
  return out;
}

/** The files checked for inline maps: every script, stylesheet and page players can download (server code never is). */
export const scanned = (files) => files.filter((f) => textKind(f.path) && !/^server\//.test(f.path) && f.size > 0);

/** The code a file runs, piece by piece: a script's text; a page's own inline scripts, its data: scripts, and the
    scripts of its srcdoc and data: iframe pages, a few levels deep. */
function codeRunFromEls(els, depth = 0, flags = {}, compute = null) {
  const out = [];
  for (const e of els) {
    if (e.tag === 'script') {
      const d = dataUrlText(e.attrs.src);
      if (d != null) { out.push(d); continue; }
      if (Object.prototype.hasOwnProperty.call(e.attrs, 'src')) continue;
      const k = scriptKind(e.attrs);
      if (k === 'classic' || k === 'module') out.push(e.body ? e.body.text : e.open || '');
    }
    if (e.tag === 'iframe') {
      const sub = Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc') ? e.attrs.srcdoc : dataUrlText(e.attrs.src);
      if (sub != null && depth >= MAX_FRAME_DEPTH) flags.tooDeep = true;
      else if (sub != null && !compute) out.push(...codeRunFromEls(scanHtml(sub), depth + 1, flags, null));
    }
  }
  return out;
}

async function codeRunAsync(path, text, compute, depth = 0, flags = {}, preEls = null) {
  if (textKind(path) !== 'html') return [text];
  const els = preEls || (compute ? await computeScanHtml(compute, text) : scanHtml(text));
  if (!compute) return codeRunFromEls(els, depth, flags, null);
  const out = [];
  for (const e of els) {
    if (e.tag === 'script') {
      const d = dataUrlText(e.attrs.src);
      if (d != null) { out.push(d); continue; }
      if (Object.prototype.hasOwnProperty.call(e.attrs, 'src')) continue;
      const k = scriptKind(e.attrs);
      if (k === 'classic' || k === 'module') out.push(e.body ? e.body.text : e.open || '');
    }
    if (e.tag === 'iframe') {
      const sub = Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc') ? e.attrs.srcdoc : dataUrlText(e.attrs.src);
      if (sub != null && depth >= MAX_FRAME_DEPTH) flags.tooDeep = true;
      else if (sub != null) out.push(...await codeRunAsync('x.html', sub, compute, depth + 1, flags, null));
    }
  }
  return out;
}

// srcdoc and data: frame pages are read this many levels deep; a page that nests deeper keeps every file as uploaded
export const MAX_FRAME_DEPTH = 8;
// Files searched for integrity digests: every file but pictures, sound, video and fonts (a JSON asset list may be
// called anything, .data included), read as bytes, inflated when .gz or .br.
const NOT_SEARCHED = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|mp3|ogg|oga|wav|flac|m4a|aac|opus|mp4|webm|mov|m4v|woff2?|ttf|otf|ktx2?|basis)(?:\.(?:gz|br))?$/i;
export const MAX_SEARCH_FILE = 64 * 1024 * 1024;     // a larger file cannot be searched: every file stays as uploaded
export const MAX_SEARCH_TOTAL = 256 * 1024 * 1024;   // what one version searches at most, the same
const b64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/=+$/, ''); };
/** The SRI digests a file's bytes would be checked against (base64 without padding). */
async function digestsOf(bytes) {
  const out = [];
  for (const algo of ['SHA-256', 'SHA-384', 'SHA-512']) out.push(b64(new Uint8Array(await crypto.subtle.digest(algo, bytes))));
  return out;
}
const KEEP_TEXT = 16 * 1024 * 1024;   // texts the plan holds for the build to reuse; past it the build reads again

/**
 * The one answer to "which bytes must players get exactly as uploaded, and which get a copy", given by the static check
 * (src/projects.ts, deploy_preview) and by the build alike, so what the check says is what the build does.
 * readBytes(path, cap) gives a file's bytes as the browser gets them (a .gz or .br inflated), null when it cannot be
 * read (missing, not valid), a RangeError past cap (bytesOf). Both callers read the stored bytes, never a decoded copy,
 * so digests are the ones the browser checks. Every page is read first, for the integrity hashes it declares; then:
 *   - a page that cannot be read: every file stays as uploaded (a hash missed is a file changed under it);
 *   - publish.keep with a pattern that matches no file: the pattern is a typo, so keep is not trusted to name what a
 *     loader pins (its matches still stay as uploaded) and the run-time check below still runs; the static check
 *     refuses the version;
 *   - code that sets integrity hashes at run time (setsIntegrityAtRunTime, in any file) or a script that cannot be read, and no trusted keep: every file stays;
 *   - otherwise, file by file: pinned (an integrity hash or keep) and .br files stay; the rest get a copy without inline
 *     maps, and with minify the game's own scripts a minified copy.
 * Returns { work: [{ path, text, cleaned, minify }], skipped, kept, unread, runtime, keepUnmatched }: work is what the
 * build writes copies of (text null: read it again), kept the files players get with an inline map (or unchecked) and why.
 * @param {{ path: string, size: number }[]} files
 * @param {(path: string, cap?: number) => Promise<Uint8Array | null>} readBytes
 * @param {{ minify?: boolean, keep?: string[] | null, compute?: any, searchTotal?: number }} [opts]
 */
export async function planPlayerCopies(files, readBytes, opts = {}) {
  const { minify = true, keep = null, compute = null } = opts;
  const list = scanned(files);
  const work = [], skipped = [], kept = [];
  const cache = new Map(), counted = new Set(), tooLarge = new Set(), digests = new Map();
  let readTotal = 0, held = 0;
  const readText = async (path) => { const b = await readBytes(path, MAX_SCAN_FILE); if (!b) return null; digests.set(path, await digestsOf(b)); return dec.decode(b); };
  const get = async (f) => {
    if (cache.has(f.path)) return cache.get(f.path);
    // too large to read is remembered apart from missing or not valid: such a script may still run
    if (f.size > MAX_SCAN_FILE) { tooLarge.add(f.path); return null; }
    if (!counted.has(f.path)) { if (readTotal + f.size > MAX_SCAN_TOTAL) { tooLarge.add(f.path); return null; } readTotal += f.size; counted.add(f.path); }
    let t;
    try { t = await readText(f.path); } catch (e) { if (!(e instanceof RangeError)) throw e; tooLarge.add(f.path); t = null; }
    if (t != null && held + t.length <= KEEP_TEXT) { cache.set(f.path, t); held += t.length; }
    else if (t == null) cache.set(f.path, null);
    return t;
  };
  // pages first: whatever their size and encoding, each is read for its integrity hashes
  const pages = [], unread = [];
  const pageElsByFile = new Map();
  for (const f of list) {
    if (textKind(f.path) !== 'html') continue;
    const text = await get(f);
    if (text == null) unread.push(f.path);
    else {
      const els = compute ? await computeScanHtml(compute, text) : scanHtml(text);
      pageElsByFile.set(f.path, els);
      pages.push({ path: f.path.replace(/\.(?:gz|br)$/i, ''), file: f.path, text, els });
    }
  }
  const keepList = (Array.isArray(keep) ? keep : []).filter((g) => typeof g === 'string' && g.trim());
  const keepHas = keepMatcher(keepList, files.map((f) => f.path));
  const keepUnmatched = keepHas.unmatched;
  if (unread.length) {
    const why = `left as uploaded: ${unread[0]}${unread.length > 1 ? ` and ${unread.length - 1} more` : ''} could not be read for integrity hashes (over ${MAX_SCAN_FILE / 1024 / 1024} MB once inflated, or not valid)`;
    for (const f of list) kept.push({ path: f.path, why });
    return { work, skipped, kept, unread, unreadWhy: `could not be read (over ${MAX_SCAN_FILE / 1024 / 1024} MB once inflated, or not valid)`, runtime: '', runtimeWhy: '', keepUnmatched };
  }
  const hashed = compute ? await pinnedScriptsAsync(pages, compute) : pinnedScripts(pages);
  if (hashed.tooDeep) {
    // a srcdoc page deeper than the build reads may pin files with its own tags: nothing is changed
    const deep = [];
    for (const p of pages) {
      const res = compute ? await pinnedScriptsAsync([p], compute) : pinnedScripts([p]);
      if (res.tooDeep) deep.push(p.file);
    }
    const why = `left as uploaded: ${deep[0]} nests iframe srcdoc pages more than ${MAX_FRAME_DEPTH} deep, too deep to read for the integrity hashes they declare`;
    for (const f of list) kept.push({ path: f.path, why });
    return { work, skipped, kept, unread: deep, unreadWhy: `nests iframe srcdoc pages more than ${MAX_FRAME_DEPTH} deep, too deep to read`, runtime: '', runtimeWhy: '', keepUnmatched };
  }
  const pinned = { has: (p) => hashed.has(p) || keepHas(p), why: (p) => (hashed.has(p) ? 'pinned by an integrity hash' : 'kept as uploaded by gcp.json publish.keep') };
  // Code that sets integrity hashes at run time pins files no page names (setsIntegrityAtRunTime). Each piece of code the
  // game runs is read: every script, a page's own inline scripts, its data: scripts and its srcdoc pages' scripts. A
  // script that cannot be read could be such a loader, so it counts as one.
  let runtime = '', runtimeWhy = '';
  if (!keepList.length || keepUnmatched.length) {
    let pinsAt = '', unreadable = '', use = { line: 0, what: '' };
    for (const f of list) {
      if (textKind(f.path) === 'css') continue;
      const text = await get(f);
      if (text == null) { if (!unreadable && tooLarge.has(f.path)) unreadable = f.path; continue; }
      if (pinsAt) continue;
      const flags = {};
      const codes = await codeRunAsync(f.path, text, compute, 0, flags, pageElsByFile.get(f.path) || null);
      for (const code of codes) {
        const u = await integrityUseAsync(code, compute);
        if (u) { pinsAt = f.path; use = u; break; }
      }
      if (!pinsAt && flags.tooDeep) { pinsAt = f.path; use = { line: 0, what: `frame pages nested more than ${MAX_FRAME_DEPTH} deep, not read` }; }
    }
    if (pinsAt) { runtime = pinsAt; runtimeWhy = `${pinsAt}${use.line && textKind(pinsAt) !== 'html' ? ` (line ${use.line})` : ''} may set an integrity hash at run time (${use.what})`; }
    else if (unreadable) { runtime = unreadable; runtimeWhy = `${unreadable} is too large to read (over ${MAX_SCAN_FILE / 1024 / 1024} MB once inflated, or past the ${MAX_SCAN_TOTAL / 1024 / 1024} MB one version reads) to see whether it sets integrity hashes at run time`; }
  }
  const readableTexts = new Map();
  for (const f of list) {
    readableTexts.set(f.path, await get(f));
  }
  if (runtime) {
    const why = `left as uploaded: ${runtimeWhy}, so which files must keep their bytes cannot be known. List them in gcp.json "publish": { "keep": [...] }; if it is the game's own state, not a hash, give it another name; and rebuild without inline source maps`;
    const cleanItems = [];
    for (const f of list) {
      const text = readableTexts.get(f.path);
      if (text != null) cleanItems.push({ path: f.path, text, kind: textKind(f.path) });
    }
    const cleanMap = await batchCleanInlineMaps(cleanItems, compute);
    for (const f of list) {
      const text = readableTexts.get(f.path);
      if (text == null) kept.push({ path: f.path, why: `${why} (too large to check)` });
      else if (cleanMap.get(f.path)?.found) kept.push({ path: f.path, why });
    }
    return { work, skipped, kept, unread, unreadWhy: '', runtime, runtimeWhy, keepUnmatched };
  }
  const want = new Set(minify ? candidates(files).map((f) => f.path) : []);
  const cleanItems = [];
  for (const f of list) {
    const text = readableTexts.get(f.path);
    if (text != null) cleanItems.push({ path: f.path, text, kind: textKind(f.path) });
  }
  const cleanMap = await batchCleanInlineMaps(cleanItems, compute);
  for (const f of list) {
    const candidate = want.has(f.path), isPinned = pinned.has(f.path);
    if (candidate && isPinned) skipped.push({ path: f.path, why: pinned.why(f.path) });
    const text = readableTexts.get(f.path);
    if (text == null) {
      if (candidate && !isPinned) skipped.push({ path: f.path, why: 'over the amount one version reads, or not readable' });
      kept.push({ path: f.path, why: 'too large to check' });
      continue;
    }
    const clean = cleanMap.get(f.path) || { found: false, text, left: [] };
    if (isPinned) {
      // its bytes must stay as uploaded: the creator rebuilds it without the inline map
      if (clean.found) kept.push({ path: f.path, why: `${pinned.why(f.path)}: rebuild it without an inline source map` });
      continue;
    }
    if (/\.br$/i.test(f.path)) {
      if (clean.found) kept.push({ path: f.path, why: 'Brotli files are served as uploaded: rebuild it without an inline source map' });
      continue;
    }
    const cleaned = clean.found && clean.text != null && clean.text !== text ? clean.text : null;
    if (clean.found && (clean.text == null || clean.left.length)) {
      // one entry per file, saying exactly what is left: partly cleaned (the page's own maps go, others stay) or not
      const where = clean.left.join('; ');
      kept.push(cleaned != null
        ? { path: f.path, partial: true, why: `partly cleaned: players get a copy with some inline source maps taken out, but these are still in it: ${where}. Rebuild without inline source maps` }
        : { path: f.path, why: where ? `inline source map left in: ${where}. Rebuild without inline source maps` : 'its inline source map could not be taken out safely: rebuild it without one' });
    }
    if (candidate || cleaned != null) work.push({ path: f.path, size: f.size, text: cache.has(f.path) ? text : null, cleaned, minify: candidate });
  }
  // Whatever the code looks like, a file whose SRI digest is written anywhere in the game (a JSON asset list, a
  // config, a data file, a script, a page) is one some code may check: it keeps its bytes. The digests are those of
  // the bytes the browser gets; every file but media is searched, as bytes; one too large to search, or past what
  // one version searches, leaves every file as uploaded.
  const setKept = (path, why) => { const j = kept.findIndex((k) => k.path === path); if (j >= 0) kept[j] = { path, why }; else kept.push({ path, why }); };
  if (work.length) {
    const want = new Map();   // digest -> every path with those bytes (a copy under two names, a .js and its .js.gz)
    for (const w of work) {
      if (!digests.has(w.path)) await readText(w.path).catch(() => null);
      for (const d of digests.get(w.path) || []) { const l = want.get(d) || new Set(); l.add(w.path); want.set(d, l); }
    }
    const wantDigests = [...want.keys()];
    const found = new Map();   // path -> where its digest is written
    let blind = '';
    let budgetLeft = opts.searchTotal ?? MAX_SEARCH_TOTAL;   // charged by the bytes searched (inflated, decoded), not the stored size
    const SRI_BATCH_BYTES = 16 * 1024 * 1024;
    let sriBatch = [];
    let sriBatchBytes = 0;

    const flushSri = async () => {
      if (!sriBatch.length) return true;
      const res = compute
        ? await computeSriScan(compute, wantDigests, sriBatch, budgetLeft)
        : sriScanLocalSync(wantDigests, sriBatch, budgetLeft);
      sriBatch = [];
      sriBatchBytes = 0;
      budgetLeft = Math.max(0, budgetLeft - Number(res.budgetUsed || 0));
      for (const [digest, atPath] of Object.entries(res.hits || {})) {
        const paths = want.get(digest);
        if (paths) for (const p of paths) if (!found.has(p)) found.set(p, atPath);
      }
      if (res.blind) {
        blind = res.blind;
        return false;
      }
      return true;
    };

    for (const f of files) {
      // only what players can fetch: a debug map and server/ code answer 404, so a digest there checks nothing
      if (NOT_SEARCHED.test(f.path) || isDebugMap(f.path) || isServerPath(f.path) || f.size <= 0) continue;
      // the stored size is a floor on what reading it would search: no read when that is already too much
      if (f.size > MAX_SEARCH_FILE || f.size > budgetLeft) { blind = f.path; break; }
      let bytes = null;
      try {
        bytes = await readBytes(f.path, MAX_SEARCH_FILE);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        blind = f.path;
        break;
      }
      if (!bytes || !bytes.byteLength) continue;
      if (bytes.byteLength > budgetLeft) { blind = f.path; break; }
      if (sriBatch.length && (sriBatchBytes + bytes.byteLength > SRI_BATCH_BYTES || sriBatchBytes + bytes.byteLength > budgetLeft)) {
        if (!(await flushSri())) break;
        if (bytes.byteLength > budgetLeft) { blind = f.path; break; }
      }
      sriBatch.push({ path: f.path, bytes });
      sriBatchBytes += bytes.byteLength;
    }
    if (!blind) await flushSri();

    if (blind) {
      const why = `left as uploaded: ${blind} is too large to search for the integrity digests of the files it could pin`;
      for (const w of work.splice(0)) {
        if (w.minify) skipped.push({ path: w.path, why: 'left as uploaded: a file too large to search for integrity digests' });
        if (w.cleaned != null || kept.some((k) => k.path === w.path)) setKept(w.path, why);
      }
      return { work, skipped, kept, unread, unreadWhy: '', runtime: blind, runtimeWhy: `${blind} is too large to search for integrity digests`, keepUnmatched };
    }
    for (let i = work.length - 1; i >= 0; i--) {
      const at = found.get(work[i].path);
      if (!at) continue;
      const [w] = work.splice(i, 1);
      if (w.minify) skipped.push({ path: w.path, why: `pinned: its integrity digest is written in ${at}` });
      if (w.cleaned != null || kept.some((k) => k.path === w.path)) setKept(w.path, `pinned: its integrity digest is written in ${at}: rebuild it without an inline source map`);
    }
  }
  return { work, skipped, kept, unread, unreadWhy: '', runtime, runtimeWhy, keepUnmatched };
}

/** A file's bytes as the browser gets them: a .gz or .br inflated. null when missing or not valid (the browser cannot
    run it either); a RangeError past cap, caught by the plan and never shown. */
export async function bytesOf(path, bytes, cap = MAX_SCAN_FILE, opts = {}) {
  if (!bytes) return null;
  let out = bytes;
  if (/\.(?:gz|br)$/i.test(path)) {
    const r = await inflateStart(bytes, /\.br$/i.test(path) ? 'br' : 'gzip', { want: cap + 1, whole: true, step: 16384, compute: opts?.compute || null });
    if (r.error) return null;
    out = r.bytes;
  }
  if (out.byteLength > cap) throw new RangeError();
  return out;
}

/**
 * Makes the player copies of one version. read(path) gives a file's bytes (Uint8Array), write(path, bytes) stores a copy.
 * What changes is decided by planPlayerCopies, the same plan the static check reports. With minify (the default; gcp.json
 * "publish": { "minify": false } turns it off): the game's own scripts get minified copies. Returns the copies made ({ path, size }),
 * the scripts not minified and why, the files players still get with an inline map (or that could not be checked) and
 * why, and the bytes saved.
 * @param {{ minify?: boolean, keep?: string[] | null, compute?: any }} [opts]
 */
export async function buildPlayerCopies(files, read, write, opts = {}) {
  const compute = opts?.compute || null;
  const readBytes = async (path, cap) => bytesOf(path, await read(path), cap, { compute });
  const readText = async (path) => { const b = await readBytes(path, MAX_SCAN_FILE); return b && dec.decode(b); };
  const plan = await planPlayerCopies(files, readBytes, opts);
  const made = [], skipped = [...plan.skipped], kept = [...plan.kept];
  let total = 0, saved = 0;

  const entries = [];
  const toMinify = [];
  for (const w of plan.work) {
    const text = w.text != null ? w.text : await readText(w.path).catch((e) => { if (e instanceof RangeError) return null; throw e; });
    if (text == null) { kept.push({ path: w.path, why: 'too large to check' }); continue; }
    const item = { w, text, shouldMinify: false };
    if (w.minify) {
      const size = enc.encode(text).byteLength;
      if (total + size > MAX_TOTAL || size > MAX_FILE) skipped.push({ path: w.path, why: 'over the amount one version minifies' });
      else if (looksMinified(text)) skipped.push({ path: w.path, why: 'already minified' });
      else {
        total += size;
        item.shouldMinify = true;
        toMinify.push(item);
      }
    }
    entries.push(item);
  }

  const minifiedByPath = new Map();
  if (toMinify.length) {
    if (compute) {
      const BATCH_MAX_BYTES = 6 * 1024 * 1024;
      let cur = [];
      let curBytes = 0;
      const flushMinify = async () => {
        if (!cur.length) return;
        const res = await computeMinifyClean(compute, {
          files: cur.map((x) => ({ path: x.w.path, text: x.text, kind: 'js', minify: true, cleanInlineMap: true })),
        });
        for (const r of (res && res.results) || []) {
          minifiedByPath.set(r.path, r.minified && r.text ? r.text : null);
        }
        cur = [];
        curBytes = 0;
      };
      for (const item of toMinify) {
        const sz = item.text.length;
        if (cur.length && curBytes + sz > BATCH_MAX_BYTES) await flushMinify();
        cur.push(item);
        curBytes += sz;
      }
      await flushMinify();
    } else {
      for (const item of toMinify) {
        minifiedByPath.set(item.w.path, await minifyScript(item.text));
      }
    }
  }

  for (const { w, text, shouldMinify } of entries) {
    let code = null;
    if (shouldMinify) {
      code = minifiedByPath.get(w.path) ?? null;
      if (code == null) skipped.push({ path: w.path, why: 'not smaller, or not parsed' });
    }
    if (code == null) code = w.cleaned;
    if (code == null) continue;
    let out = enc.encode(code);
    if (/\.gz$/i.test(w.path)) out = await through(out, new CompressionStream('gzip'));
    await write(w.path, out);
    // its digest (as version files record theirs: sha-256, 32 hex digits), so the release gate can tell it is unchanged
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', out))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    made.push({ path: w.path, size: out.byteLength, sha: digest });
    saved += Math.max(0, w.size - out.byteLength);
  }
  return { made, skipped, kept, saved, runtimeIntegrity: plan.runtime || undefined, keepUnmatched: plan.keepUnmatched };
}
