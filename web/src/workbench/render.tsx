// Rendering what an agent writes: a small Markdown subset (built as React nodes, never as HTML, so nothing an agent
// writes can run on the page) and file diffs.
import { Fragment, useMemo, type ReactNode } from 'react';
import { t } from '../lib';
import { FileCode, FileOpen } from './files';
import { pathIn } from './paths';

const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const decodeURI_ = (s: string) => { try { return decodeURI(s); } catch { return s; } };

function inline(s: string, key = ''): ReactNode[] {
  const out: ReactNode[] = [];
  // code first, then links, bold, italics
  // links may hold one level of brackets, as Wikipedia's do: https://en.wikipedia.org/wiki/Mario_(character) (B-19)
  const re = /(`+)([\s\S]*?)\1|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*(?!\w)|(https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))*(?:[^\s<>().,;:!?'"(]|\([^\s<>()]*\)))/g;
  let last = 0, m: RegExpExecArray | null, n = 0;
  while ((m = re.exec(s))) {
    // italics need no word character or * just before them: checked here, as old Safari (before 16.4) cannot parse a
    // lookbehind and would refuse the whole file
    if (m[7] && /[\w*]/.test(s[m.index - 1] || '')) { re.lastIndex = m.index + 1; continue; }
    if (m.index > last) out.push(s.slice(last, m.index));
    const k = key + '.' + n++;
    // a path in code or a link to one opens the file from the agent's folder (files.tsx)
    if (m[1]) { const p = pathIn(m[2]); out.push(p ? <FileCode key={k} text={m[2]} path={p} /> : <code key={k}>{m[2]}</code>); }
    else if (m[3]) { const p = SAFE_URL.test(m[4]) ? null : pathIn(decodeURI_(m[4])); out.push(SAFE_URL.test(m[4]) ? <a key={k} href={m[4]} target="_blank" rel="noreferrer noopener">{m[3]}</a> : p ? <FileOpen key={k} path={p} className="wb-file-a">{m[3]}</FileOpen> : <Fragment key={k}>{m[3]}</Fragment>); }
    else if (m[5] || m[6]) out.push(<b key={k}>{inline(m[5] || m[6], k)}</b>);
    else if (m[7]) out.push(<em key={k}>{inline(m[7], k)}</em>);
    else if (m[8]) out.push(<a key={k} href={m[8]} target="_blank" rel="noreferrer noopener">{m[8]}</a>);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/** A table row's cells: a | inside `code` or written \| is part of the cell, not a border (B-19). */
function cellsOf(row: string): string[] {
  const r = row.trim().replace(/^\|/, ''), s = r.endsWith('|') && !r.endsWith('\\|') ? r.slice(0, -1) : r;
  const out: string[] = []; let cur = '', tick = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '`') { let n = 1; while (s[i + n] === '`') n++; tick = tick === n ? 0 : tick || n; cur += s.slice(i, i + n); i += n - 1; continue; }
    if (c === '|' && !tick) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}
const HR = /^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/;
/** Quotes inside quotes are drawn this deep, then as text (an agent's output cannot nest without end). */
const MAX_DEPTH = 6;

/** Markdown as agents write it: paragraphs, headings, lists, quotes, fenced code, tables kept as text. */
export function Markdown({ text, depth = 0 }: { text: string; depth?: number }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0, k = 0;
  while (i < lines.length) {
    const line = lines[i];
    // a fence: ``` or ~~~ (a backtick fence's info has no backtick); it ends at a line of the same mark, at least as
    // long, with nothing else on it (B-19)
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\n]*)$/);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const mark = fence[1], body: string[] = [];
      const closes = (l: string) => { const m = l.match(/^\s{0,3}(`{3,}|~{3,})\s*$/); return !!m && m[1][0] === mark[0] && m[1].length >= mark.length; };
      i++;
      while (i < lines.length && !closes(lines[i])) body.push(lines[i++]);
      i++;
      const lang = (fence[2].trim().split(/\s+/)[0] || '').replace(/[^\w+#.-]/g, '').slice(0, 20);
      blocks.push(<pre key={k++} className="wb-pre" data-lang={lang || undefined}><code>{body.join('\n')}</code></pre>);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { const L = Math.min(6, h[1].length + 2); const H = `h${L}` as 'h3'; blocks.push(<H key={k++} className="wb-h">{inline(h[2])}</H>); i++; continue; }
    if (HR.test(line)) { blocks.push(<hr key={k++} />); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push(<blockquote key={k++}>{depth < MAX_DEPTH ? <Markdown text={body.join('\n')} depth={depth + 1} /> : <p>{body.join('\n')}</p>}</blockquote>);
      continue;
    }
    const li = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    if (li.test(line)) {
      const first = line.match(li)!, ordered = /\d/.test(first[2]), base = first[1].length;   // a list can start indented
      const items: string[][] = [];
      while (i < lines.length && (li.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const m = lines[i].match(li);
        if (m && (m[1].length < base + 2 || !items.length)) items.push([m[3]]); else items[items.length - 1].push(lines[i].trim().replace(/^([-*+]|\d+[.)])\s+/, '• '));
        i++;
      }
      const L = ordered ? 'ol' : 'ul';
      blocks.push(<L key={k++}>{items.map((it, j) => {
        const box = it[0].match(/^\[([ xX])\]\s+(.*)$/);
        return <li key={j} className={box ? 'task' : undefined}>{box ? <><span className={box[1] === ' ' ? 'box' : 'box on'} aria-hidden="true" />{inline(box[2])}</> : inline(it[0])}{it.slice(1).map((x, n) => <div key={n}>{inline(x)}</div>)}</li>;
      })}</L>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).map(cellsOf);
      blocks.push(<div key={k++} className="wb-table"><table><tbody>{cells.map((r, j) => <tr key={j}>{r.map((c, n) => j === 0 ? <th key={n}>{inline(c)}</th> : <td key={n}>{inline(c)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>|([-*+]|\d+[.)])\s)/.test(lines[i]) && !/^\s*\|.*\|\s*$/.test(lines[i]) && !(para.length && HR.test(lines[i]))) para.push(lines[i++]);
    if (!para.length) { para.push(lines[i++]); }
    blocks.push(<p key={k++}>{para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p, String(j))}</Fragment>)}</p>);
  }
  return <div className="wb-md">{blocks}</div>;
}

/** Lines that changed between two versions of a file (longest common subsequence; big files fall back to a block). */
export function diffLines(oldText: string | null, newText: string): { t: ' ' | '+' | '-'; s: string }[] {
  const a = oldText == null ? [] : oldText.split('\n'), b = newText.split('\n');
  // trim the common start and end first: most edits touch a few lines of a long file
  let start = 0; while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let ea = a.length, eb = b.length; while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(start, ea), B = b.slice(start, eb), n = A.length, m = B.length;
  const keep = (s: string) => ({ t: ' ' as const, s });
  // what is left is too big to compare line by line: shown as the old block out and the new block in
  // (a million cells at most: the comparison is n·m, and a page draws many diffs) (P-01)
  if (n * m > 1_000_000) return [...a.slice(0, start).map(keep), ...A.map((s) => ({ t: '-' as const, s })), ...B.map((s) => ({ t: '+' as const, s })), ...a.slice(ea).map(keep)];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const mid: { t: ' ' | '+' | '-'; s: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { mid.push({ t: ' ', s: A[i] }); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) mid.push({ t: '-', s: A[i++] }); else mid.push({ t: '+', s: B[j++] }); }
  while (i < n) mid.push({ t: '-', s: A[i++] });
  while (j < m) mid.push({ t: '+', s: B[j++] });
  return [...a.slice(0, start).map((s) => ({ t: ' ' as const, s })), ...mid, ...a.slice(ea).map((s) => ({ t: ' ' as const, s }))];
}

/** A diff with three lines of context around each change, the rest folded. */
export function Diff({ path, oldText, newText }: { path: string; oldText: string | null; newText: string }) {
  const lines = useMemo(() => diffLines(oldText, newText), [oldText, newText]);
  const keep = new Uint8Array(lines.length);
  lines.forEach((l, i) => { if (l.t !== ' ') for (let d = -3; d <= 3; d++) if (lines[i + d]) keep[i + d] = 1; });
  const add = lines.filter((l) => l.t === '+').length, del = lines.filter((l) => l.t === '-').length;
  const rows: ReactNode[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (!keep[i]) { skipped++; return; }
    if (skipped) { rows.push(<div key={'s' + i} className="dl fold">⋯ {skipped}</div>); skipped = 0; }
    rows.push(<div key={i} className={`dl ${l.t === '+' ? 'add' : l.t === '-' ? 'del' : ''}`}><i aria-hidden="true">{l.t}</i>{l.s || ' '}</div>);
  });
  if (skipped) rows.push(<div key="end" className="dl fold">⋯ {skipped}</div>);
  return (
    <div className="wb-diff">
      <div className="wb-diff-h"><FileOpen path={path} className="mono clip">{path}</FileOpen>{oldText == null && <span className="badge good plain">{t('New file', '新文件')}</span>}<span className="good">+{add}</span><span className="bad">−{del}</span></div>
      <div className="wb-diff-b">{rows.length ? rows : <div className="dl fold">{t('No changes', '没有改动')}</div>}</div>
    </div>
  );
}
