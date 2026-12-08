/**
 * Documents attached to a Workbench message: text files, Markdown, PDF, Word (.docx and the older .doc), OpenDocument,
 * PowerPoint, Excel and RTF. The browser reads each one into plain text, so nothing has to change on the creator's
 * computer and every agent can read it. An agent that takes embedded context (ACP `promptCapabilities.embeddedContext`)
 * gets it as an embedded text resource; any other agent gets it as a text block wrapped in <attached_file>.
 */

export interface Doc { name: string; text: string; size: number; mimeType: string }

/** A file up to 30 MB is read; its text is cut at 200,000 characters, and a message holds 10 files and 400,000 characters. */
export const DOC_RAW_MAX = 30 * 1024 * 1024, DOC_TEXT_MAX = 200_000, DOC_TOTAL_MAX = 400_000, DOC_MAX = 10;

const TEXT_EXT = new Set(('txt text md markdown mdx rst adoc org csv tsv json jsonc json5 ndjson yaml yml toml ini cfg conf env properties log ' +
  'xml html htm xhtml svg css scss sass less js mjs cjs jsx ts mts cts tsx py pyw rb go rs java kt kts swift c h cc cpp cxx hpp hh cs fs ' +
  'php pl lua r dart scala clj ex exs erl hs ml sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto vue svelte astro gd gdshader ' +
  'shader glsl hlsl wgsl vert frag tex bib srt vtt sub diff patch lock gradle cmake mk makefile dockerfile gitignore editorconfig').split(' '));
const OFFICE_EXT = new Set(['pdf', 'docx', 'docm', 'dotx', 'doc', 'odt', 'odp', 'ods', 'pptx', 'xlsx', 'xlsm', 'rtf']);
/** What the file picker offers: pictures (when the agent takes them) and every kind read here. */
export const DOC_ACCEPT = [...OFFICE_EXT, ...TEXT_EXT].map((e) => '.' + e).join(',') + ',text/*,application/json,application/pdf';

export const extOf = (name: string) => (name.match(/\.([a-z0-9]+)$/i)?.[1] || (/^(makefile|dockerfile)$/i.test(name) ? name : '')).toLowerCase();
export const fmtSize = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Why a file could not be read; the page says it in the creator's language. */
export type Why = 'too_large' | 'damaged' | 'password' | 'scanned' | 'old_word' | 'not_text' | 'empty';
class Unreadable extends Error { why: Why; constructor(why: Why) { super(why); this.why = why; } }
const fail = (why: Why): never => { throw new Unreadable(why); };

/** Bytes as text: a byte order mark wins, then UTF-8, then GB18030 (what a Chinese Windows saves plain text as). */
export function decodeText(u8: Uint8Array): string {
  if (u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) return new TextDecoder('utf-8').decode(u8.subarray(3));
  if (u8[0] === 0xff && u8[1] === 0xfe) return new TextDecoder('utf-16le').decode(u8.subarray(2));
  if (u8[0] === 0xfe && u8[1] === 0xff) return new TextDecoder('utf-16be').decode(u8.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch { /* not UTF-8 */ }
  try { return new TextDecoder('gb18030').decode(u8); } catch { return new TextDecoder('windows-1252').decode(u8); }
}
const looksBinary = (u8: Uint8Array) => { const n = Math.min(u8.length, 8000); for (let i = 0; i < n; i++) if (u8[i] === 0) return true; return false; };

// ----- XML-based formats (Office Open XML, OpenDocument) ---------------------------------------------------------------
/** The parts read out of an archive, unpacked at most 150 MB in all: a small file of highly compressed XML cannot
 *  fill the page's memory before the text limit applies. */
const UNZIP_MAX = 150 * 1024 * 1024, MAX_ZIP_ENTRIES = 2000;
async function unzip(u8: Uint8Array, want: (name: string) => boolean): Promise<Record<string, Uint8Array>> {
  const { Unzip, UnzipInflate } = await import('fflate');
  let total = 0, big = false, entries = 0;
  const out: Record<string, Uint8Array> = {};
  try {
    const uz = new Unzip((f) => {
      if (++entries > MAX_ZIP_ENTRIES) throw new Error('too many entries');
      if (!want(f.name)) return;
      const chunks: Uint8Array[] = [];
      f.ondata = (err, data, final) => {
        if (err) throw err;
        if (data) {
          total += data.length;
          if (total > UNZIP_MAX) { big = true; throw new Error('too large'); }
          chunks.push(data);
        }
        if (final) {
          const len = chunks.reduce((n, c) => n + c.length, 0);
          const buf = new Uint8Array(len);
          let off = 0;
          for (const c of chunks) { buf.set(c, off); off += c.length; }
          out[f.name] = buf;
        }
      };
      f.start();
    });
    uz.register(UnzipInflate);
    uz.push(u8, true);
    return out;
  } catch { return fail(big ? 'too_large' : 'damaged'); }
}
const xml = (u8: Uint8Array | undefined) => u8 ? new DOMParser().parseFromString(new TextDecoder().decode(u8), 'application/xml') : null;
const els = (root: Element | Document, local: string) => [...root.getElementsByTagNameNS('*', local)];
const byNum = (a: string, b: string) => Number(a.match(/(\d+)\.xml$/)?.[1] || 0) - Number(b.match(/(\d+)\.xml$/)?.[1] || 0);

/** One Word paragraph: its runs' text, tabs and line breaks, leaving out field codes and the fallback copy of a shape. */
function wordPara(p: Element): string {
  let s = '';
  for (const e of p.getElementsByTagNameNS('*', '*')) {
    if (e.closest('Fallback')) continue;
    if (e.localName === 't') s += e.textContent || '';
    else if (e.localName === 'tab') s += '\t';
    else if (e.localName === 'br' || e.localName === 'cr') s += '\n';
  }
  return s;
}
function wordBlocks(parent: Element, out: string[]) {
  for (const c of parent.children) {
    if (c.localName === 'p') out.push(wordPara(c));
    else if (c.localName === 'tbl') for (const tr of c.children) { if (tr.localName === 'tr') out.push([...tr.children].filter((x) => x.localName === 'tc').map((tc) => els(tc, 'p').map(wordPara).join(' ').trim()).join(' | ')); }
    else if (c.localName === 'sdt' || c.localName === 'sdtContent' || c.localName === 'customXml' || c.localName === 'ins' || c.localName === 'smartTag') wordBlocks(c, out);
  }
}
async function docx(u8: Uint8Array) {
  const z = await unzip(u8, (n) => n === 'word/document.xml');
  const d = xml(z['word/document.xml']), body = d && els(d, 'body')[0];
  if (!body) fail('empty');
  const out: string[] = []; wordBlocks(body!, out);
  return out.join('\n');
}
export function odfPara(p: Element, depth = 0): string {
  if (depth > 200) return '';
  let s = '';
  for (const n of p.childNodes) {
    if (n.nodeType === 3) s += n.textContent;
    else if (n.nodeType === 1) {
      const e = n as Element;
      if (e.localName === 'tab') s += '\t'; else if (e.localName === 'line-break') s += '\n';
      else if (e.localName === 's') {
        const raw = e.getAttribute('text:c');
        const count = raw === null ? 1 : Math.max(0, Math.min(1000, Math.floor(Number(raw) || 0)));
        s += ' '.repeat(count);
      } else if (e.localName !== 'note' && e.localName !== 'annotation') s += odfPara(e, depth + 1);
    }
  }
  return s;
}
async function odf(u8: Uint8Array) {
  const z = await unzip(u8, (n) => n === 'content.xml');
  const d = xml(z['content.xml']); if (!d) fail('empty');
  const out: string[] = [];
  // a row or a cell may stand for several in a row (number-rows-repeated, number-columns-repeated: often a run of
  // empty ones), and a merged cell leaves covered cells after it: each keeps its column
  const rep = (e: Element, a: string) => Math.max(1, Math.min(1000, Number(e.getAttributeNS('urn:oasis:names:tc:opendocument:xmlns:table:1.0', a) || e.getAttribute('table:' + a) || 1) || 1));
  const row = (r: Element) => {
    const cells: string[] = [];
    for (const c of r.children) {
      if (c.localName !== 'table-cell' && c.localName !== 'covered-table-cell') continue;
      const v = els(c, 'p').map(odfPara).join(' ').replace(/[\t\n]+/g, ' ');
      for (let i = rep(c, 'number-columns-repeated'); i > 0 && cells.length < 5000; i--) cells.push(v);
    }
    return cells.join('\t').replace(/\t+$/, '');
  };
  const walk = (el: Element) => {
    for (const c of el.children) {
      if (c.localName === 'p' || c.localName === 'h') out.push(odfPara(c));
      else if (c.localName === 'table-row') { const r = row(c); for (let i = r.trim() ? rep(c, 'number-rows-repeated') : 1; i > 0; i--) out.push(r); }
      else walk(c);
    }
  };
  walk(d!.documentElement);
  return out.join('\n');
}
async function pptx(u8: Uint8Array) {
  const z = await unzip(u8, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || n === 'ppt/presentation.xml' || n === 'ppt/_rels/presentation.xml.rels');
  // the slides in the order the deck shows them (the presentation's slide list), not by their file names
  const rels = new Map(z['ppt/_rels/presentation.xml.rels'] ? els(xml(z['ppt/_rels/presentation.xml.rels'])!, 'Relationship').map((r) => [r.getAttribute('Id'), 'ppt/' + String(r.getAttribute('Target')).replace(/^\/?ppt\//, '')]) : []);
  const ordered = z['ppt/presentation.xml'] ? els(xml(z['ppt/presentation.xml'])!, 'sldId').map((s) => rels.get(s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || s.getAttribute('r:id'))).filter((n): n is string => !!n && !!z[n]) : [];
  const names = ordered.length ? ordered : Object.keys(z).filter((n) => n.startsWith('ppt/slides/')).sort(byNum);
  if (!names.length) fail('empty');
  return names.map((n, i) => `## Slide ${i + 1}\n` + els(xml(z[n])!, 'p').map((p) => els(p, 't').map((t) => t.textContent).join('')).filter((s) => s.trim()).join('\n')).join('\n\n');
}
const MAX_XLSX_COLS = 2000;
export const colIndex = (ref: string) => {
  if (!/^[A-Za-z]{1,4}\d+$/.test(ref)) return -1;
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  const idx = n - 1;
  return idx >= 0 && idx < MAX_XLSX_COLS ? idx : -1;
};
async function xlsx(u8: Uint8Array) {
  const z = await unzip(u8, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || n === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = z['xl/sharedStrings.xml'] ? els(xml(z['xl/sharedStrings.xml'])!, 'si').map((si) => els(si, 't').map((t) => t.textContent).join('')) : [];
  const rels = new Map(z['xl/_rels/workbook.xml.rels'] ? els(xml(z['xl/_rels/workbook.xml.rels'])!, 'Relationship').map((r) => [r.getAttribute('Id'), 'xl/' + String(r.getAttribute('Target')).replace(/^\/?xl\//, '')]) : []);
  let sheets = z['xl/workbook.xml'] ? els(xml(z['xl/workbook.xml'])!, 'sheet').map((s) => ({ name: s.getAttribute('name') || '', file: rels.get(s.getAttribute('r:id')) || '' })).filter((s) => z[s.file]) : [];
  if (!sheets.length) sheets = Object.keys(z).filter((n) => n.startsWith('xl/worksheets/')).sort(byNum).map((file, i) => ({ name: `Sheet ${i + 1}`, file }));
  if (!sheets.length) fail('empty');
  return sheets.map(({ name, file }) => {
    const rows = els(xml(z[file])!, 'row').map((r) => {
      const cells: string[] = [];
      for (const c of els(r, 'c')) {
        const ty = c.getAttribute('t'), v = els(c, 'v')[0]?.textContent ?? '';
        const val = ty === 's' ? shared[Number(v)] ?? '' : ty === 'inlineStr' ? els(c, 't').map((t) => t.textContent).join('') : v;
        const at = c.getAttribute('r') ? colIndex(c.getAttribute('r')!) : cells.length;
        if (at < 0 || at >= MAX_XLSX_COLS) continue;
        while (cells.length < at) cells.push('');
        cells[at] = String(val).replace(/[\t\n]+/g, ' ');
      }
      return cells.join('\t');
    }).filter((r) => r.trim());
    return `## ${name}\n${rows.join('\n')}`;
  }).join('\n\n');
}

// ----- PDF (pdf.js, loaded only when a PDF is attached) -----------------------------------------------------------------
async function pdf(u8: Uint8Array) {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (!lib.GlobalWorkerOptions.workerSrc) lib.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  const task = lib.getDocument({ data: u8, useSystemFonts: false });
  let doc;
  try { doc = await task.promise; }
  catch (e: any) { return fail(e?.name === 'PasswordException' ? 'password' : 'damaged'); }
  try {
    const pages: string[] = []; let len = 0;
    for (let i = 1; i <= doc.numPages && len <= DOC_TEXT_MAX; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      let s = '';
      for (const it of tc.items as any[]) { if (typeof it.str === 'string') s += it.str + (it.hasEOL ? '\n' : ''); }
      s = s.replace(/[ \t]+\n/g, '\n').trim();
      pages.push(doc.numPages > 1 ? `--- Page ${i} ---\n${s}` : s); len += s.length;
    }
    if (!pages.some((p) => p.replace(/^--- Page \d+ ---\n?/, '').trim())) fail('scanned');
    return pages.join('\n\n');
  } finally { void task.destroy(); }
}

// ----- Word 97-2003 (.doc): the compound file, then the text through the piece table -----------------------------------
const MAX_CFB_STREAM = 32 * 1024 * 1024, MAX_CFB_TOTAL = 64 * 1024 * 1024;
function cfbStreams(u8: Uint8Array) {
  if (u8.length < 512) fail('old_word');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== 0xe011cfd0 || dv.getUint32(4, true) !== 0xe11ab1a1) fail('old_word');
  const sShift = dv.getUint16(0x1e, true), mShift = dv.getUint16(0x20, true), cutoff = dv.getUint32(0x38, true);
  if ((sShift !== 9 && sShift !== 12) || mShift < 4 || mShift > sShift) fail('damaged');
  const ss = 1 << sShift, mss = 1 << mShift;
  const sec = (n: number) => 512 + n * ss + (ss === 512 ? 0 : ss - 512);
  const hasSec = (n: number) => { const p = sec(n); return Number.isSafeInteger(p) && p >= 0 && p + ss <= u8.length; };
  const fatSecs: number[] = [];
  for (let i = 0; i < 109; i++) { const n = dv.getUint32(0x4c + i * 4, true); if (n < 0xfffffffa) fatSecs.push(n); }
  const seenDifat = new Set<number>();
  for (let d = dv.getUint32(0x44, true), guard = 0; d < 0xfffffffa && guard++ < 10000;) {
    if (!hasSec(d) || seenDifat.has(d)) fail('damaged');
    seenDifat.add(d);
    for (let i = 0; i < ss / 4 - 1; i++) { const n = dv.getUint32(sec(d) + i * 4, true); if (n < 0xfffffffa) fatSecs.push(n); }
    d = dv.getUint32(sec(d) + ss - 4, true);
  }
  const fat: number[] = [];
  for (const f of fatSecs) {
    if (!hasSec(f)) fail('damaged');
    for (let i = 0; i < ss / 4; i++) fat.push(dv.getUint32(sec(f) + i * 4, true));
  }
  const chain = (start: number, table: number[]) => {
    const out: number[] = [], seen = new Set<number>();
    for (let n = start; n < 0xfffffffa && out.length <= table.length; n = table[n]) {
      if (n < 0 || n >= table.length || seen.has(n)) fail('damaged');
      seen.add(n); out.push(n);
    }
    return out;
  };
  let totalAlloc = 0;
  const read = (start: number, size: number) => {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CFB_STREAM) fail('too_large');
    if ((totalAlloc += size) > MAX_CFB_TOTAL) fail('too_large');
    const out = new Uint8Array(size); let o = 0;
    for (const n of chain(start, fat)) { if (o >= size) break; if (!hasSec(n)) fail('damaged'); const p = sec(n); out.set(u8.subarray(p, Math.min(p + ss, p + size - o)), o); o += ss; }
    return out;
  };
  const dirStart = dv.getUint32(0x30, true);
  const dir = read(dirStart, chain(dirStart, fat).length * ss);
  const ddv = new DataView(dir.buffer);
  const entries: { name: string; type: number; start: number; size: number }[] = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nl = ddv.getUint16(o + 0x40, true);
    entries.push({ name: new TextDecoder('utf-16le').decode(dir.subarray(o, o + Math.min(64, Math.max(0, nl - 2)))), type: dir[o + 0x42], start: ddv.getUint32(o + 0x74, true), size: ddv.getUint32(o + 0x78, true) });
  }
  const root = entries.find((e) => e.type === 5);
  let mini: Uint8Array | null = null, miniFat: number[] | null = null;
  return (name: string): Uint8Array | null => {
    const e = entries.find((x) => x.type === 2 && x.name === name);
    if (!e) return null;
    if (e.size >= cutoff || !root) return read(e.start, e.size);
    if (!mini) {
      mini = read(root.start, root.size);
      const mfCount = dv.getUint32(0x40, true);
      const mf = read(dv.getUint32(0x3c, true), mfCount * ss), mdv = new DataView(mf.buffer);
      miniFat = []; for (let i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mdv.getUint32(i, true));
    }
    if (!Number.isSafeInteger(e.size) || e.size < 0 || e.size > MAX_CFB_STREAM) fail('too_large');
    if ((totalAlloc += e.size) > MAX_CFB_TOTAL) fail('too_large');
    const out = new Uint8Array(e.size); let o = 0;
    for (const n of chain(e.start, miniFat!)) {
      if (o >= e.size) break;
      const mp = n * mss;
      if (mp + mss > mini.length && mp >= mini.length) fail('damaged');
      out.set(mini.subarray(mp, Math.min(mini.length, mp + Math.min(mss, e.size - o))), o);
      o += mss;
    }
    return out;
  };
}
function doc(u8: Uint8Array) {
  const stream = cfbStreams(u8);
  const wd = stream('WordDocument'); if (!wd || wd.length < 0x1aa) return fail('old_word');
  const w = new DataView(wd.buffer, wd.byteOffset, wd.byteLength);
  if (w.getUint16(0, true) !== 0xa5ec) fail('old_word');
  const flags = w.getUint16(0x0a, true);
  if (flags & 0x0100) fail('password');
  const table = stream(flags & 0x0200 ? '1Table' : '0Table'); if (!table) return fail('old_word');
  const ccpText = w.getUint32(0x4c, true), fcClx = w.getUint32(0x1a2, true), lcbClx = w.getUint32(0x1a6, true);
  if (fcClx > table.length || lcbClx > table.length - fcClx) fail('damaged');
  const t = new DataView(table.buffer, table.byteOffset, table.byteLength);
  let o = fcClx;
  const clxEnd = fcClx + lcbClx;
  while (o < clxEnd && table[o] === 0x01) {
    if (o + 3 > clxEnd) fail('damaged');
    o += 3 + t.getUint16(o + 1, true);
  }
  if (o + 5 > table.length || table[o] !== 0x02) fail('old_word');
  const lcb = t.getUint32(o + 1, true), plc = o + 5;
  if (lcb < 4 || lcb > table.length - plc) fail('damaged');
  const n = Math.floor((lcb - 4) / 12);
  const cp1252 = new TextDecoder('windows-1252'), u16 = new TextDecoder('utf-16le');
  let s = '';
  for (let i = 0; i < n && s.length < ccpText && s.length <= DOC_TEXT_MAX * 2; i++) {
    const cp0 = t.getUint32(plc + i * 4, true), cp1 = t.getUint32(plc + (i + 1) * 4, true), fc = t.getUint32(plc + (n + 1) * 4 + i * 8 + 2, true);
    const len = Math.min(cp1, ccpText) - cp0; if (len <= 0) continue;
    if (fc & 0x40000000) { const at = (fc & 0x3fffffff) / 2; if (at < wd.length) s += cp1252.decode(wd.subarray(at, at + len)); }
    else if (fc < wd.length) s += u16.decode(wd.subarray(fc, fc + len * 2));
  }
  // fields keep their shown result (begin 0x13, code, separator 0x14, result, end 0x15); cells and rows end in 0x07
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(/\x13[^\x13\x14\x15]*\x14([^\x13\x15]*)\x15/g, '$1').replace(/\x13[^\x13\x14\x15]*\x15/g, ''); }
  return s.replace(/\x07\r?\x07/g, '\n').replace(/\x07\r?/g, '\t').replace(/[\r\x0b\x0c]/g, '\n').replace(/[\x00-\x08\x0e-\x1f]/g, '').replace(/\t\n/g, '\n');
}

// ----- RTF ------------------------------------------------------------------------------------------------------------
const RTF_SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr', 'listtable', 'listoverridetable', 'themedata', 'colorschememapping', 'datastore', 'latentstyles', 'rsidtbl', 'generator', 'xmlnstbl', 'mmathPr']);
const CP: Record<string, string> = { 936: 'gbk', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr', 65001: 'utf-8' };
export function rtf(src: string): string {
  const cp = src.match(/\\ansicpg(\d+)/)?.[1] || '1252';
  let dec: TextDecoder; try { dec = new TextDecoder(CP[cp] || 'windows-' + cp); } catch { dec = new TextDecoder('windows-1252'); }
  let out = '', bytes: number[] = [], skip = 0, depth = 0, uc = 1, drop = 0;
  const stack: { skip: number; uc: number; drop: number }[] = [];
  const flush = () => { if (bytes.length) { if (!skip) out += dec.decode(new Uint8Array(bytes)); bytes = []; } };
  const put = (s: string) => { flush(); if (drop > 0) { const k = Math.min(drop, s.length); drop -= k; s = s.slice(k); } if (!skip) out += s; };
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === '{') { flush(); stack.push({ skip, uc, drop }); drop = 0; depth++; i++; if (src.startsWith('\\*', i)) skip = skip || depth; continue; }
    if (ch === '}') { flush(); const p = stack.pop(); if (p) { skip = p.skip; uc = p.uc; drop = p.drop; } depth = Math.max(0, depth - 1); i++; continue; }
    if (ch === '\r' || ch === '\n') { i++; continue; }
    if (ch !== '\\') { put(ch); i++; continue; }
    const m = /^\\(?:([a-zA-Z]+)(-?\d+)? ?|'([0-9a-fA-F]{2})|(.))/s.exec(src.slice(i, i + 40));
    if (!m) { i++; continue; }
    i += m[0].length;
    if (m[3]) { if (drop > 0) drop--; else if (!skip) bytes.push(parseInt(m[3], 16)); continue; }
    if (m[4]) { if (m[4] === '~') put(' '); else if (m[4] === '\n' || m[4] === '\r') put('\n'); else if ('\\{}'.includes(m[4])) put(m[4]); continue; }
    const word = m[1], arg = m[2] !== undefined ? Number(m[2]) : undefined;
    if (RTF_SKIP.has(word)) { skip = skip || depth; continue; }
    if (word === 'uc' && arg !== undefined) { uc = Math.max(0, Math.min(10, Math.floor(arg))); continue; }
    if (word === 'u' && arg !== undefined) { flush(); if (!skip) { out += String.fromCharCode(arg < 0 ? arg + 65536 : arg); drop = uc; } continue; }
    if (word === 'par' || word === 'line' || word === 'sect' || word === 'page') put('\n');
    else if (word === 'tab' || word === 'cell') put('\t');
    else if (word === 'row') put('\n');
  }
  flush();
  return out.replace(/\t\n/g, '\n');
}

/** A file read into text, or an error: `whyOf(e)` names the reason when the file itself is the problem. */
export async function readDoc(f: File): Promise<Doc> {
  if (f.size > DOC_RAW_MAX) fail('too_large');
  const ext = extOf(f.name), u8 = new Uint8Array(await f.arrayBuffer());
  let text: string, mimeType = 'text/plain';
  const parseOffice = async (fn: () => Promise<string> | string, fallback: Why = 'damaged') => {
    try { return await fn(); }
    catch (e) { if (e instanceof Unreadable) throw e; return fail(fallback); }
  };
  if (ext === 'pdf' || f.type === 'application/pdf') text = await parseOffice(() => pdf(u8));
  else if (ext === 'docx' || ext === 'docm' || ext === 'dotx') text = await parseOffice(() => docx(u8));
  else if (ext === 'doc') text = await parseOffice(() => doc(u8), 'old_word');
  else if (ext === 'odt' || ext === 'odp' || ext === 'ods') text = await parseOffice(() => odf(u8));
  else if (ext === 'pptx') text = await parseOffice(() => pptx(u8));
  else if (ext === 'xlsx' || ext === 'xlsm') text = await parseOffice(() => xlsx(u8));
  else if (ext === 'rtf') text = await parseOffice(() => rtf(new TextDecoder('latin1').decode(u8)));
  else {
    if (!TEXT_EXT.has(ext) && !/^text\//.test(f.type) && looksBinary(u8) && !(u8[0] === 0xff && u8[1] === 0xfe) && !(u8[0] === 0xfe && u8[1] === 0xff)) fail('not_text');
    text = decodeText(u8);
    mimeType = ext === 'md' || ext === 'markdown' || ext === 'mdx' ? 'text/markdown' : ext === 'csv' ? 'text/csv' : ext === 'json' ? 'application/json' : ext === 'html' || ext === 'htm' ? 'text/html' : 'text/plain';
  }
  text = text.replace(/\r\n?/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  if (!text) fail('empty');
  if (text.length > DOC_TEXT_MAX) text = text.slice(0, DOC_TEXT_MAX) + `\n\n[The file is longer: only its first ${DOC_TEXT_MAX.toLocaleString('en')} characters are included here.]`;
  return { name: f.name, text, size: f.size, mimeType };
}
export const whyOf = (e: unknown): Why | null => e instanceof Unreadable ? e.why : null;

// ----- documents as ACP content blocks, and back ----------------------------------------------------------------------
const URI = 'attachment://';
const attr = (s: string) => s.replace(/["<>\n]/g, '_');
const ATTACH_TAG_RE = /<(\s*\/?\s*(?:attached_file|workbench_team|member_report|task|handoff|creator_note|team_news|consult|consult_report|clarification_request|answer|recruit_report|plugin_guidance|plugin_check|plugin_report|plugin_context)\b[^<>]*)>/gi;
const defangAttach = (s: string) => s.replace(ATTACH_TAG_RE, '‹$1›');
const refangAttach = (s: string) => s.replace(/‹(\s*\/?\s*attached_file\b[^‹›]*)›/gi, '<$1>');
const WRAP = /<attached_file name="([^"]*)"(?: size="(\d+)")?>\n([\s\S]*?)\n<\/attached_file>/g;

/** The block a document goes to the agent as: embedded text where the agent takes it, else a wrapped text block. */
export function docBlock(d: Doc, embedded: boolean): any {
  if (embedded) return { type: 'resource', resource: { uri: URI + encodeURIComponent(d.name), mimeType: d.mimeType, text: d.text }, _meta: { hearthcade: { size: d.size } } };
  return { type: 'text', text: `<attached_file name="${attr(d.name)}" size="${d.size}">\n${defangAttach(d.text)}\n</attached_file>` };
}

/** A block this composer made from a document, read back (a queued message taken back for editing). */
export function docOf(c: any): Doc | null {
  if (c?.type === 'resource' && typeof c.resource?.text === 'string' && String(c.resource.uri || '').startsWith(URI)) {
    let name = String(c.resource.uri).slice(URI.length); try { name = decodeURIComponent(name); } catch { /* as it is */ }
    return { name, text: c.resource.text, size: Number(c._meta?.hearthcade?.size) || c.resource.text.length, mimeType: c.resource.mimeType || 'text/plain' };
  }
  if (c?.type === 'text') { const m = [...String(c.text || '').matchAll(WRAP)]; if (m.length === 1 && m[0][0] === c.text) return { name: m[0][1], size: Number(m[0][2]) || m[0][3].length, text: refangAttach(m[0][3]), mimeType: 'text/plain' }; }
  return null;
}

/** Text with documents wrapped in it, in order: plain text and the documents between it (a replayed message may join them). */
export function splitDocs(text: string): ({ text: string } | { doc: Doc })[] {
  const out: ({ text: string } | { doc: Doc })[] = []; let at = 0;
  for (const m of text.matchAll(WRAP)) {
    if (m.index! > at && text.slice(at, m.index).trim()) out.push({ text: text.slice(at, m.index) });
    out.push({ doc: { name: m[1], size: Number(m[2]) || m[3].length, text: refangAttach(m[3]), mimeType: 'text/plain' } });
    at = m.index! + m[0].length;
  }
  if (at < text.length && text.slice(at).trim()) out.push({ text: text.slice(at) });
  return out;
}
