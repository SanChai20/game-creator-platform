// A guide from /guides/*.md (or the GitHub Actions template) read inside the Docs (/docs/guide/<name>), so the docs'
// "Read the … guide" links open a page of the app instead of a raw text file in a new tab, which the installed app
// does not open at all. The text is built as React nodes, never as HTML.
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { getLang, Link, t } from '../lib';
import { Code, Notice, Table } from '../ui';
import { Skeleton, SkT, SkText } from '../ui/skeleton';
import { safeDecodeHash } from '../ux-helpers';

/** The guides the docs link to by name, and the CLI's GitHub Actions template. */
export const GUIDE_TEMPLATE = 'github-action';
export const guideHref = (name: string, hash = '') => `/docs/guide/${name}${hash ? '#' + hash : ''}`;

/** GitHub-style heading anchors, so links such as game-metadata.md#cover-image land on their heading. */
export const slugOf = (s: string) => s.toLowerCase().replace(/[`*_]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');

/** Where a link in a guide goes: another guide or the template in the docs, a section of this guide, or elsewhere. */
export function guideLink(href: string, origin: string): { to: string; inApp: boolean } {
  let h = href.trim();
  if (origin && h.startsWith(origin + '/')) h = h.slice(origin.length);
  h = h.replace(/^https:\/\/hearthcade\.com(?=\/)/, '');
  const g = h.match(/^(?:\/guides\/|\.\/)?([a-z0-9-]+)\.md(?:#([\w-]+))?$/);
  if (g) return { to: guideHref(g[1], g[2]), inApp: true };
  if (h === '/cli/github-action.yml') return { to: guideHref(GUIDE_TEMPLATE), inApp: true };
  return { to: h, inApp: false };
}

function inline(s: string, origin: string, key = ''): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`+)([\s\S]*?)\1|!\[([^\]\n]*)\]\(([^)\s]+)\)|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*(?!\w)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"(])/g;
  let last = 0, m: RegExpExecArray | null, n = 0;
  while ((m = re.exec(s))) {
    if (m[8] && /[\w*]/.test(s[m.index - 1] || '')) { re.lastIndex = m.index + 1; continue; }
    if (m.index > last) out.push(s.slice(last, m.index));
    const k = key + '.' + n++;
    if (m[1]) out.push(<code key={k}>{m[2]}</code>);
    else if (m[4] != null) {
      const src = guideLink(m[4], origin).to;
      out.push(/^\/(guides|templates)\/[\w./-]+$/.test(src) ? <img key={k} src={src} alt={m[3]} loading="lazy" /> : m[3]);
    } else if (m[6]) {
      const l = guideLink(m[6], origin), body = inline(m[5], origin, k);
      if (l.inApp) out.push(<Link key={k} to={l.to} className="hc-link">{body}</Link>);
      else if (l.to.startsWith('#')) out.push(<a key={k} href={l.to} className="hc-link">{body}</a>);
      // a template file or picture here is saved, not opened: the installed app opens no second window for it
      else if (/^\/(guides|templates)\/[\w./-]+$/.test(l.to)) out.push(<a key={k} href={l.to} className="hc-link" download>{body}</a>);
      else if (/^(https?:\/\/|\/|mailto:)/i.test(l.to)) out.push(<a key={k} href={l.to} className="hc-link" target="_blank" rel="noreferrer noopener">{body}</a>);
      else out.push(<Fragment key={k}>{body}</Fragment>);
    } else if (m[7]) out.push(<strong key={k}>{inline(m[7], origin, k)}</strong>);
    else if (m[8]) out.push(<em key={k}>{inline(m[8], origin, k)}</em>);
    else if (m[9]) out.push(<a key={k} href={m[9]} className="hc-link" target="_blank" rel="noreferrer noopener">{m[9]}</a>);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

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

const TABLE = /^\s*\|.*\|\s*$/, LI = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/, HR = /^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/;

/** A guide's Markdown: headings (with anchors), paragraphs, lists, quotes, fenced code, tables and images. */
export function GuideText({ text, origin }: { text: string; origin: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n'), blocks: ReactNode[] = [], seen = new Map<string, number>();
  let i = 0, k = 0, title = true;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^`\n]*)$/);
    if (fence) {
      const mark = fence[1], body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(mark[0].repeat(mark.length)) && !lines[i].trim().replace(/[`~]/g, ''))) body.push(lines[i++]);
      i++;
      blocks.push(<Code key={k++} text={body.join('\n')} />);
      continue;
    }
    if (!line.trim() || /^\s*<!--.*-->\s*$/.test(line)) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      let id = slugOf(h[2]); const n = seen.get(id) || 0; seen.set(id, n + 1); if (n) id += '-' + n;
      const L = h[1].length === 1 && title ? 1 : Math.min(4, Math.max(2, h[1].length)), H = `h${L}` as 'h2';
      if (L === 1) title = false;
      blocks.push(<H key={k++} id={id}>{inline(h[2], origin)}</H>);
      i++; continue;
    }
    if (HR.test(line)) { blocks.push(<hr key={k++} />); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push(<Notice key={k++}>{inline(body.join(' '), origin)}</Notice>);
      continue;
    }
    if (LI.test(line)) {
      const first = line.match(LI)!, ordered = /\d/.test(first[2]), base = first[1].length, items: string[][] = [];
      while (i < lines.length && (LI.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const m = lines[i].match(LI);
        if (m && (m[1].length < base + 2 || !items.length)) items.push([m[3]]);
        else if (m) items[items.length - 1].push('• ' + m[3]);
        else items[items.length - 1][items[items.length - 1].length - 1] += ' ' + lines[i].trim();
        i++;
      }
      const Lst = ordered ? 'ol' : 'ul';
      blocks.push(<Lst key={k++}>{items.map((it, j) => <li key={j}>{inline(it[0], origin)}{it.slice(1).map((x, n) => <div key={n}>{inline(x, origin)}</div>)}</li>)}</Lst>);
      continue;
    }
    if (TABLE.test(line)) {
      const rows: string[] = [];
      while (i < lines.length && TABLE.test(lines[i])) rows.push(lines[i++]);
      const cells = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).map(cellsOf), [head, ...body] = cells;
      blocks.push(<Table key={k++} dense>
        <thead><tr>{head.map((c, n) => <th key={n} scope="col">{inline(c, origin)}</th>)}</tr></thead>
        <tbody>{body.map((r, j) => <tr key={j}>{r.map((c, n) => <td key={n}>{inline(c, origin)}</td>)}</tr>)}</tbody>
      </Table>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i]) && !LI.test(lines[i]) && !TABLE.test(lines[i])) para.push(lines[i++].trim());
    if (!para.length) para.push(lines[i++]);
    blocks.push(<p key={k++}>{inline(para.join(' '), origin)}</p>);
  }
  return <>{blocks}</>;
}

export function DocsGuideSkeleton({ name }: { name?: string }) {
  const template = name === GUIDE_TEMPLATE;
  return (
    <Skeleton className="ap-guide">
      <article className="ap-doc">
        <p className="ap-guide-back"><Link to="/docs" className="hc-link">← {t('Back to the docs', '返回文档')}</Link></p>
        {template ? (
          <>
            <h1>{t('GitHub Actions template', 'GitHub Actions 模板')}</h1>
            <p>{t('Copy this workflow to .github/workflows/hearthcade.yml in your game\'s repository and save the output of hearthcade login --ci as the repository secret HEARTHCADE_AUTH. Each push to main then deploys a preview and waits for the browser check. The comments at the top of the file explain the rest.', '把这个工作流复制到游戏仓库的 .github/workflows/hearthcade.yml，并把 hearthcade login --ci 的输出保存为仓库密钥 HEARTHCADE_AUTH。之后每次推送到 main 都会部署预览版并等待浏览器验证。文件开头的注释说明了其余设置。')}</p>
            <div className="code ink"><span><SkText lines={8} /></span></div>
            <p><SkT w={132} /></p>
          </>
        ) : (
          <>
            {getLang() !== 'en' && <p className="dim fs-sm">{t('This guide is in English.', '本指南为英文。')}</p>}
            <h1><SkT w="min(360px, 78%)" /></h1>
            <SkText lines={3} />
            <h2><SkT w="min(260px, 60%)" /></h2>
            <SkText lines={4} />
            <h2><SkT w="min(240px, 56%)" /></h2>
            <SkText lines={4} />
          </>
        )}
      </article>
    </Skeleton>
  );
}

export function DocsGuide({ name }: { name: string }) {
  const template = name === GUIDE_TEMPLATE, src = template ? '/cli/github-action.yml' : `/guides/${name}.md`;
  const [text, setText] = useState<string | null>(null), [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setText(null); setFailed(false);
    if (!/^[a-z0-9-]{1,60}$/.test(name)) { setFailed(true); return; }
    fetch(src).then(async (r) => {
      const type = r.headers.get('content-type') || '';
      if (!r.ok || type.includes('text/html')) throw new Error(String(r.status));
      const body = await r.text();
      if (live) setText(body);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [name, src]);

  // once the text is on the page, go to the section the link named
  useEffect(() => {
    if (text == null) return;
    const id = safeDecodeHash(location.hash);
    const go = () => document.getElementById(id)?.scrollIntoView();
    if (!id) return;
    go();
    // pictures above the section load after it and push it down: follow it for a moment, unless the reader scrolls
    const article = document.querySelector('.ap-guide article'), until = Date.now() + 3000;
    const onLoad = () => { if (Date.now() < until) go(); }, stop = () => article?.removeEventListener('load', onLoad, true);
    article?.addEventListener('load', onLoad, true);
    addEventListener('wheel', stop, { once: true }); addEventListener('touchmove', stop, { once: true });
    const timer = setTimeout(stop, 3000);
    return () => { stop(); clearTimeout(timer); removeEventListener('wheel', stop); removeEventListener('touchmove', stop); };
  }, [text]);

  if (text == null && !failed) return <DocsGuideSkeleton name={name} />;
  const back = <p className="ap-guide-back"><Link to="/docs" className="hc-link">← {t('Back to the docs', '返回文档')}</Link></p>;
  return (
    <div className="ap-guide">
      <article className="ap-doc">
        {back}
        {failed || text == null ? <Notice tone="bad">{t('This guide could not be loaded. Try again, or go back to the docs.', '无法加载这篇指南。请重试，或返回文档。')}</Notice>
          : template ? <>
              <h1>{t('GitHub Actions template', 'GitHub Actions 模板')}</h1>
              <p>{t('Copy this workflow to .github/workflows/hearthcade.yml in your game\'s repository and save the output of hearthcade login --ci as the repository secret HEARTHCADE_AUTH. Each push to main then deploys a preview and waits for the browser check. The comments at the top of the file explain the rest.', '把这个工作流复制到游戏仓库的 .github/workflows/hearthcade.yml，并把 hearthcade login --ci 的输出保存为仓库密钥 HEARTHCADE_AUTH。之后每次推送到 main 都会部署预览版并等待浏览器验证。文件开头的注释说明了其余设置。')}</p>
              <Code text={text} />
              <p><a className="hc-link" href={src} download="hearthcade.yml">{t('Download the file', '下载文件')}</a></p>
            </>
          : <>
              {getLang() !== 'en' && <p className="dim fs-sm">{t('This guide is in English.', '本指南为英文。')}</p>}
              <GuideText text={text} origin={location.origin} />
            </>}
      </article>
    </div>
  );
}
