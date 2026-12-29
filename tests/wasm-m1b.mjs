// M1-B JS / HTML / CSS / SRI / Originality Reference & Wasm Differential Parity Tests (SPEC.md §4 M1-B & §5).
// Runs cleanly against JS reference before M1-B lands; activates Wasm-vs-JS differential checks once
// compute/wasm/hc_compute_wasm.wasm and src/compute-client.js are present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parse, tokenizer } from 'acorn';
import * as parse5 from 'parse5';

import { buildM1BCorpus } from '../scripts/m1-corpus.mjs';
import { cleanInlineMaps, minifyScript, pinnedScripts, planPlayerCopies } from '../src/player-build.js';
import { baseHref, cspPinsInline, scanHtml } from '../src/html-scan.js';
import { deviceIssues } from '../src/device-checks.js';
import { bundlePrints, contentNames, fingerprints, tokens } from '../src/originality.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM_PATH = join(ROOT, 'compute/wasm/hc_compute_wasm.wasm');
const CLIENT_PATH = join(ROOT, 'src/compute-client.js');

const corpus = buildM1BCorpus();

test('M1-B deterministic corpus: minifyScript, cleanInlineMaps, cleanHtml, scanHtml, and SRI searchView invariants', async () => {
  // 1. minifyScript 100KB
  const min100 = await minifyScript(corpus.jsSizes['100KB']);
  assert.ok(min100 && min100.length < corpus.jsSizes['100KB'].length);
  assert.ok(!min100.includes('sourceMappingURL'));
  assert.ok(min100.includes('MIT License'));
  assert.ok(min100.includes('BUNDLE_TAG'));

  // 2. scanHtml + cleanHtml
  const els = scanHtml(corpus.htmlCleanable);
  assert.equal(baseHref(els), 'assets/');
  assert.equal(cspPinsInline(els), false);
  const pinned = pinnedScripts([{ path: 'index.html', text: corpus.htmlCleanable }]);
  assert.ok(pinned.has('assets/pinned.js'));
  assert.ok(pinned.has('assets/pinned-map.js'));
  assert.ok(pinned.has('pinned-sub.js'));

  const cleanedHtml = cleanInlineMaps(corpus.htmlCleanable, 'html');
  assert.equal(cleanedHtml.found, true);
  assert.ok(cleanedHtml.text);
  assert.ok(!cleanedHtml.text.includes('eyJ2ZXJzaW9uIjozLCJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0='));
  assert.ok(cleanedHtml.text.includes('fakeTrap'), '<textarea> trap stays intact');
  assert.ok(cleanedHtml.text.includes('application/json'), 'JSON script stays intact');

  const cspBlocked = cleanInlineMaps(corpus.htmlWithCsp, 'html');
  assert.equal(cspBlocked.found, true);
  assert.equal(cspBlocked.text, null);
  assert.match(cspBlocked.left[0], /Content-Security-Policy/);

  // 3. CSS inline map cleaning
  const cleanedCss = cleanInlineMaps(corpus.cssCleanable, 'css');
  assert.equal(cleanedCss.found, true);
  assert.ok(cleanedCss.text);
  assert.ok(cleanedCss.text.includes('url(ui/*frame.png)'));
  assert.ok(cleanedCss.text.includes('data:not-a-map'));

  // 4. SRI scan via planPlayerCopies (JSON escapes, nested data: URL, UTF-16LE)
  const plan = await planPlayerCopies(
    corpus.sriFiles,
    async (p) => new Uint8Array(corpus.sriBytesMap[p]),
    { minify: false },
  );
  assert.deepEqual(plan.work.map((w) => w.path), ['src/free.js']);
  const keptPaths = plan.kept.map((k) => k.path).sort();
  assert.deepEqual(keptPaths, ['src/pinned-data.js', 'src/pinned-json.js', 'src/pinned-utf16.js']);
});

test('M1-B deterministic corpus: deviceIssues (Safari 16.4-26 + Ogg) and originality tokens/fingerprints/names', () => {
  const parsed = corpus.deviceFilesRaw.map((f) => ({
    file: f.file,
    src: f.src,
    ast: parse(f.src, { ecmaVersion: 'latest', sourceType: 'module', locations: true }),
  }));
  const dev = deviceIssues(parsed, ['index.html', 'sfx/hit.ogg']);
  assert.equal(dev.minSafari, Infinity);
  assert.ok(dev.issues.length >= 8);

  const tk = tokens(corpus.jsSizes['100KB']);
  assert.ok(tk.length > 5000);
  const fp = fingerprints(corpus.jsSizes['100KB']);
  assert.ok(fp.size > 50);
  const bp = bundlePrints(corpus.originalityTexts);
  assert.ok(bp.length > 100 && bp.length <= 6000);
  const names = contentNames(corpus.originalityTexts);
  assert.ok(names.includes('shadow knight'));
  assert.ok(names.includes('void herald'));
});

const hasWasm = existsSync(WASM_PATH) && existsSync(CLIENT_PATH);

// Independent JS reference implementations (parse5 + acorn + pure-JS CSS/winnowing) for differential Wasm checks.
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const CLASSIC_SCRIPT_TYPES = new Set([
  '', 'text/javascript', 'application/javascript', 'application/ecmascript', 'application/x-ecmascript',
  'application/x-javascript', 'text/ecmascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript',
]);

function refScanHtml(src) {
  const doc = parse5.parse(src, { sourceCodeLocationInfo: true });
  const out = [];
  const walk = (node, inTemplate) => {
    if (!node) return;
    if (node.tagName) {
      const attrs = {};
      for (const a of node.attrs || []) {
        if (!Object.prototype.hasOwnProperty.call(attrs, a.name)) attrs[a.name] = a.value;
      }
      const loc = node.sourceCodeLocation;
      const tag = node.tagName;
      let body = null;
      let open = null;
      if ((tag === 'script' || tag === 'style') && loc?.startTag) {
        if (loc.endTag) {
          body = {
            start: loc.startTag.endOffset,
            end: loc.endTag.startOffset,
            text: src.slice(loc.startTag.endOffset, loc.endTag.startOffset),
          };
        } else {
          open = src.slice(loc.startTag.endOffset);
        }
      }
      out.push({
        tag,
        attrs,
        html: node.namespaceURI === HTML_NS,
        line: loc ? loc.startLine : 1,
        body,
        open,
        inTemplate,
      });
    }
    if (node.content) walk(node.content, inTemplate || node.tagName === 'template');
    for (const ch of node.childNodes || []) walk(ch, inTemplate);
  };
  walk(doc, false);
  return out;
}

const INLINE_MAP_BODY = /^[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*data:/;

function refCleanJs(text) {
  const spans = [];
  const onComment = (_isBlock, body, start, end) => {
    if (INLINE_MAP_BODY.test(body.trimStart())) spans.push({ start, end });
  };
  for (const _t of tokenizer(text, { ecmaVersion: 'latest', sourceType: 'module', onComment })) {}
  if (!spans.length) return { found: false, text, left: [] };
  let out = '';
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start);
    pos = s.end;
  }
  out += text.slice(pos);
  const origToks = [...tokenizer(text, { ecmaVersion: 'latest', sourceType: 'module' })].map((t) => `${t.type.label}:${t.value ?? ''}`);
  const nextToks = [...tokenizer(out, { ecmaVersion: 'latest', sourceType: 'module' })].map((t) => `${t.type.label}:${t.value ?? ''}`);
  if (origToks.length !== nextToks.length || origToks.some((v, i) => v !== nextToks[i])) {
    return { found: true, text: null, left: [] };
  }
  return { found: true, text: out, left: [] };
}

function refCleanCss(text) {
  const spans = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      if (INLINE_MAP_BODY.test(text.slice(i + 2, end).trimStart())) {
        spans.push({ start: i, end: end + 2 });
      }
      i = end + 2;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && /^url\s*\(/i.test(text.slice(i, i + 10))) {
      const paren = text.indexOf('(', i);
      let j = paren + 1;
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === '"' || text[j] === "'") {
        i = j;
        continue;
      }
      while (j < n && text[j] !== ')') {
        if (text[j] === '\\') j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    i++;
  }
  if (!spans.length) return { found: false, text, left: [] };
  let out = '';
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start);
    pos = s.end;
  }
  out += text.slice(pos);
  return { found: true, text: out, left: [] };
}

function refCleanInlineMaps(text, kind) {
  if (kind === 'js') return refCleanJs(text);
  if (kind === 'css') return refCleanCss(text);
  const els = refScanHtml(text);
  const cspPins = els.some(
    (e) => e.html && e.tag === 'meta'
      && String(e.attrs['http-equiv'] || '').trim().toLowerCase() === 'content-security-policy'
      && /'sha(?:256|384|512)-/i.test(String(e.attrs.content || '')),
  );
  const edits = [];
  let found = false;
  for (const el of els) {
    if (!el.body) continue;
    let bodyKind = null;
    if (el.tag === 'script' && !Object.prototype.hasOwnProperty.call(el.attrs, 'src')) {
      const t = Object.prototype.hasOwnProperty.call(el.attrs, 'type') ? String(el.attrs.type).trim().toLowerCase() : '';
      if (t === 'module' || CLASSIC_SCRIPT_TYPES.has(t)) bodyKind = 'js';
    } else if (el.tag === 'style') {
      bodyKind = 'css';
    }
    if (!bodyKind) continue;
    const res = bodyKind === 'js' ? refCleanJs(el.body.text) : refCleanCss(el.body.text);
    if (res.found) {
      found = true;
      if (res.text != null) edits.push({ start: el.body.start, end: el.body.end, text: res.text });
    }
  }
  if (!found) return { found: false, text, left: [] };
  if (cspPins) return { found: true, text: null, left: ["a Content-Security-Policy hash pins the page's inline code"] };
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let pos = 0;
  for (const e of edits) {
    out += text.slice(pos, e.start) + e.text;
    pos = e.end;
  }
  out += text.slice(pos);
  return { found: true, text: out, left: [] };
}

const SKIP_TOKENS = new Set([';', '(', ')', '{', '}', '[', ']', ',', ':', '`', '${', 'const', 'var', 'else']);
const TOKEN_MAP = {
  name: 'v',
  string: 's',
  template: 's',
  num: 'n',
  bigint: 'n',
  regexp: 'r',
  '&&': 'if',
  '||': 'if',
  '??': 'if',
  '?': 'if',
};

function refTokens(src) {
  const out = [];
  for (const t of tokenizer(String(src ?? ''), { ecmaVersion: 'latest', sourceType: 'module' })) {
    const lbl = t.type.label;
    if (SKIP_TOKENS.has(lbl)) continue;
    out.push(TOKEN_MAP[lbl] ?? lbl);
  }
  return out;
}

const fnv1a32 = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
};

function refFingerprints(src) {
  const K = 12;
  const W = 24;
  const tk = refTokens(src);
  const hashes = [];
  for (let i = 0; i + K <= tk.length; i++) hashes.push(fnv1a32(tk.slice(i, i + K).join(' ')));
  const out = new Set();
  if (hashes.length <= W) {
    if (hashes.length) out.add(Math.min(...hashes));
    return out;
  }
  for (let i = 0; i + W <= hashes.length; i++) {
    let m = hashes[i];
    for (let j = i + 1; j < i + W; j++) if (hashes[j] <= m) m = hashes[j];
    out.add(m);
  }
  return out;
}

function refBundlePrints(texts) {
  const MAX_PRINTS = 6000;
  const out = new Set();
  for (const { path, text } of texts) {
    const srcs = /\.html?$/i.test(path)
      ? [...String(text).matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
        .map((m) => m[1])
        .filter((s) => s.trim() && !/^\s*\{\s*"imports"/.test(s))
      : [text];
    for (const src of srcs) {
      try {
        for (const h of refFingerprints(src)) out.add(h);
      } catch { /* ignore unparseable inline script */ }
    }
  }
  return [...out].sort((a, b) => a - b).slice(0, MAX_PRINTS);
}

test('M1-B Wasm parity: scanHtml UTF-16 offsets, <svg>/<template>/<textarea>, and unclosed open', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);

  // Multi-byte UTF-8 (emoji = 2 UTF-16 code units, CJK = 1 UTF-16 code unit) before <script> and <style>
  const html = [
    '<!doctype html>',
    '<p>🎮游戏🚀</p>',
    '<template><base href="tpl/"><script>const inTpl = 1;</script></template>',
    '<textarea><script>const inTa = 1;</script></textarea>',
    '<svg viewBox="0 0 10 10"><script>const inSvg = 1;</script></svg>',
    '<style>body{color:#fff}</style>',
    '<script type="module">const a = "🎮";</script>',
    '<script>const unclosed = "中文";',
  ].join('\n');

  const els = scanHtml(html);
  assert.deepEqual(els, refScanHtml(html));
  assert.deepEqual(scanHtml(corpus.htmlCleanable), refScanHtml(corpus.htmlCleanable));

  // Verify UTF-16 offsets slice the exact JS string
  const modScript = els.find((e) => e.tag === 'script' && e.attrs.type === 'module');
  assert.ok(modScript?.body);
  assert.equal(html.slice(modScript.body.start, modScript.body.end), modScript.body.text);
  assert.equal(modScript.body.text, 'const a = "🎮";');

  const styleEl = els.find((e) => e.tag === 'style');
  assert.ok(styleEl?.body);
  assert.equal(html.slice(styleEl.body.start, styleEl.body.end), styleEl.body.text);

  // Namespace & template flags
  const tplBase = els.find((e) => e.tag === 'base');
  assert.ok(tplBase && tplBase.inTemplate === true);
  assert.equal(baseHref(els), null, '<base> inside <template> ignored by baseHref');

  const svgScript = els.find((e) => e.tag === 'script' && e.body?.text.includes('inSvg'));
  assert.ok(svgScript && svgScript.html === false, '<svg><script> is not in HTML namespace');

  assert.equal(els.some((e) => e.tag === 'script' && e.body?.text.includes('inTa')), false, '<textarea> contents are text');

  // Unclosed <script> populates `open` with `body: null`
  const unclosed = els.find((e) => e.tag === 'script' && e.body === null && e.open != null);
  assert.ok(unclosed);
  assert.equal(unclosed.open, 'const unclosed = "中文";');
});

test('M1-B Wasm parity: cleanInlineMaps (JS/CSS/HTML), cleanHtml, and minifyScript (100KB/1MB, import(), String.raw, legal comments, minify:false exact bytes)', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);

  // 1. cleanHtml & cleanInlineMaps HTML/CSS/JS against parse5 + acorn + pure-JS CSS reference
  const refHtmlClean = refCleanInlineMaps(corpus.htmlCleanable, 'html');
  assert.deepEqual(client.cleanHtmlLocalSync(corpus.htmlCleanable), refHtmlClean);
  assert.deepEqual(cleanInlineMaps(corpus.htmlCleanable, 'html'), refHtmlClean);

  const refHtmlCsp = refCleanInlineMaps(corpus.htmlWithCsp, 'html');
  assert.deepEqual(client.cleanHtmlLocalSync(corpus.htmlWithCsp), refHtmlCsp);
  assert.deepEqual(cleanInlineMaps(corpus.htmlWithCsp, 'html'), refHtmlCsp);

  const refCssClean = refCleanInlineMaps(corpus.cssCleanable, 'css');
  assert.deepEqual(client.cleanInlineMapsLocalSync(corpus.cssCleanable, 'css'), refCssClean);
  assert.deepEqual(cleanInlineMaps(corpus.cssCleanable, 'css'), refCssClean);

  const refJsClean = refCleanInlineMaps(corpus.jsSizes['100KB'], 'js');
  assert.deepEqual(client.cleanInlineMapsLocalSync(corpus.jsSizes['100KB'], 'js'), refJsClean);
  assert.deepEqual(cleanInlineMaps(corpus.jsSizes['100KB'], 'js'), refJsClean);

  // 2. minifyScript 100KB & 1MB
  for (const label of ['100KB', '1MB']) {
    const src = corpus.jsSizes[label];
    const minOut = await minifyScript(src);
    assert.ok(minOut && minOut.length < src.length, `minifyScript(${label}) shrunk`);
    assert.ok(!minOut.includes('sourceMappingURL'), `${label} stripped inline map`);
    assert.ok(minOut.includes('MIT License'), `${label} preserved legal comment`);
    assert.ok(minOut.includes('BUNDLE_TAG'), `${label} preserved export`);
  }

  // 3. import() quotes, String.raw, legal comments (@license/@preserve/@cc_on)
  const edgeJs = [
    '/*! @license MIT */',
    '/* @preserve KeepNotice */',
    '/*@cc_on @*/',
    'export function loadLater(target) {',
    '  const rawDoc = String.raw`line1\\n//# sourceMappingURL=data:application/json;base64,e30=\\nline2`;',
    '  const dynMod = () => import("./chunks/boss-stage.js");',
    '  if (target) target.textContent = rawDoc;',
    '  return { rawDoc, dynMod };',
    '}',
    '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=',
    '',
  ].join('\n');
  const minEdge = await minifyScript(edgeJs);
  assert.ok(minEdge);
  assert.ok(minEdge.includes('./chunks/boss-stage.js'), 'dynamic import() specifier preserved');
  assert.ok(minEdge.includes('//# sourceMappingURL=data:application/json;base64,e30='), 'String.raw map text preserved');
  assert.ok(minEdge.includes('@license'), '@license preserved');
  assert.ok(minEdge.includes('@preserve'), '@preserve preserved');
  assert.ok(minEdge.includes('@cc_on'), '@cc_on preserved');
  assert.ok(!minEdge.includes('eyJ2ZXJzaW9uIjoz'), 'trailing inline map removed');

  // 4. minify: false exact byte preservation (only inline map comment bytes removed; formatting/comments kept intact)
  const keepFormatted = '  // ordinary comment stays untouched\nconst  alpha  =  1;\n//# sourceMappingURL=data:application/json;base64,e30=\nconst  beta   =  2;\n';
  const noMinRes = client.minifyCleanLocalSync({
    files: [{ path: 'keep.js', text: keepFormatted, kind: 'js', minify: false, cleanInlineMap: true }],
  });
  assert.equal(noMinRes.results.length, 1);
  assert.equal(noMinRes.results[0].minified, false);
  assert.equal(
    noMinRes.results[0].text,
    '  // ordinary comment stays untouched\nconst  alpha  =  1;\n\nconst  beta   =  2;\n',
  );
});

test('M1-B Wasm parity: searchView (SRI + nested data: + UTF-16LE), deviceIssues (no-AST Wasm path), checkBundle, and originality', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);

  // 1. Direct Wasm sri-scan (JSON escapes + nested data: + UTF-16LE + depth budget)
  const { createHash } = await import('node:crypto');
  const shaB64 = (algo, bytes) => Buffer.from(createHash(algo).update(bytes).digest()).toString('base64').replace(/=+$/, '');
  const sriDigests = [
    shaB64('sha384', corpus.sriBytesMap['src/pinned-json.js']),
    shaB64('sha256', corpus.sriBytesMap['src/pinned-data.js']),
    shaB64('sha512', corpus.sriBytesMap['src/pinned-utf16.js']),
  ];
  const sriFiles = Object.entries(corpus.sriBytesMap).map(([path, bytes]) => ({ path, bytes }));
  const sriOut = client.sriScanLocalSync(sriDigests, sriFiles, 256 * 1024 * 1024);
  assert.equal(sriOut.blind, null);
  assert.equal(sriOut.hits[sriDigests[0]], 'assets/manifest.json');
  assert.equal(sriOut.hits[sriDigests[1]], 'assets/data-url.txt');
  assert.equal(sriOut.hits[sriDigests[2]], 'assets/utf16.bin');

  // Budget exhaustion returns `blind`
  const blindOut = client.sriScanLocalSync(sriDigests, sriFiles, 64);
  assert.ok(blindOut.blind, 'tiny depthBudgetBytes triggers blind');

  // 2. deviceIssues via Wasm oxc parser (without acorn AST) == acorn-parsed reference
  const refDev = deviceIssues(
    corpus.deviceFilesRaw.map((f) => ({
      file: f.file,
      src: f.src,
      ast: parse(f.src, { ecmaVersion: 'latest', sourceType: 'module', locations: true }),
    })),
    ['index.html', 'sfx/hit.ogg'],
  );
  const wasmDev = deviceIssues(
    corpus.deviceFilesRaw.map((f) => ({ file: f.file, src: f.src })),
    ['index.html', 'sfx/hit.ogg'],
  );
  const sortIssues = (list) => [...list].sort((a, b) => `${a.file}:${a.line ?? 0}:${a.message}`.localeCompare(`${b.file}:${b.line ?? 0}:${b.message}`));
  assert.equal(wasmDev.minSafari, refDev.minSafari);
  assert.deepEqual(sortIssues(wasmDev.issues), sortIssues(refDev.issues));

  // 3. checkBundle (client ESM + syntax error + server/ default export + HTML)
  const bundleRes = client.checkBundleLocalSync({
    origin: 'https://sandbox.hearthcade.com',
    allPaths: ['index.html', 'src/main.js', 'src/bad.js', 'server/index.js', 'shared/rules.js', 'sfx/hit.ogg'],
    files: [
      { path: 'index.html', kind: 'html', text: corpus.htmlCleanable },
      { path: 'src/main.js', kind: 'js', text: 'import { step } from "../shared/rules.js";\nexport const v = step(1);\n' },
      { path: 'src/bad.js', kind: 'js', text: 'const x = "🎮";\nconst broken = (;)\n' },
      { path: 'server/index.js', kind: 'server_js', text: 'export default { fetch() { return new Response("ok"); } };\n' },
      { path: 'shared/rules.js', kind: 'shared_js', text: 'export const step = (n) => n + 1;\n' },
    ],
  });
  assert.equal(bundleRes.htmlPages.length, 1);
  assert.equal(bundleRes.htmlPages[0].inlineMapFound, true);
  const mainJs = bundleRes.jsResults.find((r) => r.path === 'src/main.js');
  assert.ok(mainJs?.parsed && mainJs.isModule);
  assert.equal(mainJs.imports[0].spec, '../shared/rules.js');
  const badJs = bundleRes.jsResults.find((r) => r.path === 'src/bad.js');
  assert.ok(badJs && !badJs.parsed && badJs.syntaxError?.line === 2);
  const srvJs = bundleRes.jsResults.find((r) => r.path === 'server/index.js');
  assert.ok(srvJs?.parsed && srvJs.hasDefaultExport === true);
  assert.ok(bundleRes.deviceSummary.issues.some((i) => i.file === 'sfx/hit.ogg'));

  // 4. originality parity (tokens, fingerprints, bundlePrints, contentNames) against acorn + pure-JS winnowing reference
  const sampleJs = corpus.jsSizes['100KB'];
  const refTk = refTokens(sampleJs);
  assert.deepEqual(tokens(sampleJs), refTk);
  assert.deepEqual(client.tokensLocalSync(sampleJs), refTk);

  const fpRes = client.fingerprintBundleLocalSync({
    texts: corpus.originalityTexts,
    computeNames: true,
  });
  const refBp = refBundlePrints(corpus.originalityTexts);
  assert.deepEqual(bundlePrints(corpus.originalityTexts), refBp);
  assert.deepEqual(fpRes.prints, refBp);
  assert.deepEqual(contentNames(corpus.originalityTexts), fpRes.names);

  const refSinglePrints = [...refFingerprints(sampleJs)].sort((a, b) => a - b);
  const fpSingle = fingerprints(sampleJs);
  const fpBundleSingle = client.fingerprintBundleLocalSync({
    texts: [{ path: 'a.js', text: sampleJs }],
    computeNames: false,
  });
  assert.deepEqual([...fpSingle].sort((a, b) => a - b), refSinglePrints);
  assert.deepEqual([...fpBundleSingle.prints].sort((a, b) => a - b), refSinglePrints);
});

test('src/compute-client.js has 0 static node:* imports and resolves .wasm when bundled to os.tmpdir()', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const { readFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const esbuild = (await import('esbuild')).default;

  const clientSrc = readFileSync(CLIENT_PATH, 'utf8');
  assert.equal(/^\s*(?:import|export)\b[^;]*['"]node:/m.test(clientSrc), false, 'zero static ESM node:* imports');
  assert.equal(/\brequire\s*\(\s*['"]node:/m.test(clientSrc), false, 'zero static require("node:*")');

  const tmp = mkdtempSync(join(tmpdir(), 'hc-compute-client-bundle-'));
  try {
    const entry = join(tmp, 'entry.mjs');
    const out = join(tmp, 'bundled.mjs');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      entry,
      `import { hasLocalComputeWasm, resolveComputeWasmPath, scanHtmlLocalSync } from ${JSON.stringify(CLIENT_PATH)};\n`
      + `console.log(JSON.stringify({ ok: hasLocalComputeWasm(), path: resolveComputeWasmPath(), tags: scanHtmlLocalSync('<script>1</script>').map(e => e.tag) }));\n`,
      'utf8',
    );
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: out,
      logLevel: 'silent',
    });

    // Run from repo root (simulating tests/moderation/harness.mjs bundled to os.tmpdir())
    const stdout1 = execFileSync(process.execPath, [out], { cwd: ROOT, encoding: 'utf8' });
    const parsed1 = JSON.parse(stdout1.trim());
    assert.equal(parsed1.ok, true);
    assert.ok(parsed1.path && parsed1.path.endsWith('hc_compute_wasm.wasm'));
    assert.deepEqual(parsed1.tags, ['html', 'head', 'script', 'body']);

    // Run from os.tmpdir() with explicit HC_COMPUTE_WASM_PATH
    const stdout2 = execFileSync(process.execPath, [out], {
      cwd: tmp,
      encoding: 'utf8',
      env: { ...process.env, HC_COMPUTE_WASM_PATH: WASM_PATH },
    });
    const parsed2 = JSON.parse(stdout2.trim());
    assert.equal(parsed2.ok, true);
    assert.equal(parsed2.path, WASM_PATH);
    assert.deepEqual(parsed2.tags, ['html', 'head', 'script', 'body']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1-B boundary & adversarial probes: 256B UTF-16 checkpoints, unclosed/nested HTML, frameOf emoji, tokens parity, and SRI depth=4/5 + escape storm', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);

  // 1. scanHtml vs parse5 across 256-byte UTF-16 surrogate boundaries, unclosed tags, SVG, MathML, nested templates, script <!--
  const htmlCases = [
    `<p>${'a'.repeat(250)}🎮🚀中文</p><script>const x = "🎮";</script>`,
    `<p>${'a'.repeat(251)}🎮🚀中文</p><script>const x = "🎮";</script>`,
    `<p>${'a'.repeat(252)}🎮🚀中文</p><script>const x = "🎮";</script>`,
    `<p>${'a'.repeat(253)}🎮🚀中文</p><script>const x = "🎮";</script>`,
    `<textarea><script>bad()</script>`,
    `<template><template><base href="t2/"></template><base href="t1/"></template><base href="real/"><script>inTpl()</script>`,
    `<svg viewBox="0 0 10 10"><script>svgScript()</script><style>.a{}</style></svg>`,
    `<svg><script>unclosedSvgScript()`,
    `<svg><script /></svg><script>after()</script>`,
    `<svg><foreignObject><script>inFo()</script></foreignObject></svg>`,
    `<script>const s = "<!--";</script><script>const y = 2;</script>`,
    `<script><!-- <script>alert(1)</script> --></script><script>ok()</script>`,
    `<script/>stillInsideScript();</script><script>next()</script>`,
    `<script src="a.js?x=1&amp;y=2" SRC="b.js" data-x="1 > 2" defer></script>`,
    `<math><mi>x</mi><script>mathScript()</script></math>`,
  ];
  for (let i = 0; i < htmlCases.length; i++) {
    assert.deepEqual(scanHtml(htmlCases[i]), refScanHtml(htmlCases[i]), `scanHtml boundary case[${i}]`);
  }

  // 2. cleanHtml & minify:false exact CRLF + surrogate preservation
  const crlfHtml = `<!doctype html><p>🎮🚀</p><script>\r\nconst a = "🎮";\r\n//# sourceMappingURL=data:application/json;base64,e30=\r\n</script><style>/*# sourceMappingURL=data:e30= */body{content:"🎮"}</style>`;
  const cleanedCrlfHtml = cleanInlineMaps(crlfHtml, 'html');
  assert.equal(cleanedCrlfHtml.found, true);
  assert.ok(cleanedCrlfHtml.text && cleanedCrlfHtml.text.includes('const a = "🎮";\r\n') && !cleanedCrlfHtml.text.includes('sourceMappingURL'));

  const crlfJs = `// keep 🎮\r\nconst  x = "🚀";\r\n//# sourceMappingURL=data:application/json;base64,e30=\r\nconst  y = 2;\r\n`;
  const noMinCrlf = client.minifyCleanLocalSync({
    files: [{ path: 'a.js', text: crlfJs, kind: 'js', minify: false, cleanInlineMap: true }],
  });
  assert.equal(noMinCrlf.results[0].text, `// keep 🎮\r\nconst  x = "🚀";\r\n\r\nconst  y = 2;\r\n`);

  // 3. frameOf UTF-16 column & >60-char emoji line
  const emojiErrJs = `const prefix = "${'🎮'.repeat(35)}"; const broken = (;);`;
  const errRes = client.checkBundleLocalSync({
    origin: 'https://x.test',
    files: [{ path: 'e.js', kind: 'js', text: emojiErrJs }],
    allPaths: [],
  });
  const se = errRes.jsResults[0]?.syntaxError;
  assert.ok(se);
  const frameLines = se.frame.split('\n');
  assert.equal(frameLines.length, 2);
  assert.equal(frameLines[1].length, Math.min(se.col, 60) + 1);
  assert.ok(frameLines[0].includes('const broken = (;);'));

  // 4. tokens() parity vs acorn.tokenizer on tricky syntax
  const SKIP_ALL = new Set([...SKIP_TOKENS, 'void']);
  const refTokExact = (s) => {
    const out = [];
    for (const t of tokenizer(s, { ecmaVersion: 'latest', sourceType: 'module' })) {
      const l = t.type.label;
      if (!SKIP_ALL.has(l)) out.push(TOKEN_MAP[l] ?? l);
    }
    return out;
  };
  for (const s of [
    `let x = a?.b?.(1)?.[0] ?? 1_000n;`,
    `class C { #x = 1; async m(a) { yield await a; return this.#x / 2; } }`,
    'const s = `a ${b + `c ${d}`} e`;',
    `a &&= b; a ||= c; a ??= d; a **= 2; a >>>= 1;`,
    `if (x) /abc/gi.test(y); const z = (a + b) / c; [1]/2;`,
    `for (const k of arr) void 0;`,
  ]) {
    assert.deepEqual(tokens(s), refTokExact(s), `tokens parity on: ${s}`);
  }

  // 5. sri-scan MAX_DATA_DEPTH = 4 vs depth = 5, UTF-16LE nested data:, and escape storm
  const digest = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const wrapData = (inner, depth) => {
    let cur = inner;
    for (let i = 0; i < depth; i++) cur = `data:text/plain;base64,${Buffer.from(cur).toString('base64')}`;
    return cur;
  };
  const r4 = client.sriScanLocalSync([digest], [{ path: 'd4.txt', bytes: Buffer.from(wrapData(`sha256-${digest}`, 4)) }], 64 * 1024 * 1024);
  assert.equal(r4.hits[digest], 'd4.txt');
  const r5 = client.sriScanLocalSync([digest], [{ path: 'd5.txt', bytes: Buffer.from(wrapData(`sha256-${digest}`, 5)) }], 64 * 1024 * 1024);
  assert.equal(r5.hits[digest], undefined);

  const nestedU16 = Buffer.from(`load("${wrapData(`sha256-${digest}`, 1)}")`, 'utf16le');
  const rU16 = client.sriScanLocalSync([digest], [{ path: 'u16-nested.bin', bytes: nestedU16 }], 64 * 1024 * 1024);
  assert.equal(rU16.hits[digest], 'u16-nested.bin');

  const storm = Buffer.from('\\u0041'.repeat(100000) + digest);
  const rStorm = client.sriScanLocalSync([digest], [{ path: 'storm.js', bytes: storm }], 64 * 1024 * 1024);
  assert.equal(rStorm.hits[digest], 'storm.js');
  const rBudget = client.sriScanLocalSync([digest], [{ path: 'storm.js', bytes: storm }], 50000);
  assert.equal(rBudget.blind, 'storm.js');
});
