import { Component, lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { TOKENS_CSS } from './ui/tokens';
import './ui/ui.css';
import './app.css';
import './store.css';
import { api, AppCtx, count, langReady, Link, loginUrl, navigate, setSignInGate, setTrialRules, usePageCrumb, t, useApp, useLang, useLocation, type Config, type Me } from './lib';

interface ProjectItem { id: string; title: string; slug: string | null; status: string; cover?: string | null }
/** A project someone else owns that this account is a member of (GET /api/collab/mine). */
interface SharedItem extends ProjectItem { kind: 'admin' | 'member'; perms: Partial<Record<string, number | boolean>>; member_title?: string | null }
type AreaKey = 'dev' | 'store' | 'buyers' | 'data' | 'pricing' | 'finance';
/** The project areas in the sidebar's "This project" section. Members see an area at read (1) or edit (2) level, an
 * admin and the owner all of them (docs/collaboration.md "Who may do what"); the server checks the same table. */
import { BrandMark, Button, CommandPalette, EmptyState, Icon, keyStyle, useTextHeight, type IconKind, type PaletteItem } from './ui';
import { applyTheme } from './ui/theme';
import { RouteSkeleton, warmRouteSkeleton } from './route-skeleton';
import { Sk, SkT } from './ui/skeleton';
import { adminTabs } from './pages/admin-tabs';
import { LEGAL_DOCS, type LegalDoc } from './legal-docs';
import { legalTitle } from './legal-title';
import { LangPicker, ThemeSwitch } from './prefs-ui';
import { useChromeless } from './chromeless';
import { OPERATOR } from './operator';
import { announceAuth, GuestProgressPrompt, useAuthSync } from './account-sync';
import { routeFrameKey } from './ux-helpers';
import { FriendsButton, SocialRoot } from './social';
import { NotificationsButton } from './follow';
import { InstallAppLink, InstallPrompt } from './install-tip';
import { ClipUploads } from './clip-uploads';
import { pushLanguage, startPwa } from './pwa';
import { syncAccount } from './account-prefs';
import { PadPrompt } from './pad-prompt';
import { AdPrompt } from './ad-choice';
import { startPadNav } from './gamepad';
import { ConfirmHost } from './confirm';
import { AskHost } from './ask';
import { currentSite, isDefaultTagline, setRuntimeSites, siteUrl, type Site } from './site';
import { installHandoffLinks, peekArrivedHandoff, type HandoffAccount } from './handoff';
import { HandoffPrompt } from './handoff-prompt';
import { needsSignIn, type GateSite } from './sign-in-gate';

// Mark images once loaded/errored so cover fades work cleanly.
const seen = (e: Event) => { const el = e.target; if (el instanceof HTMLImageElement) el.dataset.ok = ''; };
document.addEventListener('load', seen, true); document.addEventListener('error', seen, true);

// Inject shared design tokens once at document head.
document.head.insertAdjacentHTML('afterbegin', `<style id="tokens">${TOKENS_CSS}</style>`);

// A page open across a deploy asks for build files that are gone (the asset store answers with the app page): load the
// new version instead of leaving the page blank. Once per 30 s, so a real outage does not reload in a loop.
window.addEventListener('vite:preloadError', (e) => {
  const key = 'hc-stale-reload', last = Number(sessionStorage.getItem(key) || 0);
  if (Date.now() - last < 30_000) return;
  sessionStorage.setItem(key, String(Date.now()));
  e.preventDefault();
  location.reload();
});

const lazyNamed = <T, K extends keyof T>(loader: () => Promise<T>, key: K) =>
  lazy(() => loader().then((m) => ({ default: m[key] as unknown as ComponentType<any> })));

// Play pages
const Home = lazyNamed(() => import('./pages/Home'), 'Home');
const Game = lazyNamed(() => import('./pages/Game'), 'Game');
const Browse = lazyNamed(() => import('./pages/Browse'), 'Browse');
const Categories = lazyNamed(() => import('./pages/Categories'), 'Categories');
const Category = lazyNamed(() => import('./pages/Categories'), 'Category');
const Queue = lazyNamed(() => import('./pages/Queue'), 'Queue');
const Library = lazyNamed(() => import('./pages/Library'), 'Library');
const Purchases = lazyNamed(() => import('./pages/Purchases'), 'Purchases');
const Gifts = lazyNamed(() => import('./pages/Gifts'), 'Gifts');
const Download = lazyNamed(() => import('./pages/Download'), 'Download');
const Creator = lazyNamed(() => import('./pages/Creator'), 'Creator');
const CreatorAssistant = lazy(() => import('./assistant-ui'));
const PlayerAssistant = lazyNamed(() => import('./assistant-ui'), 'PlayerAssistant');
const InboxDock = lazyNamed(() => import('./buyer-inbox'), 'InboxDock');
const InboxNavCount = lazyNamed(() => import('./buyer-inbox'), 'InboxNavCount');
// the admin site's to-do counts and notifications bell (web/src/admin-alerts.tsx): downloaded on the admin site only
const AdminNavCount = lazyNamed(() => import('./admin-alerts'), 'AdminNavCount');
const AdminBell = lazyNamed(() => import('./admin-alerts'), 'AdminBell');
const BuyerMessagesPage = lazyNamed(() => import('./buyer-inbox'), 'BuyerMessagesPage');
const Profile = lazyNamed(() => import('./pages/Profile'), 'Profile');
const PlaytestPage = lazyNamed(() => import('./playtest-ui'), 'PlaytestPage');
const RedeemPage = lazyNamed(() => import('./coupon-ui'), 'RedeemPage');
const BundlePage = lazyNamed(() => import('./bundle-ui'), 'BundlePage');
const CollectionPage = lazyNamed(() => import('./collection-ui'), 'CollectionPage');
const CollectionsPage = lazyNamed(() => import('./collection-ui'), 'CollectionsPage');
const ClipPage = lazyNamed(() => import('./clip-ui'), 'ClipPage');
const MyClipsPage = lazyNamed(() => import('./clip-ui'), 'MyClipsPage');
const JamPage = lazyNamed(() => import('./jam-ui'), 'JamPage');
const JamsPage = lazyNamed(() => import('./jam-ui'), 'JamsPage');
const JamJudgePage = lazyNamed(() => import('./pages/JamJudge'), 'JamJudgePage');
const BigScreenPage = lazyNamed(() => import('./bigscreen'), 'BigScreenPage');

// Creator pages
const Console = lazyNamed(() => import('./pages/Console'), 'Console');
const Creators = lazyNamed(() => import('./pages/Creators'), 'Creators');
const License = lazyNamed(() => import('./pages/License'), 'License');
const Project = lazyNamed(() => import('./pages/Project'), 'Project');
const Analytics = lazyNamed(() => import('./pages/Analytics'), 'Analytics');
const Revenue = lazyNamed(() => import('./pages/Revenue'), 'Revenue');
const TeamProject = lazyNamed(() => import('./pages/Team'), 'TeamProject');
const Earnings = lazyNamed(() => import('./pages/Earnings'), 'Earnings');
const Settle = lazyNamed(() => import('./pages/Settle'), 'Settle');
const Bench = lazyNamed(() => import('./pages/Bench'), 'Bench');
const CreatorStore = lazyNamed(() => import('./pages/CreatorStore'), 'CreatorStore');
const SkillPage = lazyNamed(() => import('./pages/CreatorStore'), 'SkillPage');
const Docs = lazyNamed(() => import('./pages/Docs'), 'Docs');
const DocsGuide = lazyNamed(() => import('./pages/DocsGuide'), 'DocsGuide');
const Device = lazyNamed(() => import('./pages/Device'), 'Device');

// Admin pages
const Admin = lazyNamed(() => import('./pages/Admin'), 'Admin');

// Pages on every site
const Auth = lazyNamed(() => import('./pages/Auth'), 'Auth');
const ClaimAdmin = lazyNamed(() => import('./pages/Auth'), 'ClaimAdmin');
const Verify = lazyNamed(() => import('./pages/Auth'), 'Verify');
const Account = lazyNamed(() => import('./pages/Account'), 'Account');
const Support = lazyNamed(() => import('./pages/Support'), 'Support');
const Legal = lazyNamed(() => import('./pages/Legal'), 'Legal');

// The settings and the session, asked for at the same time. Arrived from the other site with a sign-in code: which
// account it is for, so the page can ask before signing in as it (web/src/handoff.ts, review 2026-12-20 F10).
const loadSession = () => Promise.all([api<Config>('/config'), api<{ user: Me | null }>('/me'), peekArrivedHandoff()]);
let handoffAnswered = false;
// The first load starts as this module runs, not after the first render; the app's first refresh takes it.
let firstSession: ReturnType<typeof loadSession> | null = loadSession();
firstSession.catch(() => {});

const isBare = (path: string, site: Site) =>
  /^\/(login|signup)\/?$/.test(path) || (site === 'play' && /^\/tv\/?$/.test(path));

type ShellCache = { brand: string; signed: boolean; maker: boolean; admin: boolean; creator?: boolean; earnings?: boolean; hasEarnings?: boolean; hasJamPass?: boolean; team?: boolean; twoFactor?: boolean; hasProject?: boolean };
const SHELL_KEY = 'gcp.shell';
function readShell(): ShellCache {
  const none: ShellCache = { brand: 'HearthCade', signed: false, maker: false, admin: false };
  try { return { ...none, ...JSON.parse(localStorage.getItem(SHELL_KEY) || '{}') }; } catch { return none; }
}
function saveShell(brand: string, user: Me | null) {
  try {
    const prev = readShell();
    localStorage.setItem(SHELL_KEY, JSON.stringify({
      brand,
      signed: !!user,
      maker: !!user?.makes_games,
      admin: user?.role === 'admin',
      creator: user?.creator,
      earnings: user?.earnings_access,
      team: user?.team,
      hasEarnings: !!user?.has_earnings,
      hasJamPass: !!user?.has_jam_pass,
      twoFactor: user?.two_factor,
      hasProject: user && prev.signed ? prev.hasProject : undefined,
    } satisfies ShellCache));
  } catch { /* private mode */ }
}
function saveShellHasProject(hasProject: boolean) {
  try {
    const prev = readShell();
    if (prev.hasProject === hasProject) return;
    localStorage.setItem(SHELL_KEY, JSON.stringify({ ...prev, hasProject } satisfies ShellCache));
  } catch { /* private mode */ }
}
const shellUser = (s: ShellCache) => (s.signed ? { id: '', email: '', name: '', role: s.admin ? 'admin' : 'user', makes_games: s.maker, creator: s.creator, earnings_access: s.earnings, has_earnings: s.hasEarnings, has_jam_pass: s.hasJamPass, team: s.team, two_factor: s.twoFactor } as Me : null);

function useGlobalPaletteHotkey(onOpen: () => void, mode: 'play' | 'app') {
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)));
      if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        onOpen();
      } else if (mode === 'play' && e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        onOpen();
      }
    };
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, [onOpen, mode]);
}

function useDropdown(loc: string) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [loc]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('mousedown', onDown);
    addEventListener('keydown', onKey);
    return () => { removeEventListener('mousedown', onDown); removeEventListener('keydown', onKey); };
  }, [open]);
  return { open, setOpen, ref };
}

function linkOperator(text: string) {
  const [before, ...rest] = text.split(OPERATOR.name);
  return rest.length ? <>{before}<a href={OPERATOR.url} target="_blank" rel="noreferrer">{OPERATOR.name}</a>{rest.join(OPERATOR.name)}</> : text;
}

// The top bar stays at the top of the window and eases into a floating island as soon as the page scrolls, so search,
// notifications and the account stay in reach. The change is a CSS transition on the same element (no swap, no jump).
// On phones the island steps aside while you scroll down and comes back when you scroll up, so it and the bottom dock
// never cover the page together.
function useTopIsland(
  shellRef: { current: HTMLDivElement | null },
  topRef: { current: HTMLElement | null },
  loc: string,
) {
  useEffect(() => {
    let last = scrollY, raf = 0;
    let curIsland: boolean | null = null, curAway: boolean | null = null;
    const apply = (island: boolean, away: boolean) => {
      if (island !== curIsland) {
        curIsland = island;
        topRef.current?.classList.toggle('is-island', island);
        shellRef.current?.classList.toggle('top-island', island);
      }
      if (away !== curAway) {
        curAway = away;
        topRef.current?.classList.toggle('is-away', away);
        shellRef.current?.classList.toggle('top-away', away);
      }
    };
    const tick = () => {
      raf = 0;
      const y = scrollY;
      const island = y > 4;
      if (y < 160) {
        apply(island, false);
        last = y;
        return;
      }
      const d = y - last;
      if (Math.abs(d) < 8) {
        apply(island, curAway ?? false);
        return; // ignore jitter and momentum tails
      }
      apply(island, d > 0);
      last = y;
    };
    const on = () => { if (!raf) raf = requestAnimationFrame(tick); };
    tick();
    addEventListener('scroll', on, { passive: true });
    return () => { removeEventListener('scroll', on); if (raf) cancelAnimationFrame(raf); };
  }, [shellRef, topRef, loc]);
}

// =================================================================================================
// PLAY SHELL (`hearthcade.com`): Key Colour top bar + floating bottom `.pl-dock.ink` + quiet footer
// =================================================================================================
function PlayShell({ user, brand, onLogout, pending, children }: {
  user: Me | null; brand: string; onLogout: () => void; pending?: boolean; children: ReactNode;
}) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const dd = useDropdown(loc);
  const [palOpen, setPalOpen] = useState(false);
  const openPal = useCallback(() => setPalOpen(true), []);
  useGlobalPaletteHotkey(openPal, 'play');
  const shellRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLElement>(null);
  useTopIsland(shellRef, topRef, loc);

  const onStore = path === '/' || path.startsWith('/g/') || path === '/browse' || path.startsWith('/creator/');
  const onDiscover = path === '/categories' || path.startsWith('/c/') || path === '/queue' || path.startsWith('/collections') || path.startsWith('/bundles');
  const onEvents = path.startsWith('/jams');
  const onLibrary = path === '/library' || path === '/purchases' || path === '/gifts' || path === '/clips';
  const playerAssistantOn = useApp()?.config?.settings?.player_assistant_enabled !== false;

  const isCreator = !!(user?.makes_games || user?.creator || user?.team);

  const paletteItems = useMemo<PaletteItem[]>(() => [
    { id: 'p-browse', label: t('Browse all games', '浏览全部游戏'), meta: t('Page', '页面'), to: '/browse', icon: 'search', group: t('Go to', '前往') },
    { id: 'p-cats', label: t('Categories', '全部分类'), meta: t('Page', '页面'), to: '/categories', icon: 'grid', group: t('Go to', '前往') },
    { id: 'p-queue', label: t('Discovery queue', '探索队列'), meta: t('Page', '页面'), to: '/queue', icon: 'spark', group: t('Go to', '前往') },
    { id: 'p-jams', label: t('Jams and festivals', '游戏创作节与活动'), meta: t('Page', '页面'), to: '/jams', icon: 'trophy', group: t('Go to', '前往') },
    { id: 'p-cols', label: t('Collections', '合集'), meta: t('Page', '页面'), to: '/collections', icon: 'folder', group: t('Go to', '前往') },
    ...(user ? [{ id: 'p-lib', label: t('Library', '我的游戏库'), meta: t('Page', '页面'), to: '/library', icon: 'shelf' as IconKind, group: t('Go to', '前往') }] : []),
    { id: 'p-redeem', label: t('Redeem a key', '兑换码'), meta: t('Page', '页面'), to: '/redeem', icon: 'ticket', group: t('Go to', '前往') },
    { id: 'p-tv', label: t('Big screen', '大屏模式'), meta: t('Page', '页面'), to: '/tv', icon: 'tv', group: t('Go to', '前往') },
    { id: 'p-dl', label: t('Get the app', '下载应用'), meta: t('Page', '页面'), to: '/download', icon: 'download', group: t('Go to', '前往') },
    { id: 'p-support', label: t('Help and support', '帮助与客服'), meta: t('Page', '页面'), to: '/support', icon: 'chat', group: t('Go to', '前往') },
    { id: 'p-creator', label: t('Open HearthCade Creator', '前往创作站'), meta: t('Creator', '创作'), href: siteUrl('creator', !user ? '/' : isCreator ? '/console' : '/create'), icon: 'wand', group: t('Go to', '前往') },
  ], [user, isCreator]);

  const initial = Array.from(user?.name || user?.email || 'U')[0].toUpperCase();

  return (
    <div className="pl-shell" ref={shellRef}>
      <a className="hc-skip" href="#main">{t('Skip to content', '跳到正文')}</a>
      <div className="hc-wrap">
        <header className="pl-top" ref={topRef}>
          <span className="pl-top-bg surface-float" aria-hidden="true" />
          <Link to="/" className="hc-mark" aria-label={brand}>
            <BrandMark /><span>{brand}</span>
          </Link>
          <button type="button" className="pl-top-search" onClick={openPal} aria-label={t('Search games, creators, collections', '搜索游戏、创作者、合集')}>
            <Icon kind="search" />
            <span className="t">{t('Search games, creators, collections', '搜索游戏、创作者、合集')}</span>
            <span className="hc-kbd">/</span>
          </button>
          {user && !pending && <NotificationsButton />}
          {user && !pending && <FriendsButton />}
          <ThemeSwitch />
          <LangPicker short />
          {user && pending ? (
            <Sk kind="dot" className="sk-round" w={48} h={48} />
          ) : user ? (
            <div className="hc-dd" ref={dd.ref}>
              <button
                type="button"
                className="hc-avatar"
                style={keyStyle(user.id || user.name)}
                onClick={() => dd.setOpen(!dd.open)}
                aria-haspopup="menu"
                aria-expanded={dd.open}
                aria-label={t('Account menu', '账户菜单')}
              >
                {initial}
              </button>
              {dd.open && (
                <div className="hc-menu" role="menu">
                  <div className="cap">{user.name}{user.email ? ` · ${user.email}` : ''}</div>
                  <Link role="menuitem" to={`/u/${encodeURIComponent(user.id)}`}><Icon kind="user" />{t('Your profile', '个人主页')}</Link>
                  <Link role="menuitem" to="/library"><Icon kind="shelf" />{t('Library', '游戏库')}</Link>
                  <Link role="menuitem" to="/purchases"><Icon kind="coin" />{t('Purchases and refunds', '购买记录')}</Link>
                  <Link role="menuitem" to="/gifts"><Icon kind="gift" />{t('Gifts', '礼物')}</Link>
                  <Link role="menuitem" to="/clips"><Icon kind="film" />{t('Your clips', '我的剪辑')}</Link>
                  <Link role="menuitem" to="/collections"><Icon kind="folder" />{t('Your lists', '合集')}</Link>
                  <Link role="menuitem" to="/redeem"><Icon kind="ticket" />{t('Redeem a key', '兑换码')}</Link>
                  <Link role="menuitem" to="/download"><Icon kind="download" />{t('Get the app', '下载应用')}</Link>
                  <Link role="menuitem" to="/tv"><Icon kind="tv" />{t('Big screen', '大屏模式')}</Link>
                  <hr />
                  <a role="menuitem" href={siteUrl('creator', isCreator ? '/console' : '/create')}><Icon kind="wand" />{isCreator ? t('Creator Console', '创作者控制台') : t('Become a creator', '成为创作者')}</a>
                  {(user.earnings_access || user.has_earnings) && !user.creator && (
                    <a role="menuitem" href={siteUrl('creator', '/console/earnings')}><Icon kind="coin" />{t('Earnings and awards', '收益与奖项')}</a>
                  )}
                  <Link role="menuitem" to="/account"><Icon kind="gear" />{t('Account settings', '账户设置')}</Link>
                  <Link role="menuitem" to="/support"><Icon kind="chat" />{t('Help and support', '帮助与客服')}</Link>
                  <hr />
                  <button role="menuitem" type="button" className="danger" onClick={onLogout}><Icon kind="logout" />{t('Sign out', '退出登录')}</button>
                </div>
              )}
            </div>
          ) : (
            <div className="hc-row pl-top-auth">
              <Button to={loginUrl()} variant="ghost" size="sm">{t('Sign in', '登录')}</Button>
              <Button to="/signup" variant="ink" size="sm">{t('Join', '注册')}</Button>
            </div>
          )}
        </header>

        <main id="main" className="pl-main">{children}</main>
      </div>

      <div className="pl-foot-band">
        <footer className="hc-wrap pl-foot">
          <Link to="/" className="hc-mark"><BrandMark /><span>{brand}</span></Link>
          <span className="hc-spacer" />
          <Link to="/download">{t('Get the app', '下载应用')}</Link>
          <Link to="/tv">{t('Big screen', '大屏模式')}</Link>
          <Link to="/redeem">{t('Redeem a key', '兑换码')}</Link>
          <Link to="/support">{t('Help and support', '帮助与客服')}</Link>
          <Link to="/legal/terms">{t('Terms and privacy', '条款与隐私')}</Link>
          <a href={siteUrl('creator', user ? '/create' : '/')}>{t('Become a creator', '成为创作者')}</a>
          <InstallAppLink />
          <span>{linkOperator(t('© {year} {op}', '© {year} {op}', { year: new Date().getFullYear(), op: OPERATOR.name }))}</span>
        </footer>
      </div>

      <nav className="pl-dock ink" aria-label={t('Main', '主导航')}>
        <Link to="/" aria-current={onStore ? 'page' : undefined}><Icon kind="home" /><span>{t('Store', '商店')}</span></Link>
        <Link to="/categories" aria-current={onDiscover ? 'page' : undefined}><Icon kind="grid" /><span>{t('Discover', '发现')}</span></Link>
        <Link to="/jams" aria-current={onEvents ? 'page' : undefined}><Icon kind="spark" /><span>{t('Events', '活动')}</span></Link>
        <Link to={user ? '/library' : loginUrl()} aria-current={onLibrary ? 'page' : undefined}><Icon kind="shelf" /><span>{t('Library', '游戏库')}</span></Link>
        {/* the round button ends the dock with the player assistant (signed-in players; search is in the top bar) */}
        {user && !pending && playerAssistantOn && path !== '/tv' && (
          <Suspense fallback={<span className="pl-orb as-orb" aria-hidden="true"><Icon kind="ask" /></span>}><PlayerAssistant /></Suspense>
        )}
      </nav>

      <CommandPalette
        open={palOpen}
        onClose={() => setPalOpen(false)}
        items={paletteItems}
        searchGames
        placeholder={t('Search games, creators, collections…', '搜索游戏、创作者、合集…')}
      />
    </div>
  );
}

// The sidebar's width and its folded state (an icon rail) on wide screens, kept on this device. On phones and narrow
// windows the sidebar is a drawer and neither applies.
const SIDE_MIN = 240, SIDE_MAX = 440, SIDE_DEF = 312, SIDE_FOLD_AT = 150;
const wideScreen = () => typeof matchMedia === 'function' && matchMedia('(width > 960px)').matches;
function useSideLayout() {
  const clamp = (v: number) => Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, v)));
  const [w, setW] = useState(() => { try { const v = Number(localStorage.getItem('ap.side.w')); return v ? clamp(v) : SIDE_DEF; } catch { return SIDE_DEF; } });
  const [mini, setMiniState] = useState(() => { try { return localStorage.getItem('ap.side.mini') === '1'; } catch { return false; } });
  const keep = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } };
  return {
    w, mini, min: SIDE_MIN, max: SIDE_MAX,
    setW: (v: number) => setW(clamp(v)),
    saveW: (v: number) => keep('ap.side.w', String(clamp(v))),
    setMini: (on: boolean) => { setMiniState(on); keep('ap.side.mini', on ? '1' : null); },
    reset: () => { setW(SIDE_DEF); setMiniState(false); keep('ap.side.w', null); keep('ap.side.mini', null); },
    /** the sidebar is showing as the folded icon rail right now (wide screen and folded) */
    railShown: () => mini && wideScreen(),
  };
}
/**
 * The handle on the sidebar's inner edge: drag it to set the width, or drag it far enough left to fold the sidebar
 * into the icon rail (and out again to unfold it). Focused, the arrow keys resize it (Shift for bigger steps) and Enter
 * folds or unfolds it; a double click puts the default width back.
 */
function SideResizer({ side }: { side: ReturnType<typeof useSideLayout> }) {
  const [on, setOn] = useState(false);
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
    const root = document.documentElement;
    let w = side.w, mini = side.mini;
    setOn(true); root.classList.add('ap-resizing');
    const move = (ev: PointerEvent) => {
      const x = ev.clientX;
      if (x < SIDE_FOLD_AT) { if (!mini) { mini = true; side.setMini(true); } return; }
      if (mini) { mini = false; side.setMini(false); }
      w = Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, x))); side.setW(w);
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      setOn(false); root.classList.remove('ap-resizing'); side.saveW(w);
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  };
  const key = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); side.setMini(!side.mini); return; }
    const step = e.shiftKey ? 48 : 16;
    let v: number | null = null;
    if (e.key === 'ArrowRight') v = side.w + step; else if (e.key === 'ArrowLeft') v = side.w - step;
    else if (e.key === 'Home') v = side.min; else if (e.key === 'End') v = side.max;
    if (v === null) return;
    e.preventDefault();
    if (side.mini) side.setMini(false);
    side.setW(v); side.saveW(v);
  };
  return <div className={`ap-side-drag${on ? ' on' : ''}`} role="separator" aria-orientation="vertical" aria-controls="ap-side" aria-label={t('Resize the sidebar', '调整侧边栏宽度')}
    aria-valuemin={side.min} aria-valuemax={side.max} aria-valuenow={side.mini ? side.min : side.w} tabIndex={0}
    title={t('Drag to resize, double-click to reset', '拖动调整宽度，双击恢复默认')} onPointerDown={down} onKeyDown={key} onDoubleClick={side.reset} />;
}

// =================================================================================================
// CREATOR & ADMIN APP SHELL (`.ap-shell`): 312px sticky sidebar (resizable, folds to a rail) + top breadcrumbs + ⌘K palette
// Admin explicitly reuses Creator's quiet-software style!
// =================================================================================================
function AppWorkspaceShell({ site, user, brand, onLogout, pending, children }: {
  site: 'creator' | 'admin'; user: Me | null; brand: string; onLogout: () => void; pending?: boolean; children: ReactNode;
}) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const lang = useLang(); // labels below are memoized: a language picked after load (the account's own) must redo them
  const [sideOpen, setSideOpen] = useState(false);
  const side = useSideLayout();
  const [palOpen, setPalOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectTotal, setProjectTotal] = useState(0);
  // the switcher's list: loading (a skeleton line), failed (says so and retries when pressed) or loaded
  const [projState, setProjState] = useState<'loading' | 'failed' | 'ok'>('loading'), [projTry, setProjTry] = useState(0);
  const [resolvedActive, setResolvedActive] = useState<ProjectItem | null>(null);
  const projMenu = useDropdown(loc);
  const projText = useTextHeight<HTMLSpanElement>();
  const userMenu = useDropdown(loc);
  const app = useApp();
  const assistantOn = app?.config?.settings?.assistant_enabled !== false;   // the shell is also drawn before the app has its state
  const projectLimit = Number(app?.config?.settings?.projects_per_user) || 0;
  const licensedHint = !!user?.creator;
  const earningsHint = !!(user?.creator || user?.earnings_access || user?.has_earnings);
  const ownsProjectsHint = site === 'creator' && !!user;
  // a member of someone else's project (or invited to one) gets the switcher too, licence or not
  const teamHint = site === 'creator' && !!user?.team;
  const showProjectsLayout = ownsProjectsHint || teamHint;
  const licensed = !pending && licensedHint;
  const earningsAccess = !pending && earningsHint;
  const ownsProjects = !pending && ownsProjectsHint;
  const team = !pending && teamHint;
  const showProjects = ownsProjects || team;
  const [hasProjectHint, setHasProjectHint] = useState(() => !!readShell().hasProject);
  const [shared, setShared] = useState<SharedItem[]>([]), [invites, setInvites] = useState(0);
  const openPal = useCallback(() => setPalOpen(true), []);
  useGlobalPaletteHotkey(openPal, 'app');

  useEffect(() => { setSideOpen(false); }, [loc]);
  // The menu drawer (phones and narrow windows) holds the keyboard while open, like a dialog: focus moves into it, Tab
  // stays inside it, Escape closes it, and focus goes back to the menu button.
  const sideRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!sideOpen) return;
    const side = sideRef.current, opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    side?.querySelector<HTMLElement>('.ap-side-close')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setSideOpen(false); return; }
      if (e.key !== 'Tab' || !side) return;
      const all = [...side.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')].filter((el) => el.getClientRects().length > 0);
      if (!all.length) return;
      const first = all[0], last = all[all.length - 1], at = document.activeElement;
      if (!side.contains(at)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && at === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    addEventListener('keydown', onKey);
    return () => { removeEventListener('keydown', onKey); if (opener?.isConnected && side?.contains(document.activeElement)) opener.focus({ preventScroll: true }); };
  }, [sideOpen]);

  const projLoadedRef = useRef(false);
  useEffect(() => { projLoadedRef.current = false; }, [showProjects, user?.id]);
  useEffect(() => {
    const refresh = () => setProjTry((n) => n + 1);
    window.addEventListener('hc:projects-changed', refresh);
    return () => window.removeEventListener('hc:projects-changed', refresh);
  }, []);

  // Fetch recent creator projects and true total count for the sidebar switcher and command palette
  const onConsole = path === '/console';
  useEffect(() => {
    if (!showProjects) { setProjects([]); setProjectTotal(0); setShared([]); setInvites(0); return; }
    let alive = true;
    if (!projLoadedRef.current) setProjState('loading');
    Promise.all([
      ownsProjects ? api<{ projects: ProjectItem[]; total?: number }>('/console/projects?per_page=12') : Promise.resolve({ projects: [] as ProjectItem[], total: 0 }),
      team ? api<{ shared: SharedItem[]; invitations: unknown[] }>('/collab/mine') : Promise.resolve({ shared: [] as SharedItem[], invitations: [] }),
    ])
      .then(([r, m]) => {
        if (!alive) return;
        projLoadedRef.current = true;
        const list = r.projects || [];
        const hasAny = list.length > 0 || (m.shared || []).length > 0;
        setProjects(list);
        setProjectTotal(typeof r.total === 'number' ? r.total : list.length);
        setShared(m.shared || []);
        setInvites((m.invitations || []).length);
        setHasProjectHint(hasAny);
        saveShellHasProject(hasAny);
        setProjState('ok');
      })
      .catch(() => { if (alive && !projLoadedRef.current) setProjState('failed'); });
    return () => { alive = false; };
  }, [showProjects, ownsProjects, team, user?.id, projTry, onConsole]);

  const activeProjectId = path.match(/^\/console\/(?:p|projects)\/([^/]+)/)?.[1] || null;
  const activeShared = shared.find((p) => p.id === activeProjectId) || null;
  const activeInRecent = projects.find((p) => p.id === activeProjectId) || activeShared;

  // When deep-linking to a project outside the recent 12, resolve its real title & cover separately
  useEffect(() => {
    if (!showProjects || !activeProjectId || activeInRecent) { setResolvedActive(null); return; }
    let alive = true;
    api<{ project?: ProjectItem }>(`/console/projects/${encodeURIComponent(activeProjectId)}`)
      .then((r) => {
        if (!alive) return;
        const p = r.project;
        setResolvedActive(p ? { id: p.id, title: p.title, slug: p.slug ?? null, status: p.status, cover: p.cover ?? null } : null);
      })
      .catch(() => { if (alive) setResolvedActive(null); });
    return () => { alive = false; };
  }, [showProjects, activeProjectId, !!activeInRecent, user?.id]);

  const activeProject = activeInRecent || (resolvedActive?.id === activeProjectId ? resolvedActive : null);
  const switcherProject = activeProjectId ? activeProject : (projects[0] || shared[0] || null);
  // the caller's access to the switcher's project: owner unless it is one shared with them
  const switcherShared = switcherProject ? shared.find((p) => p.id === switcherProject.id) || null : null;
  const areaLevel = (a: AreaKey): number => (!switcherShared || switcherShared.kind === 'admin' ? 2 : Number(switcherShared.perms?.[a]) || 0);
  const kindLabel = (k: 'owner' | 'admin' | 'member') => (k === 'owner' ? t('Owner', '所有者') : k === 'admin' ? t('Admin', '管理员') : t('Member', '成员'));
  const menuProjects = useMemo(() => {
    if (activeProject && !projects.some((p) => p.id === activeProject.id)) return [activeProject, ...projects.slice(0, 7)];
    return projects.slice(0, 8);
  }, [activeProject, projects]);
  // the switcher's "My projects" list leaves out projects someone else owns (they are under "Shared with me")
  const ownMenuProjects = menuProjects.filter((p) => !shared.some((x) => x.id === p.id));
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test((navigator as any).userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  const cmdHint = isMac ? '⌘K' : 'Ctrl+K';

  // Breadcrumbs
  const skillCrumb = usePageCrumb();
  const crumbs = useMemo(() => {
    if (site === 'admin') {
      const tab = path === '/' || path === '/admin' ? 'overview' : (path.match(/^\/(?:admin\/)?([a-z]+)/)?.[1] || 'overview');
      const label = path === '/account' ? t('Account settings', '账户设置')
        : path.startsWith('/legal') ? t('Legal', '法律信息')
        : path === '/support' ? t('Help and support', '帮助与客服')
        : (adminTabs().find(([k]) => k === tab)?.[1] || t('Overview', '概览'));
      return [
        { to: '/', label: t('Admin', '管理后台') },
        label,
      ];
    }
    const list: ({ to: string; label: ReactNode } | ReactNode)[] = user ? [{ to: '/console', label: t('Console', '控制台') }] : [];
    if (path === '/' || path === '/create') list.push(t('Overview', '概览'));
    else if (path === '/console') list.push(t('All projects', '全部项目'));
    else if (path === '/console/earnings') list.push(t('Earnings and payouts', '收益与提现'));
    else if (path === '/console/messages') list.push(t('Buyer messages', '买家留言'));
    else if (activeProjectId) {
      list.push(activeProject?.title || t('Project', '项目'));
      if (path.endsWith('/selling')) list.push(t('Pricing and promotions', '定价与促销'));
      else if (path.endsWith('/community')) list.push(t('Store and community', '商店与社区'));
      else if (path.endsWith('/revenue')) list.push(t('Finance', '财务'));
      else if (path.endsWith('/analytics')) list.push(t('Data', '数据'));
      else if (path.endsWith('/dev')) list.push(t('Development', '开发'));
      else if (path.endsWith('/messages')) list.push(t('Buyer messages', '买家留言'));
      else if (path.endsWith('/team')) list.push(t('Team', '团队'));
    }
    else if (path.startsWith('/creator-store/')) list.push({ to: '/creator-store', label: t('Creator Store', '技能商店') }, skillCrumb || '');
    else if (path.startsWith('/creator-store')) list.push(t('Creator Store', '技能商店'));
    else if (path.startsWith('/docs')) list.push(t('Docs', '文档'));
    else if (path === '/license') list.push(t('Creator license', '创作者许可证'));
    else if (path === '/account') list.push(t('Account settings', '账户设置'));
    else if (path.startsWith('/legal')) list.push(t('Legal', '法律信息'));
    else if (path === '/support') list.push(t('Help and support', '帮助与客服'));
    return list;
  }, [site, path, user, activeProjectId, activeProject?.title, lang, skillCrumb]);

  const adminActiveTab = path === '/' || path === '/admin' ? 'overview' : (path.match(/^\/(?:admin\/)?([a-z]+)/)?.[1] || 'overview');
  const adminTabPath = (k: string) => (k === 'overview' ? '/' : k === 'jams' ? '/admin/jams' : `/${k}`);
  const adminIcons: Record<string, IconKind> = { overview: 'chart', settings: 'gear', users: 'users', games: 'grid', jams: 'trophy', money: 'coin', risk: 'shield', reports: 'flag', helpdesk: 'inbox' };

  const paletteItems = useMemo<PaletteItem[]>(() => {
    if (site === 'admin') {
      return [
        ...adminTabs().map(([k, label]) => ({
          id: `adm-${k}`, label, meta: t('Admin', '管理'), to: adminTabPath(k),
          icon: adminIcons[k] || 'shield', group: t('Admin pages', '管理页面'),
        })),
        { id: 'adm-acct', label: t('Account settings', '账户设置'), meta: t('Page', '页面'), to: '/account', icon: 'gear', group: t('More', '其他') },
        { id: 'adm-play', label: t('Open HearthCade Play', '前往游玩站'), meta: 'Play', href: siteUrl('play', '/'), icon: 'home', group: t('More', '其他') },
        { id: 'adm-creator', label: t('Open HearthCade Creator', '前往创作站'), meta: 'Creator', href: siteUrl('creator', '/console'), icon: 'wand', group: t('More', '其他') },
      ];
    }
    const creatorTools: PaletteItem[] = !pending && user ? [
      { id: 'c-con', label: t('Console', '控制台'), meta: t('Page', '页面'), to: '/console', icon: 'home', group: t('Work', '工作') },
      { id: 'c-wb', label: t('Workbench', '工作台'), meta: t('Tool', '工具'), to: '/console/workbench', icon: 'wand', group: t('Work', '工作') },
      ...(earningsAccess ? [
        { id: 'c-earn', label: t('Earnings and payouts', '收益与提现'), meta: t('Page', '页面'), to: '/console/earnings', icon: 'coin' as IconKind, group: t('Work', '工作') },
        { id: 'c-msgs', label: t('Buyer messages', '买家留言'), meta: t('Page', '页面'), to: '/console/messages', icon: 'inbox' as IconKind, group: t('Work', '工作') },
      ] : []),
      { id: 'c-store', label: t('Creator Store', '技能商店'), meta: t('Page', '页面'), to: '/creator-store', icon: 'spark', group: t('Resources', '资源') },
    ] : [
      { id: 'c-home', label: t('Overview', '概览'), meta: t('Page', '页面'), to: '/', icon: 'home', group: t('Resources', '资源') },
    ];
    const palProjects = showProjects
      ? [...(activeProject && !projects.some((p) => p.id === activeProject.id) && !shared.some((p) => p.id === activeProject.id) ? [activeProject] : []), ...projects, ...shared]
      : [];
    return [
      ...palProjects.map((p) => ({
        id: `proj-${p.id}`, label: p.title, meta: p.status, to: `/console/p/${p.id}`,
        thumb: p.cover, keySeed: p.slug || p.id, group: t('Projects', '我的项目'),
      })),
      ...creatorTools,
      { id: 'c-docs', label: t('Docs', '文档'), meta: t('Page', '页面'), to: '/docs', icon: 'book', group: t('Resources', '资源') },
      { id: 'c-jams', label: t('Events', '活动'), meta: 'Play', href: siteUrl('play', '/jams'), icon: 'trophy', group: t('Resources', '资源') },
      { id: 'c-lic', label: t('Creator license', '创作者许可证'), meta: t('Page', '页面'), to: '/license', icon: 'key', group: t('Resources', '资源') },
      { id: 'c-acct', label: t('Account settings', '账户设置'), meta: t('Page', '页面'), to: '/account', icon: 'gear', group: t('Resources', '资源') },
    ];
  }, [site, projects, shared, pending, user, earningsAccess, showProjects, lang]); // eslint-disable-line react-hooks/exhaustive-deps

  const initial = Array.from(user?.name || user?.email || 'U')[0].toUpperCase();

  // where the brand mark goes: the console for any signed-in user, and the public Creator overview for a visitor
  const creatorHome = site === 'creator' ? (user ? '/console' : '/') : '/';
  const projLoading = (pending || projState === 'loading') && !switcherProject;
  const expectProject = showProjectsLayout && projLoading && (!!activeProjectId || hasProjectHint);
  const activeSection = !activeProjectId ? ''
    : path.endsWith('/dev') ? '/dev'
    : path.endsWith('/community') ? '/community'
    : path.endsWith('/messages') ? '/messages'
    : path.endsWith('/analytics') ? '/analytics'
    : path.endsWith('/selling') ? '/selling'
    : path.endsWith('/revenue') ? '/revenue'
    : path.endsWith('/team') ? '/team'
    : '';
  return (
    <div className={`ap-shell${site === 'creator' ? ' ap-creator-shell' : ''}${side.mini ? ' ap-mini' : ''}`} style={side.mini ? undefined : { ['--side-w' as string]: `${side.w}px` }}>
      <a className="hc-skip" href="#main">{t('Skip to content', '跳到正文')}</a>
      <div className={sideOpen ? 'hc-scrim open' : 'hc-scrim'} onClick={() => setSideOpen(false)} aria-hidden="true" />

      <aside id="ap-side" ref={sideRef} className={sideOpen ? 'ap-side open' : 'ap-side'} aria-label={site === 'admin' ? t('Admin navigation', '管理导航') : t('Creator navigation', '创作者导航')}>
        <div className="ap-side-head">
          <Link to={creatorHome} className="hc-mark" aria-label={brand}>
            <BrandMark /><span>{brand}</span><small>{site === 'admin' ? t('Admin', '管理') : t('Creator', '创作者')}</small>
          </Link>
          <button type="button" className="hc-btn hc-btn--sm hc-btn--icon ap-side-fold" onClick={() => side.setMini(!side.mini)} aria-expanded={!side.mini} aria-controls="ap-side"
            aria-label={side.mini ? t('Expand sidebar', '展开侧边栏') : t('Collapse sidebar', '收起侧边栏')} title={side.mini ? t('Expand sidebar', '展开侧边栏') : t('Collapse sidebar', '收起侧边栏')}><Icon kind="sidebar" /></button>
          <button type="button" className="hc-btn hc-btn--sm hc-btn--icon ap-side-close" onClick={() => setSideOpen(false)} aria-label={t('Close menu', '关闭菜单')}><Icon kind="x" /></button>
        </div>

        {/* Project switcher (Creator with projects) */}
        {showProjectsLayout ? (
          <div className="ap-proj-wrap" ref={projMenu.ref}>
            <button type="button" className="ap-proj match-h" onClick={() => { if (pending) return; if (projState === 'failed') { setProjTry((n) => n + 1); return; } if (side.railShown()) side.setMini(false); projMenu.setOpen(!projMenu.open); }}
              title={side.mini ? switcherProject?.title : undefined} aria-haspopup="menu" aria-expanded={projMenu.open} aria-busy={projLoading ? true : undefined}>
              <span className={projLoading ? 'hc-thumb sk' : 'hc-thumb'} style={projLoading ? undefined : keyStyle(switcherProject?.slug || switcherProject?.id || 'console')}>
                {switcherProject?.cover && <img src={switcherProject.cover} alt="" loading="lazy" />}
              </span>
              {projLoading ? (
                <span ref={projText}><b><SkT w={110} /></b><small><SkT w={76} /></small></span>
              ) : (
                <span title={switcherProject?.title} ref={projText}>
                  <b>{switcherProject ? switcherProject.title : (activeProjectId ? t('Project', '项目') : t('All projects', '全部项目'))}</b>
                  <small>{projState === 'failed'
                    ? t('Could not load. Press to retry', '加载失败，点按重试')
                    : <>
                      {switcherProject && <>{kindLabel(switcherShared ? switcherShared.kind : 'owner')} · </>}
                      {projectTotal
                        ? (projectLimit ? t('{n}/{max} projects', '{n}/{max} 款项目', { n: projectTotal, max: projectLimit }) : count(projectTotal, 'project', 'projects', '款项目'))
                        : shared.length ? t('In {n} shared', '参与 {n} 个项目', { n: shared.length }) : t('No projects yet', '暂无项目')}
                    </>}</small>
                </span>
              )}
              <Icon kind="chev" />
            </button>
            {projMenu.open && (
              <div className="hc-menu is-left ap-proj-menu" role="menu">
                {ownMenuProjects.length > 0 && <div className="cap">{t('My projects', '我的项目')}</div>}
                {ownMenuProjects.map((p) => (
                  <Link key={p.id} role="menuitem" to={`/console/p/${p.id}`} aria-current={p.id === activeProjectId ? 'page' : undefined}>
                    <span className="hc-thumb" style={{ ...keyStyle(p.slug || p.id), width: 32, borderRadius: 6 }}>
                      {p.cover && <img src={p.cover} alt="" loading="lazy" />}
                    </span>
                    <span className="clip" title={p.title}>{p.title}</span>
                  </Link>
                ))}
                {shared.length > 0 && <div className="cap">{t('Shared with me', '参与的项目')}</div>}
                {shared.slice(0, 8).map((p) => (
                  <Link key={p.id} role="menuitem" to={`/console/p/${p.id}`} aria-current={p.id === activeProjectId ? 'page' : undefined}>
                    <span className="hc-thumb" style={{ ...keyStyle(p.slug || p.id), width: 32, borderRadius: 6 }}>
                      {p.cover && <img src={p.cover} alt="" loading="lazy" />}
                    </span>
                    <span className="ap-proj-two" title={p.title}><span>{p.title}</span><small>{kindLabel(p.kind)}</small></span>
                  </Link>
                ))}
                <hr />
                <Link role="menuitem" to="/console"><Icon kind="grid" />{t('All projects', '查看全部项目')}</Link>
                <Link role="menuitem" to="/console/workbench"><Icon kind="plus" />{t('New in Workbench', '在工作台新建')}</Link>
              </div>
            )}
          </div>
        ) : <div />}

        {/* Main sidebar nav */}
        <nav className="ap-nav">
          {site === 'creator' ? (
            <>
              {switcherProject ? (() => {
                const base = `/console/p/${switcherProject.id}`;
                const item = (to: string, icon: IconKind, label: string, level = 2, extra?: ReactNode) => level > 0 && (
                  <Link key={to} to={to} aria-current={path === to ? 'page' : undefined} title={level === 1 ? `${label} · ${t('Read only', '只读')}` : label}>
                    <Icon kind={icon} /><span>{label}</span>
                    {extra}
                    {level === 1 && <small className="note">{t('Read only', '只读')}</small>}
                  </Link>
                );
                return <>
                  <div className="cap">{t('This project', '本项目')}</div>
                  {item(base, 'home', t('Overview', '概览'))}
                  {item(`${base}/dev`, 'code', t('Development', '开发'), areaLevel('dev'))}
                  {item(`${base}/community`, 'shelf', t('Store and community', '商店与社区'), areaLevel('store'))}
                  {item(`${base}/messages`, 'inbox', t('Buyer messages', '买家留言'), areaLevel('buyers'))}
                  {/* data has no edit level, so it never says Read only */}
                  {item(`${base}/analytics`, 'chart', t('Data', '数据'), areaLevel('data') ? 2 : 0)}
                  {item(`${base}/selling`, 'tag', t('Pricing and promotions', '定价与促销'), areaLevel('pricing'))}
                  {item(`${base}/revenue`, 'coin', t('Finance', '财务'), areaLevel('finance'))}
                  {item(`${base}/team`, 'users', t('Team', '团队'))}
                </>;
              })() : expectProject && (() => {
                const rows: readonly (readonly [string, IconKind, string])[] = [
                  ['', 'home', t('Overview', '概览')],
                  ['/dev', 'code', t('Development', '开发')],
                  ['/community', 'shelf', t('Store and community', '商店与社区')],
                  ['/messages', 'inbox', t('Buyer messages', '买家留言')],
                  ['/analytics', 'chart', t('Data', '数据')],
                  ['/selling', 'tag', t('Pricing and promotions', '定价与促销')],
                  ['/revenue', 'coin', t('Finance', '财务')],
                  ['/team', 'users', t('Team', '团队')],
                ];
                const shown = ownsProjectsHint ? rows : rows.filter(([s]) => s === '' || s === '/team' || (activeProjectId && s === activeSection));
                return <>
                  <div className="cap">{t('This project', '本项目')}</div>
                  {shown.map(([s, icon, label]) => (
                    <a key={s || 'overview'} className="ap-nav-sk" aria-hidden="true" aria-current={activeProjectId && activeSection === s ? 'page' : undefined}>
                      <Icon kind={icon} /><span>{label}</span>
                    </a>
                  ))}
                </>;
              })()}

              {user ? <>
                <div className="cap">{t('My account', '我的账户')}</div>
                <Link to="/console" aria-current={path === '/console' ? 'page' : undefined} title={t('All projects', '全部项目')}>
                  <Icon kind="grid" /><span>{t('All projects', '全部项目')}</span>{invites > 0 && <span className="n">{invites}</span>}
                </Link>
                {earningsHint && <Link to="/console/earnings" aria-current={path === '/console/earnings' ? 'page' : undefined} title={t('Earnings and payouts', '收益与提现')}>
                  <Icon kind="coin" /><span>{t('Earnings and payouts', '收益与提现')}</span>
                </Link>}
                {earningsHint && !switcherProject && !expectProject && <Link to="/console/messages" aria-current={path === '/console/messages' ? 'page' : undefined} title={t('Buyer messages', '买家留言')}>
                  <Icon kind="inbox" /><span>{t('Buyer messages', '买家留言')}</span>{earningsAccess && <Suspense fallback={null}><InboxNavCount /></Suspense>}
                </Link>}
              </> : (
                <Link to="/" aria-current={path === '/' || path === '/create' ? 'page' : undefined} title={t('Overview', '概览')}>
                  <Icon kind="home" /><span>{t('Overview', '概览')}</span>
                </Link>
              )}
              <Link to="/license" aria-current={path === '/license' ? 'page' : undefined} title={user && !licensedHint && !pending ? `${t('Creator license', '创作者许可证')} · ${t('Not active', '未开通')}` : t('Creator license', '创作者许可证')}>
                <Icon kind="key" /><span>{t('Creator license', '创作者许可证')}</span>{user && !licensedHint && !pending && <small className="note">{t('Not active', '未开通')}</small>}
              </Link>

              <div className="cap">{t('Tools & resources', '工具与资源')}</div>
              {user && <Link to="/console/workbench" title={t('Workbench', '工作台')}>
                <Icon kind="wand" /><span>{t('Workbench', '工作台')}</span><Icon kind="ext" className="ext" />
              </Link>}
              <Link to="/creator-store" aria-current={path.startsWith('/creator-store') ? 'page' : undefined} title={t('Creator Store', '技能商店')}>
                <Icon kind="spark" /><span>{t('Creator Store', '技能商店')}</span>
              </Link>
              <Link to="/docs" aria-current={path.startsWith('/docs') ? 'page' : undefined} title={t('Docs', '文档')}>
                <Icon kind="book" /><span>{t('Docs', '文档')}</span>
              </Link>
            </>
          ) : (
            <>
              <div className="cap">{t('Platform', '平台管理')}</div>
              {user?.role === 'admin' && adminTabs().map(([k, label]) => (
                <Link key={k} to={adminTabPath(k)} aria-current={adminActiveTab === k && path !== '/account' && path !== '/support' && !path.startsWith('/legal') ? 'page' : undefined} title={label}>
                  <Icon kind={adminIcons[k] || 'shield'} /><span>{label}</span><Suspense fallback={null}><AdminNavCount tab={k} /></Suspense>
                </Link>
              ))}
              <div className="cap">{t('Sites', '站点切换')}</div>
              <a href={siteUrl('play', '/')} title={t('Play', '游玩站')}>
                <Icon kind="home" /><span>{t('Play', '游玩站')}</span><Icon kind="ext" className="ext" />
              </a>
              <a href={siteUrl('creator', '/console')} title={t('Creator', '创作站')}>
                <Icon kind="wand" /><span>{t('Creator', '创作站')}</span><Icon kind="ext" className="ext" />
              </a>
              <a href={siteUrl('play', '/legal/terms')} title={t('Legal', '法律条款')}>
                <Icon kind="file" /><span>{t('Legal', '法律条款')}</span><Icon kind="ext" className="ext" />
              </a>
            </>
          )}
        </nav>

        {/* Bottom user + theme + language */}
        <div className="ap-me">
          {user && pending ? (
            <div className="who" aria-hidden="true">
              <span className="hc-avatar sm sk" />
              <span className="who-info">
                <b><SkT w={84} /></b>
                <small><SkT w={132} /></small>
              </span>
            </div>
          ) : user ? (
            <div className="hc-dd" ref={userMenu.ref}>
              <button type="button" className="who" onClick={() => { if (side.railShown()) side.setMini(false); userMenu.setOpen(!userMenu.open); }} aria-haspopup="menu" aria-expanded={userMenu.open} title={side.mini ? user.name : undefined}>
                <span className="hc-avatar sm" style={keyStyle(user.id || user.name)}>{initial}</span>
                <span className="who-info">
                  <b title={site === 'creator' ? user.name : undefined}>{user.name}</b>
                  <small title={site === 'creator' ? user.email : undefined}>{user.email}</small>
                </span>
              </button>
              {userMenu.open && (
                <div className="hc-menu is-left is-up" role="menu">
                  <div className="cap">{user.name}</div>
                  <Link role="menuitem" to="/account"><Icon kind="gear" /><span className="clip">{t('Account settings', '账户设置')}</span></Link>
                  <Link role="menuitem" to="/support"><Icon kind="chat" /><span className="clip">{t('Help and support', '帮助与客服')}</span></Link>
                  <a role="menuitem" href={siteUrl('play', '/')} title={t('Open HearthCade Play', '前往游玩站')}><Icon kind="home" /><span className="clip">{t('Open HearthCade Play', '前往游玩站')}</span></a>
                  {site === 'creator' && <a role="menuitem" href={siteUrl('play', '/jams')}><Icon kind="trophy" /><span className="clip">{t('Events', '活动')}</span></a>}
                  <hr />
                  <button role="menuitem" type="button" className="danger" onClick={onLogout}><Icon kind="logout" /><span className="clip">{t('Sign out', '退出登录')}</span></button>
                </div>
              )}
            </div>
          ) : (
            <Button to={loginUrl()} variant="primary" size="sm" block><Icon kind="user" className="ap-mini-only" /><span className="ap-mini-hide">{t('Sign in', '登录')}</span></Button>
          )}
          <div className="ap-me-tools">
            <ThemeSwitch />
            <LangPicker short up portal />
          </div>
        </div>
      </aside>
      <SideResizer side={side} />

      <div className="ap-main">
        <header className="ap-top">
          <button type="button" className="hc-btn hc-btn--sm hc-btn--icon ap-menu-btn" onClick={() => setSideOpen(true)} aria-label={t('Open menu', '打开菜单')} aria-expanded={sideOpen} aria-controls="ap-side">
            <Icon kind="menu" />
          </button>
          <Link to={creatorHome} className="ap-top-mark" aria-label={brand}><BrandMark /></Link>
          <nav className="ap-crumbs" aria-label={t('Breadcrumb', '导航路径')}>
            {crumbs.map((c, i) => (
              <span key={i} className="hc-row" style={{ gap: 8 }}>
                {i > 0 && <Icon kind="chev" />}
                {c && typeof c === 'object' && 'to' in (c as object)
                  ? <Link to={(c as { to: string }).to}>{(c as { label: ReactNode }).label}</Link>
                  : <b>{c as ReactNode}</b>}
              </span>
            ))}
          </nav>
          <button type="button" className="ap-cmd" onClick={openPal} aria-label={t('Jump to page or project ({key})', '跳转页面或项目（{key}）', { key: cmdHint })}>
            <Icon kind="search" />
            <span className="t">{t('Jump to…', '跳转页面…')}</span>
            <span className="hc-kbd">{cmdHint}</span>
          </button>
          {site === 'admin' && user?.role === 'admin' && <Suspense fallback={null}><AdminBell /></Suspense>}
        </header>

        <main id="main" className="ap-page">{children}</main>
        {site === 'creator' && !path.startsWith('/workbench') && (
          <footer className="ap-console-footer">
            <nav aria-label={t('Resources', '资源')}>
              <Link to="/docs">{t('Docs', '文档')}</Link>
              <Link to="/license">{t('License', '许可证')}</Link>
              <Link to="/creator-store">{t('Creator Store', '技能商店')}</Link>
              <Link to="/support">{t('Help and support', '帮助与客服')}</Link>
              <Link to="/legal/terms">{legalTitle('terms')}</Link>
              <Link to="/legal/privacy">{legalTitle('privacy')}</Link>
              <a href={siteUrl('play', '/')}>{t('Open HearthCade Play', '前往游玩站')}</a>
            </nav>
            <span>{linkOperator(t('© {year} {op}', '© {year} {op}', { year: new Date().getFullYear(), op: OPERATOR.name }))}</span>
          </footer>
        )}
      </div>

      {/* the creator assistant: only with a valid license, and not over the workbench's own chat */}
      {site === 'creator' && licensed && assistantOn && !path.startsWith('/workbench') && (
        <Suspense fallback={null}><CreatorAssistant /></Suspense>
      )}
      {/* buyer messages: beside the assistant's button, on every creator page but the inbox page itself */}
      {site === 'creator' && earningsAccess && !path.startsWith('/workbench') && path !== '/console/messages' && (
        <Suspense fallback={null}><InboxDock beside={licensed && assistantOn} /></Suspense>
      )}

      <CommandPalette
        open={palOpen}
        onClose={() => setPalOpen(false)}
        items={paletteItems}
        placeholder={site === 'admin' ? t('Jump to an admin section…', '跳转到管理页面…') : t('Jump to a project or page…', '跳转到项目或页面…')}
      />
    </div>
  );
}

// =================================================================================================
// ROUTING, ERROR BOUNDARY, 404
// =================================================================================================
function RouteFrame({ children }: { children: ReactNode }) {
  const path = useLocation().split('?')[0].replace(/\/+$/, '') || '/';
  return <div className="route" key={routeFrameKey(path)}><RouteGuard resetKey={path}>{children}</RouteGuard></div>;
}

class RouteGuard extends Component<{ children: ReactNode; resetKey?: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  componentDidCatch(e: unknown) { console.error('page failed', e); }
  render() {
    if (!this.state.failed) return this.props.children;
    const site = currentSite();
    return (
      <EmptyState
        title={t('Something went wrong.', '出了点问题。')}
        action={<Button to="/" variant="primary">{site === 'creator' ? t('Back to Creator', '返回创作中心') : site === 'admin' ? t('Back to overview', '返回概览') : t('Back to the store', '返回商店')}</Button>}
      />
    );
  }
}

const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

function NotFound() {
  const site = currentSite();
  if (site === 'play') {
    return (
      <section className="pl-task pl-missing">
        <div className="pl-gift" aria-hidden="true">
          <img src="/art/echo-cave.svg" alt="" />
          <b>404</b>
          <small>{t('Only echoes here.', '这里只有回声。')}</small>
        </div>
        <h1 className="hc-display">{t('Page not found', '页面找不到了')}</h1>
        <p>{t('The link may be old, or the game may have been taken down.', '链接可能过期了，或者游戏已经下架。')}</p>
        <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
          <Button to="/" variant="ink" size="lg">{t('Back to the store', '返回商店')}</Button>
          <Button to="/browse" size="lg" icon={<Icon kind="search" />}>{t('Search games', '搜索游戏')}</Button>
        </div>
      </section>
    );
  }
  return (
    <section className="ap-center">
      <span className="hc-badge">404</span>
      <h1>{t('Page not found', '这个页面不存在')}</h1>
      <p>{t('It does not exist, or it moved.', '它不存在或已被移动。')}</p>
      <div className="hc-row wrap" style={{ justifyContent: 'center' }}>
        {site === 'creator'
          ? <><Button to="/" variant="primary">{t('Back to Creator', '返回创作中心')}</Button><Button to="/docs">{t('Read the docs', '阅读文档')}</Button></>
          : <Button to="/" variant="primary">{t('Back to overview', '返回概览')}</Button>}
      </div>
    </section>
  );
}

/** The sign-in page a signed-out visitor is sent to instead of `href` on this site, or null when `href` is open to all. */
function signInFor(site: GateSite, href: string, guestPlay: boolean): string | null {
  const cut = href.search(/[?#]/), path = cut < 0 ? href : href.slice(0, cut);
  const search = cut < 0 || href[cut] === '#' ? '' : href.slice(cut).split('#')[0];
  return needsSignIn(site, path, search, guestPlay) ? loginUrl(href) : null;
}
/** While a signed-out visitor is being sent to sign-in, the sign-in page's own skeleton: never the page they cannot see. */
const toSignIn = (site: GateSite) => <RouteSkeleton path="/login" site={site} />;

function ToLogin() { useEffect(() => navigate('/login', true), []); return null; }

function SharedRoutes() {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  let m: RegExpMatchArray | null;
  if (path === '/login' || path === '/signup') return <Auth mode={path === '/login' ? 'login' : 'signup'} tools={<><ThemeSwitch /><LangPicker short /></>} />;
  if (path === '/verify') return <Verify />;
  if (path === '/forgot' || path === '/reset') return <ToLogin />;
  if (path === '/account') return <Account />;
  if (path === '/support') return <Support />;
  if (path === '/legal') return <Legal doc="terms" />;
  if ((m = path.match(/^\/legal\/([a-z]+)$/)) && (LEGAL_DOCS as string[]).includes(m[1])) return <Legal doc={m[1] as LegalDoc} />;
  return null;
}

function PlayRoutes({ user }: { user: Me | null }) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const { config } = useApp();
  const needUser = needsSignIn('play', path, loc.slice(path.length).split('#')[0], config.settings.require_login_to_play === false);
  useEffect(() => { if (needUser && !user) navigate(loginUrl(), true); }, [needUser, user, loc]);
  if (needUser && !user) return toSignIn('play');
  const shared = SharedRoutes();
  if (shared) return shared;
  let m: RegExpMatchArray | null;
  if (path === '/') return <Home />;
  if (path === '/browse') return <Browse />;
  if (path === '/categories') return <Categories />;
  if (path === '/queue') return <Queue />;
  if ((m = path.match(/^\/c\/([^/]+)$/))) return <Category key={m[1]} tag={dec(m[1]).toLowerCase()} />;
  if ((m = path.match(/^\/g\/([^/]+)$/))) return <Game key={m[1]} slug={dec(m[1])} />;
  if ((m = path.match(/^\/creator\/([^/]+)$/))) return <Creator key={m[1]} id={dec(m[1])} />;
  if ((m = path.match(/^\/u\/([^/]+)$/))) return <Profile key={m[1]} id={dec(m[1])} />;
  if ((m = path.match(/^\/playtest\/([a-z0-9]{6,20})$/))) return <PlaytestPage key={m[1]} code={m[1]} />;
  if (path === '/redeem') return <RedeemPage />;
  if (path === '/collections') return <CollectionsPage />;
  if (path === '/clips') return <MyClipsPage />;
  if (path === '/tv') return <BigScreenPage />;
  if ((m = path.match(/^\/clip\/(clp_[a-z0-9]{6,20})$/))) return <ClipPage key={m[1]} id={m[1]} />;
  if ((m = path.match(/^\/collections\/([a-z0-9-]{1,60})$/))) return <CollectionPage key={m[1]} slug={m[1]} />;
  if ((m = path.match(/^\/bundles\/([a-z0-9-]{1,60})$/))) return <BundlePage key={m[1]} slug={m[1]} />;
  if (path === '/jams') return <JamsPage />;
  if ((m = path.match(/^\/jams\/([a-z0-9-]{3,60})\/judge$/))) return <JamJudgePage key={m[1]} slug={m[1]} />;
  if ((m = path.match(/^\/jams\/([a-z0-9-]{3,60})$/))) return <JamPage key={m[1]} slug={m[1]} />;
  if (path === '/library') return <Library />;
  if (path === '/purchases') return <Purchases />;
  if (path === '/gifts') return <Gifts />;
  if (path === '/download') return <Download />;
  if (path === '/device') return <Device />;
  return <NotFound />;
}

function CreatorRoutes({ user }: { user: Me | null }) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const isCreatorHome = path === '/';
  const isLanding = isCreatorHome || path === '/create';
  const legacyDevice = path === '/device';
  // Every signed-in account opening creator.hearthcade.com/ goes straight to /console (free games, invited projects and
  // Workbench need no creator license); logged-out visitors see the public Creator landing page. /create stays open to everyone.
  const toConsole = isCreatorHome && !!user;
  // Only account-wide earnings and buyer messages require a creator license or prior earnings_access/has_earnings,
  // and anyone returning from an identity check (`?identity=1`) can always open `/console/earnings`.
  const isEarnings = path === '/console/earnings';
  const identityReturn = isEarnings && new URLSearchParams(loc.includes('?') ? loc.slice(loc.indexOf('?') + 1) : '').get('identity') === '1';
  const hasEarn = !!(user?.creator || user?.earnings_access || user?.has_earnings);
  const allowEarnings = isEarnings && (hasEarn || identityReturn);
  const needsLicense = !!user && !hasEarn && !allowEarnings && (path === '/console/earnings' || path === '/console/messages');
  // old addresses: /team was the list of shared projects (now on All projects), /team/:id a project's development
  // page, and invitation emails sent before stage 2 link to /projects
  const moved = path === '/team' || path === '/projects' ? '/console' : path === '/console/oauth' ? '/docs' : path.match(/^\/team\/([^/]+)$/) ? `/console/p/${path.slice(6)}/dev` : null;
  const toPlayJams = path === '/console/jams' || path.startsWith('/console/jams/');
  const needUser = needsSignIn('creator', path);
  useEffect(() => {
    if (toPlayJams) { location.replace(siteUrl('play', '/jams')); return; }
    if (needUser && !user) navigate(loginUrl(), true);
    else if (needsLicense) navigate('/license', true);
    else if (moved) navigate(moved, true);
    else if (toConsole) navigate(`/console${location.search}${location.hash}`, true);
    else if (legacyDevice) {
      const code = new URLSearchParams(location.search).get('code');
      if (code) location.replace(siteUrl('play', `/device?code=${encodeURIComponent(code)}`));
      else navigate('/console/workbench', true);
    }
  }, [toPlayJams, toConsole, legacyDevice, needsLicense, moved, needUser, user, loc]);
  if (toPlayJams) return null;
  if (needUser && !user) return toSignIn('creator');
  if (legacyDevice) return null;
  if (needsLicense) return <RouteSkeleton path="/license" site="creator" user={user} />;
  if (moved) return <RouteSkeleton path={moved} site="creator" user={user} />;
  if (toConsole) return <RouteSkeleton path="/console" site="creator" user={user} />;
  const shared = SharedRoutes();
  if (shared) return shared;
  let m: RegExpMatchArray | null;
  // a final settlement opened from its emailed link: no sign-in (src/settlement.ts)
  if ((m = path.match(/^\/settle\/([A-Za-z0-9_-]{20,100})$/))) return <Settle key={m[1]} token={m[1]} />;
  if (isLanding) return <Creators />;
  if (path === '/creator-store') return <CreatorStore />;
  if ((m = path.match(/^\/creator-store\/([^/]+)$/))) return <SkillPage key={m[1]} slug={dec(m[1])} />;
  if (path === '/docs') return <Docs />;
  if ((m = path.match(/^\/docs\/guide\/([a-z0-9-]{1,60})$/))) return <DocsGuide key={m[1]} name={m[1]} />;
  if (path === '/license') return <License />;
  if (path === '/console') return <Console />;
  if (path === '/console/earnings') return <Earnings />;
  if (path === '/console/messages') return <BuyerMessagesPage />;
  if (path === '/console/workbench' || path === '/workbench' || path === '/console/bench') return <Bench />;
  if ((m = path.match(/^\/console\/(?:p|projects)\/([^/]+)$/))) return <Project key={m[1]} id={m[1]} />;
  // one key for a project's tabs: switching tabs keeps its header and data instead of loading the page again
  if ((m = path.match(/^\/console\/p\/([^/]+)\/(selling|community)$/))) return <Project key={m[1]} id={m[1]} section={m[2] as 'selling' | 'community'} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/analytics$/))) return <Analytics key={m[1]} id={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/revenue$/))) return <Revenue key={m[1]} id={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/messages$/))) return <BuyerMessagesPage key={m[1]} project={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/(dev|team)$/))) return <TeamProject key={`${m[1]}-${m[2]}`} id={m[1]} view={m[2] as 'dev' | 'team'} />;
  return <NotFound />;
}

function AdminRoutes({ user, onLogout }: { user: Me | null; onLogout: () => void }) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const isPublic = !needsSignIn('admin', path);
  useEffect(() => { if (!isPublic && !user) navigate(loginUrl(), true); }, [isPublic, user, loc]);
  if (path === '/signup' || path === '/verify') return <ToLogin />;
  if (isPublic) return SharedRoutes() || <NotFound />;
  if (!user) return toSignIn('admin');
  if (path === '/claim-admin') return <ClaimAdmin />;
  if (user.role !== 'admin') {
    return (
      <EmptyState
        icon="shield"
        title={t('Administrator access required', '需要管理员权限')}
        action={<div className="hc-row wrap" style={{ justifyContent: 'center' }}><Button href={siteUrl('play', '/')} variant="primary">{t('Go to Play', '前往游玩站')}</Button><Button onClick={onLogout}>{t('Sign out', '退出登录')}</Button></div>}
      >
        {t('This account ({email}) does not have admin permission on HearthCade.', '当前账户（{email}）没有 HearthCade 管理员权限。', { email: user?.email || '' })}
      </EmptyState>
    );
  }
  if (path === '/account') return <Account />;
  let m: RegExpMatchArray | null;
  if (path === '/' || path === '/overview' || path === '/admin' || path === '/admin/overview') return <Admin tab="overview" />;
  if ((m = path.match(/^\/(?:admin\/)?(settings|users|games|jams|money|risk|reports|helpdesk)$/))) return <Admin tab={m[1]} />;
  return <NotFound />;
}

function App() {
  const lang = useLang();
  const site = currentSite();
  const chromeless = useChromeless();
  const path = useLocation().split('?')[0].replace(/\/+$/, '') || '/';
  const isWorkbench = site === 'creator' && (path === '/console/workbench' || path === '/workbench' || path === '/console/bench');
  const bare = isBare(path, site) || chromeless || isWorkbench;

  // Sync Key Colour site attributes vs untouched ACP Workbench shield on every route transition
  useLayoutEffect(() => {
    const r = document.documentElement;
    r.dataset.site = site;
    if (isWorkbench) {
      r.dataset.workbench = '1';
      document.body.classList.remove('pl', 'ap');
    } else {
      r.removeAttribute('data-workbench');
      document.body.classList.toggle('pl', site === 'play' && !bare);
      document.body.classList.toggle('ap', site === 'creator' || site === 'admin');
    }
    applyTheme();
  }, [site, isWorkbench, bare]);

  const [state, setState] = useState<{ user: Me | null; config: Config } | null>(null), [failed, setFailed] = useState(false);
  const [handoff, setHandoff] = useState<HandoffAccount | null>(null);
  const [toastMsg, setToast] = useState<{ msg: string; bad: boolean } | null>(null), timer = useRef(0);
  const refresh = useCallback(async () => {
    const early = firstSession; firstSession = null;
    const [cfg, me, arrivedAs] = await (early || loadSession());
    setHandoff(!me.user && arrivedAs && !handoffAnswered ? arrivedAs : null);
    setRuntimeSites(cfg.site, cfg.sites);
    setTrialRules(cfg.settings);
    // set before the state, so a navigation right after sign-in or sign-out already sees the new session
    const guestPlay = cfg.settings.require_login_to_play === false;
    setSignInGate(me.user ? null : (href) => signInFor(site, href, guestPlay));
    setState({ user: me.user, config: cfg });
    syncAccount(me.user);
    saveShell(cfg.settings.brand_name as string, me.user);
  }, []);
  const signedIn = !!state?.user;
  useEffect(() => { if (signedIn && site === 'play') void pushLanguage(); }, [lang, signedIn, site]);
  useEffect(() => { refresh().catch(() => setFailed(true)); }, [refresh]);
  useAuthSync(state ? state.user?.id || null : null, refresh);
  const signedInRef = useRef(false); signedInRef.current = signedIn;
  useEffect(() => installHandoffLinks(() => signedInRef.current), []);
  const toast = useCallback((msg: string, bad = false) => {
    setToast({ msg, bad });
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), bad ? 5200 : 2800);
  }, []);
  const first = useRef(path);
  useLayoutEffect(() => {
    if (state && path !== first.current) {
      first.current = '';
      const rawTagline = state.config.settings.tagline as string | undefined;
      const tagline = !isDefaultTagline(rawTagline)
        ? String(rawTagline)
        : site === 'creator'
          ? t('Lightweight web game publishing for solo creators', '轻量级个人创作者网页游戏发布平台')
          : site === 'admin'
            ? t('Admin', '管理后台')
            : t('Instant web games by indie creators — click and play.', '点开即玩，独立创作者的轻量网页游戏');
      document.title = `${state.config.settings.brand_name} — ${tagline}`;
    }
  }, [state, path, lang, site]);

  if (failed) {
    return (
      <div className="hc-wrap page">
        <EmptyState title={t('The site did not respond', '站点暂时无法响应')} action={<Button onClick={() => location.reload()}>{t('Reload', '刷新')}</Button>} />
      </div>
    );
  }

  const wrapWithShell = (content: ReactNode, user: Me | null, brand: string, onLogout: () => void, pending?: boolean) => {
    if (bare) return <main>{content}</main>;
    if (site === 'play') return <PlayShell user={user} brand={brand} onLogout={onLogout} pending={pending}>{content}</PlayShell>;
    return <AppWorkspaceShell site={site} user={user} brand={brand} onLogout={onLogout} pending={pending}>{content}</AppWorkspaceShell>;
  };

  if (!state) {
    const p = location.pathname.replace(/\/+$/, '') || '/', shell = readShell();
    const hint = shellUser(shell);
    // a visitor last seen signed out who opened a page that needs an account: the sign-in skeleton, not that page's
    const sk = !hint && needsSignIn(site, p, location.search) ? '/login' : p;
    return wrapWithShell(<RouteSkeleton path={sk} brand={shell.brand} site={site} user={hint} notFound={<NotFound />} />, hint, shell.brand, () => {}, true);
  }

  const logout = async () => { await api('/auth/logout', { method: 'POST' }).catch(() => {}); announceAuth(); await refresh(); navigate('/'); };
  const brand = state.config.settings.brand_name as string;
  const routes = (
    <RouteFrame>
      <Suspense fallback={<RouteSkeleton path={path} brand={brand} site={site} user={state.user} notFound={<NotFound />} />}>
        {site === 'play' ? <PlayRoutes user={state.user} /> : site === 'creator' ? <CreatorRoutes user={state.user} /> : <AdminRoutes user={state.user} onLogout={logout} />}
      </Suspense>
    </RouteFrame>
  );

  return (
    <AppCtx.Provider value={{ ...state, refresh, toast }}>
      {wrapWithShell(routes, state.user, brand, logout)}
      {handoff && !state.user && <HandoffPrompt account={handoff} onDone={(signedIn) => { handoffAnswered = true; setHandoff(null); if (signedIn) { announceAuth(); void refresh(); } }} />}
      {site === 'play' && <GuestProgressPrompt user={state.user} toast={toast} />}
      {state.user && <ConfirmHost />}
      <AskHost />
      {site !== 'admin' && <AdPrompt />}
      {!bare && site === 'play' && <SocialRoot />}
      {!bare && site === 'play' && <InstallPrompt />}
      {!bare && site === 'play' && <PadPrompt />}
      {site === 'play' && <ClipUploads />}
      {toastMsg && (
        <div className={'hc-toast' + (toastMsg.bad ? ' bad' : '')} role="status">
          <span className="ic" aria-hidden="true">{toastMsg.bad ? '!' : '✓'}</span>
          <span>{toastMsg.msg}</span>
        </div>
      )}
    </AppCtx.Provider>
  );
}

if (currentSite() === 'play') {
  startPwa();
  startPadNav();
}
// Everything the first screen needs starts now, side by side: the language, the settings and session (the app's first
// refresh takes these), and the code of the first page's skeleton. The first render waits for the language and, for at
// most 3 s, for that skeleton, so the outline shows in one go instead of an empty frame first.
const firstPath = location.pathname.replace(/\/+$/, '') || '/', firstHint = shellUser(readShell());
const firstSkeleton = warmRouteSkeleton(!firstHint && needsSignIn(currentSite(), firstPath, location.search) ? '/login' : firstPath, currentSite(), firstHint);
void Promise.all([langReady, Promise.race([firstSkeleton, new Promise((ok) => setTimeout(ok, 3000))])])
  .then(() => createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>));
