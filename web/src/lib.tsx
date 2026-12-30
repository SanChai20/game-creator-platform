// Shared plumbing for the web app: language, API client, a tiny router, session state and small components.
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type AnchorHTMLAttributes, type CSSProperties, type MouseEvent, type ReactNode, type Ref } from 'react';
import { Button, Notice } from './ui/components';
import { detectLang, langTag, matchLang, type Lang } from './i18n/langs';
import { offeredListings, pickListing } from './languages';
import { hue as tone } from './ui/tokens';
import { coverFit, keyStyle, rememberKeyColors } from './ui/keycolor';
import { Icon } from './ui/icons';
import { deviceKind } from './device-kind';
import { currentSite, resolveAppTarget, sharedCookieAttr, siteOrigins, type RuntimeSites, type Site } from './site';
import { CoverMotion } from './cover-motion';
import { dataStateOnError, isDataStale } from './ux-helpers';
import { CURRENCY, DEFAULT_TRIAL_MAX_MINUTES, effectiveTrialMinutes, isSaleActive, type SaleInfo } from '../../src/contracts/commerce.ts';
import { isPrivatePath } from '../../src/seo';
// Components that used to live here; kept as re-exports so existing imports keep working. New code imports from './ui'.
export { Bars, Code, Modal, Spinner, StatusBadge } from './ui/components';

// ---- language ---------------------------------------------------------------------------------
// Six languages. Call sites carry English and 简体中文 inline: t('Play', '游玩'). The other four (繁體中文, 日本語, 한국어,
// Español) live in i18n/<code>.json keyed by the English string and load only when picked. Strings that arrive from the
// Worker in English (admin setting labels and groups) are translated with tr(), from the same files plus i18n/zh.json.
// The same English word can mean two things ('Copy' a link, a 'Copy' of a game): a key 'English|简体中文' picks one.
// Placeholders: t('Page {page} of {pages}', '第 {page} / {pages} 页', { page, pages }). `npm test` fails on any string
// that is missing from a language, so new strings get translated when they are added.
export { LANGS } from './i18n/langs';
export type { Lang };
const langCookieName = (() => {
  try {
    return typeof location !== 'undefined' && /(?:^|\.)(?:(?:creator|admin)-)?sandbox\./i.test(location.hostname)
      ? 'gcp_sbx_lang'
      : 'gcp_lang';
  } catch { return 'gcp_lang'; }
})();
const urlLang = (() => { try { return matchLang(new URLSearchParams(location.search).get('lang')); } catch { return null; } })();
const stored = (() => { try { return matchLang(localStorage.getItem('gcp.lang')); } catch { return null; } })();
const cookieLang = (() => {
  try {
    const re = new RegExp(`(?:^|;\\s*)${langCookieName}=([^;]+)`, 'g');
    let m: RegExpExecArray | null, last: string | null = null;
    while ((m = re.exec(document.cookie)) !== null) last = m[1];
    return matchLang(last);
  } catch { return null; }
})();
let lang: Lang = urlLang || stored || cookieLang || detectLang(navigator.languages?.length ? navigator.languages : [navigator.language]);
let dict: Record<string, string> = {};
const DICTS: Record<Exclude<Lang, 'en'>, () => Promise<{ default: Record<string, string> }>> = {
  zh: () => import('./i18n/zh.json'), 'zh-TW': () => import('./i18n/zh-TW.json'), ja: () => import('./i18n/ja.json'), ko: () => import('./i18n/ko.json'), es: () => import('./i18n/es.json'),
};
// Each site's own part of a language file (scripts/i18n-sites.mjs writes them before every build): the store does not
// wait for the Creator and admin sites' words. A deployment on one address serves every site's pages, so it loads the
// whole file, as does a build without the split. 简体中文 is in the code; its file only translates the admin settings.
const SITE_DICTS = import.meta.glob<{ default: Record<string, string> }>('./i18n/sites/*.json');
const loadDict = async (l: Lang) => {
  const site = currentSite(), split = siteOrigins().split;
  if (l === 'en' || (l === 'zh' && split && site !== 'admin')) return {};
  const from = (split && SITE_DICTS[`./i18n/sites/${l}.${site}.json`]) || DICTS[l];
  return (await from().catch(() => ({ default: {} }))).default;
};
const langSubs = new Set<() => void>();
const fill = (s: string, vars?: Record<string, string | number>) => (vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s);
/** Pick the string for the current language. English and 简体中文 are given here; the others come from i18n/<lang>.json. */
export const t = (en: string, zh: string, vars?: Record<string, string | number>) =>
  fill(lang === 'en' ? en : lang === 'zh' ? zh : dict[`${en}|${zh}`] ?? dict[en] ?? (lang === 'zh-TW' ? zh : en), vars);
/** Translate a string that arrives in English from the Worker (admin setting labels, groups and options). */
export const tr = (en: string, vars?: Record<string, string | number>) => fill(lang === 'en' ? en : dict[en] ?? en, vars);
/** The current language's BCP 47 tag, for Intl formatters. */
export const locale = () => langTag(lang);
/** Country codes as names in the reader's language, sorted (codes where the browser cannot name them). */
export function countryOptions(codes: readonly string[]): [string, string][] {
  let dn: Intl.DisplayNames | null = null;
  try { dn = new Intl.DisplayNames([locale()], { type: 'region' }); } catch { /* older browser: codes only */ }
  return codes.map((c): [string, string] => [c, dn?.of(c) || c]).sort((a, b) => a[1].localeCompare(b[1], locale()));
}
export const countryName = (c?: string | null) => (c ? countryOptions([c])[0][1] : '—');
export const getLang = () => lang;
/** A creator's note in the reader's language when they gave one (notes_i18n), else as written. 繁體中文 falls back to 简体. */
export const localNote = (notes: string, i18n?: Partial<Record<string, string>>) => i18n?.[lang] || (lang === 'zh-TW' ? i18n?.zh : undefined) || notes;
const apply = (l: Lang) => {
  document.documentElement.lang = langTag(l);
  try { document.cookie = `${langCookieName}=${l}; ${sharedCookieAttr()}; max-age=31536000`; } catch { /* sandboxed */ }
};
/** Loads the language once, before the first render, so nothing flashes in English. */
export const langReady = loadDict(lang).then((d) => { dict = d; apply(lang); });
export async function setLang(l: Lang) {
  const d = await loadDict(l);
  lang = l; dict = d;
  try { localStorage.setItem('gcp.lang', l); } catch { /* private mode */ }
  apply(l); langSubs.forEach((f) => f());
}
/** Calls f after each language change. */
export const onLang = (f: () => void) => { langSubs.add(f); return () => { langSubs.delete(f); }; };
/** The language this browser picked itself (menu, cookie or ?lang=), or null while it follows the device. */
export const chosenLang = (): Lang | null => urlLang || stored || cookieLang;
export const useLang = () => useSyncExternalStore((f) => { langSubs.add(f); return () => langSubs.delete(f); }, getLang);

/** An amount of money in the reader's language. US dollars are HearthCade's only business currency (docs/connect-usd.md):
 *  every price, share and balance is whole cents, so `usd(1000)` is $10.00. `money` formats a payment provider's evidence
 *  and old records in their own currency (a buyer's local charge, a sale in pounds from before the switch). */
const fmts = new Map<string, Intl.NumberFormat>();
export function money(minor: number, currency = CURRENCY): string {
  const c = String(currency || CURRENCY).toUpperCase(), key = `${locale()}|${c}`;
  let f = fmts.get(key);
  if (!f) { try { f = new Intl.NumberFormat(locale(), { style: 'currency', currency: c }); } catch { f = new Intl.NumberFormat(locale(), { style: 'currency', currency: 'USD' }); } fmts.set(key, f); }
  const exp = f.resolvedOptions().maximumFractionDigits ?? 2, v = Math.round(Number(minor) || 0);
  return `${v < 0 ? '−' : ''}${f.format(Math.abs(v) / 10 ** exp)}`;
}
export const usd = (cents: number) => money(cents, CURRENCY);
export const price = (cents: number) => (cents > 0 ? usd(cents) : t('Free', '免费'));
/** A limited-time sale on a game card: the regular price (struck through), the percent off and when it ends. */
export type { SaleInfo };
/** A sale still running in this browser's clock (a cached card can outlive its sale by a few seconds). */
export const saleOn = (g: { sale?: SaleInfo | null }) => isSaleActive(g);
/** What a buyer pays now: during a sale, the regular price struck through, then the sale price. */
export function PriceTag({ g, className }: { g: { price_cents: number; sale?: SaleInfo | null }; className?: string }) {
  const sale = saleOn(g);
  if (!sale) return <span className={className}>{price(g.price_cents)}</span>;
  return (
    <span className={(className ? className + ' ' : '') + 'on-sale'}>
      <s className="was" aria-hidden="true">{usd(sale.regular_cents)}</s>
      <span className="sr-only">{t('On sale: {price}, was {was}', '特价：{price}，原价 {was}', { price: usd(g.price_cents), was: usd(sale.regular_cents) })}</span>
      <span aria-hidden="true">{usd(g.price_cents)}</span>
    </span>
  );
}
/** The percent-off flag on a sale. */
export const SaleTag = ({ g }: { g: { sale?: SaleInfo | null } }) => { const sale = saleOn(g); return sale ? <span className="sale-tag">−{sale.percent_off}%</span> : null; };
/** When a sale ends, in words: "Sale ends in 3 hours", "Sale ends Nov 29". */
export function saleEnds(endsAt: number) {
  const left = endsAt - Date.now(), h = Math.ceil(left / 3_600_000);
  if (left <= 0) return t('Sale ended', '特价已结束');
  if (h <= 1) return t('Sale ends in under an hour', '特价不到 1 小时后结束');
  if (h < 48) return t('Sale ends in {hours} hours', '特价 {hours} 小时后结束', { hours: h });
  return t('Sale ends {date}', '特价截至 {date}', { date: dateTime(endsAt) });
}
// Free trials of paid games. The platform can switch them off or cap their length; the app learns that from /config.
let trialRules = { on: true, max: DEFAULT_TRIAL_MAX_MINUTES };
export function setTrialRules(s: Record<string, unknown>) { trialRules = { on: s.trials_enabled !== false, max: Number(s.trial_max_minutes) || DEFAULT_TRIAL_MAX_MINUTES }; }
/** Minutes of free trial a game offers (0 for none, and always 0 for a free game). */
export const trialOf = (g: { price_cents: number; trial_minutes?: number }) => effectiveTrialMinutes(g, { enabled: trialRules.on, max_minutes: trialRules.max });
/** "Free trial · 30 min", or the short form "30 min trial" for tight spots. */
export const trialLabel = (mins: number, short = false) => (short ? t('{n} min trial', '试玩 {n} 分钟', { n: mins }) : t('Free trial · {n} min', '免费试玩 · {n} 分钟', { n: mins }));
/** m:ss for a countdown. */
export const clock = (sec: number) => { const s = Math.max(0, Math.ceil(sec)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export const num = (n: number) => new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n || 0);
/** A number with its unit, singular or plural in English. */
export const count = (n: number, one: string, many: string, zh: string) => { const word = n === 1 ? one : many; return `${num(n)} ${t(word, zh)}`; };
export const date = (ms: number | null | undefined) => (ms ? new Intl.DateTimeFormat(locale(), { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(ms)) : '—');
export const dateTime = (ms: number | null | undefined) => (ms ? new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms)) : '—');
export function ago(ms: number | null | undefined) {
  if (!ms) return '—';
  const s = Math.max(1, Math.round((Date.now() - ms) / 1000)), rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
  if (s < 60) return rtf.format(-s, 'second'); if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour'); if (s < 86400 * 30) return rtf.format(-Math.round(s / 86400), 'day');
  return date(ms);
}
export const bytes = (n: number) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? Math.round(n / 1024) + ' KB' : (n || 0) + ' B');
export const playTime = (seconds: number) => { const m = Math.round((seconds || 0) / 60); return m >= 120 ? `${num(m / 60)} ${t('h', '小时')}` : `${num(m)} ${t('min', '分钟')}`; };

// ---- API --------------------------------------------------------------------------------------
export class ApiError extends Error {
  /** field errors of a form, by field key */
  fields?: { path: string; message: string }[];
  constructor(msg: string, public status: number, public code?: string, public hint?: string, public key?: string, public params?: Record<string, string>) { super(msg); }
}
/** An error response's message in the reader's language: the Worker sends a key and params (src/error-catalog.js) that
 * web/src/errors.ts translates, loaded only when something fails. Its English text when the key is unknown. */
const USD_ERROR_KEYS = new Set(['projects.paid_game_must_cost', 'sales.sale_price_must_least', 'sales.sale_must_take_least', 'settings.license_price_min', 'skills.paid_build_skill_costs']);
export async function errorMessage(j: { error?: string; key?: string; params?: Record<string, string> }, status: number): Promise<string> {
  if (j.key && (lang !== 'en' || USD_ERROR_KEYS.has(j.key))) { const m = await import('./errors').then((x) => x.errorText(j.key!, j.params), () => null); if (m) return m; }
  return j.error || `${t('Request failed', '请求失败')} (${status})`;
}
/** Opens the "Confirm it is you" dialog (src/confirm.tsx ConfirmHost) and says whether it was given. */
let confirmHandler: null | ((mode?: 'mfa', hint?: string) => Promise<boolean>) = null;
export const setConfirmHandler = (fn: (mode?: 'mfa', hint?: string) => Promise<boolean>) => { confirmHandler = fn; };
/** The store's lists are of the games made for this kind of device (a computer-only game is not offered on a phone). */
const storeDevice = (() => { try { return deviceKind(); } catch { return 'desktop'; } })();
export function forDevice(path: string, device: string = storeDevice): string {
  if (device === 'desktop' || !/^\/(games|home)(\?|$)/.test(path)) return path;
  return path + (path.includes('?') ? '&' : '?') + 'device=' + device;
}
export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; confirmed?: boolean } = {}): Promise<T> {
  let r: Response, j: any;
  // "busy" (503): the platform's database is taking a rush of players. Wait a moment and try again, a little longer each
  // time and at a slightly different moment for each player, so the rush spreads out instead of failing.
  for (let attempt = 0; ; attempt++) {
    // a network failure says so in the player's language, not with the browser's own text (audit L12)
    r = await fetch('/api' + forDevice(path), {
      method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), credentials: 'same-origin',
      headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }).catch(() => { throw new ApiError(t('Could not reach the server. Check your connection and try again.', '无法连接服务器。请检查网络后重试。'), 0, 'network'); });
    j = await r.json().catch(() => ({}));
    if (r.ok) rememberKeyColors(j);
    if (r.status !== 503 || j.code !== 'busy' || attempt >= 4) break;
    await new Promise((ok) => setTimeout(ok, (500 << attempt) * (0.5 + Math.random())));
  }
  // a sensitive change asks for a fresh proof it is the owner: once given, the same request is sent again
  if (r.status === 403 && (j.code === 'confirm_required' || j.code === 'mfa_required') && confirmHandler && !opts.confirmed) {
    // the selling account and email changes need a second factor (payments v7.5 §3.2): the dialog then offers only a passkey or the
    // authenticator app
    if (await confirmHandler(j.code === 'mfa_required' ? 'mfa' : undefined, j.hint)) return api<T>(path, { ...opts, confirmed: true });
    throw new ApiError(t('Not confirmed. Nothing was changed.', '未确认，未做任何更改。'), 403, 'not_confirmed');
  }
  if (!r.ok) { const e = new ApiError(await errorMessage(j, r.status), r.status, j.code, j.hint, j.key, j.params); if (Array.isArray(j.fields)) e.fields = j.fields; throw e; }
  if ((opts.method || (opts.body !== undefined ? 'POST' : 'GET')) !== 'GET') apiWrites.forEach((f) => f(path));
  return j as T;
}
/** Told the path of every change that succeeded (the admin console reads its to-do counts again after one). */
const apiWrites = new Set<(path: string) => void>();
export function onApiWrite(f: (path: string) => void) { apiWrites.add(f); return () => { apiWrites.delete(f); }; }
export function useData<T = any>(path: string | null) {
  // `of` is the path the data was loaded for: after the path changes (a filter, a page, a search) the old data stays in
  // `data` while loading so callers can size skeletons, and `stale` says it is not this path's. If the new path fails,
  // error wins over stale so callers show <Fail retry={reload} /> instead of an infinite skeleton.
  const [state, set] = useState<{ data: T | null; error: ApiError | null; loading: boolean; of: string | null }>({ data: null, error: null, loading: !!path, of: null });
  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!path) return Promise.resolve();
    const n = ++seq.current;
    set((s) => ({ ...s, error: null, loading: true }));
    return api<T>(path).then(
      (data) => { if (n === seq.current) set({ data, error: null, loading: false, of: path }); },
      (error) => { if (n === seq.current) set((s) => dataStateOnError(s, path, error)); },
    );
  }, [path]);
  useEffect(() => {
    if (!path) { seq.current++; set((s) => ({ ...s, error: null, loading: false })); return; }
    void reload();
  }, [reload, path]);
  const { of, ...rest } = state;
  return { ...rest, stale: isDataStale(state, path), reload };
}

// ---- router -----------------------------------------------------------------------------------
const navSubs = new Set<() => void>();
// The page the visitor was on before this one, in this tab: sign-in's Close goes back there instead of to a page that
// would only send a signed-out visitor straight back to sign-in.
let prevPage: string | null = null, curPage = typeof location === 'undefined' ? '' : location.pathname + location.search;
navSubs.add(() => { const now = location.pathname + location.search; if (now !== curPage) { prevPage = curPage; curPage = now; } });
export const previousPage = () => prevPage;
// A page can name what it shows (a skill's game) for the last breadcrumb, which the shell cannot know from the path.
let pageCrumb: string | null = null;
const crumbSubs = new Set<() => void>();
export function setPageCrumb(label: string | null) { if (label !== pageCrumb) { pageCrumb = label; crumbSubs.forEach((f) => f()); } }
export const usePageCrumb = () => useSyncExternalStore((f) => { crumbSubs.add(f); return () => crumbSubs.delete(f); }, () => pageCrumb);
// A page that plays a game needing threads is cross-origin isolated (src/index.ts withIsolation), and an isolated page
// can frame only isolated games and load only its own files. So the app never stays isolated past that page: leaving it
// loads the next page afresh, with the headers it has.
const isolatedAt = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ? location.pathname : null;
if (isolatedAt) try { sessionStorage.removeItem('gcp.isolate.' + isolatedAt); } catch { /* private mode */ }
window.addEventListener('popstate', () => {
  if (isolatedAt && location.pathname !== isolatedAt) { location.reload(); return; }
  navSubs.forEach((f) => f());
});
/** Set once the session is known (main.tsx): given a same-site href, the sign-in page to open instead, or null. A
    signed-out visitor who follows a link to something that needs an account lands on sign-in directly. */
let signInGate: ((href: string) => string | null) | null = null;
export function setSignInGate(gate: ((href: string) => string | null) | null) { signInGate = gate; }
const gated = (href: string) => (signInGate && !/^\/(login|signup)(\?|$)/.test(href) && signInGate(href)) || href;
export function navigate(to: string, replace = false) {
  const target = resolveAppTarget(to), { external } = target, href = external ? target.href : gated(target.href);
  if (external) { if (replace) location.replace(href); else location.assign(href); return; }
  if (href === location.pathname + location.search) return;
  const samePath = href.split('?')[0] === location.pathname;
  if (isolatedAt && !samePath) { if (replace) location.replace(href); else location.assign(href); return; }
  history[replace ? 'replaceState' : 'pushState'](null, '', href); navSubs.forEach((f) => f());
  if (!replace && !samePath) window.scrollTo(0, 0);
}
/** For a game that needs threads (the game's `isolated`): when this page is not cross-origin isolated yet (it was reached
    inside the app, not loaded), it loads itself again, so the platform sends the headers. True when it does: the caller
    stops there. Once per page, so a browser that cannot isolate still gets to try the game. */
export function needsIsolation(isolated: boolean | undefined): boolean {
  if (!isolated || (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) return false;
  const key = 'gcp.isolate.' + location.pathname;
  try { if (sessionStorage.getItem(key)) return false; sessionStorage.setItem(key, '1'); } catch { return false; }
  location.assign(location.href);
  return true;
}
export function useIsolation(isolated: boolean | undefined) {
  useEffect(() => { needsIsolation(isolated); }, [isolated]);
}
export const useLocation = () => useSyncExternalStore((f) => { navSubs.add(f); return () => navSubs.delete(f); }, () => location.pathname + location.search);
export const query = () => new URLSearchParams(location.search);
/** True when `href` points to a private/disallowed HearthCade route (used to add `rel="nofollow"` for crawlers). */
export function isPrivateHref(href: string): boolean {
  if (!href) return false;
  if (href.startsWith('/')) return isPrivatePath(href);
  if (/^https?:\/\//i.test(href)) {
    try {
      const u = new URL(href);
      const s = siteOrigins();
      const own = u.origin === s.play || u.origin === s.creator || (!!s.admin && u.origin === s.admin)
        || (typeof location !== 'undefined' && u.origin === location.origin);
      return own && isPrivatePath(u.pathname);
    } catch {
      return false;
    }
  }
  return false;
}

export function mergeRel(rel: string | undefined, token: string): string {
  if (!rel) return token;
  return new RegExp(`(?:^|\\s)${token}(?:\\s|$)`, 'i').test(rel) ? rel : `${rel} ${token}`;
}

type LinkProps = { to: string; className?: string; children: ReactNode; onClick?: () => void; title?: string; scroll?: boolean; ref?: Ref<HTMLAnchorElement> } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick' | 'className' | 'title' | 'children'>;
/** An in-app link (automatically uses a full navigation when `to` belongs to another HearthCade subdomain). */
export function Link({ to, className, children, onClick, title, scroll, ref, rel, ...rest }: LinkProps) {
  const target = resolveAppTarget(to), { external } = target, href = external ? target.href : gated(target.href);
  const go = (e: MouseEvent) => {
    if (external) { onClick?.(); return; }
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault(); onClick?.(); navigate(href); if (scroll) window.scrollTo(0, 0);
  };
  const finalRel = isPrivateHref(href) ? mergeRel(rel, 'nofollow') : rel;
  return <a ref={ref} href={href} className={className} onClick={go} title={title} rel={finalRel} {...rest}>{children}</a>;
}

// ---- session ----------------------------------------------------------------------------------
/** A creator license (src/license.ts). `creator` on Me is true only while it is valid. */
export interface License { active: boolean; plan: 'term' | 'lifetime' | null; until: number | null; since: number | null; expired: boolean }
/** makes_games: also a creator (a creator license or games of their own). earnings_access: active creator license, a selling account, sales already made, or an official cash prize award. */
export interface Me { id: string; email: string; name: string; role: string; creator: boolean; license: License; makes_games?: boolean; earnings_access?: boolean; has_earnings?: boolean; has_jam_pass?: boolean; team?: boolean; seller_ready: boolean; two_factor?: boolean; prefs?: { lang: string | null; theme: string | null } }
export interface Config { settings: Record<string, any>; payments: boolean; ads_choice?: boolean; turnstile_site_key?: string | null; mcp_url: string; origin: string; site?: Site; sites?: RuntimeSites }
export interface AppState { user: Me | null; config: Config; refresh: () => Promise<void>; toast: (msg: string, bad?: boolean) => void }
export const AppCtx = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(AppCtx);
export const loginUrl = (next = location.pathname + location.search) => `/login?next=${encodeURIComponent(next)}`;

// ---- small components -------------------------------------------------------------------------
export const Star = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.6l2.6 5.4 5.9.8-4.3 4.1 1 5.9L10 15l-5.2 2.8 1-5.9L1.5 7.8l5.9-.8z" /></svg>;
export function Stars({ rating, count }: { rating: number | null; count?: number }) {
  if (rating == null) return <span className="dim">{t('No ratings yet', '暂无评分')}</span>;
  return <span className="stars"><Star />{rating.toFixed(1)}{count != null && <span className="mute" style={{ fontWeight: 450 }}>({num(count)})</span>}</span>;
}
export function Fail({ error, retry }: { error: ApiError; retry?: () => void }) {
  return <Notice tone="bad" role="alert" actions={retry && <Button size="sm" onClick={retry}>{t('Try again', '重试')}</Button>}>{error.message}{error.hint ? ` ${error.hint}` : ''}</Notice>;
}
/** The last `days` calendar days as YYYY-MM-DD (UTC), oldest first, filled from rows keyed by day. */
export function series<T extends { day: string }>(rows: T[], days: number, pick: (r: T) => number) {
  const by = new Map(rows.map((r) => [r.day, r])), out: { label: string; value: number }[] = [];
  for (let i = days - 1; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), r = by.get(d); out.push({ label: d, value: r ? pick(r) : 0 }); }
  return out;
}
/** Deterministic cover art for games that have no screenshot yet: two flat tones and a sun, so every card still looks like its own thing. */
export function artStyle(seed: string): CSSProperties {
  let h = 2166136261; for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); } h >>>= 0;
  const a = h % 360, b = (a + 28 + ((h >> 9) % 40)) % 360, x = 18 + ((h >> 4) % 64), y = 22 + ((h >> 13) % 40), cut = 38 + ((h >> 17) % 30), tilt = 100 + ((h >> 21) % 50);
  return { background: `radial-gradient(circle at ${x}% ${y}%, hsl(${a} 95% 88%) 0 11%, transparent 11.4%), linear-gradient(${tilt}deg, hsl(${a} 78% 62%) 0 ${cut}%, hsl(${b} 62% 44%) ${cut}.3% ${cut + 22}%, hsl(${b} 52% 26%) ${cut + 22}.3%)` };
}
export interface GameJamBadge { award_id: string; jam_slug: string; jam_title: string; official: boolean; rank: number | null; badge_key: string; label: string; label_i18n?: Record<string, string> }
export interface GameCard { id: string; slug: string; title: string; tagline: string; tags: string[]; cover: string | null; portrait?: string | null; cover_video?: string | null; lang?: string; i18n?: ListingI18n; price_cents: number; sale?: SaleInfo | null; trial_minutes?: number; plays: number; minutes: number; rating: number | null; rating_count: number; author: string; author_id?: string; featured: boolean; published_at: number | null; status: string; playing?: number; age?: number | null; mature?: string[]; pick?: 'featured' | 'trending' | 'rising' | 'new' | 'gem' | 'free' | 'more'; coming_soon?: { release_note: string | null; wishlists?: number } | null; jam_badges?: GameJamBadge[] }
/** How rare a game is as a collectible: earned from ratings and plays (featured games are Legendary). */
export type Rarity = 'common' | 'rare' | 'epic' | 'legendary';
export function rarity(g: Pick<GameCard, 'rating' | 'rating_count' | 'plays' | 'featured'>): Rarity {
  const r = g.rating_count >= 3 ? g.rating ?? 0 : 0;
  if (g.featured || (r >= 4.8 && g.rating_count >= 100)) return 'legendary';
  if ((r >= 4.5 && g.rating_count >= 20) || g.plays >= 10000) return 'epic';
  if (r >= 4 || g.plays >= 500) return 'rare';
  return 'common';
}
export const RARITY: Record<Rarity, { color: string; foil: number; name: () => string }> = {
  common: { color: 'var(--text-3)', foil: 0.1, name: () => t('Common', '普通') },
  rare: { color: tone.lilac, foil: 0.3, name: () => t('Rare', '稀有') },
  epic: { color: 'var(--accent)', foil: 0.6, name: () => t('Epic', '史诗') },
  legendary: { color: tone.gold, foil: 1, name: () => t('Legendary', '传说') },
};
export const rarityHint = () => t('Rarity is earned from ratings and plays.', '稀有度由评分和游玩次数决定。');

/** A hue for a genre, stable for its name: every category has its own colour across the store. */
export function genreHue(tag: string) {
  let h = 2166136261; for (let i = 0; i < tag.length; i++) { h ^= tag.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 360;
}
/** A genre's name: the platform genres are translated, free tags are shown as written. */
export const genreName = (tag: string): string => {
  if (!tag) return '';
  const known: Record<string, () => string> = {
    action: () => t('Action', '动作'), adventure: () => t('Adventure', '冒险'), arcade: () => t('Arcade', '街机'), board: () => t('Board', '桌游'), card: () => t('Card', '卡牌'),
    casual: () => t('Casual', '休闲'), fighting: () => t('Fighting', '格斗'), idle: () => t('Idle', '放置'), music: () => t('Music and rhythm', '音乐节奏'), platformer: () => t('Platformer', '平台跳跃'),
    puzzle: () => t('Puzzle', '解谜'), racing: () => t('Racing', '竞速'), rpg: () => t('RPG', '角色扮演'), roguelike: () => t('Roguelike', 'Roguelike'), sandbox: () => t('Sandbox', '沙盒'),
    shooter: () => t('Shooter', '射击'), simulation: () => t('Simulation', '模拟'), sports: () => t('Sports', '体育'), strategy: () => t('Strategy', '策略'), survival: () => t('Survival', '生存'),
    'tower-defense': () => t('Tower defense', '塔防'), word: () => t('Word and trivia', '文字与问答'), horror: () => t('Horror', '恐怖'), educational: () => t('Educational', '教育'),
    // the platform tag list (web/src/tags.ts)
    multiplayer: () => t('Multiplayer', '多人'), 'co-op': () => t('Co-op', '合作'), pvp: () => t('Player versus player', '玩家对战'), 'local-multiplayer': () => t('Local multiplayer', '本地多人'), asynchronous: () => t('Asynchronous play', '异步对战'),
    fantasy: () => t('Fantasy', '奇幻'), 'sci-fi': () => t('Sci-fi', '科幻'), space: () => t('Space', '太空'), cyberpunk: () => t('Cyberpunk', '赛博朋克'),
    steampunk: () => t('Steampunk', '蒸汽朋克'), 'post-apocalyptic': () => t('Post-apocalyptic', '末日废土'), medieval: () => t('Medieval', '中世纪'), historical: () => t('Historical', '历史'),
    mythology: () => t('Mythology', '神话'), military: () => t('Military', '军事'), western: () => t('Western', '西部'), pirates: () => t('Pirates', '海盗'),
    ninja: () => t('Ninjas and samurai', '忍者与武士'), superheroes: () => t('Superheroes', '超级英雄'), zombies: () => t('Zombies', '僵尸'), monsters: () => t('Monsters', '怪物'),
    dinosaurs: () => t('Dinosaurs', '恐龙'), animals: () => t('Animals', '动物'), robots: () => t('Robots', '机器人'), aliens: () => t('Aliens', '外星人'), magic: () => t('Magic', '魔法'),
    nature: () => t('Nature', '自然'), ocean: () => t('Ocean', '海洋'), farming: () => t('Farming', '农场'), cooking: () => t('Cooking', '烹饪'), city: () => t('City', '城市'),
    school: () => t('School', '校园'), detective: () => t('Detective', '侦探'), mystery: () => t('Mystery', '悬疑'), dungeon: () => t('Dungeons', '地牢'),
    vehicles: () => t('Vehicles', '载具'), relaxing: () => t('Relaxing', '放松'), cozy: () => t('Cozy', '温馨'), cute: () => t('Cute', '可爱'), funny: () => t('Funny', '搞笑'),
    wholesome: () => t('Wholesome', '治愈'), 'family-friendly': () => t('Family friendly', '适合全家'), dark: () => t('Dark', '黑暗'), atmospheric: () => t('Atmospheric', '氛围感'),
    spooky: () => t('Spooky', '阴森'), emotional: () => t('Emotional', '感人'), 'story-rich': () => t('Story rich', '剧情丰富'), 'fast-paced': () => t('Fast paced', '快节奏'),
    challenging: () => t('Challenging', '高难度'), competitive: () => t('Competitive', '竞技'), satisfying: () => t('Satisfying', '解压'), physics: () => t('Physics', '物理'),
    procedural: () => t('Procedural generation', '程序生成'), crafting: () => t('Crafting', '制作'), building: () => t('Building', '建造'), 'base-building': () => t('Base building', '基地建设'),
    exploration: () => t('Exploration', '探索'), 'open-world': () => t('Open world', '开放世界'), stealth: () => t('Stealth', '潜行'), 'turn-based': () => t('Turn based', '回合制'),
    'real-time': () => t('Real time', '即时'), 'deck-building': () => t('Deck building', '卡组构筑'), 'match-3': () => t('Match 3', '三消'), 'hidden-object': () => t('Hidden object', '找东西'),
    endless: () => t('Endless', '无尽'), 'bullet-hell': () => t('Bullet hell', '弹幕'), 'hack-and-slash': () => t('Hack and slash', '砍杀'), 'twin-stick': () => t('Twin stick', '双摇杆'),
    metroidvania: () => t('Metroidvania', '类银河战士恶魔城'), 'point-and-click': () => t('Point and click', '点击冒险'), management: () => t('Management', '经营管理'),
    tycoon: () => t('Tycoon', '大亨'), trading: () => t('Trading', '交易'), collecting: () => t('Collecting', '收集'), upgrades: () => t('Upgrades', '升级'), loot: () => t('Loot', '战利品'),
    permadeath: () => t('Permadeath', '永久死亡'), 'boss-fights': () => t('Boss fights', '首领战'), 'level-editor': () => t('Level editor', '关卡编辑器'),
    'choices-matter': () => t('Choices matter', '选择影响剧情'), 'character-customization': () => t('Character customization', '角色定制'), tactics: () => t('Tactics', '战术'),
    'auto-battler': () => t('Auto battler', '自走棋'), merge: () => t('Merge', '合成'), logic: () => t('Logic', '逻辑'), minigames: () => t('Minigames', '小游戏合集'),
    typing: () => t('Typing', '打字'), drawing: () => t('Drawing', '绘画'), math: () => t('Math', '数学'), 'one-button': () => t('One button', '单键操作'),
    'short-sessions': () => t('Short sessions', '碎片时间'), 'pixel-art': () => t('Pixel art', '像素'), 'low-poly': () => t('Low poly', '低多边形'), voxel: () => t('Voxel', '体素'),
    'hand-drawn': () => t('Hand drawn', '手绘'), cartoon: () => t('Cartoon', '卡通'), realistic: () => t('Realistic', '写实'), minimalist: () => t('Minimalist', '极简'),
    retro: () => t('Retro', '复古'), neon: () => t('Neon', '霓虹'), '2d': () => t('2D', '2D'), '3d': () => t('3D', '3D'), isometric: () => t('Isometric', '等距视角'),
    'top-down': () => t('Top down', '俯视'), 'side-view': () => t('Side view', '横版'), 'first-person': () => t('First person', '第一人称'), 'third-person': () => t('Third person', '第三人称'),
  };
  return known[tag]?.() ?? tag.charAt(0).toUpperCase() + tag.slice(1).replace(/-/g, ' ');
};

/** The name of a group of tags, as the store's filters show it. */
export const tagGroupName = (g: string): string => ({ genre: t('Genres', '类型'), theme: t('Setting and theme', '背景与题材'), mood: t('Mood', '氛围'), gameplay: t('Gameplay', '玩法'), players: t('Players', '玩家'), style: t('Visual style and view', '画面风格与视角') } as Record<string, string>)[g] ?? g;

/** The listing in other platform languages, as the Worker sends it: only languages the game is played in. */
export type ListingI18n = Record<string, { title?: string | null; tagline?: string | null; description?: string | null; controls?: string | null; cover?: string | null; portrait?: string | null }>;
type Listed = { title?: string | null; tagline?: string | null; description?: string | null; controls?: string | null; cover?: string | null; portrait?: string | null; lang?: string; i18n?: ListingI18n; listing_i18n?: ListingI18n };
/** The language a game's listing is shown in for the viewer: theirs when the game is played in it, else English, else the game's own. */
export function listingLangFor(g: Listed): string {
  const tr = g.listing_i18n && Object.keys(g.listing_i18n).length ? g.listing_i18n : g.i18n || {}, base = g.lang || 'en';
  return pickListing(lang, base, offeredListings(base, Object.keys(tr), null));
}
/** A game as the viewer sees it on the platform: title, tagline, description, controls, cover and portrait cover in the language
 *  pickListing chooses (web/src/languages.ts). Every surface that shows a game goes through this. */
export function shown<T extends Listed>(g: T): T {
  if (!g) return g;
  const tr = g.listing_i18n && Object.keys(g.listing_i18n).length ? g.listing_i18n : g.i18n;
  if (!tr) return g;
  const pick = tr[listingLangFor(g)];
  if (!pick) return g;
  const out = { ...g } as T & Record<string, unknown>;
  for (const k of ['title', 'tagline', 'description', 'controls', 'cover', 'portrait'] as const) if (pick[k]) out[k] = pick[k] as never;
  return out;
}
/** One listing field in the viewer's language (see shown). */
export function local<K extends 'title' | 'tagline' | 'description' | 'controls'>(g: Listed, k: K): string {
  return String(shown(g)[k] ?? '');
}

/** What players think, in a word, from the average rating and how many ratings there are. */
export function verdict(g: Pick<GameCard, 'rating' | 'rating_count'>): { word: string; tone: 'top' | 'good' | 'mid' | 'low' | 'none' } {
  const r = g.rating ?? 0, n = g.rating_count || 0;
  if (n < 3) return { word: n ? t('A few ratings', '评分较少') : t('No ratings yet', '暂无评分'), tone: 'none' };
  if (r >= 4.7 && n >= 50) return { word: t('Adored', '口碑爆棚'), tone: 'top' };
  if (r >= 4.4) return { word: t('Loved', '好评如潮'), tone: 'top' };
  if (r >= 4) return { word: t('Liked', '特别好评'), tone: 'good' };
  if (r >= 3) return { word: t('Mixed', '褒贬不一'), tone: 'mid' };
  return { word: t('Rough', '多半差评'), tone: 'low' };
}
export function Verdict({ g, full }: { g: Pick<GameCard, 'rating' | 'rating_count'>; full?: boolean }) {
  const v = verdict(g);
  return <span className={'verdict v-' + v.tone}>{v.word}{full && g.rating != null && g.rating_count >= 3 && <span className="mute"> · ★ {g.rating.toFixed(1)} ({num(g.rating_count)})</span>}</span>;
}

/** A game's tagline, unless it only repeats the title (agents often set both to the name). */
export function blurb(g: { title: string; tagline?: string | null }): string {
  const s = (g.tagline || '').trim(), norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return s && norm(s) !== norm(g.title) ? s : '';
}

/** Adults-only games: what they are flagged for, in words. */
export const matureName = (c: string) => ({ sexual: t('Sexual content', '性内容'), violence: t('Graphic violence', '血腥暴力'), other: t('Mature themes', '成人主题') } as Record<string, string>)[c] ?? c;
export const isMature = (g: { mature?: string[] } | null | undefined) => !!g?.mature?.length;
// Covers in the size the screen needs, as AVIF or WebP where the browser takes them: Cloudflare's image resizing
// (/cdn-cgi/image/…) reads the platform's own public cover and keeps each size at the edge. Only a public cover of this
// site, on the deployed sites (a local or one-address deployment has no resizing), and a picture, not a moving cover.
const COVER_WIDTHS = [160, 320, 480, 640, 960, 1280, 1920];
const resizable = (src: string) => {
  try {
    const u = new URL(src, location.href), o = siteOrigins();
    return o.split && !/^(?:(?:creator|admin)-)?sandbox\./i.test(u.hostname) && (u.origin === location.origin || u.origin === o.play) && /^\/api\/media\/covers\/[^?#]+\.(?:jpe?g|png|webp)$/i.test(u.pathname) && !u.search ? u : null;
  } catch { return null; }
};
/** A cover at a width (resized on the cover's own site), or the cover itself where it cannot be resized. */
export const coverAt = (src: string, width: number) => { const u = resizable(src); return u ? `${u.origin}/cdn-cgi/image/width=${width},fit=scale-down,format=auto,quality=82${u.pathname}` : src; };
const coverSet = (src: string) => { const p = resizable(src); return p ? COVER_WIDTHS.map((w) => `${coverAt(src, w)} ${w}w`).join(', ') : undefined; };
/** A cover image: blurred for an adults-only game, everywhere in the store, until its page has been confirmed. `first`:
 *  the page's main picture (the home page's featured game), asked for ahead of everything else on the page. `sizes`: how
 *  wide it shows (a lazy cover is measured by browsers that can; the rest assume a screen-wide cover on a phone). A size
 *  that fails to load falls back to the cover itself. */
export function CoverImg({ g, src, lazy = true, first, sizes }: { g: { mature?: string[] }; src: string; lazy?: boolean; first?: boolean; sizes?: string }) {
  const isLazy = lazy && !first;
  return <img {...coverProps(src, sizes, isLazy)} alt="" loading={isLazy ? 'lazy' : undefined} decoding={first ? undefined : 'async'} fetchPriority={first ? 'high' : undefined} className={isMature(g) ? 'mature-blur' : undefined} />;
}
/** The src, srcset, sizes and fallback of a cover picture, for an <img> of a page's own. */
export function coverProps(src: string, sizes?: string, lazy = true) {
  const set = coverSet(src);
  if (!set) return { src };
  const px = sizes ? /^(\d+)px$/.exec(sizes.trim()) : null;
  const baseW = px && Number(px[1]) <= 160 ? 320 : 640;
  return {
    src: coverAt(src, baseW), srcSet: set, sizes: sizes || `${lazy ? 'auto, ' : ''}(max-width: 720px) 100vw, 640px`,
    onError: (e: { currentTarget: HTMLImageElement }) => { const el = e.currentTarget; if (el.getAttribute('src') !== src) { el.removeAttribute('srcset'); el.src = src; } },
  };
}
/** The 18+ label on an adults-only game's cover, naming what it contains. */
export function MatureTag({ g }: { g: { mature?: string[] } }) {
  if (!isMature(g)) return null;
  return <span className="mature-tag" title={g.mature!.map(matureName).join(' · ')}><b>18+</b>{g.mature!.map(matureName).join(' · ')}</span>;
}

/** A game as a Key Colour card: key-coloured cover frame, hover zoom + play orb, title + price, genre + verdict. */
export function GameTile({ g: raw, to, fresh }: { g: GameCard; to?: string; fresh?: boolean }) {
  const g = shown(raw), genre = g.tags[0], trial = trialOf(g), s = saleOn(g);
  return (
    <Link to={to || `/g/${g.slug}`} className="pl-card" style={keyStyle(g.slug)}>
      <span className="hc-cover">
        {g.cover ? <CoverImg g={g} src={g.cover} sizes="(max-width: 560px) 48vw, (max-width: 900px) 34vw, 320px" /> : <span className="hc-cover-fallback" title={g.title} style={coverFit(g.title)}><span>{g.title}</span></span>}
        {g.cover && <CoverMotion src={g.cover_video} mode="hover" mature={g.mature} />}
        <MatureTag g={g} />
        {g.coming_soon
          ? <span className="hc-tag">{t('Coming soon', '即将推出')}</span>
          : fresh ? <span className="hc-tag">{t('New', '新上架')}</span>
          : s ? <span className="hc-tag">-{s.percent_off}%</span>
          : trial ? <span className="hc-tag">{trialLabel(trial, true)}</span>
          : null}
        {!!g.playing && <span className="hc-tag r">{num(g.playing)} {t('playing', '在玩')}</span>}
        <span className="go" aria-hidden="true"><Icon kind="play" /></span>
      </span>
      <span className="t">
        <b>{g.title}</b>
        <span>
          {g.coming_soon ? t('Soon', '即将推出')
            : s ? <><s>{price(s.regular_cents)}</s>{price(g.price_cents)}</>
            : price(g.price_cents)}
        </span>
      </span>
      <span className="m">
        {genre && <span>{genreName(genre)}</span>}
        {g.rating != null && g.rating_count > 0
          ? <span>{t('★ {r}', '★ {r}', { r: g.rating.toFixed(1) })}</span>
          : <span>{g.coming_soon ? count(g.coming_soon.wishlists || 0, 'wishlist', 'wishlists', '人想玩') : count(g.plays, 'play', 'plays', '次游玩')}</span>}
        {g.coming_soon?.release_note && <span className="release-note">{g.coming_soon.release_note}</span>}
        {g.jam_badges?.[0] && (
          <span title={g.jam_badges[0].jam_title}>
            {g.jam_badges[0].official ? '🏆 ' : '✦ '}
            {g.jam_badges[0].label_i18n?.[lang] || (lang === 'zh-TW' ? g.jam_badges[0].label_i18n?.zh : undefined) || g.jam_badges[0].label}
          </span>
        )}
      </span>
    </Link>
  );
}
// ---- return visits (kept in this browser only) ---------------------------------------------------
export interface RecentPlay { slug: string; title: string; cover: string | null; at: number; lang?: string; i18n?: ListingI18n }
const RECENT_KEY = 'gcp.recent', VISIT_KEY = 'gcp.visit', PREV_KEY = 'gcp.prevVisit';
const readJson = <T,>(k: string, d: T, store: Storage | null = null): T => { try { const v = (store || localStorage).getItem(k); return v ? JSON.parse(v) as T : d; } catch { return d; } };
/** Games this browser played lately, newest first, for "Jump back in". */
export const recentPlays = (): RecentPlay[] => readJson<RecentPlay[]>(RECENT_KEY, []).filter((r) => r && r.slug);
export function rememberPlay(g: { slug: string; title: string; cover: string | null; lang?: string; i18n?: ListingI18n }) {
  // kept in every language the listing is in, so the row follows the platform language too
  const list = [{ slug: g.slug, title: g.title, cover: g.cover, at: Date.now(), lang: g.lang, i18n: g.i18n }, ...recentPlays().filter((r) => r.slug !== g.slug)].slice(0, 8);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* private mode */ }
}
/** Games this browser has opened or skipped, for the discovery queue. */
const SEEN_KEY = 'gcp.seen';
// Signed in, the list follows the account too (account-prefs.ts listens here and keeps the copies in step).
export const seenGames = (): string[] => readJson<string[]>(SEEN_KEY, []);
let seenSink: ((slug: string | null) => void) | null = null;
/** account-prefs.ts: told of each game marked seen, and of a reset (null). */
export const onSeenChange = (f: ((slug: string | null) => void) | null) => { seenSink = f; };
export function writeSeen(list: string[]) { try { localStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(0, 400))); } catch { /* private mode */ } }
export function markSeen(slug: string) {
  writeSeen([slug, ...seenGames().filter((s) => s !== slug)]);
  seenSink?.(slug);
}
export function resetSeen() { try { localStorage.removeItem(SEEN_KEY); } catch { /* private mode */ } seenSink?.(null); }
/** When this browser was last here before this visit (null on a first visit). Stays the same for the whole session. */
export function lastVisit(): number | null {
  let prev: number | null;
  try { const s = sessionStorage.getItem(PREV_KEY); if (s !== null) return s === '' ? null : Number(s); } catch { /* fine */ }
  prev = readJson<number | null>(VISIT_KEY, null);
  try { sessionStorage.setItem(PREV_KEY, prev ? String(prev) : ''); localStorage.setItem(VISIT_KEY, String(Date.now())); } catch { /* private mode */ }
  return prev;
}

/** Runs an action, shows a toast on failure, and tells the caller whether it worked. */
export function useAct() {
  const { toast } = useApp(), [busy, setBusy] = useState('');
  const act = useCallback(async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key);
    try { await fn(); if (okMsg) toast(okMsg); return true; } catch (e) { toast((e as Error).message, true); return false; } finally { setBusy(''); }
  }, [toast]);
  return { busy, act };
}
