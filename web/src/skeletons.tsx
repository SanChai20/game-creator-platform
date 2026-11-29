// The outline of each page while it loads, built from the skeleton pieces in ui/skeleton.tsx and the same layout
// classes the real page uses, so the content lands where its outline was.
import type { CSSProperties, ReactNode } from 'react';
import { genreHue } from './lib';
import { Sk, SkBars, SkCard, Skeleton, SkHeader, SkRows, SkStats, SkTable, SkText } from './ui/skeleton';

const times = (n: number) => Array.from({ length: n }, (_, i) => i);

/** A game card. */
export const SkGame = () => (
  <div className="game sk-game" aria-hidden="true">
    <Sk kind="art" />
    <div className="game-b"><Sk kind="title" w="62%" h={17} /><Sk kind="tag" w={58} /><div className="meta"><Sk w={64} /><Sk w={52} /><Sk w={44} style={{ marginLeft: 'auto' }} /></div></div>
  </div>
);
/** A grid of game cards (catalogue, search results). */
export const SkGrid = ({ n = 12, className = 'grid browse-grid' }: { n?: number; className?: string }) => <Skeleton className={className}>{times(n).map((i) => <SkGame key={i} />)}</Skeleton>;
/** A section head and a row of game cards. */
export const SkShelf = ({ n = 5, bare }: { n?: number; bare?: boolean }) => {
  const body = <><div className="sh"><div className="grow"><Sk kind="big" w="min(320px, 60%)" h={34} /></div><Sk kind="slab" w={104} h={36} /></div><div className="shelf-row sk-shelf">{times(n).map((i) => <div key={i} className="shelf-cell"><SkGame /></div>)}</div></>;
  return bare ? body : <Skeleton>{body}</Skeleton>;
};
/** Category tiles. */
export const SkTiles = ({ n = 10, big }: { n?: number; big?: boolean }) => <Skeleton className={'cart-grid' + (big ? ' big' : '')}>{times(n).map((i) => <Sk key={i} kind="box" className="sk-cart" />)}</Skeleton>;
/** Instant search results. */
export const SkHits = ({ n = 3 }: { n?: number }) => <Skeleton>{times(n).map((i) => <div key={i} className="sbox-row"><Sk kind="art" className="thumb" /><span className="grow"><Sk kind="title" w={`${48 + i * 14}%`} h={14} /><Sk w="38%" style={{ marginTop: 7 }} /></span><Sk kind="tag" w={46} /></div>)}</Skeleton>;

export const HomeSkeleton = () => (
  <Skeleton className="wrap store">
    <div className="store-top">
      <div className="store-intro sk-stack" style={{ width: 'min(620px, 100%)' }}><Sk kind="big" w="62%" /><Sk kind="big" w="96%" /><Sk w="80%" style={{ marginTop: 16 }} /></div>
      <div className="kpis">{times(4).map((i) => <div key={i} className="kpi"><Sk kind="title" w={56} h={36} /><Sk kind="tag" w={84} /></div>)}</div>
    </div>
    <div className="sk-hero ink">
      <div className="sk-stack"><Sk kind="tag" w={96} h={22} /><Sk kind="big" w="88%" h={64} /><Sk w="70%" /><div className="row"><Sk kind="tag" w={88} /><Sk kind="tag" w={72} /><Sk kind="tag" w={60} /></div><div className="row" style={{ marginTop: 14 }}><Sk kind="slab" w={170} h={54} /><Sk kind="title" w={80} h={28} /></div></div>
    </div>
    <div className="sh"><div className="grow"><Sk kind="big" w="min(340px, 60%)" h={34} /></div><Sk kind="slab" w={150} h={36} /></div>
    <div className="cart-grid">{times(10).map((i) => <Sk key={i} kind="box" className="sk-cart" />)}</div>
    <SkShelf bare /><SkShelf bare />
  </Skeleton>
);

export const GameSkeleton = () => (
  <Skeleton className="wrap page gpage">
    <Sk w={220} />
    <div className="gp-head"><div className="grow sk-stack"><Sk kind="big" w="min(560px, 80%)" h={72} /><Sk w="min(440px, 90%)" h={16} /></div></div>
    <div className="gp-top">
      <Sk kind="box" className="stage" />
      <aside className="gp-cap sk-stack"><Sk kind="tag" w={130} /><Sk kind="big" w={130} h={44} /><Sk kind="slab" w="100%" h={54} /><Sk w="76%" /><div className="gp-facts">{times(3).map((i) => <div key={i}><Sk kind="tag" w={86} /><Sk w={96} /></div>)}</div><div className="row"><Sk kind="tag" w={80} /><Sk kind="tag" w={70} /><Sk kind="tag" w={56} /></div></aside>
    </div>
    <div className="gp">
      <div className="stack l"><div className="sh"><Sk kind="big" w={260} h={28} /></div><SkText lines={5} w="min(720px, 100%)" /><Sk kind="box" h={84} /><div className="sh"><Sk kind="big" w={220} h={28} /></div><div className="compat-grid">{times(3).map((i) => <Sk key={i} kind="box" h={66} />)}</div></div>
      <div className="stack"><SkStats n={4} /><SkCard lines={5} /><SkCard lines={4} /></div>
    </div>
  </Skeleton>
);

/** Shelves under a category's head. */
export const CategorySkeleton = () => <Skeleton><SkShelf bare /><SkShelf bare /></Skeleton>;

export const QueueSkeleton = () => (
  <Skeleton>
    <div className="q-progress">{times(12).map((i) => <i key={i} />)}</div>
    <div className="q-card"><div className="q-art"><Sk kind="box" className="art" /></div><div className="q-info"><div className="row"><Sk kind="tag" w={96} /><Sk kind="tag" w={76} /></div><Sk kind="big" w="86%" h={52} /><Sk w="92%" /><div className="row"><Sk w={90} /><Sk w={90} /><Sk w={70} /></div><Sk kind="slab" w={210} h={54} /><Sk kind="slab" w={170} h={54} /></div></div>
  </Skeleton>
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

/** The outline for a path, used while the app itself starts and while a signed-in page waits for the session. */
export function RouteSkeleton({ path }: { path: string }) {
  if (path === '/') return <HomeSkeleton />;
  if (path.startsWith('/g/')) return <GameSkeleton />;
  if (path === '/browse') return <BrowseSkeleton />;
  if (path.startsWith('/c/')) return <CategoryPageSkeleton tag={(() => { try { return decodeURIComponent(path.slice(3)); } catch { return path.slice(3); } })().toLowerCase()} />;
  if (path.startsWith('/creator/')) return <CreatorPageSkeleton />;
  if (path.startsWith('/u/')) return <ProfileSkeleton />;
  if (path === '/tournaments') return <TournamentsSkeleton />;
  if (path.startsWith('/tournaments/')) return <TournamentSkeleton />;
  if (path === '/jams') return <JamsSkeleton />;
  if (path.startsWith('/jams/')) return <JamSkeleton />;
  if (path === '/collections') return <CollectionsSkeleton />;
  if (path.startsWith('/collections/')) return <GamesPageSkeleton eyebrow={false} />;
  if (path.startsWith('/bundles/')) return <GamesPageSkeleton panel />;
  if (path.startsWith('/clip/')) return <ClipSkeleton />;
  if (path === '/clips') return <ClipsSkeleton />;
  if (path.startsWith('/playtest/')) return <PlaytestSkeleton />;
  if (path === '/library') return <LibrarySkeleton />;
  if (path === '/team' || path.startsWith('/team/') || path.endsWith('/team')) return <TeamSkeleton />;
  if (path === '/categories') return <div className="wrap page"><div className="browse-h"><Sk w={160} /><Sk kind="big" w="min(380px, 70%)" h={56} /></div><SkTiles n={12} big /></div>;
  if (path === '/queue') return <div className="wrap page queue"><div className="browse-h"><Sk w={160} /><Sk kind="big" w="min(460px, 80%)" h={56} /></div><QueueSkeleton /></div>;
  if (path === '/console') return <ConsoleSkeleton />;
  if (path === '/console/earnings') return <EarningsSkeleton />;
  if (path === '/console/workbench') return <div className="wrap page"><SkHeader tabs={3} /><SkRows n={4} /></div>;
  if (path.endsWith('/analytics')) return <AnalyticsSkeleton />;
  if (path.startsWith('/console/')) return <ProjectSkeleton />;
  if (path.startsWith('/admin')) return <div className="wrap page"><SkHeader tabs={5} /><AdminSkeleton tab="overview" /></div>;
  return <PageSkeleton />;
}

/** The whole window before the app has its session and settings: the top bar's outline, the bar under it (the store's
 *  shelves or the area's pages, passed in by main.tsx so it has the real bar's height) and the page's outline. */
export const AppSkeleton = ({ path, bar }: { path: string; bar?: ReactNode }) => (
  <>
    <div className="topstack">
      <header className="nav"><div className="wrap nav-in"><span className="brand"><i className="logo" aria-hidden="true" /></span><span className="nav-links"><Sk kind="slab" w={74} h={38} /><Sk kind="slab" w={120} h={38} /><Sk kind="slab" w={70} h={38} /></span><span className="nav-search"><Sk kind="box" h={42} /></span><span className="nav-tools"><Sk kind="slab" w={86} h={38} /></span></div></header>
      {bar}
    </div>
    <main><RouteSkeleton path={path} /></main>
  </>
);

/** /browse: the heading, the filter column and the grid (on a phone the filters are a drawer behind a button). */
export const BrowseSkeleton = () => (
  <Skeleton className="wrap page browse"><div className="catalog">
    <header className="browse-h"><Sk w={110} h={12} /><Sk kind="big" w="min(380px, 70%)" h={56} /></header>
    <div className="cat-layout">
      <div className="filters-side sk-filters">{times(3).map((k) => <div key={k} className="fl-sec stack s"><Sk kind="title" w={70} h={13} />{times(k ? 4 : 1).map((i) => <Sk key={i} w={k ? `${50 + (i * 17) % 40}%` : '100%'} h={k ? 13 : 40} />)}</div>)}</div>
      <div className="cat-main"><div className="cat-bar"><Sk kind="slab" w={84} h={34} className="fl-open" /><Sk w={120} /><Sk kind="box" w={150} h={38} style={{ marginLeft: 'auto' }} /></div><SkGrid className="grid browse-grid" /></div>
    </div>
  </div></Skeleton>
);
/** /c/<tag>: the category's ink band (crumbs, name, figures), then its shelves. */
export const CategoryPageSkeleton = ({ tag }: { tag: string }) => (
  <Skeleton className="catpage" style={{ '--h': genreHue(tag) } as CSSProperties}>
    <section className="cat-hero"><div className="wrap cat-hero-in"><div className="grow stack s">
      <Sk w={160} h={12} /><Sk kind="big" w="min(300px, 60%)" h={56} />
      <div className="cat-facts">{times(4).map((k) => <span key={k} className="cat-fact"><Sk kind="title" w={44} h={30} /><Sk kind="tag" w={70} /></span>)}</div>
      <div className="cat-rel">{times(4).map((k) => <Sk key={k} kind="tag" w={64} h={26} />)}</div>
    </div></div></section>
    <div className="wrap"><SkShelf bare /><SkShelf bare /></div>
  </Skeleton>
);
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
        <div key={i} className="cp-feat sk-feat"><span className="art"><Sk kind="box" /></span>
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
export const SkJamRows = ({ n = 2 }: { n?: number }) => <div className="stack s">{times(n).map((i) => <div key={i} className="jam-row"><div className="grow stack s"><Sk kind="title" w={`${34 + i * 12}%`} h={16} /><Sk w={`${52 + i * 8}%`} /></div><Sk kind="tag" w={78} h={22} /></div>)}</div>;
/** Rows of tournaments (/tournaments). */
export const SkTmRows = ({ n = 3 }: { n?: number }) => <div className="tm-list">{times(n).map((i) => <div key={i} className="tm-row"><Sk kind="box" className="tm-fill" h="auto" /><span className="stack s grow"><Sk kind="title" w={`${30 + i * 10}%`} h={16} /><Sk w={`${48 + i * 6}%`} /></span><Sk kind="tag" w={86} h={22} /></div>)}</div>;
/** Cards of lists (/collections). */
export const SkListCards = ({ n = 4 }: { n?: number }) => <div className="list-grid">{times(n).map((i) => <div key={i} className="list-card"><Sk kind="art" /><Sk kind="title" w="70%" h={16} /><Sk w="50%" /></div>)}</div>;

export const TournamentsSkeleton = () => <Skeleton className="wrap page stack l"><SkHead eyebrow={false} /><section className="stack m"><SkSection /><SkTmRows /></section></Skeleton>;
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
/** /tournaments/<slug>: the header, the entry panel and the standings. */
export const TournamentSkeleton = () => (
  <Skeleton className="wrap page stack l">
    <SkHead />
    <Sk kind="box" h={196} />
    <section className="stack m"><SkSection /><SkRows n={4} thumb={false} /></section>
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
