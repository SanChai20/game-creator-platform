// One reading of an HTML page for everything that has to know what the browser will see in it: the build of the files
// players get (src/player-build.js: integrity hashes, the page's own scripts and styles, a CSP that pins them) and
// the static check (src/projects.ts: the scripts to check, the files they load). A real HTML parser (parse5, the
// WHATWG algorithm), so attribute names are whole names (data-src is not src), attributes come in any order, a ">"
// inside a quoted value is text, and a <textarea>, a comment or a <template>'s text is never taken for a script.
//
// Plain JavaScript so the pipeline, the static checks and node tests share it.
import { parse } from 'parse5';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
// what the browser runs as a classic script (the HTML standard's JavaScript MIME type essence matches, and no type)
const CLASSIC = new Set(['', 'text/javascript', 'application/javascript', 'application/ecmascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript']);

/** How the browser treats a <script> by its type attribute: 'classic', 'module', 'importmap', or 'data' (not run). */
export function scriptKind(attrs) {
  if (!Object.prototype.hasOwnProperty.call(attrs, 'type')) return 'classic';
  const t = String(attrs.type).trim().toLowerCase();
  if (t === 'module') return 'module';
  if (t === 'importmap') return 'importmap';
  return CLASSIC.has(t) ? 'classic' : 'data';
}

const lineAt = (text, offset) => { let n = 1; for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) n++; return n; };

/**
 * The page as the browser reads it. Elements: { tag, attrs (lower-case names, first of a repeated name wins), html (in
 * the HTML namespace), line, body: { start, end, text } | null }. body is the raw text between the start and end tag of
 * a <script> or <style>, by source offsets, or null when it has no end tag (it then runs to the end of the page).
 */
export function scanHtml(text) {
  text = String(text);
  const doc = parse(text, { sourceCodeLocationInfo: true });
  const els = [];
  const walk = (node, inTemplate) => {
    for (const n of node.childNodes || []) {
      if (n.tagName) {
        const attrs = {};
        for (const a of n.attrs || []) if (!Object.prototype.hasOwnProperty.call(attrs, a.name)) attrs[a.name] = a.value;
        const loc = n.sourceCodeLocation;
        let body = null;
        if ((n.tagName === 'script' || n.tagName === 'style') && loc && loc.startTag && loc.endTag) {
          const start = loc.startTag.endOffset, end = loc.endTag.startOffset;
          body = { start, end, text: text.slice(start, end) };
        }
        // a script with no end tag (the page ends inside it): its text, read only, never changed
        const open = (n.tagName === 'script' || n.tagName === 'style') && loc && loc.startTag && !loc.endTag ? text.slice(loc.startTag.endOffset) : null;
        els.push({ tag: n.tagName, attrs, html: n.namespaceURI === HTML_NS, line: loc ? loc.startLine : lineAt(text, 0), body, open, inTemplate });
        if (n.content) walk(n.content, true);   // a <template>'s content: not part of the page until cloned into it
      }
      walk(n, inTemplate);
    }
  };
  walk(doc, false);
  return els;
}

/** The first <base href> of the document, as the browser takes it, or null. One inside a <template> is not the
    document's: the browser never applies it until that content is put in the page. */
export const baseHref = (els) => { const b = els.find((e) => e.html && !e.inTemplate && e.tag === 'base' && Object.prototype.hasOwnProperty.call(e.attrs, 'href')); return b ? b.attrs.href.trim() : null; };

const ORIGIN = 'https://game.invalid';
/**
 * Where a reference in a page points inside the bundle, resolved as the browser resolves it: against the page's own
 * <base href>, then the page's address. A path from the bundle root (no leading slash, decoded, without ?query or
 * #hash), or null for another site, a data: or blob: address, or one that does not parse. The build (integrity
 * hashes) and the static check (files a page loads) both use this, so they agree on which file a page means.
 */
export function resolveRef(pagePath, els, ref) {
  let base = `${ORIGIN}/${String(pagePath).replace(/^\/+/, '')}`;
  const b = baseHref(els);
  if (b != null) { try { base = new URL(b, base).href; } catch { /* ignored, as browsers do */ } }
  let u;
  try { u = new URL(String(ref ?? '').trim(), base); } catch { return null; }
  if (u.origin !== ORIGIN) return null;
  let p = u.pathname.replace(/^\/+/, '');
  try { p = decodeURIComponent(p); } catch { /* keep as written */ }
  return p;
}

/** The text a data: address carries (base64 or percent-encoded), or null when it is not one. */
export function dataUrlText(ref) {
  const m = /^\s*data:([^,]*),([\s\S]*)$/i.exec(String(ref ?? ''));
  if (!m) return null;
  try { return /;base64\s*$/i.test(m[1]) ? new TextDecoder().decode(Uint8Array.from(atob(m[2].replace(/\s+/g, '')), (c) => c.charCodeAt(0))) : decodeURIComponent(m[2]); } catch { return null; }
}

/** Whether a <meta http-equiv="Content-Security-Policy"> pins inline code by hash, whatever the order of its attributes. */
export const cspPinsInline = (els) => els.some((e) => e.html && e.tag === 'meta' && String(e.attrs['http-equiv'] || '').trim().toLowerCase() === 'content-security-policy'
  && /'sha(?:256|384|512)-/i.test(String(e.attrs.content || '')));

/** The page's own code: scripts the browser runs from the page (no src) and stylesheets in <style>. */
export const inlineCode = (els) => els.filter((e) => (e.tag === 'script' && !Object.prototype.hasOwnProperty.call(e.attrs, 'src') && (scriptKind(e.attrs) === 'classic' || scriptKind(e.attrs) === 'module')) || e.tag === 'style');

/** References an integrity hash pins: <script src integrity>, <link href integrity>, and an import map's integrity keys. */
/** The address a document's relative references count from, as a path from the bundle root ("assets/", "index.html"),
    or null when its <base href> points to another site. A srcdoc page inside it starts from this. */
export function docBase(pagePath, els) {
  let base = `${ORIGIN}/${String(pagePath).replace(/^\/+/, '')}`;
  const b = baseHref(els);
  if (b != null) { try { base = new URL(b, base).href; } catch { /* ignored, as browsers do */ } }
  const u = new URL(base);
  return u.origin === ORIGIN ? u.pathname.replace(/^\/+/, '') : null;
}

export function integrityRefs(els) {
  const out = [];
  for (const e of els) {
    if (!e.html) continue;
    const pinned = String(e.attrs.integrity || '').trim() !== '';
    if (e.tag === 'script' && pinned && Object.prototype.hasOwnProperty.call(e.attrs, 'src')) out.push(e.attrs.src);
    if (e.tag === 'link' && pinned && Object.prototype.hasOwnProperty.call(e.attrs, 'href')) out.push(e.attrs.href);
    if (e.tag === 'script' && scriptKind(e.attrs) === 'importmap' && e.body) {
      try { for (const k of Object.keys(JSON.parse(e.body.text).integrity || {})) out.push(k); } catch { /* not JSON */ }
    }
  }
  return out;
}
