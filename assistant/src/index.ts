// The creator assistant Worker (hearthcade-assistant). It has no route of its own: the only way in is the platform
// Worker's service binding (src/assistant.ts), which has already checked the sign-in, the creator license and the
// setting, and passes the account and the person's own cookie along. pi and its dependencies live here, not in the
// platform Worker, so the platform starts as fast as before.
import { runTurn, TURN_TIMEOUT_MS, type Caller } from './agent';
import { renderMissing } from './docs';
import * as store from './store';
import type { AEnv, Origins } from './env';
import type { Role } from './reads';
import type {} from '../../src/sandbox/stage';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const err = (status: number, code: string, error: string) => json({ error, code }, status);
const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i;

function caller(req: Request, env: AEnv): Caller | null {
  const h = (k: string) => req.headers.get(k) || '';
  const userId = h('x-hc-user');
  if (!/^[\w-]{1,80}$/.test(userId)) return null;
  const play = ORIGIN_RE.test(h('x-hc-play')) ? h('x-hc-play') : env.PLAY_ORIGIN;
  const creator = ORIGIN_RE.test(h('x-hc-creator')) ? h('x-hc-creator') : env.CREATOR_ORIGIN;
  const host = ORIGIN_RE.test(h('x-hc-host')) ? h('x-hc-host') : creator;
  // the platform sets the role from the site; anything else is the player assistant, the narrower of the two
  const role: Role = h('x-hc-role') === 'creator' ? 'creator' : 'player';
  const sbxToken = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') ? h('x-hc-sbx-token') || undefined : undefined;
  return { userId, role, name: decodeURIComponent(h('x-hc-name')).slice(0, 40) || (role === 'creator' ? 'creator' : 'player'), lang: h('x-hc-lang').slice(0, 10) || 'en', cookie: h('cookie'), origins: { play, creator }, host, ...(sbxToken ? { sbxToken } : {}) };
}

async function loadEntries(env: AEnv, userId: string, id: string): Promise<any[]> {
  const o = await env.FILES.get(store.entriesKey(userId, id));
  if (!o) return [];
  try { const j = await o.json<{ entries?: any[] }>(); return Array.isArray(j.entries) ? j.entries : []; } catch { return []; }
}

const sessionView = (r: store.Row) => ({ id: r.id, title: r.title, created_at: r.created_at, updated_at: r.updated_at, messages: r.messages, busy: r.busy_until > Date.now(), handoff: store.handoffOf(r) });

async function handle(req: Request, env: AEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url), c = caller(req, env);
  if (!c) return err(401, 'unauthorized', 'No account.');
  const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');   // sessions[/:id[/messages|/handoff]]
  if (parts[0] !== 'sessions') return err(404, 'not_found', 'Not found.');
  const id = parts[1], db = env.DB;

  if (!id) {
    if (req.method === 'GET') {
      const limit = Number(req.headers.get('x-hc-daily-limit')) || 0;
      return json({ sessions: (await store.list(db, c.userId, c.role)).map(sessionView), used_today: await store.used(db, store.usageKey(c.userId, c.role)), daily_limit: limit });
    }
    if (req.method === 'POST') return json({ session: sessionView(await store.create(db, env.FILES, c.userId, c.role)) });
    if (req.method === 'DELETE') return json({ deleted: await store.removeAll(db, env.FILES, c.userId, c.role) });
    return err(405, 'method', 'Method not allowed.');
  }
  if (!/^as_[0-9a-f]{24}$/.test(id)) return err(404, 'not_found', 'No such conversation.');
  const row = await store.get(db, c.userId, id, c.role);
  if (!row) return err(404, 'not_found', 'No such conversation.');

  if (parts.length === 2) {
    if (req.method === 'GET') return json({ session: sessionView(row), messages: store.shown(await loadEntries(env, c.userId, id)) });
    if (req.method === 'DELETE') { await store.remove(db, env.FILES, c.userId, id); return json({ ok: true }); }
    return err(405, 'method', 'Method not allowed.');
  }
  // the person dismissed the handover the assistant proposed ("Not now"); sending it goes to the platform (src/support.ts)
  if (parts[2] === 'handoff' && req.method === 'DELETE') { await store.clearHandoff(db, c.userId, id); return json({ ok: true }); }
  if (parts[2] !== 'messages' || req.method !== 'POST') return err(404, 'not_found', 'Not found.');

  const body = await req.json<{ text?: unknown }>().catch(() => ({} as { text?: unknown }));
  const prompt = typeof body.text === 'string' ? body.text.replace(/\u0000/g, '').trim() : '';
  if (!prompt) return err(400, 'bad_request', 'Write a message first.');
  if (prompt.length > 4000) return err(400, 'too_long', 'Keep a message under 4,000 characters.');
  if (!(await store.lock(db, c.userId, id))) return err(409, 'busy', 'This conversation is still answering the last message.');
  const limit = Number(req.headers.get('x-hc-daily-limit')) || 0;
  if (!(limit > 0)) { await store.unlock(db, c.userId, id); return err(429, 'assistant_paused', 'The assistant is not taking messages right now. Try again later.'); }
  const turnAt = Date.now();
  const turnId = crypto.randomUUID();
  const uKey = store.usageKey(c.userId, c.role);
  if (!(await store.spend(db, uKey, limit, turnAt))) { await store.unlock(db, c.userId, id); return err(429, 'daily_limit', 'You reached today\'s limit of assistant messages. It resets at midnight UTC.'); }

  let refunded = false;
  const refundOnce = async () => {
    if (refunded) return;
    refunded = true;
    await store.refundSpend(db, uKey, turnAt, turnId).catch(() => {});
  };

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter(), enc = new TextEncoder();
  let open = true;
  const send = (event: string, data: unknown) => { if (!open) return; w.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)).catch(() => { open = false; }); };
  const work = (async () => {
    let compacted = false;
    const turnTimeoutMs = Math.max(50, Number((env as { ASSISTANT_TURN_TIMEOUT_MS?: string }).ASSISTANT_TURN_TIMEOUT_MS) || TURN_TIMEOUT_MS);
    const turnSignal = AbortSignal.timeout(turnTimeoutMs);
    try {
      const entries = await loadEntries(env, c.userId, id);
      const before = store.shown(entries).length;
      const out = await runTurn(env, c, entries, prompt, {
        onDelta: (t) => send('delta', { t }),
        onTool: (name, phase, ok) => send('tool', { name, phase, ok }),
        onCompact: () => { compacted = true; send('compact', {}); },
        onHandoff: async (h) => { await store.setHandoff(db, c.userId, id, h); send('handoff', h); },
        onMaxToolCalls: (note) => send('note', { code: 'max_tool_calls', note }),
      }, turnSignal, turnTimeoutMs);
      await env.FILES.put(store.entriesKey(c.userId, id), JSON.stringify({ v: 1, entries: out.entries }), { httpMetadata: { contentType: 'application/json' } });
      const after = store.shown(out.entries);
      await store.save(db, c.userId, id, { title: store.titleOf(prompt), added: Math.max(0, after.length - before), tokensIn: out.usage.input, tokensOut: out.usage.output, compacted });
      const last = [...after].reverse().find((m) => m.role === 'assistant');
      if (out.failed || out.httpStatus === 502 || turnSignal.aborted) {
        await refundOnce();
        console.error('assistant model failed', String(out.failed || (turnSignal.aborted ? 'timed out' : `HTTP ${out.httpStatus}`)).slice(0, 300));
        send('error', { code: 'model', error: 'The assistant could not answer just now. Try again in a moment.' });
      }
      send('done', { message: last || null, session: sessionView((await store.get(db, c.userId, id, c.role))!) });
    } catch (e) {
      console.error('assistant turn failed', String((e as Error)?.stack || e).slice(0, 800));
      await refundOnce();
      await store.unlock(db, c.userId, id).catch(() => {});
      const isTimeout = turnSignal.aborted || (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError';
      send('error', { code: isTimeout ? 'model' : 'internal', error: isTimeout ? 'The assistant timed out before finishing. Try again in a moment.' : 'Something went wrong on our side. Try again.' });
    } finally {
      open = false;
      await w.close().catch(() => {});
    }
  })();
  ctx.waitUntil(work);
  return new Response(readable, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}

export default {
  async fetch(req: Request, env: AEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
        const aiFault = (req.headers.get('x-hc-sbx-ai-fault') || '').trim();
        if (aiFault && /^[a-z0-9_.:-]{1,64}$/i.test(aiFault)) {
          const { runWithSandboxFaults } = await import('../../src/sandbox/faults');
          return await runWithSandboxFaults(new Map([['ai', aiFault]]), () => handle(req, env, ctx));
        }
      }
      return await handle(req, env, ctx);
    }
    catch (e) { console.error('assistant failed', String((e as Error)?.stack || e).slice(0, 800)); return err(500, 'internal', 'Something went wrong on our side.'); }
  },
  /** Keeps the rendered pages in step with the site: a deploy or settings change is picked up within the hour. */
  async scheduled(_e: ScheduledController, env: AEnv, ctx: ExecutionContext) {
    const o: Origins = { play: env.PLAY_ORIGIN, creator: env.CREATOR_ORIGIN };
    ctx.waitUntil(store.pruneLoad(env.DB).catch(() => {}));
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') return;
    ctx.waitUntil(renderMissing(env, o).then((n) => { if (n) console.log('assistant docs rendered', n); }).catch((e) => console.error('assistant docs render failed', String(e).slice(0, 300))));
  },
};
