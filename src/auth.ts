import { recordSignin } from './risk';
import { requestPlace } from './regions';
import type { Context } from 'hono';
import { AppError, type Env, type User } from './env';
import { hmacHex, now, rid, sha256, token, safeEqual } from './util';
import { withLicense } from './license';
import { resolveSiteOrigins, type Site, type SiteOrigins } from './sites';
import { adminAccessUserFromRequest } from './cf-access';
import type {} from './sandbox/stage';

const SESSION_DAYS = 30;
const ADMIN_SESSION_HOURS = 12;
export const COOKIE = 'gcp_session';
export const SECURE_COOKIE = '__Secure-' + COOKIE;
export const ADMIN_COOKIE = 'gcp_admin';
export const ADMIN_HOST_COOKIE = '__Host-' + ADMIN_COOKIE;
// Over HTTPS, the legacy __Host- cookie was bound to one host. When the platform spans subdomains (hearthcade.com,
// creator.hearthcade.com), we issue __Secure-gcp_session scoped to the root domain (.hearthcade.com) and keep reading
// __Host-gcp_session as a fallback so existing sessions stay signed in. The admin site (admin.hearthcade.com) NEVER
// accepts the shared domain cookie: it uses its own short-lived host-only SameSite=Strict cookie (__Host-gcp_admin).
// Untrusted games live on GAME_HOST (hearthcade.app), a completely different site, so they can never read or write
// cookies on hearthcade.com.
export const isHttps = (req: Request) => new URL(req.url).protocol === 'https:';
export const cookieName = (req: Request, base: string) => (isHttps(req) ? '__Host-' + base : base);
/** This request's session token. Admin requests ONLY read the host-only __Host-gcp_admin cookie (plain gcp_admin on HTTP).
 *  When `rootDomain === null` (single-level sandbox subdomains) or in Sandbox builds, NEVER read parent-domain
 *  `__Secure-gcp_session` so production's `.hearthcade.com` session cookie cannot shadow Sandbox's `__Host-gcp_session`. */
export const sessionToken = (req: Request, site?: Site, rootDomain?: string | null) => {
  if (site === 'admin') return readCookie(req, isHttps(req) ? ADMIN_HOST_COOKIE : ADMIN_COOKIE);
  if (!isHttps(req)) return readCookie(req, COOKIE);
  if (rootDomain === null || (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')) {
    return readCookie(req, '__Host-' + COOKIE);
  }
  return readCookie(req, SECURE_COOKIE) || readCookie(req, '__Host-' + COOKIE);
};

export function readCookie(req: Request, name: string): string | null {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
export function sessionCookie(req: Request, value: string, maxAge: number): string {
  return `${cookieName(req, COOKIE)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
export function sessionCookies(env: Pick<Env, 'PUBLIC_ORIGIN' | 'CREATOR_ORIGIN' | 'ADMIN_ORIGIN' | 'DEPLOY_DRIVER'>, req: Request, value: string, maxAge: number, site?: Site): string[] {
  if (site === 'admin') {
    const name = isHttps(req) ? ADMIN_HOST_COOKIE : ADMIN_COOKIE;
    return [`${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`];
  }
  const url = new URL(req.url);
  const rootDomain = resolveSiteOrigins(env, url).rootDomain;
  const host = url.hostname.toLowerCase();
  if (isHttps(req) && rootDomain && (host === rootDomain.slice(1) || host.endsWith(rootDomain))) {
    return [
      `${SECURE_COOKIE}=${value}; Domain=${rootDomain}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Secure`,
      `__Host-${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    ];
  }
  return [sessionCookie(req, value, maxAge)];
}

/** A new sign-in for this browser. `method` is how it proved who it is (an email code, the sign-up link, a passkey); the
    proof counts as fresh for a few minutes, so sensitive changes right after signing in need no second proof. */
async function insertSession(env: Env, req: Request, userId: string, method: 'email' | 'link' | 'passkey' = 'email', ttlMs = SESSION_DAYS * 86400000, site: Site | 'app' = 'app', mfaUsed: boolean = (method === 'passkey')): Promise<string> {
  const t = token(32), at = now();
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const mfa = Boolean(mfaUsed) || method === 'passkey';
  await env.DB.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, ua, confirmed_at, method, mfa_at, ip_hash, site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256(t), userId, at, at + ttlMs, (req.headers.get('user-agent') || '').slice(0, 200), at, method, mfa ? at : null, await ipHash(env, req), sessionSite).run();
  // where the sign-in came from, kept 180 days for the creator risk model (src/risk.ts); never blocks a sign-in
  await recordSignin(env, userId, requestPlace(req), await ipHash(env, req), req.headers.get('user-agent') || '').catch((e) => console.error('sign-in record failed', (e as Error).message));
  return t;
}

/** A keyed hash of the address a request came from, for the buyer–creator link check (v7.5 §3.1). The address itself is
 *  never stored. */
export async function ipHash(env: Pick<Env, 'SESSION_SECRET'>, req: Request): Promise<string | null> {
  const ip = req.headers.get('cf-connecting-ip')?.trim();
  return ip ? (await sha256(`ip:${env.SESSION_SECRET || ''}:${netOf(ip)}`)).slice(0, 32) : null;
}
export async function createSession(env: Env, req: Request, userId: string, method: 'email' | 'link' | 'passkey' = 'email', mfaUsed: boolean = (method === 'passkey')): Promise<string> {
  return sessionCookie(req, await insertSession(env, req, userId, method, SESSION_DAYS * 86400000, 'app', mfaUsed), SESSION_DAYS * 86400);
}
export async function createSessionCookies(env: Env, req: Request, userId: string, method: 'email' | 'link' | 'passkey' = 'email', site?: Site, mfaUsed: boolean = (method === 'passkey')): Promise<string[]> {
  const ttlS = site === 'admin' ? ADMIN_SESSION_HOURS * 3600 : SESSION_DAYS * 86400;
  return sessionCookies(env, req, await insertSession(env, req, userId, method, ttlS * 1000, site, mfaUsed), ttlS, site);
}

export const USER_COLS = 'u.id, u.email, u.name, u.role, u.status, u.creator, u.creator_since, u.creator_plan, u.creator_until, u.stripe_account, u.stripe_country, u.stripe_charges_enabled, u.stripe_requirements_due, u.seller_agreement_version, u.seller_agreement_at, u.created_at, u.totp_enabled_at, u.step_up, u.lang, u.theme';

const activeLoginMap = new WeakMap<Request, string | null>();

export async function userFromRequest(env: Env, req: Request, site?: Site): Promise<User | null> {
  const sites = resolveSiteOrigins(env, new URL(req.url));
  const rootDomain = sites.split ? sites.rootDomain : undefined;
  const t = sessionToken(req, site, rootDomain);
  if (t) {
    const sessionSite = site === 'admin' ? 'admin' : 'app';
    const sid = await sha256(t);
    const u = await env.DB.prepare(`SELECT ${USER_COLS} FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ? AND s.site = ?`)
      .bind(sid, now(), sessionSite).first<User>();
    if (u) {
      if (u.status !== 'active') { activeLoginMap.set(req, null); return null; }
      if (site === 'admin' && u.role !== 'admin') {
        // Allow first-time bootstrap only on /api/claim-admin or /api/v1/claim-admin; all other Admin requests reject non-admin accounts.
        const p = new URL(req.url).pathname;
        if (p !== '/api/claim-admin' && p !== '/api/v1/claim-admin') { activeLoginMap.set(req, null); return null; }
      }
      activeLoginMap.set(req, sid);
      return withLicense(u);
    }
  }
  activeLoginMap.set(req, null);
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    return (await import('./sandbox/access')).sandboxAccessUserFromRequest(env, req, site);
  }
  if (site === 'admin') {
    return adminAccessUserFromRequest(env, req, site);
  }
  return null;
}
export async function userById(env: Env, id: string): Promise<User | null> {
  return withLicense(await env.DB.prepare(`SELECT ${USER_COLS} FROM users u WHERE u.id = ?`).bind(id).first<User>());
}

// ---- guests: players without an account, only when the admin switches "Require login to play" off (it is on by default) ----
// A guest is a random id kept in a signed, HttpOnly cookie, so one browser keeps its saves between visits. The id has its
// own prefix, so every service can tell a guest from an account and refuse guests the moment the setting is switched on.
export const GUEST_PREFIX = 'guest_';
const GUEST_COOKIE = 'gcp_guest';
export const isGuestId = (id: unknown) => typeof id === 'string' && id.startsWith(GUEST_PREFIX);
/** The guest id this browser's signed cookie carries, if the signature is good. No database read: whether it was claimed
    by an account is checked by whoever uses it (existingGuestId, or the player's clock through the session binding). */
export async function guestCookieId(env: Env, req: Request): Promise<string | null> {
  const raw = readCookie(req, cookieName(req, GUEST_COOKIE)), [id, sig] = (raw || '').split('.');
  if (!id || !sig || !/^guest_[a-z0-9]{12,40}$/.test(id) || !safeEqual(sig, await hmacHex(env.SESSION_SECRET, 'guest:' + id))) return null;
  return id;
}
/** The guest id this browser's signed cookie carries, if it is valid and has not been claimed by an account. Never mints one. */
export async function existingGuestId(env: Env, req: Request): Promise<string | null> {
  const raw = readCookie(req, cookieName(req, GUEST_COOKIE)), [id, sig] = (raw || '').split('.');
  if (!id || !sig || !/^guest_[a-z0-9]{12,40}$/.test(id) || !safeEqual(sig, await hmacHex(env.SESSION_SECRET, 'guest:' + id))) return null;
  // A guest id whose progress moved to an account (or was left behind) is never used again, even if its cookie was copied.
  if (await env.DB.prepare('SELECT 1 FROM guest_claims WHERE guest_id = ?').bind(id).first()) return null;
  return id;
}
/** The Set-Cookie header that removes this browser's guest id (after its progress moved to an account). */
export function clearGuestCookie(req: Request): string {
  return `${cookieName(req, GUEST_COOKIE)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;
}
/** The guest id this browser already has, or a new one with the Set-Cookie header that keeps it (a year). */
export async function guestIdentity(env: Env, req: Request): Promise<{ id: string; name: string; cookie: string | null }> {
  const id = await existingGuestId(env, req);
  if (id) return { id, name: 'Guest', cookie: null };
  const fresh = GUEST_PREFIX + rid(20).toLowerCase();
  return { id: fresh, name: 'Guest', cookie: `${cookieName(req, GUEST_COOKIE)}=${fresh}.${await hmacHex(env.SESSION_SECRET, 'guest:' + fresh)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${isHttps(req) ? '; Secure' : ''}` };
}
/** The sign-in (sessions.id) this request's session cookie names, whether or not it is still valid. */
export async function loginIdOf(req: Request, site?: Site, rootDomain?: string | null): Promise<string | null> {
  const t = sessionToken(req, site, rootDomain);
  return t ? sha256(t) : null;
}
/** The active, unexpired sign-in (sessions.id) for this request, or null when no matching sessions row exists
 *  (for example, a stale/deleted cookie alongside Sandbox Cloudflare Access SSO). */
export async function activeLoginId(env: Env, req: Request, site?: Site, rootDomain?: string | null): Promise<string | null> {
  if (activeLoginMap.has(req)) return activeLoginMap.get(req) ?? null;
  const rd = rootDomain !== undefined ? rootDomain : (() => { const s = resolveSiteOrigins(env, new URL(req.url)); return s.split ? s.rootDomain : undefined; })();
  const t = sessionToken(req, site, rd);
  if (!t) {
    activeLoginMap.set(req, null);
    return null;
  }
  const sid = await sha256(t);
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const row = await env.DB.prepare('SELECT id FROM sessions WHERE id = ? AND expires_at > ? AND site = ?')
    .bind(sid, now(), sessionSite).first<{ id: string }>();
  const id = row?.id ?? null;
  activeLoginMap.set(req, id);
  return id;
}
/** Ends the sign-in this browser had before (signing in again, maybe as someone else): games and workbench pages still open on it stop. */
export async function endPreviousLogin(env: Env, req: Request, site?: Site): Promise<void> {
  const sites = resolveSiteOrigins(env, new URL(req.url));
  const id = await loginIdOf(req, site, sites.split ? sites.rootDomain : undefined);
  if (!id) return;
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const row = await env.DB.prepare('DELETE FROM sessions WHERE id = ? AND site = ? RETURNING user_id').bind(id, sessionSite).first<{ user_id: string }>().catch(() => null);
}

export type AppVariables = { user: User | null; origin: string; reqOrigin: string; site: Site; sites: SiteOrigins };
export type Ctx = Context<{ Bindings: Env; Variables: AppVariables }>;

export function requireUser(c: Ctx): User {
  const u = c.get('user');
  if (!u) throw new AppError(401, 'Sign in first.', 'unauthenticated');
  return u;
}
export function requireAdmin(c: Ctx): User {
  const u = requireUser(c);
  if (u.role !== 'admin') throw new AppError(403, 'Admins only.', 'forbidden');
  return u;
}

/** The caller's network for rate limits: its IPv4 address, or the /64 an IPv6 address belongs to (one host has many). */
export function clientNet(req: Request): string {
  return netOf(req.headers.get('cf-connecting-ip') || 'x');
}

/** An address's rate-limit network: IPv4 as is, IPv6 as its /64. Compressed forms ("2001:db8::1") are expanded first,
 *  so every address of one /64 lands on the same key however it is written; an IPv4-mapped address counts as its IPv4. */
export function netOf(raw: string): string {
  const ip = String(raw || 'x').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  let groups: string[];
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  // an embedded IPv4 tail (::ffff:1.2.3.4 is handled above; 64:ff9b::1.2.3.4 here) counts as two groups
  const parse = (s: string) => s ? s.split(':').flatMap((g) => /\./.test(g) ? ['0', '0'] : [g]) : [];
  if (halves.length === 2) {
    const head = parse(halves[0]), tail = parse(halves[1]);
    groups = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  } else groups = parse(ip);
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

/** Fixed-window rate limit stored in D1. Throws 429 when exceeded. */
export async function rateLimit(env: Env, key: string, max: number, windowS: number): Promise<void> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if ((await import('./sandbox/faults')).isSandboxRateLimitBypassed()) return;
  }
  const t = now();
  const r = await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset_at < ?3 THEN 1 ELSE n + 1 END, reset_at = CASE WHEN reset_at < ?3 THEN ?2 ELSE reset_at END
     RETURNING n`).bind(key, t + windowS * 1000, t).first<{ n: number }>();
  if (r && r.n > max) throw new AppError(429, 'Too many attempts. Try again later.', 'rate_limited');
}

/** Counts one more within the window and says whether it is still within max, without refusing anything. */
export async function underLimit(env: Env, key: string, max: number, windowS: number): Promise<boolean> {
  return rateLimit(env, key, max, windowS).then(() => true, (e) => { if (e instanceof AppError && e.code === 'rate_limited') return false; throw e; });
}

/** A remembered fact with an expiry, kept in rate_limits (n = 0, so it never counts as an attempt). */
export async function setMark(env: Env, key: string, ttlS: number): Promise<void> {
  await env.DB.prepare('INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2) ON CONFLICT(k) DO UPDATE SET reset_at = ?2').bind(key, now() + ttlS * 1000).run();
}
export async function hasMark(env: Env, key: string): Promise<boolean> {
  return !!(await env.DB.prepare('SELECT 1 FROM rate_limits WHERE k = ? AND reset_at > ?').bind(key, now()).first());
}
/** Atomically claims a mark with expiry in rate_limits (n = 0). Returns true only for the single caller that wins an
 *  absent or expired key; concurrent callers see false so one-shot side effects (such as webhook emails) never race. */
export async function claimMark(env: Env, key: string, ttlS: number): Promise<boolean> {
  const t = now();
  const r = await env.DB.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 0, ?2)
     ON CONFLICT(k) DO UPDATE SET n = 0, reset_at = excluded.reset_at WHERE rate_limits.reset_at <= ?3`,
  ).bind(key, t + ttlS * 1000, t).run();
  return (r.meta?.changes ?? 0) === 1;
}
/** Releases a previously claimed mark so a failed side effect can be retried. */
export async function releaseMark(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM rate_limits WHERE k = ?').bind(key).run();
}

export const newUserId = () => 'u_' + rid(14);
