// The outline for a path: what the app shows while it starts (before it has its session and settings) and while a
// signed-in page waits for the session. Every branch is the page's own skeleton, the one the page itself shows while
// its data loads (or the page itself, drawn without its data), so the outline does not change shape when the page
// takes over. A page that cannot draw without the app's settings gets a plain text outline.
import { HomeSkeleton } from './pages/Home';
import { CreatorHomeSkeleton } from './pages/CreatorHome';
import { Browse } from './pages/Browse';
import { Categories, Category } from './pages/Categories';
import { QueueSkeleton } from './pages/Queue';
import { GameSkeleton } from './pages/Game';
import { CreatorPageSkeleton } from './pages/Creator';
import { ProfileSkeleton } from './pages/Profile';
import { LibrarySkeleton } from './pages/Library';
import { TeamProjectSkeleton, TeamSkeleton } from './pages/Team';
import { ConsoleSkeleton } from './pages/Console';
import { EarningsSkeleton } from './pages/Earnings';
import { WorkbenchSkeleton } from './pages/Workbench';
import { AnalyticsSkeleton } from './pages/Analytics';
import { ProjectSkeleton } from './pages/Project';
import { AdminSkeleton } from './pages/Admin';
import { AccountSkeleton } from './pages/Account';
import { PurchasesSkeleton } from './pages/Purchases';
import { GiftsSkeleton } from './pages/Gifts';
import { CreatorStore, SkillPageSkeleton } from './pages/CreatorStore';
import { AuthSkeleton } from './pages/Auth';
import { Download } from './pages/Download';
import { JamSkeleton, JamsSkeleton } from './jam-ui';
import { CollectionSkeleton, CollectionsSkeleton } from './collection-ui';
import { BundleSkeleton } from './bundle-ui';
import { ClipSkeleton, ClipsSkeleton } from './clip-ui';
import { PlaytestSkeleton } from './playtest-ui';
import { LangPicker, ThemeSwitch } from './prefs-ui';
import { Skeleton, SkHeader, SkText } from './ui/skeleton';
import { currentSite, type Site } from './site';

const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The outline for a path, used while the app itself starts and while a signed-in page waits for the session. `brand`
 *  is the site's name as last seen, for the pages that show it before the settings arrive. */
export function RouteSkeleton({ path, brand = '', site = currentSite() }: { path: string; brand?: string; site?: Site }) {
  let m: RegExpMatchArray | null;
  if (site === 'admin') {
    if (path === '/' || path === '/overview' || path === '/admin' || path === '/admin/overview') return <AdminSkeleton tab="overview" />;
    if ((m = path.match(/^\/(?:admin\/)?(overview|settings|users|games|money|reports)$/))) return <AdminSkeleton tab={m[1]} />;
  }
  if (site === 'creator' && (path === '/' || path === '/create')) return <CreatorHomeSkeleton />;
  if (path === '/') return <HomeSkeleton />;
  if (path.startsWith('/g/')) return <GameSkeleton />;
  if (path === '/browse') return <Browse pending />;
  if (path === '/categories') return <Categories pending />;
  if (path.startsWith('/c/')) return <Category pending tag={dec(path.slice(3)).toLowerCase()} />;
  if (path === '/queue') return <QueueSkeleton />;
  if (path.startsWith('/creator/')) return <CreatorPageSkeleton />;
  if (path.startsWith('/u/')) return <ProfileSkeleton />;
  if (path === '/jams') return <JamsSkeleton />;
  if (path.startsWith('/jams/')) return <JamSkeleton />;
  if (path === '/collections') return <CollectionsSkeleton />;
  if (path.startsWith('/collections/')) return <CollectionSkeleton />;
  if (path.startsWith('/bundles/')) return <BundleSkeleton />;
  if (path.startsWith('/clip/')) return <ClipSkeleton />;
  if (path === '/clips') return <ClipsSkeleton />;
  if (path.startsWith('/playtest/')) return <PlaytestSkeleton />;
  if (path === '/library') return <LibrarySkeleton />;
  if (path === '/purchases') return <PurchasesSkeleton />;
  if (path === '/gifts') return <GiftsSkeleton />;
  if (path === '/account') return <AccountSkeleton />;
  if (path === '/team') return <TeamSkeleton />;
  if ((m = path.match(/^\/team\/([^/]+)$/))) return <TeamProjectSkeleton id={dec(m[1])} />;
  if (path === '/creator-store') return <CreatorStore pending />;
  if (path.startsWith('/creator-store/')) return <SkillPageSkeleton />;
  if (path === '/download') return <Download />;
  if (path === '/login' || path === '/signup') return <AuthSkeleton mode={path === '/login' || site === 'admin' ? 'login' : 'signup'} brand={brand} tools={<><ThemeSwitch /><LangPicker short /></>} />;
  if (path === '/console') return <ConsoleSkeleton />;
  if (path === '/console/earnings') return <EarningsSkeleton />;
  if (path === '/console/workbench' || path === '/workbench') return <WorkbenchSkeleton />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/analytics$/))) return <AnalyticsSkeleton id={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/team$/))) return <TeamProjectSkeleton id={m[1]} inConsole />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/(selling|community)$/))) return <ProjectSkeleton id={m[1]} section={m[2] as 'selling' | 'community'} />;
  if ((m = path.match(/^\/console\/(?:p|projects)\/([^/]+)$/))) return <ProjectSkeleton id={m[1]} />;
  if ((m = path.match(/^\/admin(?:\/([a-z]+))?$/))) return <AdminSkeleton tab={m[1] || 'overview'} />;
  return <TextPageSkeleton />;
}

/** A page of text whose words need the app's settings (docs, legal pages, the creators page): a header and paragraphs. */
const TextPageSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader sub={2} />
    <div className="stack l"><SkText lines={4} /><SkText lines={5} /><SkText lines={3} /></div>
  </Skeleton>
);
