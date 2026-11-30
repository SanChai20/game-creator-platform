// The outline for a path: what the app shows while it starts (before it has its session and settings) and while a
// signed-in page waits for the session. Every branch is the page's own skeleton, the one the page itself shows while
// its data loads, so the outline does not change shape when the page takes over.
import { HomeSkeleton } from './pages/Home';
import { Browse } from './pages/Browse';
import { Categories, Category } from './pages/Categories';
import { QueueSkeleton } from './pages/Queue';
import { GameSkeleton } from './pages/Game';
import * as S from './skeletons';
import { SkHeader, SkRows } from './ui/skeleton';

/** The outline for a path, used while the app itself starts and while a signed-in page waits for the session. */
export function RouteSkeleton({ path }: { path: string }) {
  if (path === '/') return <HomeSkeleton />;
  if (path.startsWith('/g/')) return <GameSkeleton />;
  if (path === '/browse') return <Browse pending />;
  if (path.startsWith('/c/')) return <Category pending tag={(() => { try { return decodeURIComponent(path.slice(3)); } catch { return path.slice(3); } })().toLowerCase()} />;
  if (path.startsWith('/creator/')) return <S.CreatorPageSkeleton />;
  if (path.startsWith('/u/')) return <S.ProfileSkeleton />;
  if (path === '/jams') return <S.JamsSkeleton />;
  if (path.startsWith('/jams/')) return <S.JamSkeleton />;
  if (path === '/collections') return <S.CollectionsSkeleton />;
  if (path.startsWith('/collections/')) return <S.GamesPageSkeleton eyebrow={false} />;
  if (path.startsWith('/bundles/')) return <S.GamesPageSkeleton panel />;
  if (path.startsWith('/clip/')) return <S.ClipSkeleton />;
  if (path === '/clips') return <S.ClipsSkeleton />;
  if (path.startsWith('/playtest/')) return <S.PlaytestSkeleton />;
  if (path === '/library') return <S.LibrarySkeleton />;
  if (path === '/team' || path.startsWith('/team/') || path.endsWith('/team')) return <S.TeamSkeleton />;
  if (path === '/categories') return <Categories pending />;
  if (path === '/queue') return <QueueSkeleton />;
  if (path === '/console') return <S.ConsoleSkeleton />;
  if (path === '/console/earnings') return <S.EarningsSkeleton />;
  if (path === '/console/workbench') return <div className="wrap page"><SkHeader tabs={3} /><SkRows n={4} /></div>;
  if (path.endsWith('/analytics')) return <S.AnalyticsSkeleton />;
  if (path.startsWith('/console/')) return <S.ProjectSkeleton />;
  if (path.startsWith('/admin')) return <div className="wrap page"><SkHeader tabs={5} /><S.AdminSkeleton tab="overview" /></div>;
  return <S.PageSkeleton />;
}

