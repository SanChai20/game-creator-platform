// The workbench: a Norulo bench (https://norulo.com) embedded in the creator console. HearthCade keeps no workbench
// of its own; the bench runs each creator's local agents and reaches HearthCade only through its MCP server (/mcp).
//
// Two routes:
//  - POST /api/norulo/session (signed-in console page): opens a bench session for the creator with the server-side API
//    key and returns the one-time client_secret the embed SDK mounts with.
//  - POST /oauth/norulo (Norulo's servers, RFC 8693 token exchange): when a session needs the hearthcade MCP server,
//    Norulo sends an HS256 assertion naming the creator (sub = the external user id given at session open). The answer
//    is a short-lived access token for /mcp issued through the ordinary authorization-code path, so it is listed,
//    expires and is revocable like every other grant. Each creator keeps one such grant: a new one revokes the last.
import { Hono, type Context } from 'hono';
import { AppError, type Env } from './env';
import { rateLimit, requireUser, userById, type AppVariables } from './auth';
import { b64u, now, sha256, token } from './util';
import { getSettings } from './settings';
import type { TokenExchange } from './routes/device';
import { dropGrantLinks } from './grant-links';

type App = { Bindings: Env; Variables: AppVariables };

export const NORULO_API = 'https://api.norulo.com';
export const NORULO_BENCH_KEY = 'pk_live_okeHUqa14TDnj7-iL6CundzL';   // the bench's publishable key (safe in pages)
export const NORULO_SDK = 'https://norulo.com/v1/bench.js';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const CLIENT_NAME = 'Workbench';
const GRANT_KEY = (uid: string) => `norulo-grants:${uid}`;
const KEEP_GRANTS = 3;
const noStore = { 'cache-control': 'no-store' };

// ----- the console: open a session ------------------------------------------------------------------------------------
export const noruloApi = new Hono<App>();

noruloApi.post('/session', async (c) => {
  const u = requireUser(c as never);
  if ((u.status as string) !== 'active') throw new AppError(403, 'This account is not active.', 'forbidden');
  const key = c.env.NORULO_API_KEY;
  if (!key) throw new AppError(503, 'The workbench is not set up yet. Try again later.', 'unavailable');
  await rateLimit(c.env, 'norulo-session:' + u.id, 30, 600);
  const r = await fetch(`${NORULO_API}/v1/bench/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ external_user: { id: u.id, name: u.name }, return_url: `${c.get('sites').creator}/console` }),
  });
  if (!r.ok) {
    console.warn('norulo session', r.status, (await r.text().catch(() => '')).slice(0, 300));
    throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
  }
  const j = await r.json<{ client_secret?: string; url?: string }>();
  if (!j.client_secret) throw new AppError(502, 'The workbench could not be opened. Try again in a minute.', 'upstream');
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
    const signingKey = env.NORULO_TOKEN_SIGNING_KEY;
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
    const bad = claims.iss !== NORULO_API ? 'iss' : claims.aud !== `${origin}/oauth/norulo` ? 'aud' : typeof claims.exp !== 'number' ? 'exp_missing'
      : claims.exp < t ? 'expired' : typeof claims.sub !== 'string' ? 'sub' : typeof claims.jti !== 'string' || !claims.jti ? 'jti' : null;
    if (bad) return refuse('invalid_grant', 'The subject token is not valid.', bad, { iss: claims.iss, aud: claims.aud, exp_in: typeof claims.exp === 'number' ? claims.exp - t : null });
    const sub = claims.sub as string, jti = claims.jti as string, exp = claims.exp as number;
    // each assertion is used once
    const seen = `norulo-jti:${await sha256(jti)}`;
    if (await env.OAUTH_KV.get(seen)) return refuse('invalid_grant', 'The subject token was already used.', 'jti_reused', { sub });
    await env.OAUTH_KV.put(seen, '1', { expirationTtl: Math.max(60, exp - t + 60) });
    const user = await userById(env, sub);
    if (!user || user.status !== 'active') return refuse('invalid_grant', 'This account is not active.', user ? 'inactive' : 'unknown_user', { sub });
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
      for (const old of kept.slice(KEEP_GRANTS)) await env.OAUTH_PROVIDER.revokeGrant(old, user.id).catch(() => {});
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
  return getOAuthApi<Env>({ apiRoute: '/mcp', apiHandler: noRoute as never, defaultHandler: noRoute as never, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', resourceMetadata: { resource: 'https://hearthcade.com/mcp' } }, env);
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
