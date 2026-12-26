// The assistants' door on the platform Worker: /api/assistant/*. The assistant itself is its own Worker (assistant/,
// bound here as ASSISTANT), the pi coding agent with a HearthCade extension. Two assistants with separate jobs:
//   - the creator assistant, on the Creator site, for accounts with a valid creator license (setting assistant_enabled);
//   - the player assistant, on the Play site, for any signed-in account (setting player_assistant_enabled).
// The role comes from the site the request arrived on, decided here and never by the browser or the model: it picks the
// tools the assistant gets (assistant/src/reads.ts ROLE_TOOLS) and keeps the two sets of conversations apart.
//
// Here, before anything reaches it: the person is signed in, the assistant for this site is on and they may use it, and
// they are within the per-minute limit. The assistant gets the account id and the person's own Cookie header; with it,
// it reads page data from this Worker by GET exactly as the person's browser would, so it can never see more than they
// can (assistant/src/reads.ts). It cannot write: src/index.ts refuses its writes but a creator's draft reply to a buyer,
// and a handover to support is only sent by the person from their own browser (src/support.ts).
import { Hono } from 'hono';
import { AppError, type Env, type User } from './env';
import { rateLimit, requireUser, type AppVariables } from './auth';
import { getSettings } from './settings';
import { licenseOf } from './license';
import type {} from './sandbox/stage';

type App = { Bindings: Env; Variables: AppVariables };
export const assistantApi = new Hono<App>();

/** Who may use the assistant: a signed-in account whose creator license is valid right now. */
export function mayUseAssistant(u: Pick<User, 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'> & { creator_licensed?: number | boolean | null } | null, enabled: boolean, at = Date.now()): boolean {
  if (!u || !enabled) return false;
  return licenseOf({ ...u, creator: u.creator_licensed ?? u.creator }, at).active;
}

/** Which assistant a site has: the creator assistant on Creator, the player assistant on Play, none on Admin. */
export function assistantRole(site: string): 'creator' | 'player' | null {
  return site === 'creator' ? 'creator' : site === 'play' ? 'player' : null;
}

/** Extra daily creator assistant messages granted by active user_perks (kind = 'assistant_boost'). */
export async function assistantBoostFor(env: Pick<Env, 'DB'>, userId: string, at = Date.now()): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(value_int), 0) AS boost FROM user_perks WHERE user_id = ?1 AND kind = 'assistant_boost' AND revoked_at IS NULL AND starts_at <= ?2 AND ends_at > ?2"
  ).bind(userId, at).first<{ boost: number }>();
  return Math.max(0, Number(row?.boost) || 0);
}

/** Total daily assistant message allowance for a user and role (base setting + active creator perks). */
export async function assistantDailyLimit(
  env: Pick<Env, 'DB'>,
  userId: string,
  role: 'creator' | 'player',
  s: { assistant_daily_messages: number; player_assistant_daily_messages: number },
  at = Date.now(),
): Promise<number> {
  const base = Math.max(0, Number(role === 'creator' ? s.assistant_daily_messages : s.player_assistant_daily_messages) || 0);
  if (role !== 'creator') return base;
  return base + await assistantBoostFor(env, userId, at);
}

const PATH = /^\/api\/assistant\/(sessions(?:\/as_[0-9a-f]{24}(?:\/messages|\/handoff)?)?)$/;

assistantApi.all('/*', async (c) => {
  const u = requireUser(c);
  const role = assistantRole(c.get('site'));
  if (!role) throw new AppError(404, 'Not found.', 'not_found');
  const s = await getSettings(c.env);
  if (!c.env.ASSISTANT || !(role === 'creator' ? s.assistant_enabled : s.player_assistant_enabled)) throw new AppError(404, 'The assistant is not available.', 'assistant_off');
  if (role === 'creator' && !mayUseAssistant(u, true)) throw new AppError(403, 'The creator assistant comes with a creator license.', 'license_required');
  const m = new URL(c.req.url).pathname.match(PATH);
  if (!m) throw new AppError(404, 'Not found.', 'not_found');
  const method = c.req.method;
  if (!['GET', 'POST', 'DELETE'].includes(method)) throw new AppError(405, 'Method not allowed.', 'method');
  if (method === 'POST' && m[1].endsWith('/messages')) await rateLimit(c.env, 'assistant:' + u.id, 12, 60);
  else if (method !== 'GET') await rateLimit(c.env, 'assistant-edit:' + u.id, 60, 60);
  const daily = await assistantDailyLimit(c.env, u.id, role, s);
  const sites = c.get('sites');
  const headers = new Headers({
    'content-type': 'application/json',
    'x-hc-user': u.id,
    'x-hc-name': encodeURIComponent(String(u.name || '').slice(0, 40)),
    'x-hc-lang': String(c.req.query('lang') || u.lang || 'en').slice(0, 10),
    'x-hc-play': sites.play,
    'x-hc-creator': sites.creator,
    'x-hc-host': c.get('reqOrigin'),
    'x-hc-role': role,
    'x-hc-daily-limit': String(daily),
    cookie: c.req.header('cookie') || '',
  });
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if (c.env.SANDBOX_CONTROL_TOKEN) headers.set('x-hc-sbx-token', c.env.SANDBOX_CONTROL_TOKEN);
    if (method === 'POST' && m[1].endsWith('/messages')) {
      const aiFault = await (await import('./sandbox/faults')).takeSandboxFault(c.env, 'ai');
      if (aiFault) headers.set('x-hc-sbx-ai-fault', aiFault);
    }
  }
  const res = await c.env.ASSISTANT.fetch(new Request('https://assistant.internal/' + m[1], { method, headers, body: method === 'POST' ? await c.req.text() : undefined }));
  const out = new Headers({ 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
  if (out.get('content-type')!.startsWith('text/event-stream')) out.set('x-accel-buffering', 'no');
  return new Response(res.body, { status: res.status, headers: out });
});
