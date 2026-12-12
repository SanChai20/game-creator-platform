// The outline for a path: what the app shows while it starts (before it has its session and settings) and while a
// signed-in page waits for the session. Every branch is the page's own skeleton, the one the page itself shows while
// its data loads (or the page itself, drawn without its data), so the outline does not change shape when the page
// takes over. A page that cannot draw without the app's settings gets a plain text outline.
import { HomeSkeleton } from './pages/Home';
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
import { DocsSkeleton } from './pages/DocsSkeleton';
import { LicenseSkeleton } from './pages/License';
import { WorkbenchSkeleton } from './pages/Workbench';
import { AnalyticsSkeleton } from './pages/Analytics';
import { ProjectSkeleton } from './pages/Project';
import { AdminSkeleton } from './pages/Admin';
import { AccountSkeleton } from './pages/Account';
import { PurchasesSkeleton } from './pages/Purchases';
import { GiftsSkeleton } from './pages/Gifts';
import { CreatorStore, SkillPageSkeleton } from './pages/CreatorStore';
import { AuthSkeleton, VerifySkeleton } from './pages/Auth';
import { DeviceSkeleton } from './pages/Device';
import { LEGAL_DOCS, LegalSkeleton, type LegalDoc } from './pages/Legal';
import { Download } from './pages/Download';
import { JamSkeleton, JamsSkeleton } from './jam-ui';
import { CollectionSkeleton, CollectionsSkeleton } from './collection-ui';
import { BundleSkeleton } from './bundle-ui';
import { ClipSkeleton, ClipsSkeleton } from './clip-ui';
import { PlaytestSkeleton } from './playtest-ui';
import { RedeemSkeleton } from './coupon-ui';
import { BigScreenSkeleton } from './bigscreen';
import { LangPicker, ThemeSwitch } from './prefs-ui';
import { Skeleton, SkHeader, SkText } from './ui/skeleton';
import { currentSite, type Site } from './site';
import type { Me } from './lib';
import type { ReactNode } from 'react';

const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The outline for a path, used while the app itself starts and while a signed-in page waits for the session. `brand`
 *  is the site's name as last seen, for the pages that show it before the settings arrive. */
export function RouteSkeleton({ path, brand = '', site = currentSite(), user, notFound }: { path: string; brand?: string; site?: Site; user?: Me | null; notFound?: ReactNode }) {
  let m: RegExpMatchArray | null;
  if (site === 'admin') {
    if (path === '/' || path === '/overview' || path === '/admin' || path === '/admin/overview') return <AdminSkeleton tab="overview" />;
    if ((m = path.match(/^\/(?:admin\/)?(overview|settings|users|games|money|risk|reports)$/))) return <AdminSkeleton tab={m[1]} />;
  }
  if (site === 'creator') {
    if (path === '/device') return null;
    if (path === '/docs') return <DocsSkeleton />;
    if (path === '/license') return <LicenseSkeleton active={user?.creator} />;
    const consolePath = path === '/' || path === '/create' ? '/console' : path;
    if (!user?.creator && /^\/(console|workbench)(\/|$)/.test(consolePath)) return user && consolePath === '/console' ? <LicenseSkeleton /> : null;
    if (consolePath === '/console') return <ConsoleSkeleton nag={!!user?.creator && user.two_factor === false} name={user?.name} />;
    if (path === '/console/earnings') return <EarningsSkeleton />;
    if (path === '/console/workbench' || path === '/workbench') return <WorkbenchSkeleton />;
    if ((m = path.match(/^\/console\/p\/([^/]+)\/analytics$/))) return <AnalyticsSkeleton id={m[1]} />;
    if ((m = path.match(/^\/console\/p\/([^/]+)\/team$/))) return <TeamProjectSkeleton id={m[1]} inConsole />;
    if ((m = path.match(/^\/console\/p\/([^/]+)\/(selling|community)$/))) return <ProjectSkeleton id={m[1]} section={m[2] as 'selling' | 'community'} />;
    if ((m = path.match(/^\/console\/(?:p|projects)\/([^/]+)$/))) return <ProjectSkeleton id={m[1]} />;
    if (path === '/team') return <TeamSkeleton />;
    if ((m = path.match(/^\/team\/([^/]+)$/))) return <TeamProjectSkeleton id={dec(m[1])} />;
    if (path === '/creator-store') return <CreatorStore pending />;
    if (/^\/creator-store\/[^/]+$/.test(path)) return <SkillPageSkeleton />;
  }
  if (site === 'play') {
    if (path === '/') return <HomeSkeleton />;
    if (/^\/g\/[^/]+$/.test(path)) return <GameSkeleton />;
    if (path === '/browse') return <Browse pending />;
    if (path === '/categories') return <Categories pending />;
    if ((m = path.match(/^\/c\/([^/]+)$/))) return <Category pending tag={dec(m[1]).toLowerCase()} />;
    if (path === '/queue') return <QueueSkeleton />;
    if (/^\/creator\/[^/]+$/.test(path)) return <CreatorPageSkeleton />;
    if (/^\/u\/[^/]+$/.test(path)) return <ProfileSkeleton />;
    if (path === '/jams') return <JamsSkeleton canHost={!!user && (user.creator || user.role === 'admin')} />;
    if (/^\/jams\/[a-z0-9-]{3,60}$/.test(path)) return <JamSkeleton />;
    if (path === '/collections') return <CollectionsSkeleton />;
    if (/^\/collections\/[a-z0-9-]{1,60}$/.test(path)) return <CollectionSkeleton />;
    if (/^\/bundles\/[a-z0-9-]{1,60}$/.test(path)) return <BundleSkeleton signedIn={!!user} />;
    if (/^\/clip\/clp_[a-z0-9]{6,20}$/.test(path)) return <ClipSkeleton />;
    if (path === '/clips') return <ClipsSkeleton />;
    if (/^\/playtest\/[a-z0-9]{6,20}$/.test(path)) return <PlaytestSkeleton />;
    if (path === '/library') return <LibrarySkeleton />;
    if (path === '/purchases') return <PurchasesSkeleton />;
    if (path === '/gifts') return <GiftsSkeleton />;
    if (path === '/redeem') return <RedeemSkeleton signedIn={!!user} />;
    if (path === '/tv') return <BigScreenSkeleton brand={brand} user={user ?? null} />;
    if (path === '/download') return <Download />;
  }
  if (path === '/account') return <AccountSkeleton />;
  if (path === '/login' || path === '/signup') return <AuthSkeleton mode={path === '/login' || site === 'admin' ? 'login' : 'signup'} brand={brand} tools={<><ThemeSwitch /><LangPicker short /></>} />;
  if (path === '/forgot' || path === '/reset') return <AuthSkeleton mode="login" brand={brand} tools={<><ThemeSwitch /><LangPicker short /></>} />;
  if (path === '/verify' && site !== 'admin') return <VerifySkeleton brand={brand} />;
  if (path === '/device' && site === 'play') return <DeviceSkeleton />;
  if (path === '/legal') return <LegalSkeleton doc="terms" brand={brand} />;
  if ((m = path.match(/^\/legal\/([a-z]+)$/)) && LEGAL_DOCS.includes(m[1] as LegalDoc)) return <LegalSkeleton doc={m[1] as LegalDoc} brand={brand} />;
  if (site === 'admin' && (m = path.match(/^\/admin(?:\/([a-z]+))?$/))) return <AdminSkeleton tab={m[1] || 'overview'} />;
  return site !== 'admin' && notFound ? notFound : <TextPageSkeleton />;
}

/** A page of text whose words need the app's settings (docs, legal pages, the creators page): a header and paragraphs. */
const TextPageSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader sub={2} />
    <div className="stack l"><SkText lines={4} /><SkText lines={5} /><SkText lines={3} /></div>
  </Skeleton>
);
