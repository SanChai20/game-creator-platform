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
import { cspPinsInline, dataUrlText, inlineCode, integrityRefs, resolveRef, scanHtml, scriptKind } from './html-scan.js';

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
  // map comments are not among the comments kept (format.comments), so none is left to remove: no text is ever
  // edited after the minifier, which would reach into strings and templates
  const code = String(out && out.code || '');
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
  for (const { path, text, els } of pages) {
    const page = els || scanHtml(text);
    // resolved as the browser resolves them: the document's <base href>, then the page's address (src/html-scan.js)
    for (const ref of integrityRefs(page)) {
      const p = resolveRef(path, page, ref);
      if (p == null) continue;   // another site's file is not ours to change
      out.add(p);
      out.add(p + '.gz');   // a precompressed twin is served for the same URL
    }
  }
  return out;
}

/**
 * Code that sets an integrity hash itself, at run time (a loader: script.integrity = …, setAttribute('integrity', …),
 * fetch(url, { integrity })): which file it pins cannot be known before the game runs, so a version with such code
 * keeps every file as uploaded unless gcp.json "publish": { "keep": [...] } names the files that must keep their bytes.
 */
const RUNTIME_INTEGRITY = /\.integrity\s*=(?!=)|setAttribute\s*\(\s*["'`]integrity["'`]|[{,]\s*["']?integrity["']?\s*:/;
export const setsIntegrityAtRunTime = (text) => RUNTIME_INTEGRITY.test(String(text || ''));

/** gcp.json "publish": { "keep": ["levels/*.js", "boot.js"] }: files players get byte for byte. "*" is any part of one
    folder's name, "**" any folders. */
export function keepMatcher(globs) {
  const res = (Array.isArray(globs) ? globs : []).filter((g) => typeof g === 'string' && g.trim()).map((g) => new RegExp('^' + g.trim().replace(/^\.?\/+/, '').split('**').map((part) => part.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '(?:\\.gz|\\.br)?$'));
  return (path) => res.some((r) => r.test(path));
}

// Inline source maps: //# sourceMappingURL=data:… in a script (/*# … */ in a stylesheet, either inside an HTML page's
// own <script> or <style>) carries the original source inside the file itself, so hiding .map files does not hide it.
// Every published version is checked for them, minify or not. They are found and taken out by the real comment
// boundaries of the language (acorn's comments for JavaScript, a CSS tokenizer that knows strings and url()), and a
// cleaned script must give the same tokens as the original, so only the comment itself ever goes. The static check
// (src/projects.ts) asks the same question of the same function, so what deploy_preview says is what the build does.
export const MAX_SCAN_FILE = 16 * 1024 * 1024;   // a larger file is not read: listed as left unchecked
export const MAX_SCAN_TOTAL = 64 * 1024 * 1024;  // what one version reads looking for inline maps
const MAP_COMMENT = /^\s*[#@]\s*sourceMappingURL\s*=\s*data:/;
const LOOSE_MAP = /[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:/;
/** Text that may carry an inline map: a cheap first look before the real one. */
export const mayHaveInlineMap = (text) => LOOSE_MAP.test(String(text || ''));
/** What kind of text a file is, by name: 'js', 'css', 'html' or null (precompressed names count by their inner name). */
export const textKind = (path) => { const m = /\.(m?js|cjs|css|html?)(?:\.(?:gz|br))?$/i.exec(String(path || '')); return m ? (/^htm/i.test(m[1]) ? 'html' : /css/i.test(m[1]) ? 'css' : 'js') : null; };

/** A JavaScript text's comments and tokens, by acorn (as a module, else as a classic script); null when it does not parse. */
function jsLex(text) {
  for (const sourceType of ['module', 'script']) {
    const comments = [], tokens = [];
    try {
      parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === 'script', allowAwaitOutsideFunction: sourceType === 'module',
        onComment: (block, value, start, end) => comments.push({ block, value, start, end }),
        onToken: (t) => tokens.push(`${t.type.label}\u0000${t.value === undefined ? '' : typeof t.value === 'object' && t.value ? JSON.stringify(t.value) : String(t.value)}`) });
      return { comments, tokens };
    } catch { /* the other source type, or not JavaScript */ }
  }
  return null;
}
/** A CSS text's comments, honouring strings and unquoted url(); null when a comment or url() never ends. */
function cssComments(text) {
  const out = [], n = text.length;
  for (let i = 0; i < n;) {
    const c = text[i];
    if (c === '"' || c === "'") { i++; while (i < n && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1; i++; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); if (e < 0) return null; out.push({ block: true, value: text.slice(i + 2, e), start: i, end: e + 2 }); i = e + 2; continue; }
    if ((c === 'u' || c === 'U') && !/[\w-]/.test(text[i - 1] || '') && /^url\(\s*[^\s'")]/i.test(text.slice(i, i + 64))) { const e = text.indexOf(')', i); if (e < 0) return null; i = e + 1; continue; }
    i++;
  }
  return out;
}
const cssSeparated = (ch) => ch === undefined || /[\s{};]/.test(ch);

/**
 * One script's or stylesheet's text without its inline source maps: { found, text }. found: it carries one. text: the
 * cleaned text, or null when it cannot be cleaned safely (it does not parse, or taking the comment out would change
 * the code). Only the map comments go; every other byte stays.
 */
export function cleanInlineMaps(text, kind) {
  text = String(text);
  if (!mayHaveInlineMap(text)) return { found: false, text, left: [] };
  if (kind === 'html') return cleanHtml(text);
  const lex = kind === 'css' ? { comments: cssComments(text) } : jsLex(text);
  if (!lex || !lex.comments) return { found: true, text: null, left: [] };
  const maps = lex.comments.filter((c) => MAP_COMMENT.test(c.value));
  if (!maps.length) return { found: false, text, left: [] };   // the words were in a string or an ordinary comment, not a map
  let out = '', at = 0;
  for (const c of maps) {
    // a line comment leaves its line break (it is not part of the comment); a block comment becomes the space or line
    // break it stood for, and in CSS nothing, unless it alone kept two words apart
    let fill = '';
    // in CSS a comment separates tokens: it may go only where whitespace (or the start or end, or a brace or semicolon)
    // stays beside it, or two tokens could become one (0/*…*/.5px is two numbers, 0.5px one)
    if (kind === 'css') { if (!cssSeparated(text[c.start - 1]) && !cssSeparated(text[c.end])) return { found: true, text: null, left: [] }; }
    else if (c.block) fill = /[\n\r\u2028\u2029]/.test(c.value) ? '\n' : ' ';
    out += text.slice(at, c.start) + fill; at = c.end;
  }
  out += text.slice(at);
  if (kind !== 'css') {
    const after = jsLex(out);
    if (!after || after.tokens.length !== lex.tokens.length || after.tokens.some((t, i) => t !== lex.tokens[i])) return { found: true, text: null, left: [] };
  } else {
    const after = cssComments(out);
    if (!after || after.some((c) => MAP_COMMENT.test(c.value))) return { found: true, text: null, left: [] };
  }
  return { found: true, text: out, left: [] };
}

/** An HTML page's own <script> and <style> elements without inline maps, read by the HTML parser the static check uses
    (src/html-scan.js). Nothing else in the page changes. Not cleaned, only found: a page whose inline code a
    Content-Security-Policy hash pins, a script or style with no end tag, one in SVG, or a map that cannot go safely. */
function cleanHtml(page) {
  const els = scanHtml(page);
  const code = new Set(inlineCode(els));
  const left = [];       // why a map still reaches players from this page
  let found = false;
  const edits = [];
  for (const e of els) {
    // code the page carries in an attribute: a data: script or stylesheet, an iframe's srcdoc page. Reported, never
    // rewritten (the attribute's own encoding would have to be redone)
    const inAttr = [];
    if (e.tag === 'script' && dataUrlText(e.attrs.src) != null) inAttr.push(['a data: script', dataUrlText(e.attrs.src), 'js']);
    if (e.tag === 'link' && dataUrlText(e.attrs.href) != null) inAttr.push(['a data: stylesheet', dataUrlText(e.attrs.href), 'css']);
    if (e.tag === 'iframe' && Object.prototype.hasOwnProperty.call(e.attrs, 'srcdoc')) inAttr.push(['an iframe srcdoc page', e.attrs.srcdoc, 'html']);
    if (e.tag === 'iframe' && dataUrlText(e.attrs.src) != null) inAttr.push(['a data: iframe page', dataUrlText(e.attrs.src), 'html']);
    for (const [what, body, kind] of inAttr) {
      if (!mayHaveInlineMap(body)) continue;
      const r = cleanInlineMaps(body, kind);
      if (r.found) { found = true; left.push(`${what} (line ${e.line}) carries one: put that code in a file of its own`); }
    }
    if (e.tag !== 'script' && e.tag !== 'style') continue;
    const text = e.body ? e.body.text : e.open;
    if (text == null || !mayHaveInlineMap(text)) continue;
    if (!code.has(e)) {
      // a script that does not run from the page (src, a data type, an import map) carries no map the browser uses;
      // one in SVG is read differently from HTML, so it is only reported
      if (!e.html && (e.tag === 'style' || scriptKind(e.attrs) !== 'data')) { found = true; left.push(`an SVG <${e.tag}> (line ${e.line}) carries one`); }
      continue;
    }
    const r = cleanInlineMaps(text, e.tag === 'style' ? 'css' : 'js');
    if (!r.found) continue;
    found = true;
    if (r.text == null || !e.body || !e.html) { left.push(`the <${e.tag}> at line ${e.line} carries one that cannot be taken out safely`); continue; }
    edits.push({ start: e.body.start, end: e.body.end, text: r.text });
  }
  if (!found) return { found: false, text: page, left };
  if (edits.length && cspPinsInline(els)) return { found: true, text: null, left: ['a Content-Security-Policy hash pins the page\'s inline code', ...left] };
  let out = page;
  for (const x of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, x.start) + x.text + out.slice(x.end);
  // the cleaned page must read as the same elements, with the same attributes
  const again = scanHtml(out);
  if (again.length !== els.length || again.some((e, i) => e.tag !== els[i].tag || JSON.stringify(e.attrs) !== JSON.stringify(els[i].attrs))) return { found: true, text: null, left: ['the page would not read the same after cleaning', ...left] };
  return { found: true, text: out, left };
}

/** The files checked for inline maps: every script, stylesheet and page players can download (server code never is). */
export const scanned = (files) => files.filter((f) => textKind(f.path) && !/^server\//.test(f.path) && f.size > 0);

/**
 * Makes the player copies of one version. read(path) gives a file's bytes (Uint8Array), write(path, bytes) stores a copy.
 * Always: a script, stylesheet or page with an inline source map gets a copy without it. With minify (gcp.json
 * "publish": { "minify": true }): the game's own scripts get minified copies. A file an integrity hash pins keeps its
 * bytes, and so does every file when a page could not be read whole for its integrity hashes. Returns the copies made
 * ({ path, size }), the scripts not minified and why, the files players still get with an inline map (or that could not
 * be checked) and why, and the bytes saved.
 */
/** @param {{ minify?: boolean, keep?: string[] | null }} [opts] */
export async function buildPlayerCopies(files, read, write, opts = {}) {
  const { minify = true, keep = null } = opts;
  const made = [], skipped = [], kept = [];
  let total = 0, scanTotal = 0, saved = 0;
  // Every page, whatever its size, is read for the integrity hashes it declares: a hash missed is a file changed under
  // it, and a game that does not start. A page that cannot be read whole leaves every file as uploaded.
  const pages = [], unread = [];
  for (const f of files) {
    if (textKind(f.path) !== 'html' || /^server\//.test(f.path)) continue;
    if (/\.br$/i.test(f.path) || f.size > MAX_SCAN_FILE) { unread.push(f.path); continue; }
    let b = await read(f.path);
    if (b && /\.gz$/i.test(f.path)) { try { b = await gunzipAtMost(b, MAX_SCAN_FILE); } catch { b = null; } }
    if (!b) { unread.push(f.path); continue; }
    pages.push({ path: f.path.replace(/\.gz$/i, ''), file: f.path, text: dec.decode(b) });
  }
  if (unread.length) {
    const why = `left as uploaded: ${unread[0]}${unread.length > 1 ? ` and ${unread.length - 1} more` : ''} could not be read for integrity hashes (over ${MAX_SCAN_FILE / 1024 / 1024} MB, or Brotli)`;
    for (const f of scanned(files)) kept.push({ path: f.path, why });
    return { made, skipped: [], kept, saved };
  }
  const hashed = pinnedScripts(pages), kept_ = keepMatcher(keep);
  const pinned = { has: (p) => hashed.has(p) || kept_(p), why: (p) => (hashed.has(p) ? 'pinned by an integrity hash' : 'kept as uploaded by gcp.json publish.keep') };
  // Code that sets integrity hashes at run time pins files no page names. Without publish.keep saying which, nothing
  // can be changed safely: every file stays as uploaded, and those that carry an inline map are named.
  if (!(Array.isArray(keep) && keep.length)) {
    let runtime = '';
    const mapped = [];
    for (const f of scanned(files)) {
      if (/\.br$/i.test(f.path) || f.size > MAX_SCAN_FILE) continue;
      const pg = pages.find((p) => p.file === f.path);
      // a page: only the code it runs (an import map's own "integrity" section is a static declaration, read above)
      let t = pg ? inlineCode(scanHtml(pg.text)).filter((e) => e.tag === 'script').map((e) => (e.body ? e.body.text : e.open || '')).join('\n') + (mayHaveInlineMap(pg.text) ? '\n//# sourceMappingURL=data:' : '') : null;
      if (t == null) {
        let b = await read(f.path);
        if (b && /\.gz$/i.test(f.path)) { try { b = await gunzipAtMost(b, MAX_SCAN_FILE); } catch { b = null; } }
        if (!b) continue;
        t = dec.decode(b);
      }
      if (!runtime && textKind(f.path) !== 'css' && setsIntegrityAtRunTime(t)) runtime = f.path;
      if (mayHaveInlineMap(t)) mapped.push(f.path);
    }
    if (runtime) {
      const why = `left as uploaded: ${runtime} sets integrity hashes at run time, so the files it pins cannot be known. List them in gcp.json "publish": { "keep": [...] }, and rebuild without inline source maps`;
      for (const path of mapped) kept.push({ path, why });
      return { made, skipped: [], kept, saved, runtimeIntegrity: runtime };
    }
  }
  const want = new Set(minify ? candidates(files).map((f) => f.path) : []);
  const pageText = new Map(pages.map((p) => [p.file, p.text]));
  for (const f of scanned(files)) {
    const gz = /\.gz$/i.test(f.path), br = /\.br$/i.test(f.path), candidate = want.has(f.path), kind = textKind(f.path);
    if (candidate && pinned.has(f.path)) skipped.push({ path: f.path, why: pinned.why(f.path) });
    if (br) { kept.push({ path: f.path, why: 'brotli files are served as uploaded and cannot be checked' }); continue; }
    let text = pageText.get(f.path);
    if (text == null) {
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
      text = dec.decode(bytes);
    }
    const clean = cleanInlineMaps(text, kind);
    if (pinned.has(f.path)) {
      // its bytes must stay as uploaded: the creator rebuilds it without the inline map
      if (clean.found) kept.push({ path: f.path, why: `${pinned.why(f.path)}: rebuild it without an inline source map` });
      continue;
    }
    let code = null;
    if (candidate) {
      // counted at its inflated size: the minifier's CPU time goes by the text it reads
      const size = enc.encode(text).byteLength;
      if (total + size > MAX_TOTAL || size > MAX_FILE) skipped.push({ path: f.path, why: 'over the amount one version minifies' });
      else if (looksMinified(text)) skipped.push({ path: f.path, why: 'already minified' });
      else {
        total += size;
        code = await minifyScript(text);
        if (code == null) skipped.push({ path: f.path, why: 'not smaller, or not parsed' });
        else {
          // a map comment the minifier kept (it never should) goes by its comment boundary; words in a string stay
          const again = cleanInlineMaps(code, 'js');
          if (again.found) code = again.text;
        }
      }
    }
    if (clean.found && (clean.text == null || (clean.left && clean.left.length))) {
      kept.push({ path: f.path, why: clean.left && clean.left.length ? `inline source map left in: ${clean.left.join('; ')}. Rebuild without inline source maps` : 'its inline source map could not be taken out safely: rebuild it without one' });
    }
    if (code == null && clean.found) {
      if (clean.text == null || clean.text === text) continue;
      code = clean.text;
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
