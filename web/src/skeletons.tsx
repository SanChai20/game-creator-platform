// The outline of each page while it loads, built from the skeleton pieces in ui/skeleton.tsx and the same layout
// classes the real page uses, so the content lands where its outline was.
import type { ReactNode } from 'react';
import { t } from './lib';
import { Sk, SkBtn, Skeleton, SkLines, SkT } from './ui/skeleton';

const times = (n: number) => Array.from({ length: n }, (_, i) => i);

/** A game card, in GameTile's markup: the art, the title and the price, the line of facts. */
export const SkGame = () => (
  <div className="game sk-game" aria-hidden="true">
    <div className="art sk" />
    <div className="game-b"><h3 className="clip"><SkT w="62%" /></h3><Sk kind="tag" className="sk-price" /><div className="meta"><span className="gen"><SkT w={`${40 + 0}%`} /></span><span className="plays"><SkT w={52} /></span></div></div>
  </div>
);
/** A grid of game cards (catalogue, search results): a full page of them, so the footer does not jump up. */
export const SkGrid = ({ n = 30, className = 'grid browse-grid' }: { n?: number; className?: string }) => <Skeleton className={className}>{times(n).map((i) => <SkGame key={i} />)}</Skeleton>;
/** A section head, in SectionHead's markup. `title`: the real title when the page knows it, otherwise an outline;
 *  `note`: lines of the note under it; `all`: the "See all" link on the right; `nav`: the shelf's arrows. */
export const SkSectionHead = ({ title, note = 0, all, nav }: { title?: ReactNode; note?: number; all?: ReactNode | true; nav?: boolean }) => (
  <header className="sh">
    <div className="grow"><h2>{title ?? <SkT w="min(320px, 70%)" />}</h2>{note > 0 && <p><SkLines lines={note} w="min(440px, 90%)" /></p>}</div>
    {nav && <div className="shelf-nav" aria-hidden="true"><button type="button" disabled tabIndex={-1}>‹</button><button type="button" disabled tabIndex={-1}>›</button></div>}
    {all && <span className="sh-all" aria-hidden="true">{all === true ? <SkT w={52} /> : all} <em>→</em></span>}
  </header>
);
/** A shelf: its head and a row of game cards (more than fit, as the real row runs off the edge). */
export const SkShelf = ({ n = 6, bare, title, note = 1, rank }: { n?: number; bare?: boolean; title?: ReactNode; note?: number; rank?: boolean }) => {
  const body = <section className={'shelf' + (rank ? ' ranked' : '')}><SkSectionHead title={title} note={note} all={t('See all', '查看全部')} nav /><div className="shelf-row more-r sk-shelf">{times(n).map((i) => <div key={i} className="shelf-cell">{rank && <span className="rank" aria-hidden="true">{i + 1}</span>}<SkGame /></div>)}</div></section>;
  return bare ? body : <Skeleton>{body}</Skeleton>;
};
/** Category tiles, in the cartridge grid: the label's two lines on the tile. */
export const SkTiles = ({ n = 12, big }: { n?: number; big?: boolean }) => <Skeleton className={'cart-grid' + (big ? ' big' : '')}>{times(n).map((i) => <SkTile key={i} />)}</Skeleton>;
export const SkTile = () => <div className="cart sk-cart" aria-hidden="true"><span className="cart-label"><b><SkT w="58%" /></b><small><SkT w={54} /></small></span></div>;
/** Instant search results. */
export const SkHits = ({ n = 3 }: { n?: number }) => <Skeleton>{times(n).map((i) => <div key={i} className="sbox-row"><Sk kind="art" className="thumb" /><span className="grow"><Sk kind="title" w={`${48 + i * 14}%`} h={14} /><Sk w="38%" style={{ marginTop: 7 }} /></span><Sk kind="tag" w={46} /></div>)}</Skeleton>;
/** The front page's carousel, in Spotlight's markup: the words on the left, the picture on the right, the strip of picks. */
export const SkSpotlight = () => (
  <section className="hero ink sk-hero" aria-hidden="true">
    <span className="hero-art"><span className="art sk" /></span>
    <div className="hero-body">
      <Sk kind="tag" className="sk-stick" />
      <h2><SkT w={340} /></h2>
      <p className="lede"><SkT w={380} /></p>
      <div className="hero-tags"><Sk kind="tag" className="sk-badge" /><Sk kind="tag" className="sk-badge" /></div>
      <dl className="hero-facts">{times(3).map((i) => <div key={i}><dt><SkT w={[70, 24, 44][i]} /></dt><dd><SkT w={[86, 70, 64][i]} /></dd></div>)}</dl>
      <div className="hero-buy"><SkBtn size="lg" w={136} /><span className="hero-price"><SkT w={44} /></span></div>
    </div>
    <div className="hero-picks"><div className="hero-strip">{times(6).map((i) => <span key={i} className="hero-pick held"><span className="thumb sk" /></span>)}</div><div className="hero-step"><button type="button" disabled tabIndex={-1}>‹</button><span className="num"><SkT w={34} /></span><button type="button" disabled tabIndex={-1}>›</button></div></div>
  </section>
);
/** A game as one line (GameRow), for long lists. */
export const SkGameRow = ({ i = 0, rank }: { i?: number; rank?: boolean }) => (
  <div className={'grow-row' + (rank ? ' has-rank' : '')} aria-hidden="true">
    {rank && <span className="gr-rank num"><SkT w={14} /></span>}
    <span className="thumb sk" />
    <span className="gr-main"><b className="clip"><SkT w={`${38 + (i * 17) % 36}%`} /></b><span className="gr-tags"><i><SkT w={46} /></i><i><SkT w={58} /></i></span></span>
    <span className="gr-meta"><span><SkT w={78} /></span><small><SkT w={48} /></small></span>
    <span className="gr-buy"><span className="gr-price"><SkT w={36} /></span></span>
  </div>
);
/** Tabbed lists (TabbedLists): the head, the tabs (real labels, the page knows them), ten rows and the preview. */
export const SkTabbedLists = ({ title, tabs, more }: { title: ReactNode; tabs: ReactNode[]; more: ReactNode }) => (
  <section className="tl" aria-hidden="true">
    <SkSectionHead title={title} />
    <div className="tl-tabs">{tabs.map((x, k) => <button key={k} type="button" disabled tabIndex={-1} className={k ? '' : 'on'}>{x}</button>)}<span className="sh-all tl-more">{more} <em>→</em></span></div>
    <div className="tl-body">
      <div className="tl-list">{times(10).map((i) => <SkGameRow key={i} i={i} />)}</div>
      <div className="tl-prev surface"><span className="art sk" /><span className="tl-prev-b"><b><SkT w="70%" /></b><span className="mute fs-sm"><SkLines lines={2} /></span><span className="row s wrapx"><Sk kind="tag" className="sk-badge" /><Sk kind="tag" className="sk-badge" /></span><span className="tl-prev-v"><SkT w={110} /></span><span className="mute fs-sm"><SkT w={150} /></span></span></div>
    </div>
  </section>
);
