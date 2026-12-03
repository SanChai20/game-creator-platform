import { Component, lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { TOKENS_CSS } from './ui/tokens';
import './ui/ui.css';
import './app.css';
import './store.css';
import { api, AppCtx, langReady, Link, loginUrl, navigate, setTrialRules, t, useLang, useLocation, type Config, type Me } from './lib';
import { Button, EmptyState } from './ui';
import { applyTheme } from './ui/theme';
import { BrandMark, PainterlyCanvas, SilkFoldsCanvas } from './taste-fx';
import { RouteSkeleton } from './route-skeleton';
import { Sk } from './ui/skeleton';
import { fxPref, setFxPref } from './ui/fx';
import { Icon } from './ui/icons';
import { Auth, ClaimAdmin, Verify } from './pages/Auth';
import { Account } from './pages/Account';
import { adminTabs } from './pages/Admin';
import { Legal, LEGAL_DOCS, legalTitle, type LegalDoc } from './pages/Legal';
import { LangPicker, ThemeSwitch } from './prefs-ui';
import { useChromeless } from './chromeless';
import { OPERATOR } from './operator';
import { SearchBox, StoreBar } from './store';
import { announceAuth, GuestProgressPrompt, useAuthSync } from './account-sync';
import { FriendsButton, SocialRoot } from './social';
import { NotificationsButton } from './follow';
import { InstallAppLink, InstallPrompt } from './install-tip';
import { pushLanguage, startPwa } from './pwa';
import { PadPrompt } from './bigscreen';
import { startPadNav } from './gamepad';
import { ConfirmHost } from './confirm';
import { currentSite, setRuntimeSites, siteUrl, type Site } from './site';

// Pictures show a skeleton sheen until they arrive (ui.css): mark each one as it loads or fails. Load events do not
// bubble, so listen in the capture phase.
const seen = (e: Event) => { const el = e.target; if (el instanceof HTMLImageElement) el.dataset.ok = ''; };
document.addEventListener('load', seen, true); document.addEventListener('error', seen, true);

// The design tokens are defined once in ui/tokens.ts and shared with the Worker's server-rendered pages.
document.head.insertAdjacentHTML('afterbegin', `<style id="tokens">${TOKENS_CSS}</style>`);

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
const BigScreenPage = lazyNamed(() => import('./bigscreen'), 'BigScreenPage');

// Creator pages
const CreatorHome = lazyNamed(() => import('./pages/CreatorHome'), 'CreatorHome');
const Console = lazyNamed(() => import('./pages/Console'), 'Console');
const License = lazyNamed(() => import('./pages/License'), 'License');
const LicenseGate = lazyNamed(() => import('./pages/License'), 'LicenseGate');
const Project = lazyNamed(() => import('./pages/Project'), 'Project');
const Analytics = lazyNamed(() => import('./pages/Analytics'), 'Analytics');
const Team = lazyNamed(() => import('./pages/Team'), 'Team');
const TeamProject = lazyNamed(() => import('./pages/Team'), 'TeamProject');
const Earnings = lazyNamed(() => import('./pages/Earnings'), 'Earnings');
const Workbench = lazyNamed(() => import('./pages/Workbench'), 'Workbench');
const CreatorStore = lazyNamed(() => import('./pages/CreatorStore'), 'CreatorStore');
const SkillPage = lazyNamed(() => import('./pages/CreatorStore'), 'SkillPage');
const Docs = lazyNamed(() => import('./pages/Docs'), 'Docs');
const Device = lazyNamed(() => import('./pages/Device'), 'Device');

// Admin pages
const Admin = lazyNamed(() => import('./pages/Admin'), 'Admin');

/** Sign in and Create account stand alone: no top bar, store bar or footer, only the panel and a way home. */
const isBare = (path: string, site: Site) => /^\/(login|signup)\/?$/.test(path) || (site === 'play' && /^\/tv\/?$/.test(path));
/** The store's row of places shows on the front page and the catalogue pages, not on a game's page. */
const hasStoreBar = (path: string) => path === '/' || path === '/browse' || path === '/categories' || path === '/queue' || path.startsWith('/c/');
const isStore = (path: string) => path === '/' || path === '/browse' || path === '/categories' || path === '/queue' || path.startsWith('/c/') || path.startsWith('/g/') || path.startsWith('/creator/');

/** How the top bar fits its width: how many places stay in the row (the rest go under More), and whether the search
 *  box folds to a button that opens it across the bar. Measured from a hidden copy of the row. */
const SEARCH_MIN = 180, SEARCH_MIN_PHONE = 150;
function useNavFit(count: number, deps: unknown[], hasSearch = true) {
  const row = useRef<HTMLDivElement>(null), measure = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ shown: count, compact: false });
  useLayoutEffect(() => {
    const el = row.current, m = measure.current; if (!el || !m) return;
    const calc = () => {
      const cs = getComputedStyle(el), gap = parseFloat(cs.columnGap) || 0;
      const width = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const brandW = (el.querySelector('.brand') as HTMLElement | null)?.offsetWidth || 0, toolsW = (el.querySelector('.nav-tools') as HTMLElement | null)?.offsetWidth || 0;
      let next: { shown: number; compact: boolean };
      if (matchMedia('(max-width: 900px)').matches) {
        next = { shown: count, compact: hasSearch && width - brandW - toolsW - 2 * gap - 4 < SEARCH_MIN_PHONE };
      } else {
        const items = [...m.children] as HTMLElement[], more = items.pop()!, inner = parseFloat(getComputedStyle(m).columnGap) || 0;
        const ws = items.map((x) => x.getBoundingClientRect().width), lead = parseFloat(getComputedStyle(m).marginLeft) || 0;
        const links = (n: number) => ws.slice(0, n).reduce((a, b) => a + b, 0) + inner * Math.max(0, n - 1) + (n < count ? (n ? inner : 0) + more.getBoundingClientRect().width : 0);
        const base = brandW + toolsW + (hasSearch ? 3 : 2) * gap + lead;
        if (base + links(count) + (hasSearch ? SEARCH_MIN : 0) <= width) next = { shown: count, compact: false };
        else { let n = count; while (n > 0 && base + links(n) + (hasSearch ? 40 : 0) > width) n--; next = { shown: n, compact: true }; }
      }
      setFit((f) => (f.shown === next.shown && f.compact === next.compact ? f : next));
    };
    calc();
    const ro = new ResizeObserver(calc);
    ro.observe(el); ro.observe(m); el.querySelectorAll('.brand, .nav-tools').forEach((x) => ro.observe(x));
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, hasSearch, ...deps]);
  return { row, measure, ...fit };
}

/** The header's shape from the last visit (signed in or not, maker/admin), kept so the header drawn before the session
 *  arrives has the same items as the one after it. Nothing personal: no name, no email. */
type Shell = { brand: string; signed: boolean; maker: boolean; admin: boolean };
const SHELL_KEY = 'gcp.shell';
function readShell(): Shell {
  const none: Shell = { brand: 'HearthCade', signed: false, maker: false, admin: false };
  try { return { ...none, ...JSON.parse(localStorage.getItem(SHELL_KEY) || '{}') }; } catch { return none; }
}
function saveShell(brand: string, user: Me | null) {
  try { localStorage.setItem(SHELL_KEY, JSON.stringify({ brand, signed: !!user, maker: !!user?.makes_games, admin: user?.role === 'admin' } satisfies Shell)); } catch { /* private mode */ }
}
const shellUser = (s: Shell) => (s.signed ? { id: '', email: '', name: '', role: s.admin ? 'admin' : 'user', makes_games: s.maker } as Me : null);

interface NavPlace { to: string; label: string; on: boolean }

function useNavDropdowns(loc: string) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null);
  const [moreOpen, setMoreOpen] = useState(false), moreRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false), searchRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); setMoreOpen(false); setSearchOpen(false); }, [loc]);
  useEffect(() => {
    const f = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!ref.current?.contains(n)) setOpen(false);
      if (!moreRef.current?.contains(n)) setMoreOpen(false);
      if (!searchRef.current?.contains(n)) setSearchOpen(false);
    };
    addEventListener('mousedown', f); return () => removeEventListener('mousedown', f);
  }, []);
  return { open, setOpen, ref, moreOpen, setMoreOpen, moreRef, searchOpen, setSearchOpen, searchRef };
}

function AccountMenu({ user, pending, onLogout, site, open, setOpen, menuRef }: {
  user: Me | null; pending?: boolean; onLogout: () => void; site: Site;
  open: boolean; setOpen: (v: boolean) => void; menuRef: React.RefObject<HTMLDivElement | null>;
}) {
  const loc = useLocation(), path = loc.split('?')[0], onAuth = path === '/login' || path === '/signup', keep = onAuth && loc.includes('?') ? loc.slice(loc.indexOf('?')) : '';
  if (user && pending) return <Sk kind="dot" className="sk-round" w={36} h={36} />;
  if (!user) {
    return (
      <>
        <Link to={onAuth ? '/login' + keep : loginUrl()} className="nl nav-signin">{t('Sign in', '登录')}</Link>
        {site !== 'admin' && <Button to={'/signup' + keep} variant="primary" size="sm" className="nav-join">{t('Join', '注册')}</Button>}
      </>
    );
  }
  return (
    <div className="menu" ref={menuRef}>
      <button className="avatar" onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} aria-label={t('Account menu', '账户菜单')}>{user.name.slice(0, 1).toUpperCase()}</button>
      {open && (
        <div className="pop pop-acct" role="menu">
          <div className="who"><b className="clip">{user.name}</b><div className="mute clip fs-sm">{user.email}</div></div>
          {site === 'play' && (
            <>
              <span className="pop-h is-play">{t('Playing', '游玩')}</span>
              <Link to={`/u/${encodeURIComponent(user.id)}`}>{t('Your profile', '我的资料')}</Link>
              <Link to="/library">{t('Library', '游戏库')}</Link>
              <Link to="/purchases">{t('Purchases and refunds', '购买记录与退款')}</Link>
              <Link to="/gifts">{t('Gifts', '礼物')}</Link>
              <Link to="/clips">{t('Your clips', '我的片段')}</Link>
              <Link to="/collections">{t('Your lists', '我的清单')}</Link>
              <Link to="/redeem">{t('Redeem a key', '兑换激活码')}</Link>
              <span className="pop-h is-create">{t('Creating', '创作')}</span>
              {user.makes_games
                ? <><a href={siteUrl('creator', '/console/workbench')}>{t('Web Workbench', '网页工作台')}</a><a href={siteUrl('creator', '/console')}>{t('Console', '控制台')}</a><a href={siteUrl('creator', '/console/earnings')}>{t('Earnings', '收益')}</a></>
                : <><a href={siteUrl('creator', '/')}>{t('Start creating', '开始创作')}</a><a href={siteUrl('creator', '/console/workbench')}>{t('Web Workbench', '网页工作台')}</a></>}
              <a href={siteUrl('creator', '/team')}>{t('Team projects', '团队项目')}</a>
            </>
          )}
          {site === 'creator' && (
            <>
              <span className="pop-h is-create">{t('Creating', '创作')}</span>
              {user.makes_games
                ? <><Link to="/console">{t('Console', '控制台')}</Link><Link to="/console/workbench">{t('Workbench', '工作台')}</Link><Link to="/console/earnings">{t('Earnings', '收益')}</Link></>
                : <Link to="/license">{t('Get License', '获取许可')}</Link>}
              <Link to="/team">{t('Team projects', '团队项目')}</Link>
              <Link to="/creator-store">{t('Creator Store', '创作者商店')}</Link>
              <span className="pop-h is-play">{t('Playing', '游玩')}</span>
              <a href={siteUrl('play', '/')}>{t('Open HearthCade Play', '前往游玩站')}</a>
              <a href={siteUrl('play', '/library')}>{t('Library', '游戏库')}</a>
            </>
          )}
          {site === 'admin' && (
            <>
              <span className="pop-h is-admin">{t('Admin', '管理')}</span>
              <Link to="/">{t('Overview', '概览')}</Link>
              <Link to="/settings">{t('Settings', '参数设置')}</Link>
              <a href={siteUrl('play', '/')}>{t('Play', '游玩')}</a>
              <a href={siteUrl('creator', '/')}>{t('Creator', '创作')}</a>
            </>
          )}
          <span className="pop-sep" role="separator" />
          <Link to="/account">{t('Account settings', '账户设置')}</Link>
          <button onClick={onLogout}>{t('Sign out', '退出登录')}</button>
        </div>
      )}
    </div>
  );
}

/** Play header (`hearthcade.com`): store navigation, search, Create shortcut, alerts/friends, account. */
function PlayNav({ user, brand, onLogout, pending }: { user: Me | null; brand: string; onLogout: () => void; pending?: boolean }) {
  const loc = useLocation(), lang = useLang(), path = loc.split('?')[0];
  const dd = useNavDropdowns(loc);
  const places: NavPlace[] = [
    { to: '/', label: t('Store', '商店'), on: isStore(path) },
    ...(user ? [{ to: '/library', label: t('Library', '游戏库'), on: path.startsWith('/library') }] : []),
    { to: '/jams', label: t('Events', '活动'), on: path.startsWith('/jams') },
  ];
  const fit = useNavFit(places.length, [lang, user?.id], true);
  const inRow = places.slice(0, fit.shown), folded = places.slice(fit.shown);
  const compact = fit.compact, showSearch = !compact || dd.searchOpen;
  useEffect(() => {
    if (!compact || dd.searchOpen) return;
    const f = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)))) return;
      e.preventDefault(); dd.setSearchOpen(true);
    };
    addEventListener('keydown', f); return () => removeEventListener('keydown', f);
  }, [compact, dd.searchOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!compact) dd.setSearchOpen(false); }, [compact]); // eslint-disable-line react-hooks/exhaustive-deps
  const onAuth = path === '/login' || path === '/signup', keep = onAuth && loc.includes('?') ? loc.slice(loc.indexOf('?')) : '';
  return (
    <>
      <header className="nav nav--play">
        <div className="wrap nav-in" ref={fit.row}>
          <Link to="/" className="brand" aria-label={brand}><BrandMark site="play" /><span>{brand}</span></Link>
          <nav className="nav-links" aria-label={t('Main', '主导航')}>
            {inRow.map((p) => <Link key={p.to} to={p.to} className={'nl' + (p.on ? ' on' : '')}>{p.label}</Link>)}
            {folded.length > 0 && (
              <div className="menu nav-more" ref={dd.moreRef}>
                <button type="button" className={'nl' + (folded.some((p) => p.on) ? ' on' : '')} onClick={() => dd.setMoreOpen(!dd.moreOpen)} aria-haspopup="menu" aria-expanded={dd.moreOpen}>{t('More', '更多')}<i className="caret" aria-hidden="true" /></button>
                {dd.moreOpen && <div className="pop" role="menu">{folded.map((p) => <Link key={p.to} to={p.to} className={p.on ? 'on' : ''}>{p.label}</Link>)}</div>}
              </div>
            )}
          </nav>
          <div className="nav-measure" ref={fit.measure} aria-hidden="true">
            {places.map((p) => <span key={p.to} className="nl">{p.label}</span>)}
            <span className="nl">{t('More', '更多')}<i className="caret" /></span>
          </div>
          <div className={'nav-search' + (compact ? ' tight' : '') + (dd.searchOpen ? ' open' : '')} ref={dd.searchRef}
            onKeyDown={(e) => { if (e.key === 'Escape' && dd.searchOpen) dd.setSearchOpen(false); }}>
            {showSearch ? <SearchBox hotkey autoFocus={dd.searchOpen} /> : (
              <button type="button" className="icon-btn" onClick={() => dd.setSearchOpen(true)} aria-label={t('Search games', '搜索游戏')} title={t('Search games', '搜索游戏')}>
                <svg className="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="M13 13l4.5 4.5" /></svg>
              </button>
            )}
            {dd.searchOpen && <button type="button" className="icon-btn nav-search-x" onClick={() => dd.setSearchOpen(false)} aria-label={t('Close', '关闭')}>×</button>}
          </div>
          <div className="nav-tools">
            {user && (pending ? <span className="icon-btn" aria-hidden="true"><Sk kind="dot" className="sk-round" w={20} h={20} /></span> : <NotificationsButton />)}
            {user && (pending ? <span className="icon-btn" aria-hidden="true"><Sk kind="dot" className="sk-round" w={20} h={20} /></span> : <FriendsButton />)}
            <ThemeSwitch />
            <LangPicker short />
            <AccountMenu user={user} pending={pending} onLogout={onLogout} site="play" open={dd.open} setOpen={dd.setOpen} menuRef={dd.ref} />
          </div>
        </div>
      </header>
      <nav className="tabbar" aria-label={t('Main', '主导航')}>
        <Link to="/" className={path === '/' || path.startsWith('/g/') ? 'on' : ''}><Icon kind="store" /><span>{t('Store', '商店')}</span></Link>
        <Link to="/categories" className={path === '/categories' || path === '/browse' || path.startsWith('/c/') ? 'on' : ''}><Icon kind="grid" /><span>{t('Categories', '分类')}</span></Link>
        {user && <Link to="/library" className={path === '/library' ? 'on' : ''}><Icon kind="shelf" /><span>{t('Library', '游戏库')}</span></Link>}
        <Link to="/jams" className={path.startsWith('/jams') ? 'on' : ''}><Icon kind="spark" /><span>{t('Events', '活动')}</span></Link>
        {user ? <Link to="/account" className={path === '/account' ? 'on' : ''}><Icon kind="user" /><span>{t('Account', '账户')}</span></Link>
          : <Link to={onAuth ? '/login' + keep : loginUrl()} className={onAuth ? 'on' : ''}><Icon kind="user" /><span>{t('Sign in', '登录')}</span></Link>}
      </nav>
    </>
  );
}

/** Creator single-row header (`creator.hearthcade.com`): matches Play's header layout with NO second row. */
function CreatorNav({ user, brand, onLogout, pending }: { user: Me | null; brand: string; onLogout: () => void; pending?: boolean }) {
  const loc = useLocation(), lang = useLang(), path = loc.split('?')[0];
  const dd = useNavDropdowns(loc);
  const maker = !!user?.makes_games;
  const places: NavPlace[] = [
    { to: '/console/workbench', label: t('Workbench', '工作台'), on: path === '/console/workbench' || path === '/workbench' },
    { to: '/console', label: t('Console', '控制台'), on: path === '/console' || path.startsWith('/console/p') || path.startsWith('/console/projects') },
    { to: '/creator-store', label: t('Creator Store', '创作者商店'), on: path.startsWith('/creator-store') },
    { to: '/docs', label: t('Docs', '文档'), on: path.startsWith('/docs') },
    ...(maker ? [
      { to: '/team', label: t('Team projects', '团队项目'), on: path === '/team' || path.startsWith('/team/') },
      { to: '/console/earnings', label: t('Earnings', '收益'), on: path === '/console/earnings' },
    ] : user ? [
      { to: '/team', label: t('Team projects', '团队项目'), on: path === '/team' || path.startsWith('/team/') },
      { to: '/license', label: t('Creator license', '创作者许可证'), on: path === '/license' },
    ] : []),
  ];
  const fit = useNavFit(places.length, [lang, user?.id, maker], false);
  const inRow = places.slice(0, fit.shown), folded = places.slice(fit.shown);
  const onAuth = path === '/login' || path === '/signup', keep = onAuth && loc.includes('?') ? loc.slice(loc.indexOf('?')) : '';
  return (
    <>
      <header className="nav nav--centre">
        <div className="wrap nav-in no-search" ref={fit.row}>
          <Link to="/" className="brand" aria-label={brand}><BrandMark site="creator" /><span>{brand}</span><em className="brand-sub">{t('Creator', '创作者')}</em></Link>
          <nav className="nav-links" aria-label={t('Creator pages', '创作者页面')}>
            {inRow.map((p) => <Link key={p.to} to={p.to} className={'nl' + (p.on ? ' on' : '')}>{p.label}</Link>)}
            {folded.length > 0 && (
              <div className="menu nav-more" ref={dd.moreRef}>
                <button type="button" className={'nl' + (folded.some((p) => p.on) ? ' on' : '')} onClick={() => dd.setMoreOpen(!dd.moreOpen)} aria-haspopup="menu" aria-expanded={dd.moreOpen}>{t('More', '更多')}<i className="caret" aria-hidden="true" /></button>
                {dd.moreOpen && <div className="pop" role="menu">{folded.map((p) => <Link key={p.to} to={p.to} className={p.on ? 'on' : ''}>{p.label}</Link>)}</div>}
              </div>
            )}
          </nav>
          <div className="nav-measure" ref={fit.measure} aria-hidden="true">
            {places.map((p) => <span key={p.to} className="nl">{p.label}</span>)}
            <span className="nl">{t('More', '更多')}<i className="caret" /></span>
          </div>
          <div className="nav-tools">
            <ThemeSwitch />
            <LangPicker short />
            <AccountMenu user={user} pending={pending} onLogout={onLogout} site="creator" open={dd.open} setOpen={dd.setOpen} menuRef={dd.ref} />
          </div>
        </div>
      </header>
      <nav className="tabbar" aria-label={t('Creator pages', '创作者页面')}>
        <Link to="/" className={path === '/' || path === '/create' ? 'on' : ''}><Icon kind="spark" /><span>{t('Create', '创作')}</span></Link>
        <Link to="/console/workbench" className={path === '/console/workbench' || path === '/workbench' ? 'on' : ''}><Icon kind="wand" /><span>{t('Workbench', '工作台')}</span></Link>
        <Link to="/console" className={path === '/console' || path.startsWith('/console/p') ? 'on' : ''}><Icon kind="desk" /><span>{t('Console', '控制台')}</span></Link>
        <Link to="/docs" className={path.startsWith('/docs') ? 'on' : ''}><Icon kind="book" /><span>{t('Docs', '文档')}</span></Link>
        {user ? <Link to="/account" className={path === '/account' ? 'on' : ''}><Icon kind="user" /><span>{t('Account', '账户')}</span></Link>
          : <Link to={onAuth ? '/login' + keep : loginUrl()} className={onAuth ? 'on' : ''}><Icon kind="user" /><span>{t('Sign in', '登录')}</span></Link>}
      </nav>
    </>
  );
}

/** Admin single-row header (`admin.hearthcade.com`). */
function AdminNav({ user, brand, onLogout, pending }: { user: Me | null; brand: string; onLogout: () => void; pending?: boolean }) {
  const loc = useLocation(), lang = useLang(), path = loc.split('?')[0];
  const dd = useNavDropdowns(loc);
  const activeTab = path === '/' || path === '/admin' ? 'overview' : (path.match(/^\/(?:admin\/)?([a-z]+)/)?.[1] || 'overview');
  const places: NavPlace[] = user?.role === 'admin'
    ? adminTabs().map(([k, label]) => ({ to: k === 'overview' ? '/' : `/${k}`, label, on: activeTab === k && path !== '/account' }))
    : [];
  const fit = useNavFit(places.length, [lang, user?.id, user?.role], false);
  const inRow = places.slice(0, fit.shown), folded = places.slice(fit.shown);
  return (
    <>
      <header className="nav">
        <div className="wrap nav-in no-search" ref={fit.row}>
          <Link to="/" className="brand" aria-label={brand}><BrandMark site="admin" /><span>{brand}</span><em className="nav-admin-tag">{t('Admin', '管理')}</em></Link>
          <nav className="nav-links" aria-label={t('Admin pages', '管理页面')}>
            {inRow.map((p) => <Link key={p.to} to={p.to} className={'nl' + (p.on ? ' on' : '')}>{p.label}</Link>)}
            {folded.length > 0 && (
              <div className="menu nav-more" ref={dd.moreRef}>
                <button type="button" className={'nl' + (folded.some((p) => p.on) ? ' on' : '')} onClick={() => dd.setMoreOpen(!dd.moreOpen)} aria-haspopup="menu" aria-expanded={dd.moreOpen}>{t('More', '更多')}<i className="caret" aria-hidden="true" /></button>
                {dd.moreOpen && <div className="pop" role="menu">{folded.map((p) => <Link key={p.to} to={p.to} className={p.on ? 'on' : ''}>{p.label}</Link>)}</div>}
              </div>
            )}
          </nav>
          <div className="nav-measure" ref={fit.measure} aria-hidden="true">
            {places.map((p) => <span key={p.to} className="nl">{p.label}</span>)}
            <span className="nl">{t('More', '更多')}<i className="caret" /></span>
          </div>
          <div className="nav-tools">
            <a href={siteUrl('play', '/')} className="nav-ext"><Icon kind="pad" /><span>{t('Play', '游玩')}</span></a>
            <a href={siteUrl('creator', '/')} className="nav-ext"><Icon kind="wand" /><span>{t('Create', '创作')}</span></a>
            <ThemeSwitch />
            <LangPicker short />
            <AccountMenu user={user} pending={pending} onLogout={onLogout} site="admin" open={dd.open} setOpen={dd.setOpen} menuRef={dd.ref} />
          </div>
        </div>
      </header>
      {user?.role === 'admin' && (
        <nav className="tabbar" aria-label={t('Admin pages', '管理页面')}>
          <Link to="/" className={activeTab === 'overview' ? 'on' : ''}><Icon kind="shield" /><span>{t('Overview', '概览')}</span></Link>
          <Link to="/users" className={activeTab === 'users' ? 'on' : ''}><Icon kind="user" /><span>{t('Users', '用户')}</span></Link>
          <Link to="/games" className={activeTab === 'games' ? 'on' : ''}><Icon kind="grid" /><span>{t('Games', '游戏')}</span></Link>
          <Link to="/money" className={activeTab === 'money' ? 'on' : ''}><Icon kind="desk" /><span>{t('Money', '资金')}</span></Link>
          <Link to="/reports" className={activeTab === 'reports' ? 'on' : ''}><Icon kind="list" /><span>{t('Reports', '举报')}</span></Link>
        </nav>
      )}
    </>
  );
}

/**
 * The header and the bar under it (the store's category bar on Play) stick to the top together.
 * Their height goes to --top-h, so sticky side panels and anchored sections sit below both.
 */
function TopStack({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current, root = document.documentElement;
    if (!el) return;
    const set = () => root.style.setProperty('--top-h', `${Math.round(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set); ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--top-h'); };
  }, []);
  return <div className="topstack" ref={ref}>{children}</div>;
}

/** Each page enters like a new level: the wrapper is keyed on the path, so its entrance animation replays. */
function RouteFrame({ children }: { children: ReactNode }) {
  const path = useLocation().split('?')[0];
  return <div className="route" key={path}><RouteGuard>{children}</RouteGuard></div>;
}
class RouteGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e: unknown) { console.error('page failed', e); }
  render() {
    if (!this.state.failed) return this.props.children;
    const site = currentSite();
    return <div className="wrap page"><EmptyState title={t('Something went wrong.', '出了点问题。')} action={<Button to="/" variant="primary">{site === 'creator' ? t('Back to Creator', '返回创作中心') : site === 'admin' ? t('Back to overview', '返回概览') : t('Back to the store', '返回商店')}</Button>} /></div>;
  }
}
const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** Turns the effects on or off for this browser (on by default). Off leaves the plain CSS look. */
function FxToggle() {
  const [on, setOn] = useState(fxPref() === 'on');
  return <button className="tool-btn" aria-pressed={on} onClick={() => { const v = on ? 'off' : 'on'; setFxPref(v); setOn(v === 'on'); }}>{t('Effects', '特效')}: {on ? t('on', '开') : t('off', '关')}</button>;
}

function NotFound() {
  const site = currentSite();
  return (
    <div className="wrap nf">
      <div className="nf-art ink">
        {site === 'creator' ? <PainterlyCanvas /> : <SilkFoldsCanvas paused />}
        <span className="nf-big" aria-hidden="true">404</span>
      </div>
      <h1>{t('Game over for this page', '这个页面不存在')}</h1>
      <p className="mute">{site === 'play' ? t('It does not exist, or it moved. The games are still here.', '它不存在或已被移动，但游戏都还在。') : t('It does not exist, or it moved.', '它不存在或已被移动。')}</p>
      {site === 'play' && <SearchBox />}
      <div className="row wrapx" style={{ justifyContent: 'center' }}>
        {site === 'play' && <><Button to="/" variant="primary">{t('Back to the store', '返回商店')}</Button><Button to="/categories">{t('Browse categories', '浏览分类')}</Button></>}
        {site === 'creator' && <><Button to="/" variant="primary">{t('Back to Creator', '返回创作中心')}</Button><Button to="/docs">{t('Read the docs', '阅读文档')}</Button></>}
        {site === 'admin' && <Button to="/" variant="primary">{t('Back to overview', '返回概览')}</Button>}
      </div>
    </div>
  );
}

function ToLogin() { useEffect(() => navigate('/login', true), []); return null; }
function ToCreatorHome() { useEffect(() => navigate('/', true), []); return null; }

function SharedRoutes() {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  let m: RegExpMatchArray | null;
  if (path === '/login' || path === '/signup') return <Auth mode={path === '/login' ? 'login' : 'signup'} tools={<><ThemeSwitch /><LangPicker short /></>} />;
  if (path === '/verify') return <Verify />;
  if (path === '/forgot' || path === '/reset') return <ToLogin />;
  if (path === '/account') return <Account />;
  if (path === '/legal') return <Legal doc="terms" />;
  if ((m = path.match(/^\/legal\/([a-z]+)$/)) && (LEGAL_DOCS as string[]).includes(m[1])) return <Legal doc={m[1] as LegalDoc} />;
  return null;
}

function PlayRoutes({ user }: { user: Me | null }) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const needUser = path === '/library' || path === '/purchases' || path === '/gifts' || path === '/clips' || path === '/device' || path === '/account';
  useEffect(() => { if (needUser && !user) navigate(loginUrl(), true); }, [needUser, user, loc]);
  if (needUser && !user) return <RouteSkeleton path={path} site="play" />;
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
  const needUser = path === '/license' || path.startsWith('/console') || path === '/workbench' || path === '/device' || path === '/account' || path === '/team' || path.startsWith('/team/');
  useEffect(() => { if (needUser && !user) navigate(loginUrl(), true); }, [needUser, user, loc]);
  if (needUser && !user) return <RouteSkeleton path={path} site="creator" />;
  const shared = SharedRoutes();
  if (shared) return shared;
  let m: RegExpMatchArray | null;
  if (path === '/') return <CreatorHome />;
  if (path === '/create') return <ToCreatorHome />;
  if (path === '/creator-store') return <CreatorStore />;
  if ((m = path.match(/^\/creator-store\/([^/]+)$/))) return <SkillPage key={m[1]} slug={dec(m[1])} />;
  if (path === '/docs') return <Docs />;
  if (path === '/license') return <License />;
  if (path === '/device') return <Device />;
  if (path === '/team') return <Team />;
  if ((m = path.match(/^\/team\/([^/]+)$/))) return <TeamProject key={m[1]} id={dec(m[1])} />;
  if ((path.startsWith('/console') || path === '/workbench') && !user!.creator) return <LicenseGate />;
  if (path === '/console') return <Console />;
  if (path === '/console/earnings') return <Earnings />;
  if (path === '/console/workbench' || path === '/workbench') return <Workbench />;
  if ((m = path.match(/^\/console\/(?:p|projects)\/([^/]+)$/))) return <Project key={m[1]} id={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/(selling|community)$/))) return <Project key={m[1] + m[2]} id={m[1]} section={m[2] as 'selling' | 'community'} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/analytics$/))) return <Analytics key={m[1]} id={m[1]} />;
  if ((m = path.match(/^\/console\/p\/([^/]+)\/team$/))) return <TeamProject key={m[1]} id={m[1]} inConsole />;
  return <NotFound />;
}

function AdminRoutes({ user, onLogout }: { user: Me | null; onLogout: () => void }) {
  const loc = useLocation(), path = loc.split('?')[0].replace(/\/+$/, '') || '/';
  const isPublic = path === '/login' || path === '/signup' || path === '/verify' || path === '/forgot' || path === '/reset' || path === '/legal' || path.startsWith('/legal/');
  useEffect(() => { if (!isPublic && !user) navigate(loginUrl(), true); }, [isPublic, user, loc]);
  if (path === '/signup' || path === '/verify') return <ToLogin />;
  if (isPublic) return SharedRoutes() || <NotFound />;
  if (!user) return <RouteSkeleton path={path} site="admin" />;
  if (path === '/claim-admin') return <ClaimAdmin />;
  if (user.role !== 'admin') {
    return (
      <div className="wrap page">
        <EmptyState
          title={t('Administrator access required', '需要管理员权限')}
          action={<><Button href={siteUrl('play', '/')} variant="primary">{t('Go to Play', '前往游玩站')}</Button><Button onClick={onLogout}>{t('Sign out', '退出登录')}</Button></>}
        >{t('This account ({email}) does not have admin permission on HearthCade.', '当前账户（{email}）没有 HearthCade 管理员权限。', { email: user?.email || '' })}</EmptyState>
      </div>
    );
  }
  if (path === '/account') return <Account />;
  let m: RegExpMatchArray | null;
  if (path === '/' || path === '/overview' || path === '/admin' || path === '/admin/overview') return <Admin tab="overview" />;
  if ((m = path.match(/^\/(?:admin\/)?(settings|users|games|money|reports)$/))) return <Admin tab={m[1]} />;
  return <NotFound />;
}

function linkOperator(text: string) {
  const [before, ...rest] = text.split(OPERATOR.name);
  return rest.length ? <>{before}<a href={OPERATOR.url} target="_blank" rel="noreferrer">{OPERATOR.name}</a>{rest.join(OPERATOR.name)}</> : text;
}

/** Taste Skill closing architecture:
 *  - Play (`hearthcade.com`): `close-word` + `footer-statement` (lit sky statement ground in Night, deep ink in Day)
 *  - Creator (`creator.hearthcade.com`): `close-word` + `footer-dark` (inverted obsidian ground with full-width wordmark) */
function SiteFooter({
  site, brand, cols, tools, cta,
}: {
  site: 'play' | 'creator';
  brand: string;
  cols: { heading: string; links: ReactNode }[];
  tools: ReactNode;
  cta?: ReactNode;
}) {
  const cls = site === 'play' ? 'foot foot-statement' : 'foot foot-dark ink';
  return (
    <footer className={cls}>
      <div className="wrap">
        {cta && <div className="ts-close">{cta}</div>}
        <div className="ts-foot-grid">
          <div className="foot-brand">
            <Link to="/" className="brand">
              <BrandMark site={site} />
              <span>{brand}</span>
              {site === 'creator' && <em className="brand-sub">{t('Creator', '创作者')}</em>}
            </Link>
            <p className="foot-op">{linkOperator(t('{brand} is developed and operated by {op}.', '{brand} 由 {op} 开发和运营。', { brand, op: OPERATOR.name }))}</p>
            <div className="foot-tools">{tools}</div>
          </div>
          <div className="ts-foot-cols">
            {cols.map((col) => (
              <div className="ts-foot-col" key={col.heading}>
                <span className="ts-foot-h">{col.heading}</span>
                <nav aria-label={col.heading}>{col.links}</nav>
              </div>
            ))}
            <div className="ts-foot-col">
              <span className="ts-foot-h">{t('Legal', '法律信息')}</span>
              <nav aria-label={t('Legal', '法律信息')}>
                {LEGAL_DOCS.map((d) => <Link key={d} to={`/legal/${d}`}>{legalTitle(d)}</Link>)}
                <a href={`mailto:${OPERATOR.contactEmail}`}>{t('Contact ({email})', '联系我们（{email}）', { email: OPERATOR.contactEmail })}</a>
              </nav>
            </div>
          </div>
        </div>
        <div className="ts-close-word" aria-hidden="true">{brand}</div>
        <div className="ts-foot-meta">
          <span className="foot-copy">{linkOperator(t('© {year} {op}. All rights reserved.', '© {year} {op}。保留所有权利。', { year: new Date().getFullYear(), op: OPERATOR.name }))}</span>
          <span className="foot-site-mark">
            {site === 'play'
              ? <a href={siteUrl('creator', '/')} className="foot-go">{t('Open HearthCade Creator', '前往创作站')} <em aria-hidden="true">→</em></a>
              : <a href={siteUrl('play', '/')} className="foot-go">{t('Open HearthCade Play', '前往游玩站')} <em aria-hidden="true">→</em></a>}
          </span>
        </div>
      </div>
    </footer>
  );
}

function PlayFooter({ brand }: { brand: string; tagline: string }) {
  const home = (useLocation().split('?')[0] || '/') === '/';
  const go = <a href={siteUrl('creator', '/')} className="btn btn-primary">{t('Open HearthCade Creator', '前往创作站')} <span aria-hidden="true">→</span></a>;
  return (
    <SiteFooter
      site="play"
      brand={brand}
      cta={home ? (
        <>
          <div className="ts-close-copy">
            <span className="ts-close-k">{t('Creator Studio', '创作者工作室')}</span>
            <b>{t('Make a web game of your own', '创作你的网页游戏')}</b>
          </div>
          {go}
        </>
      ) : undefined}
      cols={[
        {
          heading: t('Store', '商店'),
          links: (
            <>
              <Link to="/browse">{t('All games', '全部游戏')}</Link>
              <Link to="/categories">{t('Categories', '分类')}</Link>
              <Link to="/queue">{t('Discovery queue', '探索队列')}</Link>
              <Link to="/collections">{t('Lists', '清单')}</Link>
              <Link to="/jams">{t('Jams and festivals', '游戏创作节与游戏节')}</Link>
            </>
          ),
        },
        {
          heading: t('Platform', '平台'),
          links: (
            <>
              <Link to="/tv">{t('Big screen', '大屏模式')}</Link>
              <Link to="/redeem">{t('Redeem a key', '兑换激活码')}</Link>
              <Link to="/download">{t('Get the app', '下载应用')}</Link>
              <a href={siteUrl('creator', '/docs')}>{t('Docs', '文档')}</a>
              <a href="/guides/platform-contract.md" target="_blank" rel="noreferrer">{t('Platform contract', '平台约定')}</a>
            </>
          ),
        },
      ]}
      tools={<><InstallAppLink /><FxToggle /></>}
    />
  );
}

function CreatorFooter({ brand }: { brand: string; tagline: string }) {
  const home = (useLocation().split('?')[0] || '/') === '/';
  return (
    <SiteFooter
      site="creator"
      brand={brand}
      cta={home ? (
        <>
          <div className="ts-close-copy">
            <span className="ts-close-k">{t('Web Workbench', '网页工作台')}</span>
            <b>{t('Start creating', '开始创作')}</b>
          </div>
          <div className="ts-close-act">
            <Button to="/console/workbench" variant="primary">{t('Open Web Workbench', '打开网页工作台')}</Button>
            <Button to="/docs">{t('Read the docs', '阅读文档')}</Button>
          </div>
        </>
      ) : undefined}
      cols={[
        {
          heading: t('Creating', '创作'),
          links: (
            <>
              <Link to="/console/workbench">{t('Workbench', '工作台')}</Link>
              <Link to="/console">{t('Console', '控制台')}</Link>
              <Link to="/console/earnings">{t('Earnings', '收益')}</Link>
              <Link to="/team">{t('Team projects', '团队项目')}</Link>
              <Link to="/license">{t('Creator license', '创作者许可证')}</Link>
            </>
          ),
        },
        {
          heading: t('Resources', '资源'),
          links: (
            <>
              <Link to="/creator-store">{t('Creator Store', '创作者商店')}</Link>
              <Link to="/docs#engines">{t('Game engines', '游戏引擎')}</Link>
              <Link to="/docs#cli">{t('Command line', '命令行')}</Link>
              <a href="/guides/platform-contract.md" target="_blank" rel="noreferrer">{t('Platform contract', '平台约定')}</a>
            </>
          ),
        },
      ]}
      tools={<FxToggle />}
    />
  );
}

function AdminFooter({ brand }: { brand: string }) {
  return (
    <footer className="foot ink"><div className="wrap">
      <div className="foot-note" style={{ marginTop: 0, borderTop: 0, paddingTop: 0 }}>
        <div className="foot-legal">
          <span>{brand} · {t('Admin', '管理后台')}</span>
          <span className="foot-links"><a href={siteUrl('play', '/')}>{t('Play', '游玩')}</a><a href={siteUrl('creator', '/')}>{t('Create', '创作')}</a><Link to="/legal/terms">{legalTitle('terms')}</Link><Link to="/legal/privacy">{legalTitle('privacy')}</Link></span>
        </div>
        <span className="foot-tools"><ThemeSwitch label /><LangPicker /></span>
      </div>
    </div></footer>
  );
}

function App() {
  const lang = useLang();
  const site = currentSite();
  const chromeless = useChromeless();
  const path = useLocation().split('?')[0].replace(/\/+$/, '') || '/';
  const isWorkbench = site === 'creator' && (path === '/console/workbench' || path === '/workbench');
  const bare = isBare(path, site) || chromeless;
  // Sync Taste Skill origin tokens vs untouched ACP Workbench shield on every route/site transition
  useLayoutEffect(() => {
    const r = document.documentElement;
    r.dataset.site = site;
    if (isWorkbench) {
      r.dataset.workbench = '1';
      r.removeAttribute('data-type');
      r.removeAttribute('data-radius');
      r.removeAttribute('data-buttons');
      r.removeAttribute('data-ground');
    } else {
      r.removeAttribute('data-workbench');
      r.dataset.type = site === 'creator' ? 'instrument' : 'anybody';
      r.dataset.radius = site === 'creator' ? 'sharp' : 'soft';
      r.dataset.buttons = site === 'creator' ? 'pill' : 'solid';
      r.dataset.ground = site === 'creator' ? 'painting' : 'sky';
    }
    applyTheme();
  }, [site, isWorkbench]);
  const [state, setState] = useState<{ user: Me | null; config: Config } | null>(null), [failed, setFailed] = useState(false);
  const [toastMsg, setToast] = useState<{ msg: string; bad: boolean } | null>(null), timer = useRef(0);
  const refresh = useCallback(async () => {
    const [cfg, me] = await Promise.all([api<Config>('/config'), api<{ user: Me | null }>('/me')]);
    setRuntimeSites(cfg.site, cfg.sites);
    setTrialRules(cfg.settings); setState({ user: me.user, config: cfg }); saveShell(cfg.settings.brand_name as string, me.user);
  }, []);
  const signedIn = !!state?.user;
  useEffect(() => { if (signedIn && site === 'play') void pushLanguage(); }, [lang, signedIn, site]);
  useEffect(() => { refresh().catch(() => setFailed(true)); }, [refresh]);
  useAuthSync(state ? state.user?.id || null : null, refresh);
  const toast = useCallback((msg: string, bad = false) => { setToast({ msg, bad }); clearTimeout(timer.current); timer.current = window.setTimeout(() => setToast(null), bad ? 5200 : 2600); }, []);
  const first = useRef(path);
  useLayoutEffect(() => { if (state && path !== first.current) { first.current = ''; document.title = `${state.config.settings.brand_name} — ${state.config.settings.tagline}`; } }, [state, path]);

  if (failed) return <div className="wrap page"><EmptyState title={t('The site did not respond', '站点暂时无法响应')} action={<Button onClick={() => location.reload()}>{t('Reload', '刷新')}</Button>} /></div>;
  if (!state) {
    const p = location.pathname.replace(/\/+$/, '') || '/', shell = readShell();
    if (bare) return <main><RouteSkeleton path={p} brand={shell.brand} site={site} /></main>;
    const hint = shellUser(shell);
    return (
      <>
        <TopStack>
          {site === 'play' && <PlayNav user={hint} brand={shell.brand} onLogout={() => {}} pending />}
          {site === 'creator' && <CreatorNav user={hint} brand={shell.brand} onLogout={() => {}} pending />}
          {site === 'admin' && <AdminNav user={hint} brand={shell.brand} onLogout={() => {}} pending />}
        </TopStack>
        {site === 'play' && hasStoreBar(p) && <StoreBar />}
        <main><RouteSkeleton path={p} brand={shell.brand} site={site} /></main>
      </>
    );
  }
  const logout = async () => { await api('/auth/logout', { method: 'POST' }).catch(() => {}); announceAuth(); await refresh(); navigate('/'); };
  const brand = state.config.settings.brand_name as string;
  return (
    <AppCtx.Provider value={{ ...state, refresh, toast }}>
      {!bare && (
        <TopStack>
          {site === 'play' && <PlayNav user={state.user} brand={brand} onLogout={logout} />}
          {site === 'creator' && <CreatorNav user={state.user} brand={brand} onLogout={logout} />}
          {site === 'admin' && <AdminNav user={state.user} brand={brand} onLogout={logout} />}
        </TopStack>
      )}
      {!bare && site === 'play' && hasStoreBar(path) && <StoreBar />}
      <main>
        <RouteFrame>
          <Suspense fallback={<RouteSkeleton path={path} brand={brand} site={site} />}>
            {site === 'play' ? <PlayRoutes user={state.user} /> : site === 'creator' ? <CreatorRoutes user={state.user} /> : <AdminRoutes user={state.user} onLogout={logout} />}
          </Suspense>
        </RouteFrame>
      </main>
      {!bare && (
        site === 'play' ? <PlayFooter brand={brand} tagline={state.config.settings.tagline as string} />
          : site === 'creator' ? <CreatorFooter brand={brand} tagline={state.config.settings.tagline as string} />
          : <AdminFooter brand={brand} />
      )}
      {site === 'play' && <GuestProgressPrompt user={state.user} toast={toast} />}
      {state.user && <ConfirmHost />}
      {!bare && site === 'play' && <SocialRoot />}
      {!bare && site === 'play' && <InstallPrompt />}
      {!bare && site === 'play' && <PadPrompt />}
      {toastMsg && <div className={'toast' + (toastMsg.bad ? ' bad' : '')} role="status">{toastMsg.msg}</div>}
    </AppCtx.Provider>
  );
}

if (currentSite() === 'play') {
  startPwa();
  startPadNav();
}
void langReady.then(() => createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>));
