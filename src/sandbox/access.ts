// Admin-only Sandbox Entry Gate (Worker defense-in-depth).
// Active ONLY inside `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')`.
// Zero top-level side effects so esbuild completely dead-code-eliminates this module from production bundles.
import type { Env } from '../env';
import { ADMIN_COOKIE, ADMIN_HOST_COOKIE, isHttps, readCookie } from '../auth';
import { now, sha256 } from '../util';
import { hasPaytestKeyAuth, hasSandboxControlAuth } from './guards';

interface JwksEntry {
  keys: JsonWebKey[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 5 * 60_000;
const JWKS_REFRESH_MIN_MS = 30_000;

let jwksCache: Map<string, JwksEntry> | null = null;
function getJwksCache(): Map<string, JwksEntry> {
  if (!jwksCache) jwksCache = new Map();
  return jwksCache;
}

export function resetCfAccessJwksCache(): void {
  if (jwksCache) jwksCache.clear();
}

function decodeB64UrlBytes(b64u: string): Uint8Array | null {
  if (!b64u || !/^[A-Za-z0-9_-]+$/.test(b64u)) return null;
  try {
    const pad = b64u.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64u.length / 4) * 4, '=');
    const bin = atob(pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function decodeB64UrlJson<T = Record<string, unknown>>(b64u: string): T | null {
  const bytes = decodeB64UrlBytes(b64u);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

function normalizeTeamDomain(raw?: string | null): string | null {
  const s = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  if (!s || !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(s) || s.includes('..')) return null;
  return s;
}

function parseList(raw?: string | null): string[] {
  return String(raw || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
}

async function loadJwks(teamDomain: string, fetchImpl: typeof fetch, forceRefresh = false): Promise<JsonWebKey[]> {
  const cache = getJwksCache();
  const t = Date.now();
  const cached = cache.get(teamDomain);
  if (cached && !forceRefresh && t - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys;
  }
  if (cached && forceRefresh && t - cached.fetchedAt < JWKS_REFRESH_MIN_MS) {
    return cached.keys;
  }
  const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!res?.ok) return cached?.keys || [];
  const data = await res.json<{ keys?: JsonWebKey[] }>().catch(() => null);
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  if (keys.length) cache.set(teamDomain, { keys, fetchedAt: t });
  return keys;
}

export interface CfAccessVerifyResult {
  ok: boolean;
  email?: string;
  commonName?: string;
  reason?: string;
}

/**
 * Cryptographically verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` JWT against the team's JWKS
 * (`https://<teamDomain>/cdn-cgi/access/certs`), checking RS256 signature, `iss`, `aud`, `exp`/`nbf`/`iat`,
 * and optional `ADMIN_EMAILS` allowlist. Always fails closed when `CF_ACCESS_TEAM_DOMAIN` or `CF_ACCESS_AUD`
 * is unset; never trusts raw `cf-access-authenticated-user-email` headers.
 */
export async function verifyCfAccessJwt(
  req: Request,
  env: Partial<Pick<Env, 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD' | 'SANDBOX_ADMIN_EMAILS' | 'ADMIN_EMAILS' | 'CF_ACCESS_SERVICE_CLIENT_ID'>>,
  opts: { fetchImpl?: typeof fetch; nowSec?: number } = {},
): Promise<CfAccessVerifyResult> {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const expectedAuds = parseList(env.CF_ACCESS_AUD);
  if (!teamDomain || !expectedAuds.length) return { ok: false, reason: 'access_unconfigured' };

  const token = (req.headers.get('cf-access-jwt-assertion') || '').trim()
    || (readCookie(req, 'CF_Authorization') || '').trim();
  if (!token) return { ok: false, reason: 'missing_jwt' };

  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(Boolean)) return { ok: false, reason: 'malformed_jwt' };
  const [hPart, pPart, sPart] = parts as [string, string, string];

  const header = decodeB64UrlJson<{ alg?: string; kid?: string }>(hPart);
  const payload = decodeB64UrlJson<{
    iss?: string;
    aud?: string | string[];
    exp?: number;
    nbf?: number;
    iat?: number;
    email?: string;
    common_name?: string;
  }>(pPart);
  const sigBytes = decodeB64UrlBytes(sPart);
  if (!header || !payload || !sigBytes) return { ok: false, reason: 'invalid_encoding' };
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return { ok: false, reason: 'unsupported_alg' };
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const expectedIss = `https://${teamDomain}`;
  const iss = String(payload.iss || '').replace(/\/+$/, '').toLowerCase();
  if (iss !== expectedIss) return { ok: false, reason: 'iss_mismatch' };

  const tokenAuds = Array.isArray(payload.aud)
    ? payload.aud.map(String)
    : typeof payload.aud === 'string' ? [payload.aud] : [];
  if (!tokenAuds.some((a) => expectedAuds.includes(a))) return { ok: false, reason: 'aud_mismatch' };

  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    return { ok: false, reason: 'expired' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) {
    return { ok: false, reason: 'not_yet_valid' };
  }
  if (typeof payload.iat === 'number' && payload.iat > nowSec + 60) {
    return { ok: false, reason: 'future_iat' };
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  let keys = await loadJwks(teamDomain, fetchImpl, false);
  let match = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  if (!match) {
    keys = await loadJwks(teamDomain, fetchImpl, true);
    match = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  }
  if (!match || match.kty !== 'RSA') return { ok: false, reason: 'kid_not_found' };

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      match,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
  } catch {
    return { ok: false, reason: 'jwk_import_failed' };
  }

  const signingInput = new TextEncoder().encode(`${hPart}.${pPart}`);
  const validSig = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    sigBytes as BufferSource,
    signingInput,
  ).catch(() => false);
  if (!validSig) return { ok: false, reason: 'invalid_signature' };

  const email = String(payload.email || '').trim().toLowerCase();
  const commonName = String(payload.common_name || '').trim();
  const adminEmails = parseList(env.SANDBOX_ADMIN_EMAILS || env.ADMIN_EMAILS).map((x) => x.toLowerCase());
  const serviceClients = parseList(env.CF_ACCESS_SERVICE_CLIENT_ID).map((x) => x.toLowerCase());
  if (!adminEmails.length && !serviceClients.length) {
    return { ok: false, reason: 'identity_allowlist_unconfigured' };
  }
  const emailAllowed = !!email && adminEmails.includes(email);
  const serviceAllowed = !!commonName && serviceClients.includes(commonName.toLowerCase());
  if (!emailAllowed && !serviceAllowed) {
    return { ok: false, reason: 'identity_not_allowlisted' };
  }
  return { ok: true, ...(email ? { email } : {}), ...(commonName ? { commonName } : {}) };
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

  // 2. Stripe HMAC-SHA256 verified webhook endpoints
  if (method === 'POST' && (path === '/webhooks/stripe' || path === '/api/stripe/webhook')) {
    return null;
  }

  // 3. Dedicated control & paytest endpoints that enforce their own fail-closed 401 token auth
  if (path.startsWith('/__sandbox/') && path !== '/__sandbox/norulo-bench.js') {
    return null;
  }
  if (path === '/t' || path.startsWith('/t/')) {
    return null;
  }

  // 4. Constant-time Sandbox control token or Paytest key headers
  if (hasSandboxControlAuth(req, env as Pick<Env, 'SANDBOX_CONTROL_TOKEN'>)) return null;
  if (hasPaytestKeyAuth(req, env as Pick<Env, 'PAYTEST_KEY'>)) return null;

  // 5. Cryptographically verified Cloudflare Access JWT (fails closed when unconfigured)
  const access = await verifyCfAccessJwt(req, env);
  if (access.ok) return null;

  // 6. Verified active `role='admin'` session cookie (`__Host-gcp_admin`) — never allowed for login/auth entry pages
  const isLoginOrAuth = path === '/login'
    || path.startsWith('/login/')
    || path === '/api/auth'
    || path.startsWith('/api/auth/')
    || path === '/api/v1/auth'
    || path.startsWith('/api/v1/auth/');
  if (!isLoginOrAuth && (await hasVerifiedAdminSession(req, env))) return null;

  return forbiddenResponse();
}
