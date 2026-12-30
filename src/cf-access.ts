// Cloudflare Access RS256 JWKS verification and Production Admin SSO (`admin.hearthcade.com` only).
// Production-safe: zero imports from `src/sandbox/*`, zero Service Token acceptance, and zero auto-provisioning.
import type { Env, User } from './env';
import { USER_COLS, readCookie, sessionToken } from './auth';
import { withLicense } from './license';
import { resolveSiteOrigins, type Site } from './sites';

interface JwksEntry {
  keys: JsonWebKey[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 5 * 60_000;
const JWKS_REFRESH_MIN_MS = 30_000;
const CLOCK_SKEW_SEC = 15;

let jwksCache: Map<string, JwksEntry> | null = null;
function getJwksCache(): Map<string, JwksEntry> {
  if (!jwksCache) jwksCache = new Map();
  return jwksCache;
}

let claimsMemo: WeakMap<Request, { envKey: string; promise: Promise<CfAccessClaimsResult> }> | null = null;
function getClaimsMemo(): WeakMap<Request, { envKey: string; promise: Promise<CfAccessClaimsResult> }> {
  if (!claimsMemo) claimsMemo = new WeakMap();
  return claimsMemo;
}

let adminSsoUserByRequest: WeakMap<Request, string> | null = null;
function getAdminSsoUserMap(): WeakMap<Request, string> {
  if (!adminSsoUserByRequest) adminSsoUserByRequest = new WeakMap();
  return adminSsoUserByRequest;
}

export function resetCfAccessJwksCache(): void {
  if (jwksCache) jwksCache.clear();
  claimsMemo = null;
  adminSsoUserByRequest = null;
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

export function parseAccessList(raw?: string | null): string[] {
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

export interface CfAccessJwtPayload {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  email?: string;
  sub?: string;
  [key: string]: unknown;
}

export type CfAccessClaimsResult =
  | { ok: true; payload: CfAccessJwtPayload }
  | { ok: false; reason: string };

export interface CfAccessVerifyResult {
  ok: boolean;
  email?: string;
  reason?: string;
}

/**
 * Cryptographically verifies a Cloudflare Access `Cf-Access-Jwt-Assertion` (or `CF_Authorization` cookie)
 * RS256 JWT against `https://<teamDomain>/cdn-cgi/access/certs`, checking `iss`, `aud`, `exp`/`nbf`/`iat`,
 * and signature. Always fails closed when `CF_ACCESS_TEAM_DOMAIN` or `CF_ACCESS_AUD` is unset and never
 * trusts raw `cf-access-authenticated-user-email` headers. Memoized per Request via WeakMap.
 */
export async function verifyCfAccessClaims(
  req: Request,
  env: Partial<Pick<Env, 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD'>>,
  opts: { fetchImpl?: typeof fetch; nowSec?: number } = {},
): Promise<CfAccessClaimsResult> {
  const canMemo = opts.fetchImpl === undefined && opts.nowSec === undefined;
  if (canMemo) {
    const envKey = `${env.CF_ACCESS_TEAM_DOMAIN || ''}|${env.CF_ACCESS_AUD || ''}`;
    const memo = getClaimsMemo();
    const hit = memo.get(req);
    if (hit && hit.envKey === envKey) return hit.promise;
    const promise = verifyCfAccessClaimsUncached(req, env, opts);
    memo.set(req, { envKey, promise });
    return promise;
  }
  return verifyCfAccessClaimsUncached(req, env, opts);
}

async function verifyCfAccessClaimsUncached(
  req: Request,
  env: Partial<Pick<Env, 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD'>>,
  opts: { fetchImpl?: typeof fetch; nowSec?: number } = {},
): Promise<CfAccessClaimsResult> {
  const teamDomain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const expectedAuds = parseAccessList(env.CF_ACCESS_AUD);
  if (!teamDomain || !expectedAuds.length) return { ok: false, reason: 'access_unconfigured' };

  const token = (req.headers.get('cf-access-jwt-assertion') || '').trim()
    || (readCookie(req, 'CF_Authorization') || '').trim();
  if (!token) return { ok: false, reason: 'missing_jwt' };

  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(Boolean)) return { ok: false, reason: 'malformed_jwt' };
  const [hPart, pPart, sPart] = parts as [string, string, string];

  const header = decodeB64UrlJson<{ alg?: string; kid?: string }>(hPart);
  const payload = decodeB64UrlJson<CfAccessJwtPayload>(pPart);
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
  if (typeof payload.nbf === 'number' && (!Number.isFinite(payload.nbf) || payload.nbf > nowSec + CLOCK_SKEW_SEC)) {
    return { ok: false, reason: 'not_yet_valid' };
  }
  if (typeof payload.iat === 'number' && (!Number.isFinite(payload.iat) || payload.iat > nowSec + CLOCK_SKEW_SEC)) {
    return { ok: false, reason: 'future_iat' };
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  let keys = await loadJwks(teamDomain, fetchImpl, false);
  let match = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  if (!match) {
    keys = await loadJwks(teamDomain, fetchImpl, true);
    match = keys.find((k) => (k as { kid?: string }).kid === header.kid);
  }
  if (!match || match.kty !== 'RSA' || typeof match.n !== 'string' || typeof match.e !== 'string') {
    return { ok: false, reason: 'kid_not_found' };
  }

  let cryptoKey: CryptoKey;
  try {
    // Strip `ext` (and extraneous JWK fields): Cloudflare Access JWKS entries with `"ext": true`
    // throw in `workerd` when imported with `extractable: false`.
    const rsaJwk: JsonWebKey = { kty: 'RSA', n: match.n, e: match.e, alg: 'RS256' };
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      rsaJwk,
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

  return { ok: true, payload };
}

/**
 * Production Cloudflare Access human-admin JWT verifier: verifies RS256 signature & claims and requires
 * a human `email` claim explicitly listed in `env.ADMIN_EMAILS`. Fails closed when unconfigured and
 * never accepts Service Tokens or raw spoofable headers.
 */
export async function verifyCfAccessJwt(
  req: Request,
  env: Partial<Pick<Env, 'CF_ACCESS_TEAM_DOMAIN' | 'CF_ACCESS_AUD' | 'ADMIN_EMAILS'>>,
  opts: { fetchImpl?: typeof fetch; nowSec?: number } = {},
): Promise<CfAccessVerifyResult> {
  const claims = await verifyCfAccessClaims(req, env, opts);
  if (!claims.ok) return claims;

  const email = String(claims.payload.email || '').trim().toLowerCase();
  const adminEmails = parseAccessList(env.ADMIN_EMAILS).map((x) => x.toLowerCase());
  if (!adminEmails.length) return { ok: false, reason: 'identity_allowlist_unconfigured' };
  if (!email || !adminEmails.includes(email)) return { ok: false, reason: 'identity_not_allowlisted' };
  return { ok: true, email };
}

/**
 * Production Admin-only SSO resolution (`site === 'admin'` ONLY): maps a cryptographically verified
 * human allowlisted Cloudflare Access JWT (`access.ok && access.email`) to an EXISTING active
 * `role = 'admin'` row in D1. NEVER activates on `play` or `creator`, NEVER accepts Service Tokens,
 * and NEVER auto-creates or upserts users in D1.
 */
export async function adminAccessUserFromRequest(
  env: Env,
  req: Request,
  site?: Site,
): Promise<User | null> {
  if (site !== 'admin') return null;
  if (!env.DB) return null;
  const access = await verifyCfAccessJwt(req, env);
  if (!access.ok || !access.email) return null;

  const email = access.email.toLowerCase();
  const u = await env.DB.prepare(
    `SELECT ${USER_COLS} FROM users u WHERE LOWER(u.email) = ? AND u.role = 'admin' AND u.status = 'active' LIMIT 1`,
  ).bind(email).first<User>();
  if (!u) return null;
  getAdminSsoUserMap().set(req, u.id);
  return withLicense(u);
}

/**
 * True ONLY when THIS request's authenticated `admin` user came from a cryptographically verified human
 * Cloudflare Access JWT on `site === 'admin'` (never on `play` or `creator`, never when authenticated
 * by an explicit `__Host-gcp_admin` session cookie, and never for Service Tokens or non-active/non-admin rows).
 */
export async function isAdminAccessSso(
  env: Env,
  req: Request,
  user: (Pick<User, 'id' | 'role'> & { email?: string | null }) | null | undefined,
  site?: Site,
): Promise<boolean> {
  if (site !== 'admin') return false;
  if (!user || user.role !== 'admin') return false;
  if (adminSsoUserByRequest?.get(req) === user.id) return true;
  // Fallback for direct helper/route calls in tests that did not go through userFromRequest():
  // refuse if an explicit admin session cookie is present so cookie-authenticated requests
  // never inherit Access SSO MFA.
  const sites = resolveSiteOrigins(env, new URL(req.url));
  if (sessionToken(req, site, sites.split ? sites.rootDomain : undefined)) return false;
  if (!user.email) return false;
  const access = await verifyCfAccessJwt(req, env);
  if (!access.ok || !access.email || user.email.toLowerCase() !== access.email.toLowerCase()) return false;
  if (env.DB) {
    const row = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND LOWER(email) = ? AND role = 'admin' AND status = 'active' LIMIT 1",
    ).bind(user.id, access.email.toLowerCase()).first<{ id: string }>();
    if (!row) return false;
  }
  return true;
}
