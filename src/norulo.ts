// The workbench: a Norulo bench (https://norulo.com) embedded in the creator console. HearthCade keeps no workbench
// of its own; the bench runs each creator's local agents and reaches HearthCade only through its MCP server (/mcp).
//
// Two routes:
//  - POST /api/norulo/session (signed-in console page): opens a bench session for the creator with the server-side API
//    key and returns the one-time client_secret the embed SDK mounts with.
//  - POST /oauth/norulo (Norulo's servers, RFC 8693 token exchange): when a session needs the hearthcade MCP server,
//    Norulo sends an HS256 assertion naming the creator (sub = the external user id given at session open). The answer
//    is a short-lived access token for /mcp issued through the ordinary authorization-code path, so it is listed,
//    expires and is revocable like every other grant. Each creator keeps up to KEEP_GRANTS recent grants (for multiple
//    tabs) and older ones are revoked.
//
// A bench opened on HearthCade lives on Norulo's side, so signing out here does not close it. Two things make that harmless
// (review 2026-12-22, finding 9): workbench_logins remembers which sign-ins opened a bench, and no token is given while
// none of them is signed in; and the id Norulo knows the person by carries a count (users.workbench_gen) that goes up
// when sign-ins are ended for safety (stopWorkbench), so every bench opened before that stays without a token.
import { Hono, type Context } from 'hono';
import { AppError, type Env } from './env';
import { claimMark, loginIdOf, rateLimit, requireUser, userById, type AppVariables, type Ctx } from './auth';
import { requireConfirmed } from './mfa';
import { b64u, now, sha256, token } from './util';
import { getSettings } from './settings';
import type { TokenExchange } from './routes/device';
import { dropGrantLinks } from './grant-links';
import { WORKBENCH_CLIENT } from './mcp/workbench';
import type {} from './sandbox/stage';

type App = { Bindings: Env; Variables: AppVariables };

export const NORULO_API = 'https://api.norulo.com';
export const NORULO_BENCH_KEY = 'pk_live_okeHUqa14TDnj7-iL6CundzL';   // the bench's publishable key (safe in pages)
export const NORULO_SDK = 'https://norulo.com/v1/bench.js';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const CLIENT_NAME = WORKBENCH_CLIENT;
const GRANT_KEY = (uid: string) => `norulo-grants:${uid}`;
const KEEP_GRANTS = 3;
const MAX_ASSERTION_TTL_S = 3600;
const SESSION_TIMEOUT_MS = 15_000;
const noStore = { 'cache-control': 'no-store' };

// ----- who opened a bench, and stopping them -------------------------------------------------------------------------
/** The id Norulo knows this person by. The first count is left out, so a bench keeps its history from before counts. */
const externalId = (userId: string, gen: number) => (gen ? `${userId}.${gen}` : userId);
function fromExternalId(sub: string): { uid: string; gen: number } {
  const m = /^(.+)\.([1-9]\d{0,9})$/.exec(sub);
  return m ? { uid: m[1], gen: Number(m[2]) } : { uid: sub, gen: 0 };
}

/** Whether a bench opened under this count may still act: the count is the current one, and a sign-in that opened a bench
 *  is still signed in. */
async function benchStands(env: Pick<Env, 'DB'>, userId: string, gen: number): Promise<boolean> {
  const hasSessionLogin = !!(await env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ?1 AND u.workbench_gen = ?2 AND EXISTS (
      SELECT 1 FROM workbench_logins w JOIN sessions s ON s.id = w.login_id AND s.user_id = w.user_id AND s.expires_at > ?3 WHERE w.user_id = u.id)`)
    .bind(userId, gen, now()).first());
  if (hasSessionLogin) return true;
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const { hasSandboxAccessWorkbenchLogin } = await import('./sandbox/norulo');
    return hasSandboxAccessWorkbenchLogin(env, userId, gen, now());
  }
  return false;
}

/**
 * Sign-ins of this account were ended for safety (sign out everywhere else, two-factor sign-in turned off, the emergency
 * stop, a suspension): every bench they opened loses its access now and gets no new token. `keep` is the sign-in that
 * goes on: when it is the only one that ever opened a bench, nothing changes; otherwise it opens the bench again, and
 * its conversation starts fresh, since the bench cannot tell which sign-in a conversation belongs to.
 */
export async function stopWorkbench(env: Env, userId: string, keep: string | null = null): Promise<void> {
  const [r] = await env.DB.batch([
    env.DB.prepare('UPDATE users SET workbench_gen = workbench_gen + 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM workbench_logins WHERE user_id = ?1 AND login_id IS NOT ?2)').bind(userId, keep),
    env.DB.prepare('DELETE FROM workbench_logins WHERE user_id = ?1 AND login_id IS NOT ?2').bind(userId, keep),
  ]);
  let ssoCleared = false;
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const { clearSandboxAccessWorkbenchLogin } = await import('./sandbox/norulo');
    ssoCleared = await clearSandboxAccessWorkbenchLogin(env, userId);
    if (ssoCleared && !r.meta.changes) {
      await env.DB.prepare('UPDATE users SET workbench_gen = workbench_gen + 1 WHERE id = ?1').bind(userId).run();
    }
  }
  if (r.meta.changes || ssoCleared || !keep) await revokeWorkbenchGrants(env, userId).catch(() => false);
}

/** One browser signed out: when no other sign-in has the bench open, its access ends now instead of within the hour. */
export async function endWorkbenchIfUnused(env: Env, userId: string): Promise<void> {
  const open = await env.DB.prepare('SELECT 1 FROM workbench_logins w JOIN sessions s ON s.id = w.login_id AND s.expires_at > ?2 WHERE w.user_id = ?1 LIMIT 1').bind(userId, now()).first();
  if (!open) {
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      const { clearSandboxAccessWorkbenchLogin } = await import('./sandbox/norulo');
      await clearSandboxAccessWorkbenchLogin(env, userId);
    }
    await revokeWorkbenchGrants(env, userId).catch(() => false);
  }
}

function safeLanguageHint(raw: unknown): string | undefined {
  const s = String(raw || '').trim();
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(s) ? s : undefined;
}

// ----- the console: open a session ------------------------------------------------------------------------------------
export const noruloApi = new Hono<App>();

noruloApi.post('/session', async (c) => {
  const u = requireUser(c as never);
  if ((u.status as string) !== 'active') throw new AppError(403, 'This account is not active.', 'forbidden');
  const key = String(c.env.NORULO_API_KEY || '').trim();
  if (!key) throw new AppError(503, 'The workbench is not set up yet. Try again later.', 'unavailable');
  await rateLimit(c.env, 'norulo-session:' + u.id, 30, 600);
  const body = await c.req.json<{ language?: unknown }>().catch(() => ({} as { language?: unknown }));
  const langHint = safeLanguageHint(body?.language);
  // The bench acts on every game of the account, so a sign-in's first opening asks for the confirmation that connecting
  // any other agent asks for.
  const sites = c.get('sites');
  const login = await loginIdOf(c.req.raw, c.get('site'), sites?.split ? sites.rootDomain : undefined);
  if (!(await c.env.DB.prepare('SELECT 1 FROM workbench_logins WHERE login_id = ? AND user_id = ?').bind(login, u.id).first())) await requireConfirmed(c as unknown as Ctx);
  // recorded only while the sign-in stands, before the count is read: a stop landing in between leaves this bench on the old count
  const noted = await c.env.DB.prepare('INSERT INTO workbench_logins (login_id, user_id, opened_at) SELECT id, user_id, ?3 FROM sessions WHERE id = ?1 AND user_id = ?2 ON CONFLICT(login_id) DO UPDATE SET opened_at = excluded.opened_at')
    .bind(login, u.id, now()).run();
  if (!noted.meta.changes) {
    const sbxSso = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
      ? await (await import('./sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))
      : false;
    if (!sbxSso) throw new AppError(401, 'Sign in first.', 'unauthenticated');
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      await (await import('./sandbox/norulo')).recordSandboxAccessWorkbenchLogin(c.env, u.id, now());
    }
  }
  const gen = (await c.env.DB.prepare('SELECT workbench_gen AS n FROM users WHERE id = ?').bind(u.id).first<{ n: number }>())?.n || 0;
  const hostContext: Record<string, unknown> = { site: 'hearthcade-creator', page: 'workbench', ...(langHint ? { language: langHint } : {}) };
  const reqBody = { external_user: { id: externalId(u.id, gen), name: u.name }, host_context: hostContext, return_url: `${c.get('sites').creator}/console` };
  let r: Response;
  let sbxBenchKey = '';
  let sbxSdkUrl = '';
  let sbxMode: 'mock' | 'real-sandbox' = 'mock';
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const sbxFaults = await import('./sandbox/faults');
    const sbxMocks = await import('./sandbox/mocks');
    const sbxNorulo = await import('./sandbox/norulo');
    const hasFault = await sbxFaults.hasActiveSandboxFault(c.env, 'norulo');
    const realCfg = hasFault ? null : await sbxNorulo.readSandboxRealNoruloConfig(c.env);
    if (!hasFault && realCfg?.enabled) {
      if (!sbxNorulo.isValidSandboxNoruloApiBase(realCfg.apiBase) || !sbxNorulo.isValidNoruloPublishableKey(realCfg.benchKey)) {
        console.warn('norulo real-sandbox misconfigured', realCfg.apiBase, Boolean(realCfg.benchKey));
        throw new AppError(503, 'The workbench is not set up yet. Try again later.', 'unavailable');
      }
      sbxBenchKey = realCfg.benchKey;
      sbxSdkUrl = sbxNorulo.SANDBOX_NORULO_SDK_PROXY_URL;
      sbxMode = 'real-sandbox';
      try {
        r = await fetch(`${realCfg.apiBase}/v1/bench/sessions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify(reqBody),
          signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
        });
      } catch (e) {
        console.warn('norulo real-sandbox session fetch error', String((e as Error)?.message || e).slice(0, 200));
        throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
      }
    } else {
      sbxBenchKey = sbxMocks.SANDBOX_NORULO_BENCH_KEY;
      sbxSdkUrl = sbxMocks.SANDBOX_NORULO_SDK_URL;
      try {
        r = await sbxMocks.mockSandboxNoruloSession(c.env, reqBody);
      } catch (e) {
        console.warn('norulo session sandbox fault', String((e as Error)?.message || e).slice(0, 200));
        throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
      }
    }
  } else {
    try {
      r = await fetch(`${NORULO_API}/v1/bench/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      });
    } catch (e) {
      console.warn('norulo session fetch error', String((e as Error)?.message || e).slice(0, 200));
      throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
    }
  }
  if (!r.ok) {
    console.warn('norulo session', r.status, (await r.text().catch(() => '')).slice(0, 300));
    throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
  }
  const j = await r.json<{ client_secret?: string; url?: string }>().catch(() => ({} as { client_secret?: string; url?: string }));
  if (!j.client_secret) throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    return c.json({
      client_secret: j.client_secret,
      publishable_key: sbxBenchKey,
      bench_key: sbxBenchKey,
      sdk: sbxSdkUrl,
      sdk_url: sbxSdkUrl,
      mode: sbxMode,
    }, 200, noStore);
  }
  return c.json({ client_secret: j.client_secret, publishable_key: NORULO_BENCH_KEY, sdk: NORULO_SDK }, 200, noStore);
});

// ----- Norulo's servers: exchange an assertion for an /mcp token ------------------------------------------------------
const b64uDecode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (ch) => ch.charCodeAt(0));

/** The verified claims of an HS256 JWT, or null. Constant-time signature check. */
export async function verifyAssertion(jwt: string, signingKey: string): Promise<Record<string, unknown> | null> {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts.every(Boolean)) return null;
  const [h, p, s] = parts as [string, string, string];
  let header: { alg?: string };
  try { header = JSON.parse(new TextDecoder().decode(b64uDecode(h))); } catch { return null; }
  if (header.alg !== 'HS256') return null;
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(signingKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  let sig: Uint8Array;
  try { sig = b64uDecode(s); } catch { return null; }
  if (!(await crypto.subtle.verify('HMAC', k, sig, new TextEncoder().encode(`${h}.${p}`)))) return null;
  try { return JSON.parse(new TextDecoder().decode(b64uDecode(p))); } catch { return null; }
}

const oauthError = (error: string, description: string, status = 400) =>
  new Response(JSON.stringify({ error, error_description: description }), { status, headers: { 'content-type': 'application/json', ...noStore } });

export function noruloToken(exchange: TokenExchange) {
  const r = new Hono<App>();
  r.post('/', async (c: Context<App>) => {
    const env = c.env, origin = c.get('origin');
    const signingKey = String(env.NORULO_TOKEN_SIGNING_KEY || '').trim();
    if (!signingKey) return oauthError('server_error', 'Token exchange is not set up.', 503);
    const form = new URLSearchParams(await c.req.text().catch(() => ''));
    // every refusal is logged with its reason (never the token), so a failing exchange can be traced in the Worker's logs
    const refuse = (error: string, description: string, why: string, extra: Record<string, unknown> = {}, status = 400) => {
      console.warn(JSON.stringify({ event: 'norulo_token_refused', why, ...extra }));
      return oauthError(error, description, status);
    };
    if (form.get('grant_type') !== TOKEN_EXCHANGE) return refuse('unsupported_grant_type', `Use grant_type=${TOKEN_EXCHANGE}.`, 'grant_type', { grant_type: form.get('grant_type') });
    const resource = `${origin}/mcp`;
    if (form.get('resource') && form.get('resource') !== resource) return refuse('invalid_target', `Only ${resource} is served here.`, 'resource', { resource: form.get('resource') });
    const claims = await verifyAssertion(form.get('subject_token') || '', signingKey);
    const t = Math.floor(now() / 1000);
    if (!claims) return refuse('invalid_grant', 'The subject token is not valid.', 'signature');
    let allowedIssuers = [NORULO_API];
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
      const sbxNorulo = await import('./sandbox/norulo');
      const realCfg = await sbxNorulo.readSandboxRealNoruloConfig(env);
      const sbxApi = sbxNorulo.isValidSandboxNoruloApiBase(realCfg.apiBase) ? realCfg.apiBase : sbxNorulo.DEFAULT_SANDBOX_NORULO_API_BASE;
      allowedIssuers = [sbxApi, NORULO_API];
    }
    const issOk = typeof claims.iss === 'string' && allowedIssuers.includes(claims.iss);
    const exp = claims.exp;
    const nbf = claims.nbf;
    const bad = !issOk ? 'iss'
      : claims.aud !== `${origin}/oauth/norulo` ? 'aud'
      : typeof exp !== 'number' || !Number.isFinite(exp) ? 'exp_missing'
      : exp <= t ? 'expired'
      : exp - t > MAX_ASSERTION_TTL_S ? 'exp_too_far'
      : nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf) || nbf > t + 60) ? 'nbf'
      : typeof claims.sub !== 'string' || !claims.sub ? 'sub'
      : typeof claims.jti !== 'string' || !claims.jti ? 'jti'
      : null;
    if (bad) return refuse('invalid_grant', 'The subject token is not valid.', bad, { iss: claims.iss, aud: claims.aud, exp_in: typeof exp === 'number' && Number.isFinite(exp) ? exp - t : null });
    const sub = claims.sub as string, jti = claims.jti as string, validExp = exp as number;
    // each assertion is used once (atomic D1 claim; fails closed 503 on storage error)
    const seen = `norulo-jti:${await sha256(jti)}`;
    const jtiTtlS = Math.max(60, Math.min(MAX_ASSERTION_TTL_S + 60, validExp - t + 60));
    let claimed: boolean;
    try {
      claimed = await claimMark(env, seen, jtiTtlS);
    } catch {
      return refuse('server_error', 'Could not verify token replay state.', 'jti_store_error', { sub }, 503);
    }
    if (!claimed) return refuse('invalid_grant', 'The subject token was already used.', 'jti_reused', { sub });
    const { uid, gen } = fromExternalId(sub), user = await userById(env, uid);
    if (!user || user.status !== 'active') return refuse('invalid_grant', 'This account is not active.', user ? 'inactive' : 'unknown_user', { sub });
    const stopped = () => refuse('invalid_grant', 'This workbench was signed out. Open it again on HearthCade.', 'signed_out', { sub });
    if (!(await benchStands(env, user.id, gen))) return stopped();
    try { await rateLimit(env, 'norulo-token:' + user.id, 120, 3600); } catch { return refuse('slow_down', 'Too many token requests for this account.', 'rate', { sub }, 429); }

    // Issue through the ordinary authorization-code path (as device sign-in does): listed, expiring, revocable.
    const redirectUri = `${origin}/oauth/code`;
    const oc = await env.OAUTH_PROVIDER.createClient({ clientName: CLIENT_NAME, redirectUris: [redirectUri], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code'], responseTypes: ['code'] });
    const verifier = token(32), challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: { responseType: 'code', clientId: oc.clientId, redirectUri, scope: ['games'], state: 'norulo', codeChallenge: challenge, codeChallengeMethod: 'S256', resource },
      userId: user.id,
      metadata: { client: CLIENT_NAME, via: 'workbench' },
      scope: ['games'],
      props: { userId: user.id, client: CLIENT_NAME },
    });
    const code = new URL(redirectTo).searchParams.get('code') || '';
    const res = await exchange(env, c.executionCtx as ExecutionContext, origin, new URLSearchParams({ grant_type: 'authorization_code', code, client_id: oc.clientId, redirect_uri: redirectUri, code_verifier: verifier, resource }));
    const tokens = await res.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!res.ok || typeof tokens.access_token !== 'string') return oauthError('server_error', 'Could not issue a token.', 500);
    // the creator's workbench grants: the newest KEEP_GRANTS stay (sessions in other tabs may still use them), older ones are revoked
    const grantId = tokens.access_token.split(':')[1] || '';
    if (grantId) {
      let kept: string[] = [];
      try { kept = JSON.parse((await env.OAUTH_KV.get(GRANT_KEY(user.id))) || '[]'); } catch { kept = []; }
      kept = [grantId, ...kept.filter((g) => typeof g === 'string' && g !== grantId)];
      await env.OAUTH_KV.put(GRANT_KEY(user.id), JSON.stringify(kept.slice(0, KEEP_GRANTS)));
      for (const old of kept.slice(KEEP_GRANTS)) {
        await env.OAUTH_PROVIDER.revokeGrant(old, user.id).catch(() => {});
        await dropGrantLinks(env, old, user.id).catch(() => {});
      }
    }
    // stopped while the token was being made: the stop may have read the list before this grant was on it
    if (!(await benchStands(env, user.id, gen))) {
      if (grantId) {
        await env.OAUTH_PROVIDER.revokeGrant(grantId, user.id).catch(() => {});
        await dropGrantLinks(env, grantId, user.id).catch(() => {});
      }
      return stopped();
    }
    const s = await getSettings(env);
    return c.json({ access_token: tokens.access_token, issued_token_type: ACCESS_TOKEN_TYPE, token_type: 'Bearer', expires_in: Number(tokens.expires_in) || s.oauth_access_ttl_s, scope: 'games' }, 200, noStore);
  });
  return r;
}

// ----- the account changed: end its workbench grants ------------------------------------------------------------------
async function oauthApiFor(env: Env) {
  if (env.OAUTH_PROVIDER) return env.OAUTH_PROVIDER;
  if (!env.OAUTH_KV) return null;
  const { getOAuthApi } = await import('@cloudflare/workers-oauth-provider');
  const noRoute = { fetch: () => new Response(null, { status: 404 }) };
  const resource = `${(env.PUBLIC_ORIGIN || 'https://hearthcade.com').replace(/\/+$/, '')}/mcp`;
  return getOAuthApi<Env>({ apiRoute: '/mcp', apiHandler: noRoute as never, defaultHandler: noRoute as never, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', resourceMetadata: { resource } }, env);
}

/** A suspended or deleted account: revokes the grants the workbench was given for it, and the upload and download links
 *  they made, now rather than when the tokens expire. False when one could not be revoked (the list is kept to retry). */
export async function revokeWorkbenchGrants(env: Env, userId: string): Promise<boolean> {
  let kept: string[] = [];
  try { kept = JSON.parse((await env.OAUTH_KV.get(GRANT_KEY(userId))) || '[]'); } catch { kept = []; }
  if (!kept.length) return true;
  const api = await oauthApiFor(env).catch(() => null);
  if (!api) return false;
  const left: string[] = [];
  for (const g of kept) {
    try { await api.revokeGrant(g, userId); await dropGrantLinks(env, g, userId); } catch { left.push(g); }
  }
  if (left.length) await env.OAUTH_KV.put(GRANT_KEY(userId), JSON.stringify(left));
  else await env.OAUTH_KV.delete(GRANT_KEY(userId));
  return !left.length;
}
