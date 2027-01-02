// Admin-only Sandbox Entry Gate (Worker defense-in-depth).
// Active ONLY inside `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')`.
// Zero top-level side effects so esbuild completely dead-code-eliminates this module from production bundles.
import type { Env, User } from '../env';
import { ADMIN_COOKIE, ADMIN_HOST_COOKIE, USER_COLS, isHttps, readCookie, sessionToken } from '../auth';
import { hostKind, matchGameRequest, pluginUiHost } from '../hosting';
import { playKey } from '../deploy';
// @ts-ignore plain JS module
import { STALE_GRACE_S, verifyPlayToken, verifyTicket } from '../runtime/game-worker.js';
import { withLicense } from '../license';
import { PLUGIN_UI_LABEL, PLUGIN_UI_PATH } from '../plugin-ui';
// @ts-ignore plain JS module
import { PROFILE_TEXT, limitText, normalizedName, textLength } from '../public-text.js';
import { resolveSiteOrigins, type Site } from '../sites';
import { now, sha256 } from '../util';
import {
  parseAccessList,
  resetCfAccessJwksCache as resetSharedCfAccessJwksCache,
  verifyCfAccessClaims,
  type CfAccessVerifyResult as SharedCfAccessVerifyResult,
} from '../cf-access';
import { hasPaytestKeyAuth, hasSandboxControlAuth } from './guards';

let ssoUserByRequest: WeakMap<Request, string> | null = null;
function getSsoUserMap(): WeakMap<Request, string> {
  if (!ssoUserByRequest) ssoUserByRequest = new WeakMap();
  return ssoUserByRequest;
}

export function resetCfAccessJwksCache(): void {
  resetSharedCfAccessJwksCache();
  ssoUserByRequest = null;
}

export interface CfAccessVerifyResult extends SharedCfAccessVerifyResult {
  commonName?: string;
}

/**
 * Sandbox Cloudflare Access JWT verifier: delegates RS256 JWKS & claim verification to shared `src/cf-access.ts`
 * (`verifyCfAccessClaims`) and enforces Sandbox allowlists (`SANDBOX_ADMIN_EMAILS` / `ADMIN_EMAILS` for human
 * admins, plus `CF_ACCESS_SERVICE_CLIENT_ID` `common_name` for Sandbox CI/smoke Service Tokens).
 */
export async function verifySandboxCfAccessJwt(
  req: Request,
  env: Partial<Pick<Env, 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD' | 'SANDBOX_ADMIN_EMAILS' | 'ADMIN_EMAILS' | 'CF_ACCESS_SERVICE_CLIENT_ID'>>,
  opts: { fetchImpl?: typeof fetch; nowSec?: number } = {},
): Promise<CfAccessVerifyResult> {
  const claims = await verifyCfAccessClaims(req, env, opts);
  if (!claims.ok) return claims;

  const email = String(claims.payload.email || '').trim().toLowerCase();
  const commonName = String(claims.payload.common_name || '').trim();
  const adminEmails = parseAccessList(env.SANDBOX_ADMIN_EMAILS || env.ADMIN_EMAILS).map((x) => x.toLowerCase());
  const serviceClients = parseAccessList(env.CF_ACCESS_SERVICE_CLIENT_ID).map((x) => x.toLowerCase());
  if (!adminEmails.length && !serviceClients.length) {
    return { ok: false, reason: 'identity_allowlist_unconfigured' };
  }
  const emailAllowed = !!email && adminEmails.includes(email);
  const serviceAllowed = !!commonName && serviceClients.includes(commonName.toLowerCase());
  if (!emailAllowed && !serviceAllowed) {
    return { ok: false, reason: 'identity_not_allowlisted' };
  }
  return { ok: true, ...(emailAllowed ? { email } : {}), ...(serviceAllowed ? { commonName } : {}) };
}

export { verifySandboxCfAccessJwt as verifyCfAccessJwt };

/**
 * Sandbox-only SSO resolution: maps a cryptographically verified human allowlisted Cloudflare Access JWT
 * (`access.ok && access.email`) to an active admin user row in D1 (lazily created via idempotent `INSERT OR IGNORE`).
 * NEVER auto-logs in Service Token JWTs (`commonName` only, no `email`) so automated smoke/E2E/paytest suites
 * continue seeing anonymous `user = null` unless they send an explicit session cookie.
 */
export async function sandboxAccessUserFromRequest(env: Env, req: Request, site?: Site): Promise<User | null> {
  if (!env.DB) return null;
  const access = await verifySandboxCfAccessJwt(req, env);
  if (!access.ok || !access.email) return null;

  const email = access.email.toLowerCase();
  let u = await env.DB.prepare(`SELECT ${USER_COLS} FROM users u WHERE LOWER(u.email) = ?`).bind(email).first<User>();
  if (!u) {
    const id = 'u_sbx_access_' + (await sha256('sbx-access:' + email)).slice(0, 14);
    const t = now();
    const rawLocal = normalizedName(email.split('@')[0] || '');
    const clamped = limitText(rawLocal, PROFILE_TEXT.nameMax).trim();
    const name = textLength(clamped) >= PROFILE_TEXT.nameMin ? clamped : 'admin';
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users
        (id, email, name, pw_hash, role, status, creator, creator_since, creator_plan, created_at, last_seen_at, email_verified_at, age_confirmed_at, totp_enabled_at)
       VALUES (?, ?, ?, '', 'admin', 'active', 1, ?, 'lifetime', ?, ?, ?, ?, ?)`,
    ).bind(id, email, name, t, t, t, t, t, t).run();
    u = await env.DB.prepare(`SELECT ${USER_COLS} FROM users u WHERE LOWER(u.email) = ?`).bind(email).first<User>();
  }
  if (!u || u.status !== 'active') return null;
  if (site === 'admin' && u.role !== 'admin') return null;
  getSsoUserMap().set(req, u.id);
  return withLicense(u);
}

/**
 * True ONLY when THIS request's authenticated `user` came from a cryptographically verified human Cloudflare Access
 * JWT in Sandbox (never when the request was authenticated by an explicit session cookie, and never for Service Tokens).
 * Used to satisfy `requireMfa`, `requireConfirmed`, and Admin strong-auth checks cleanly without a D1 `sessions` row.
 */
export async function isSandboxAccessSso(
  env: Env,
  req: Request,
  user: Pick<User, 'id' | 'email'>,
  site?: Site,
): Promise<boolean> {
  if (ssoUserByRequest?.get(req) === user.id) return true;
  // Fallback for direct helper calls in tests that did not go through userFromRequest():
  // refuse if an explicit session cookie is present so cookie-authenticated test users never inherit Access SSO MFA.
  const sites = resolveSiteOrigins(env, new URL(req.url));
  if (sessionToken(req, site, sites.split ? sites.rootDomain : undefined)) return false;
  const access = await verifySandboxCfAccessJwt(req, env);
  return !!(access.ok && access.email && user.email.toLowerCase() === access.email.toLowerCase());
}

/** Verifies a live, unexpired `site='admin'` session row in D1 for an active `role='admin'` user via host-only admin cookie. */
export async function hasVerifiedAdminSession(req: Request, env: Partial<Pick<Env, 'DB'>>): Promise<boolean> {
  if (!env.DB) return false;
  const raw = readCookie(req, isHttps(req) ? ADMIN_HOST_COOKIE : ADMIN_COOKIE);
  if (!raw || raw.length < 16) return false;
  const row = await env.DB.prepare(
    "SELECT u.role, u.status FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ? AND s.site = 'admin'",
  ).bind(await sha256(raw), now()).first<{ role: string; status: string }>().catch(() => null);
  return !!row && row.status === 'active' && row.role === 'admin';
}

function forbiddenResponse(): Response {
  return new Response(
    JSON.stringify({ error: 'Sandbox access is restricted to administrators.', code: 'sandbox_admin_only' }),
    {
      status: 403,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      },
    },
  );
}

/**
 * Fail-closed Admin-Only Sandbox Entry Gate enforced at the top of `handler.fetch` in Sandbox builds.
 * Returns `null` when the request is allowed through, or a `403 Forbidden` Response (with `noindex, nofollow`)
 * for all anonymous public requests across Play, Creator, Admin, Plugin-UI, and `*--sandbox.hearthcade.app` hosts.
 */
export async function enforceSandboxEntryGate(req: Request, env: Partial<Env>): Promise<Response | null> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method.toUpperCase();

  // 1. Public anti-indexing crawler endpoints
  if ((method === 'GET' || method === 'HEAD') && (path === '/robots.txt' || path === '/sitemap.xml')) {
    return null;
  }

  // 2. Cryptographically verified server-to-server provider callbacks:
  //    - Stripe & GameJury HMAC-SHA256 webhooks
  //    - Norulo RFC 8693 HS256 JWT token exchange (/oauth/norulo)
  //    - Bearer-authenticated MCP Streamable HTTP calls (/mcp; anonymous requests without Bearer stay 403)
  if (
    method === 'POST'
    && (
      path === '/webhooks/stripe'
      || path === '/api/stripe/webhook'
      || path === '/api/v1/stripe/webhook'
      || path === '/webhooks/gamejury'
      || path === '/api/webhooks/gamejury'
      || path === '/api/v1/webhooks/gamejury'
      || path === '/oauth/norulo'
    )
  ) {
    return null;
  }
  if (method === 'POST' && path === '/mcp' && /^Bearer\s+\S{16,}/i.test((req.headers.get('authorization') || '').trim())) {
    return null;
  }

  // 3. Dedicated control & paytest endpoints that enforce their own fail-closed 401 token auth
  if (path.startsWith('/__sandbox/') && path !== '/__sandbox/norulo-bench.js' && path !== '/__sandbox/norulo-sdk-proxy.js') {
    return null;
  }
  if (path === '/t' || path.startsWith('/t/')) {
    return null;
  }

  // 4. Constant-time Sandbox control token or Paytest key headers
  if (hasSandboxControlAuth(req, env as Pick<Env, 'SANDBOX_CONTROL_TOKEN'>)) return null;
  if (hasPaytestKeyAuth(req, env as Pick<Env, 'PAYTEST_KEY'>)) return null;

  // 5. Cryptographically verified Cloudflare Access JWT (fails closed when unconfigured)
  const access = await verifySandboxCfAccessJwt(req, env);
  if (access.ok) return null;

  // 6. Game-host (*--sandbox.hearthcade.app) and plugin-ui iframe (plugin-ui--sandbox.hearthcade.app) requests:
  //    hearthcade.app is a separate eTLD+1 from hearthcade.com, so CF_Authorization and __Host-gcp_admin cookies are
  //    never sent to it. Only allow through when carrying a play credential/health check (serveSharedGame ->
  //    verifyPlayToken still fails closed with 401 on forged/expired tokens, and bare anonymous GET / stays 403) or
  //    when plugin-ui/frame is loaded inside an <iframe> (Sec-Fetch-Dest: iframe; direct anonymous fetches stay 403).
  if (hostKind(env as Pick<Env, 'DEPLOY_DRIVER'>) !== 'local') {
    const puiHost = pluginUiHost(env as Pick<Env, 'DEPLOY_DRIVER' | 'GAME_HOST' | 'GAME_HOST_SUFFIX' | 'PUBLIC_ORIGIN'>, PLUGIN_UI_LABEL);
    if (
      puiHost
      && url.host.toLowerCase() === puiHost
      && path === PLUGIN_UI_PATH
      && (method === 'GET' || method === 'HEAD')
      && (req.headers.get('sec-fetch-dest') || '').toLowerCase() === 'iframe'
    ) {
      return null;
    }
    const gameMatch = matchGameRequest(env as Pick<Env, 'DEPLOY_DRIVER' | 'GAME_HOST' | 'GAME_HOST_SUFFIX' | 'PUBLIC_ORIGIN'>, url);
    if (gameMatch && gameMatch.script !== null && gameMatch.via === 'host') {
      if (/^\/(?:sdk\/|kits\/|vendor\/|api\/(?:v1\/)?rt\/)/.test(path)) {
        return null;
      }
      if (env.SESSION_SECRET) {
        const pKey = await playKey(env as Env, gameMatch.pid, gameMatch.env);
        const subPath = path.replace(/^\/~t\/[A-Za-z0-9_.-]{16,4096}(?=\/|$)/, '') || '/';
        if (subPath === '/__gcp/match') {
          const ticket = url.searchParams.get('t');
          if (ticket && (await verifyTicket(ticket, { PLAY_KEY: pKey, GAME_ID: gameMatch.pid, ENV: gameMatch.env }))) {
            return null;
          }
        } else {
          const fromUrl = url.searchParams.get('gcp_t')?.trim() || '';
          const pathMatch = path.match(/^\/~t\/([A-Za-z0-9_.-]{16,4096})(?:\/|$)/);
          const pathTok = pathMatch ? pathMatch[1] : '';
          const fromCookie = readCookie(req, isHttps(req) ? '__Host-gcp_t' : 'gcp_t') || '';
          const fromHeader = (req.headers.get('x-gcp-token') || '').trim();
          const candidates = subPath.startsWith('/api/')
            ? [fromHeader, fromUrl, pathTok].filter(Boolean)
            : [...new Set([fromUrl, pathTok, fromCookie, fromHeader].filter(Boolean))];
          for (const tok of candidates) {
            if (await verifyPlayToken(tok, pKey, gameMatch.pid, gameMatch.env, STALE_GRACE_S)) {
              return null;
            }
          }
        }
      }
    }
  }

  // 7. Verified active `role='admin'` session cookie (`__Host-gcp_admin`) — never allowed for login/auth entry pages
  const isLoginOrAuth = path === '/login'
    || path.startsWith('/login/')
    || path === '/api/auth'
    || path.startsWith('/api/auth/')
    || path === '/api/v1/auth'
    || path.startsWith('/api/v1/auth/');
  if (!isLoginOrAuth && (await hasVerifiedAdminSession(req, env))) return null;

  return forbiddenResponse();
}
