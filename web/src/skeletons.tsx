// The outline of each page while it loads, built from the skeleton pieces in ui/skeleton.tsx and the same layout
// classes the real page uses, so the content lands where its outline was.
import type { CSSProperties, ReactNode } from 'react';
import { t } from './lib';
import { Sk, SkBars, SkBtn, SkCard, Skeleton, SkHeader, SkLines, SkRows, SkStats, SkT, SkTable, SkText } from './ui/skeleton';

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
      <h2><SkT w="min(420px, 90%)" /></h2>
      <p className="lede"><SkLines lines={1} w="min(360px, 90%)" /></p>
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

export const ConsoleSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader tabs={2} />
    <div className="stack l">
      <SkStats n={4} />
      <div className="cols"><section className="card"><header><Sk kind="title" w={150} h={16} /></header><div className="list-tools"><Sk kind="box" h={44} /></div><SkRows n={7} /></section><div className="stack l"><SkCard><div className="sk-stack"><Sk kind="box" h={72} /><SkText lines={3} /></div></SkCard><SkCard lines={2} /></div></div>
    </div>
  </Skeleton>
);

export const ProjectSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader sub tabs={2} />
    <div className="stack l">
      <SkStats n={5} />
      <div className="cols"><div className="stack l"><section className="card"><header><Sk kind="title" w={130} h={16} /></header><SkRows n={4} thumb={false} /></section><SkCard><div className="sk-stack"><SkBars /><SkBars /></div></SkCard></div><div className="stack l"><SkCard lines={3} /><SkCard lines={3} /><SkCard lines={5} /></div></div>
    </div>
  </Skeleton>
);

export const AnalyticsSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader tabs={2} />
    <div className="stack l">
      <SkCard><SkStats n={3} /></SkCard>
      <SkStats n={4} />
      <div className="cols"><div className="stack l"><SkCard><div className="sk-stack"><SkBars /><SkBars /><SkBars /></div></SkCard><SkCard><SkBars n={24} /></SkCard></div><div className="stack l"><SkCard lines={3} /><SkCard lines={6} /><SkCard lines={3} /></div></div>
    </div>
  </Skeleton>
);

export const EarningsSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader tabs={2} />
    <div className="stack l">
      <SkStats n={3} />
      <div className="cols"><div className="stack l"><SkCard><div className="sk-stack"><Sk kind="box" h={56} /><SkText lines={2} /></div></SkCard><section className="card"><header><Sk kind="title" w={110} h={16} /></header><SkTable rows={4} cols={4} /></section></div><div className="stack l"><SkCard lines={3} /><SkCard lines={3} /></div></div>
    </div>
  </Skeleton>
);

/** The body of an admin tab; the page header and tabs are already on screen. */
export const AdminSkeleton = ({ tab }: { tab: 'overview' | 'settings' | 'table' | 'money' }) => (
  <Skeleton className="stack l">
    {tab === 'overview' && <><SkStats n={6} /><div className="cols"><SkCard><div className="sk-stack"><SkBars /><SkBars /><SkBars /></div></SkCard><SkCard><SkText lines={8} /></SkCard></div></>}
    {tab === 'settings' && times(3).map((i) => <section key={i} className="card" style={{ maxWidth: 900 }}><header><Sk kind="title" w={120} h={16} /></header>{times(3).map((k) => <div key={k} className="set-row"><span className="sk-stack"><Sk kind="title" w={`${40 + k * 12}%`} h={15} /><Sk w={110} /></span><Sk kind="box" h={44} /></div>)}</section>)}
    {tab === 'table' && <section className="card"><SkTable rows={8} cols={7} /></section>}
    {tab === 'money' && <><SkStats n={4} /><section className="card"><header><Sk kind="title" w={150} h={16} /></header><SkTable rows={5} cols={5} /></section><section className="card"><header><Sk kind="title" w={130} h={16} /></header><SkTable rows={5} cols={5} /></section></>}
  </Skeleton>
);

/** A page whose shape is not known yet (a sign-in redirect, an unknown path). */
export const PageSkeleton = () => <Skeleton className="wrap page"><SkHeader sub /><div className="stack l"><SkStats n={4} /><SkCard lines={6} /></div></Skeleton>;

/** /creator/<id> while the app starts: the lead, the spotlight and the games. */
export const CreatorPageSkeleton = () => (
  <Skeleton className="wrap page cp">
    <div className="crumbs"><Sk w={110} h={12} /></div>
    <div className="cp-hero ink has-art sk-cp">
      <span className="cp-art"><Sk kind="box" className="art" /></span>
      <div className="cp-id"><Sk kind="box" className="sk-mono" /><div className="cp-who stack s grow"><Sk w={90} h={12} /><Sk kind="big" w="70%" h={56} /><Sk w="80%" h={14} /></div></div>
      <div className="cp-acts"><Sk kind="slab" w={150} h={48} /><Sk kind="slab" w={96} h={40} /></div>
      <div className="cp-hud">{times(4).map((i) => <div key={i}><Sk w={70} h={10} /><Sk w={56} h={32} style={{ marginTop: 8 }} /></div>)}</div>
    </div>
    <SpotlightSkeleton n={2} bare />
    <div className="cp-games"><SkSection /><div className="grid browse-grid">{times(4).map((i) => <SkGame key={i} />)}</div></div>
  </Skeleton>
);

/** The spotlight's outline while its games load: the same cards, art on the left and lines on the right. */
export function SpotlightSkeleton({ n, bare }: { n: number; bare?: boolean }) {
  return (
    <Wrap bare={bare} className="cp-spot">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="cp-feat surface sk-feat"><span className="art"><Sk kind="box" /></span>
          <span className="cp-feat-b"><Sk kind="tag" w={78} h={22} /><Sk kind="big" w="80%" h={30} /><Sk w="92%" /><Sk w="60%" /><Sk kind="slab" w={130} h={36} /></span>
        </div>
      ))}
    </Wrap>
  );
}

/** A Skeleton frame, or a plain div when it already sits inside one. */
const Wrap = ({ bare, className, children }: { bare?: boolean; className: string; children: ReactNode }) => (bare ? <div className={className}>{children}</div> : <Skeleton className={className}>{children}</Skeleton>);

// ---- the player-side pages that used to load as a blank page or a generic outline ------------------------------------

/** A page header shaped like PageHeader: an eyebrow (or the crumbs), the title, the line under it and its actions. */
export const SkHead = ({ eyebrow = true, sub = true, action }: { eyebrow?: boolean; sub?: boolean; action?: boolean }) => (
  <header className="page-h">
    <div className="stack s grow">{eyebrow && <Sk kind="tag" w={90} />}<div className="row wrapx"><Sk kind="big" w="min(440px, 76%)" /></div>{sub && <Sk w="min(600px, 94%)" h={15} style={{ margin: '6px 0 4px' }} />}</div>
    {action && <div className="row wrapx page-actions"><Sk kind="slab" w={140} h={40} /></div>}
  </header>
);
/** A section head, like SectionHead. */
export const SkSection = () => <div className="sh"><div className="grow"><Sk kind="big" w="min(300px, 60%)" h={30} /></div></div>;
/** Rows of events (/jams). */
export const SkJamRows = ({ n = 2 }: { n?: number }) => <div className="stack s">{times(n).map((i) => <div key={i} className="jam-row surface"><div className="grow stack s"><Sk kind="title" w={`${34 + i * 12}%`} h={16} /><Sk w={`${52 + i * 8}%`} /></div><Sk kind="tag" w={78} h={22} /></div>)}</div>;
/** Cards of lists (/collections). */
export const SkListCards = ({ n = 4 }: { n?: number }) => <div className="list-grid">{times(n).map((i) => <div key={i} className="list-card surface"><Sk kind="art" /><Sk kind="title" w="70%" h={16} /><Sk w="50%" /></div>)}</div>;

export const JamsSkeleton = () => <Skeleton className="wrap page stack l"><SkHead /><section className="stack"><SkSection /><SkJamRows /></section></Skeleton>;
export const CollectionsSkeleton = () => <Skeleton className="wrap page stack l"><SkHead eyebrow={false} action /><section className="stack"><SkSection /><SkListCards /></section></Skeleton>;
export const ClipsSkeleton = () => <Skeleton className="wrap page stack l"><SkHead eyebrow={false} /><div className="clip-grid">{times(4).map((i) => <div key={i} className="stack s"><Sk kind="art" /><Sk kind="title" w="60%" h={15} /></div>)}</div></Skeleton>;

/** /u/<id>: monogram, name and joined line, the friend button, then one panel: the height of a private profile (profiles
 *  show only to friends by default), and a public one only adds its figures and showcase below, so nothing above them moves. */
export const ProfileSkeleton = () => (
  <Skeleton className="wrap page stack xl">
    <div className="row prof-head"><Sk kind="box" className="sk-mono" /><div className="grow stack s"><SkHead /><div className="row"><Sk kind="slab" w={110} h={34} /></div></div></div>
    <div className="card"><div className="pad stack"><Sk w="min(320px, 70%)" h={15} /></div></div>
  </Skeleton>
);
/** /jams/<slug>: the header and its badges, the entry panel, the theme, the rules and the entries. */
export const JamSkeleton = () => (
  <Skeleton className="wrap page stack l">
    <div className="stack s"><SkHead /><div className="row"><Sk kind="tag" w={120} h={22} /><Sk kind="tag" w={110} h={22} /></div></div>
    <div className="card"><div className="pad stack"><Sk kind="title" w="40%" h={20} /><Sk w="60%" /><Sk kind="slab" w={110} h={40} /></div></div>
    <div className="card"><div className="pad stack"><Sk w={60} /><Sk kind="title" w="30%" h={26} /></div></div>
    <div className="card"><div className="pad stack"><SkText lines={5} /></div></div>
    <section className="stack"><SkSection /><div className="grid browse-grid">{times(4).map((i) => <SkGame key={i} />)}</div></section>
  </Skeleton>
);
/** A page of games under a header (a list, a bundle). */
export const GamesPageSkeleton = ({ eyebrow = true, panel }: { eyebrow?: boolean; panel?: boolean }) => (
  <Skeleton className="wrap page stack l">
    <SkHead eyebrow={eyebrow} />
    {panel && <div className="card"><div className="pad stack"><Sk kind="title" w="50%" h={16} /><Sk w="40%" /><Sk kind="slab" w={150} h={40} /></div></div>}
    <div className="grid browse-grid">{times(4).map((i) => <SkGame key={i} />)}</div>
  </Skeleton>
);
/** /clip/<id>: the header and the video. */
export const ClipSkeleton = () => <Skeleton className="wrap page stack l"><SkHead eyebrow={false} /><Sk kind="box" className="clip-video big" h="auto" style={{ aspectRatio: '16 / 9' }} /><div className="row"><Sk kind="slab" w={120} h={36} /><Sk kind="slab" w={100} h={36} /></div></Skeleton>;
/** /playtest/<code>: the header, the state and the panel to join or play. */
export const PlaytestSkeleton = () => <Skeleton className="wrap page stack l"><SkHead /><div className="row"><Sk kind="tag" w={140} h={22} /></div><div className="card"><div className="pad stack"><SkText lines={3} /><Sk kind="slab" w={150} h={44} /></div></div></Skeleton>;
/** /library: the header, then the continue-playing cards. */
export const LibrarySkeleton = () => <Skeleton className="wrap page"><SkHead action /><div className="stack xl library"><section><SkSection /><div className="cont-grid">{times(4).map((k) => <SkCard key={k} lines={3} />)}</div></section></div></Skeleton>;
/** /team and a team project: the header and a panel of rows. */
export const TeamSkeleton = () => <Skeleton className="wrap page stack l"><SkHead /><section className="card"><header><Sk kind="title" w={130} h={16} /></header><SkRows n={3} /></section></Skeleton>;
