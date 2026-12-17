// The outline for a path: what the app shows while it starts (before it has its session and settings) and while a
// signed-in page waits for the session. Every branch is the page's own skeleton, the one the page itself shows while
// its data loads (or the page itself, drawn without its data), so the outline does not change shape when the page
// takes over. A page that cannot draw without the app's settings gets a plain text outline.
//
// Each skeleton comes from its page's own module, loaded on demand (the same chunk the page itself needs), so this file
// does not pull every page of every site into the first download. `warmRouteSkeleton` starts the current path's module
// before the first render; `L` draws nothing until its module is in.
import { useEffect, useState, type ReactNode } from 'react';
import { LEGAL_DOCS, type LegalDoc } from './legal-docs';
import { LangPicker, ThemeSwitch } from './prefs-ui';
import { Skeleton, SkHeader, SkText } from './ui/skeleton';
import { currentSite, type Site } from './site';
import type { Me } from './lib';

const Account = () => import('./pages/Account');
const Admin = () => import('./pages/Admin');
const Analytics = () => import('./pages/Analytics');
const Auth = () => import('./pages/Auth');
const Bigscreen = () => import('./bigscreen');
const Browse = () => import('./pages/Browse');
const Bundle = () => import('./bundle-ui');
const BuyerInbox = () => import('./buyer-inbox');
const Categories = () => import('./pages/Categories');
const Clip = () => import('./clip-ui');
const Collection = () => import('./collection-ui');
const Console = () => import('./pages/Console');
const Coupon = () => import('./coupon-ui');
const Creator = () => import('./pages/Creator');
const CreatorStore = () => import('./pages/CreatorStore');
const Device = () => import('./pages/Device');
const DocsGuide = () => import('./pages/DocsGuide');
const DocsSkeleton = () => import('./pages/DocsSkeleton');
const Download = () => import('./pages/Download');
const Earnings = () => import('./pages/Earnings');
const Game = () => import('./pages/Game');
const Gifts = () => import('./pages/Gifts');
const Home = () => import('./pages/Home');
const Jam = () => import('./jam-ui');
const Legal = () => import('./pages/Legal');
const Library = () => import('./pages/Library');
const License = () => import('./pages/License');
const Playtest = () => import('./playtest-ui');
const Profile = () => import('./pages/Profile');
const Project = () => import('./pages/Project');
const Purchases = () => import('./pages/Purchases');
const Queue = () => import('./pages/Queue');
const Revenue = () => import('./pages/Revenue');
const Settle = () => import('./pages/Settle');
const Support = () => import('./pages/Support');
const Team = () => import('./pages/Team');
const Workbench = () => import('./pages/Workbench');

type Loader<M> = () => Promise<M>;
const loaded = new Map<Loader<unknown>, unknown>(), loading = new Map<Loader<unknown>, Promise<unknown>>();
function load<M>(from: Loader<M>): Promise<M> {
  let p = loading.get(from) as Promise<M> | undefined;
  if (!p) {
    p = from().then((m) => { loaded.set(from, m); return m; });
    p.catch(() => loading.delete(from));
    loading.set(from, p);
  }
  return p;
}
interface Lazy<M> { from: Loader<M>; to: (m: M) => ReactNode }
/** A skeleton drawn from its page's module once that module has loaded. */
function L<M>({ from, to }: Lazy<M>) {
  const [m, setM] = useState(() => loaded.get(from) as M | undefined);
  useEffect(() => {
    if (m) return;
    let live = true;
    load(from).then((x) => { if (live) setM(() => x); }, () => {});
    return () => { live = false; };
  }, [from, m]);
  return m ? <>{to(m)}</> : null;
}

/** Starts loading the module of a path's skeleton, so the first render already has it. Never rejects. */
export function warmRouteSkeleton(path: string, site: Site = currentSite(), user?: Me | null): Promise<void> {
  const r = RouteSkeleton({ path, site, user });
  const el = r && typeof r === 'object' && 'type' in r ? r : null;
  return el && el.type === L ? load((el.props as Lazy<unknown>).from).then(() => {}, () => {}) : Promise.resolve();
}

const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** The outline for a path, used while the app itself starts and while a signed-in page waits for the session. `brand`
 *  is the site's name as last seen, for the pages that show it before the settings arrive. */
export function RouteSkeleton({ path, brand = '', site = currentSite(), user, notFound }: { path: string; brand?: string; site?: Site; user?: Me | null; notFound?: ReactNode }) {
  let m: RegExpMatchArray | null;
  if (site === 'admin') {
    if (path === '/' || path === '/overview' || path === '/admin' || path === '/admin/overview') return <L from={Admin} to={(x) => <x.AdminSkeleton tab="overview" />} />;
    if ((m = path.match(/^\/(?:admin\/)?(overview|settings|users|games|jams|money|risk|reports|helpdesk)$/))) return <L from={Admin} to={(x) => <x.AdminSkeleton tab={m![1]} />} />;
  }
  if (site === 'creator') {
    if (path === '/device') return null;
    if (path === '/docs') return <L from={DocsSkeleton} to={(x) => <x.DocsSkeleton />} />;
    if ((m = path.match(/^\/docs\/guide\/([a-z0-9-]{1,60})$/))) return <L from={DocsGuide} to={(x) => <x.DocsGuideSkeleton name={m![1]} />} />;
    if (/^\/settle\/[A-Za-z0-9_-]{20,100}$/.test(path)) return <L from={Settle} to={(x) => <x.SettleSkeleton />} />;
    if (path === '/license') return <L from={License} to={(x) => <x.LicenseSkeleton active={user?.creator} />} />;
    const consolePath = path === '/' || path === '/create' || path === '/team' || path === '/projects'
      ? '/console'
      : (m = path.match(/^\/team\/([^/]+)$/)) ? `/console/p/${m[1]}/dev` : path;
    const identityReturn = consolePath === '/console/earnings' && typeof location !== 'undefined' && new URLSearchParams(location.search).get('identity') === '1';
    const allowEarnings = consolePath === '/console/earnings' && (!!user?.has_earnings || identityReturn);
    const jamPassOnly = !!user && !user.creator && !!user.has_jam_pass;
    const memberOnly = !!user && !user.creator && !!user.team;
    const consoleAccessOnly = jamPassOnly || memberOnly;
    if (!user?.creator && !allowEarnings && (!consoleAccessOnly || /^\/console\/(earnings|messages)$/.test(consolePath)) && /^\/(console|workbench)(\/|$)/.test(consolePath)) {
      return user ? <L from={License} to={(x) => <x.LicenseSkeleton />} /> : null;
    }
    if (consolePath === '/console') {
      return memberOnly
        ? <L from={Team} to={(x) => <x.TeamSkeleton />} />
        : <L from={Console} to={(x) => <x.ConsoleSkeleton nag={!!user?.creator && user.two_factor === false} name={user?.name} />} />;
    }
    if (consolePath === '/console/earnings') return <L from={Earnings} to={(x) => <x.EarningsSkeleton />} />;
    if (consolePath === '/console/messages') return <L from={BuyerInbox} to={(x) => <x.BuyerMessagesSkeleton />} />;
    if (consolePath === '/console/workbench' || consolePath === '/workbench') return <L from={Workbench} to={(x) => <x.WorkbenchSkeleton />} />;
    if ((m = consolePath.match(/^\/console\/p\/([^/]+)\/analytics$/))) return <L from={Analytics} to={(x) => <x.AnalyticsSkeleton id={m![1]} />} />;
    if ((m = consolePath.match(/^\/console\/p\/([^/]+)\/revenue$/))) return <L from={Revenue} to={(x) => <x.RevenueSkeleton id={m![1]} />} />;
    if ((m = consolePath.match(/^\/console\/p\/([^/]+)\/messages$/))) return <L from={BuyerInbox} to={(x) => <x.BuyerMessagesSkeleton />} />;
    if ((m = consolePath.match(/^\/console\/p\/([^/]+)\/(dev|team)$/))) return <L from={Team} to={(x) => <x.TeamProjectSkeleton view={m![2] as 'dev' | 'team'} />} />;
    if ((m = consolePath.match(/^\/console\/p\/([^/]+)\/(selling|community)$/))) return <L from={Project} to={(x) => <x.ProjectSkeleton id={m![1]} section={m![2] as 'selling' | 'community'} member={memberOnly} />} />;
    if ((m = consolePath.match(/^\/console\/(?:p|projects)\/([^/]+)$/))) return <L from={Project} to={(x) => <x.ProjectSkeleton id={m![1]} member={memberOnly} />} />;
    if (path === '/creator-store') return <L from={CreatorStore} to={(x) => <x.CreatorStore pending />} />;
    if (/^\/creator-store\/[^/]+$/.test(path)) return <L from={CreatorStore} to={(x) => <x.SkillPageSkeleton />} />;
  }
  if (site === 'play') {
    if (path === '/') return <L from={Home} to={(x) => <x.HomeSkeleton />} />;
    if (/^\/g\/[^/]+$/.test(path)) return <L from={Game} to={(x) => <x.GameSkeleton />} />;
    if (path === '/browse') return <L from={Browse} to={(x) => <x.Browse pending />} />;
    if (path === '/categories') return <L from={Categories} to={(x) => <x.Categories pending />} />;
    if ((m = path.match(/^\/c\/([^/]+)$/))) return <L from={Categories} to={(x) => <x.Category pending tag={dec(m![1]).toLowerCase()} />} />;
    if (path === '/queue') return <L from={Queue} to={(x) => <x.QueueSkeleton />} />;
    if (/^\/creator\/[^/]+$/.test(path)) return <L from={Creator} to={(x) => <x.CreatorPageSkeleton />} />;
    if (/^\/u\/[^/]+$/.test(path)) return <L from={Profile} to={(x) => <x.ProfileSkeleton />} />;
    if (path === '/jams') return <L from={Jam} to={(x) => <x.JamsSkeleton canHost={!!user && (user.creator || user.role === 'admin')} />} />;
    if (/^\/jams\/[a-z0-9-]{3,60}$/.test(path)) return <L from={Jam} to={(x) => <x.JamSkeleton />} />;
    if (path === '/collections') return <L from={Collection} to={(x) => <x.CollectionsSkeleton />} />;
    if (/^\/collections\/[a-z0-9-]{1,60}$/.test(path)) return <L from={Collection} to={(x) => <x.CollectionSkeleton />} />;
    if (/^\/bundles\/[a-z0-9-]{1,60}$/.test(path)) return <L from={Bundle} to={(x) => <x.BundleSkeleton signedIn={!!user} />} />;
    if (/^\/clip\/clp_[a-z0-9]{6,20}$/.test(path)) return <L from={Clip} to={(x) => <x.ClipSkeleton />} />;
    if (path === '/clips') return <L from={Clip} to={(x) => <x.ClipsSkeleton />} />;
    if (/^\/playtest\/[a-z0-9]{6,20}$/.test(path)) return <L from={Playtest} to={(x) => <x.PlaytestSkeleton />} />;
    if (path === '/library') return <L from={Library} to={(x) => <x.LibrarySkeleton />} />;
    if (path === '/purchases') return <L from={Purchases} to={(x) => <x.PurchasesSkeleton />} />;
    if (path === '/gifts') return <L from={Gifts} to={(x) => <x.GiftsSkeleton />} />;
    if (path === '/redeem') return <L from={Coupon} to={(x) => <x.RedeemSkeleton signedIn={!!user} />} />;
    if (path === '/tv') return <L from={Bigscreen} to={(x) => <x.BigScreenSkeleton brand={brand} user={user ?? null} />} />;
    if (path === '/download') return <L from={Download} to={(x) => <x.Download />} />;
  }
  if (path === '/account') return <L from={Account} to={(x) => <x.AccountSkeleton tfa={user?.two_factor} />} />;
  if (path === '/support') return <L from={Support} to={(x) => <x.SupportSkeleton signedIn={!!user} brand={brand} />} />;
  if (path === '/login' || path === '/signup') return <L from={Auth} to={(x) => <x.AuthSkeleton mode={path === '/login' || site === 'admin' ? 'login' : 'signup'} brand={brand} tools={<><ThemeSwitch /><LangPicker short /></>} />} />;
  if (path === '/forgot' || path === '/reset') return <L from={Auth} to={(x) => <x.AuthSkeleton mode="login" brand={brand} tools={<><ThemeSwitch /><LangPicker short /></>} />} />;
  if (path === '/verify' && site !== 'admin') return <L from={Auth} to={(x) => <x.VerifySkeleton brand={brand} />} />;
  if (path === '/device' && site === 'play') return <L from={Device} to={(x) => <x.DeviceSkeleton />} />;
  if (path === '/legal') return <L from={Legal} to={(x) => <x.LegalSkeleton doc="terms" brand={brand} />} />;
  if ((m = path.match(/^\/legal\/([a-z]+)$/)) && LEGAL_DOCS.includes(m[1] as LegalDoc)) return <L from={Legal} to={(x) => <x.LegalSkeleton doc={m![1] as LegalDoc} brand={brand} />} />;
  if (site === 'admin' && (m = path.match(/^\/admin(?:\/([a-z]+))?$/))) return <L from={Admin} to={(x) => <x.AdminSkeleton tab={m![1] || 'overview'} />} />;
  return site !== 'admin' && notFound ? notFound : <TextPageSkeleton />;
}

/** A page of text whose words need the app's settings (docs, legal pages, the creators page): a header and paragraphs. */
const TextPageSkeleton = () => (
  <Skeleton className="wrap page">
    <SkHeader sub={2} />
    <div className="stack l"><SkText lines={4} /><SkText lines={5} /><SkText lines={3} /></div>
  </Skeleton>
);
