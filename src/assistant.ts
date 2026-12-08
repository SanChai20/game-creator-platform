// The creator assistant's door on the platform Worker: /api/assistant/* on the Creator site. The assistant itself is its
// own Worker (assistant/, bound here as ASSISTANT), the pi coding agent with a HearthCade extension.
//
// Here, before anything reaches it: the person is signed in, on the Creator site, holds a valid creator license, the
// admin has the assistant on (setting assistant_enabled), and is within the per-minute limit. The assistant gets the
// account id and the person's own Cookie header; with it, it reads page data from this Worker by GET exactly as the
// person's browser would, so it can never see more than they can (assistant/src/reads.ts). It has no way to write.
import { Hono } from 'hono';
import { AppError, type Env, type User } from './env';
import { rateLimit, requireUser, type AppVariables } from './auth';
import { getSettings } from './settings';
import { licenseOf } from './license';

type App = { Bindings: Env; Variables: AppVariables };
export const assistantApi = new Hono<App>();

/** Who may use the assistant: a signed-in account whose creator license is valid right now. */
export function mayUseAssistant(u: Pick<User, 'creator' | 'creator_plan' | 'creator_until' | 'creator_since'> & { creator_licensed?: number | boolean | null } | null, enabled: boolean, at = Date.now()): boolean {
  if (!u || !enabled) return false;
  return licenseOf({ ...u, creator: u.creator_licensed ?? u.creator }, at).active;
}

const PATH = /^\/api\/assistant\/(sessions(?:\/as_[0-9a-f]{24}(?:\/messages)?)?)$/;

assistantApi.all('/*', async (c) => {
  const u = requireUser(c);
  if (c.get('site') !== 'creator' && c.get('sites').split) throw new AppError(404, 'The assistant is on the Creator site.', 'not_found');
  const s = await getSettings(c.env);
  if (!s.assistant_enabled || !c.env.ASSISTANT) throw new AppError(404, 'The assistant is not available.', 'assistant_off');
  if (!mayUseAssistant(u, true)) throw new AppError(403, 'The creator assistant comes with a creator license.', 'license_required');
  const m = new URL(c.req.url).pathname.match(PATH);
  if (!m) throw new AppError(404, 'Not found.', 'not_found');
  const method = c.req.method;
  if (!['GET', 'POST', 'DELETE'].includes(method)) throw new AppError(405, 'Method not allowed.', 'method');
  if (method === 'POST' && m[1].endsWith('/messages')) await rateLimit(c.env, 'assistant:' + u.id, 12, 60);
  else if (method !== 'GET') await rateLimit(c.env, 'assistant-edit:' + u.id, 60, 60);
  const sites = c.get('sites');
  const headers = new Headers({
    'content-type': 'application/json',
    'x-hc-user': u.id,
    'x-hc-name': encodeURIComponent(String(u.name || '').slice(0, 40)),
    'x-hc-lang': String(c.req.query('lang') || u.lang || 'en').slice(0, 10),
    'x-hc-play': sites.play,
    'x-hc-creator': sites.creator,
    'x-hc-host': c.get('reqOrigin'),
    'x-hc-daily-limit': String(Math.max(0, Number(s.assistant_daily_messages) || 0)),
    cookie: c.req.header('cookie') || '',
  });
  const res = await c.env.ASSISTANT.fetch(new Request('https://assistant.internal/' + m[1], { method, headers, body: method === 'POST' ? await c.req.text() : undefined }));
  const out = new Headers({ 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
  if (out.get('content-type')!.startsWith('text/event-stream')) out.set('x-accel-buffering', 'no');
  return new Response(res.body, { status: res.status, headers: out });
});
