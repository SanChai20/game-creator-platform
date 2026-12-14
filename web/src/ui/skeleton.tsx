// Skeletons: the shape of a screen while its content is on the way. Every piece is a flat block with a sheen passing
// over it (ui.css, .sk); with reduced motion the sheen stands still. Pages compose these into their own outline
// (../skeletons.tsx) so nothing jumps when the content arrives.
//
// The rule that keeps an outline true to its page: build it from the page's own elements and components (PageHeader,
// Card, Stat, ListRow, the page's layout classes) and put the placeholders inside them. Text that is on its way is an
// SkT inside the element that will hold it (an h1, a label, a paragraph), so the line keeps that element's font size
// and line height and is exactly as tall as the text will be, at every screen width. Do not size text with fixed
// heights; use Sk with a size only for pictures and boxes whose size is fixed by the layout.
import type { CSSProperties, ReactNode } from 'react';
import { t } from '../lib';
import { Card, Stat, StatGrid } from './components';

type Size = number | string;
const px = (v?: Size) => (typeof v === 'number' ? v + 'px' : v);
const times = (n: number) => Array.from({ length: n }, (_, i) => i);

/** One block. `kind` picks a ready shape; `w`/`h` override its size. */
export function Sk({ kind = 'line', w, h, className = '', style }: { kind?: 'line' | 'title' | 'big' | 'box' | 'art' | 'slab' | 'tag' | 'dot' | 'btn'; w?: Size; h?: Size; className?: string; style?: CSSProperties }) {
  return <span className={`sk sk-${kind} ${className}`} style={{ width: px(w), height: px(h), ...style }} aria-hidden="true" />;
}
/** Text on its way, placed inside the element that will hold it: one cap high, as wide as `w`. */
export function SkT({ w = '60%', h, className = '', style }: { w?: Size; h?: Size; className?: string; style?: CSSProperties }) {
  return <span className={'sk sk-t ' + className} style={{ width: px(w), ...(h !== undefined ? { height: px(h) } : {}), ...style }} aria-hidden="true" />;
}
/** Several lines of text inside the element that will hold them (a <p>), the last one shorter. */
export function SkLines({ lines = 2, w = '100%', last = '62%' }: { lines?: number; w?: Size; last?: Size }) {
  return <>{times(lines).map((i) => <span key={i}>{i > 0 && <br />}<SkT w={i === lines - 1 && lines > 1 ? last : i % 2 ? '94%' : w} /></span>)}</>;
}
/** A paragraph: lines of uneven length, in body text. */
export function SkText({ lines = 3, w = '100%', className = '' }: { lines?: number; w?: Size; className?: string }) {
  return <p className={'sk-text ' + className} style={{ width: px(w) }} aria-hidden="true"><SkLines lines={lines} /></p>;
}
/** A button on its way: the real button's size and pill, filled with the skeleton tone. */
export function SkBtn({ w = 96, size = 'md', className = '' }: { w?: Size; size?: 'sm' | 'md' | 'lg'; className?: string }) {
  return <span className={'btn sk sk-btn' + (size !== 'md' ? ' btn-' + size : '') + (className ? ' ' + className : '')} style={{ width: px(w) }} aria-hidden="true" />;
}
/** The frame every skeleton sits in: announces "Loading" once and hides its blocks from screen readers. */
export function Skeleton({ children, className = '', style }: { children: ReactNode; className?: string; style?: CSSProperties }) {
  return <div className={'skel ' + className} style={style} role="status" aria-busy="true" aria-label={t('Loading', '加载中')}>{children}</div>;
}

/** A page header with its words still on the way, in PageHeader's own markup: the eyebrow (or `crumbs`: how many),
 *  the title, the lines under it (`sub`) and the buttons on the right (`actions`: their widths). */
export function SkHeader({ eyebrow = true, crumbs = 0, title = 'min(420px, 70vw)', sub = 0, actions, badge }: { eyebrow?: boolean; crumbs?: number; title?: Size; sub?: number; actions?: Size[]; badge?: boolean }) {
  return (
    <header className="page-h">
      <div className="stack s grow">
        {crumbs ? <SkCrumbs n={crumbs} /> : eyebrow && <span className="eyebrow sig"><SkT w={64} /></span>}
        <div className="row wrapx"><h1><SkT w={title} /></h1>{badge && <Sk kind="tag" className="sk-badge" />}</div>
        {sub > 0 && <p className="mute page-sub"><SkLines lines={sub} /></p>}
      </div>
      {!!actions?.length && <div className="row wrapx page-actions">{actions.map((w, i) => <SkBtn key={i} w={w} />)}</div>}
    </header>
  );
}
/** A breadcrumb trail of `n` steps, in Crumbs' markup. */
export function SkCrumbs({ n = 2 }: { n?: number }) {
  return <nav className="crumbs" aria-hidden="true">{times(n).map((i) => <span key={i} className="row s">{i > 0 && <i>/</i>}<span><SkT w={[38, 52, 70][i % 3]} /></span></span>)}</nav>;
}
/** A strip of figures: the real StatGrid and Stat, so the grid, padding and line heights are the page's own. */
export function SkStats({ n = 4, sub = true }: { n?: number; sub?: boolean }) {
  return <StatGrid>{times(n).map((i) => <Stat key={i} label={<SkT w={60 + (i * 23) % 40} />} value={<SkT w={44 + (i * 17) % 36} />} sub={sub ? <SkT w={`${56 + (i * 13) % 30}%`} /> : undefined} />)}</StatGrid>;
}
/** A panel with a title bar: the real Card. Its body is `children`, or lines of text. */
export function SkCard({ children, lines = 3, title = 120, aside, className }: { children?: ReactNode; lines?: number; title?: Size | false; aside?: Size; className?: string }) {
  return <Card className={className} title={title === false ? undefined : <SkT w={title} />} aside={aside ? <SkT w={aside} /> : undefined} pad>{children || <SkText lines={lines} />}</Card>;
}
/** Rows with a thumbnail, a title, a line under it and a tail, like ListRow. */
export function SkRows({ n = 5, thumb = true, meta = true, tail = 64 }: { n?: number; thumb?: boolean; meta?: boolean; tail?: Size | false }) {
  return <>{times(n).map((i) => (
    <div key={i} className={'list-row' + (thumb ? '' : ' no-media')}>
      {thumb && <Sk kind="art" className="thumb" />}
      <div className="list-main"><div className="row list-title"><SkT w={`${34 + (i * 13) % 30}%`} /></div>{meta && <div className="list-meta"><SkT w={`${44 + (i * 7) % 24}%`} /></div>}</div>
      {tail !== false && <div className="list-tail"><SkT w={tail} /></div>}
    </div>
  ))}</>;
}
/** A table: the real table, a head row and rows of cells. `head` is the real column names when the page knows them
 *  (then `cols` follows from it), true for placeholder names, or false for none; `num` marks right-aligned columns,
 *  `dense` is Table's dense, and `sub` gives a cell (column 0 when true, or the given column index) a second line under it. */
export function SkTable({ rows = 6, cols = 5, head = true, num = [], dense, sub, className }: { rows?: number; cols?: number; head?: boolean | ReactNode[]; num?: number[]; dense?: boolean; sub?: boolean | number; className?: string }) {
  if (Array.isArray(head)) cols = head.length;
  const cls = (c: number) => (num.includes(c) ? 'n' : undefined);
  const subCol = sub === true ? 0 : typeof sub === 'number' ? sub : -1;
  return (
    <div className={'tbl-wrap hc-table-wrap' + (dense ? ' dense' : '') + (className ? ' ' + className : '')}><table className="tbl hc-table">
      {Array.isArray(head) ? <thead><tr>{head.map((h, c) => <th key={c} className={cls(c)}>{h}</th>)}</tr></thead>
        : head && <thead><tr>{times(cols).map((c) => <th key={c}><SkT w={c ? 44 : 70} /></th>)}</tr></thead>}
      <tbody>{times(rows).map((r) => <tr key={r}>{times(cols).map((c) => <td key={c} className={cls(c)}><SkT w={c ? `${46 + ((r + c) * 17) % 40}%` : `${60 + (r * 11) % 30}%`} />{c === subCol && <div className="mute fs-sm"><SkT w={`${70 + (r * 7) % 25}%`} /></div>}</td>)}</tr>)}</tbody>
    </table></div>
  );
}
/** A chart: bars of uneven height, in Bars' box (`height` as the real chart's), including its axis row. */
export function SkBars({ n = 30, height }: { n?: number; height?: number }) {
  return (
    <div className="bars-wrap" aria-hidden="true">
      <div className="bars sk-bars" style={height ? { height } : undefined}>
        <span className="bars-grid" />
        {times(n).map((i) => <div key={i} className="sk" style={{ height: `${28 + ((i * 37) % 60)}%` }} />)}
      </div>
      <div className="bars-axis">
        <span><SkT w={36} /></span>
        {n >= 7 && <span><SkT w={36} /></span>}
        <span><SkT w={36} /></span>
      </div>
    </div>
  );
}
/** Parts of a whole on their way, in Share's markup: `names` are the real row names when the page knows them. */
export function SkShare({ n = 4, names }: { n?: number; names?: ReactNode[] }) {
  return <div className="share" aria-hidden="true">{(names || times(n)).map((x, k) => <div className="share-row" key={k}><span className="clip">{names ? x : <SkT w={56 + (k * 19) % 40} />}</span><div className="share-bar" /><span className="num"><SkT w={28 + (k * 11) % 20} /></span></div>)}</div>;
}
