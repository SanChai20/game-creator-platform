// Support requests on the site: a person writes to support from Help and support, or sends a handover an assistant
// proposed (assistant/src/agent.ts, request_human_support). A person on staff answers from Admin, Support; the writer is
// emailed and reads the answer on the site.
//
// Staff answer from Admin, Helpdesk (/helpdesk on the admin site).
// Only the signed-in person creates a request for themselves, from their own browser: the assistant Worker cannot (it
// can only read, src/index.ts refuses its writes). When a request comes from an assistant conversation, the conversation
// as the person saw it is copied in, so staff do not have to ask again.
//
// The AI layer sorts each new request (src/ai-tasks.ts triageSupport): a topic, an urgency and whether it needs a
// person's decision. Those order the admin queue; nothing is decided or sent by them. Staff can ask for a draft reply or
// a translation, edit it and send it themselves.
import { Hono } from 'hono';
import { AppError, notFound, type Env } from './env';
import { rateLimit, requireUser, type AppVariables } from './auth';
import { getSettings } from './settings';
import { notifyAdmins, sendMail } from './mail';
import { resolveSiteOrigins } from './sites';
import { now, rid } from './util';
import { draftSupportReply, scrubSummary, translateText, triageSupport, SUPPORT_CATEGORIES } from './ai-tasks';
import { draftSupportTicketById } from './ai-triage';

export const TOPICS = ['purchase', 'account', 'game_problem', 'creator', 'report', 'other'] as const;
export type Topic = (typeof TOPICS)[number];
export const SOURCES = ['form', 'player_assistant', 'creator_assistant'] as const;
export type Source = (typeof SOURCES)[number];
export type Status = 'open' | 'answered' | 'closed';
export const MAX_BODY = 4000, MAX_SUBJECT = 120, MAX_MESSAGES = 50;
/** New requests a person may open in a day, and requests open at once: enough for anyone, not enough to flood the queue. */
export const DAILY_NEW = 5, MAX_OPEN = 5;

export interface Ticket {
  id: string; user_id: string; site: string; source: Source; topic: Topic; subject: string; status: Status; lang: string;
  context: string | null; ai_category: string | null; ai_urgency: number | null; ai_human: number | null; ai_model: string | null;
  ai_priority?: string | null; ai_draft?: string | null; ai_draft_at?: number | null; ai_draft_model?: string | null;
  last_from: 'user' | 'support'; created_at: number; updated_at: number; closed_at: number | null;
}
export interface Message { id: string; author: 'user' | 'support'; body: string; created_at: number }

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
/** A plain email: the lines as text, and the same lines as escaped paragraphs. */
const mail = (to: string, subject: string, lines: string[]) => ({ to, subject, text: lines.join('\n\n'), html: lines.map((l) => `<p style="white-space:pre-wrap">${esc(l)}</p>`).join('') });

export const cleanText = (s: unknown, max: number) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
export const isTopic = (v: unknown): v is Topic => TOPICS.includes(v as Topic);
const isSource = (v: unknown): v is Source => SOURCES.includes(v as Source);

// ----- the assistant conversation a handover came from -----------------------------------------------------------
/** The conversation as the person saw it (their words and the answers), from the assistant's stored entries. Pure. */
export function transcript(entries: any[], max = 24): { role: 'user' | 'assistant'; text: string }[] {
  const out: { role: 'user' | 'assistant'; text: string }[] = [];
  const textOf = (c: any) => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('') : '';
  for (const e of entries || []) {
    if (e?.type !== 'message' || !e.message) continue;
    const m = e.message, t = textOf(m.content).trim();
    if (!t || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role === 'assistant') last.text += '\n\n' + t;
    else out.push({ role: m.role, text: t });
  }
  return out.slice(-max).map((x) => ({ ...x, text: x.text.slice(0, 1500) }));
}

async function assistantContext(env: Env, userId: string, sessionId: unknown, role: 'player' | 'creator'): Promise<string | null> {
  const id = String(sessionId || '');
  if (!/^as_[0-9a-f]{24}$/.test(id)) return null;
  const row = await env.DB.prepare('SELECT id FROM assistant_sessions WHERE id = ? AND user_id = ? AND role = ?').bind(id, userId, role).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE assistant_sessions SET handoff = NULL WHERE id = ? AND user_id = ?').bind(id, userId).run();
  const o = await env.FILES.get(`assistant/sessions/${userId}/${id}.json`).catch(() => null);
  if (!o) return null;
  try { return JSON.stringify({ assistant: role, session: id, messages: transcript(((await o.json()) as any)?.entries || []) }); } catch { return null; }
}

// ----- the writer's side ------------------------------------------------------------------------------------------
export async function ticketOf(env: Env, id: string): Promise<Ticket | null> {
  return env.DB.prepare('SELECT * FROM support_tickets WHERE id = ?').bind(id).first<Ticket>();
}
async function messagesOf(env: Env, id: string): Promise<Message[]> {
  return (await env.DB.prepare('SELECT id, author, body, created_at FROM support_messages WHERE ticket_id = ? ORDER BY created_at, rowid').bind(id).all<Message>()).results;
}
const listView = (t: Ticket) => ({ id: t.id, subject: t.subject, topic: t.topic, status: t.status, source: t.source, last_from: t.last_from, created_at: t.created_at, updated_at: t.updated_at });
export async function userView(env: Env, t: Ticket) {
  return { ...listView(t), from_assistant: t.source !== 'form', messages: await messagesOf(env, t.id) };
}

export async function create(env: Env, userId: string, b: { subject?: unknown; body?: unknown; topic?: unknown; source?: unknown; assistant_session?: unknown; lang?: unknown }, site: string, at = now()): Promise<Ticket> {
  const subject = cleanText(b.subject, MAX_SUBJECT).replace(/\n+/g, ' '), body = cleanText(b.body, MAX_BODY);
  if (subject.length < 3) throw new AppError(400, 'Give your request a short subject.', 'subject');
  if (body.length < 10) throw new AppError(400, 'Say a little more about what you need (at least 10 characters).', 'body');
  const source: Source = isSource(b.source) ? b.source : 'form';
  // a handover is sent from the site the assistant is on: a player assistant one from Play, a creator one from Creator
  if (source === 'creator_assistant' && site !== 'creator') throw new AppError(400, 'Send this from the Creator site.', 'site');
  if (source === 'player_assistant' && site === 'creator') throw new AppError(400, 'Send this from the Play site.', 'site');
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND status != 'closed'").bind(userId).first<{ n: number }>();
  if ((open?.n || 0) >= MAX_OPEN) throw new AppError(409, `You have ${MAX_OPEN} open requests. Add to one of them, or close one you no longer need.`, 'too_many_open');
  const day = await env.DB.prepare('SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND created_at > ?').bind(userId, at - 86400000).first<{ n: number }>();
  if ((day?.n || 0) >= DAILY_NEW) throw new AppError(429, 'You opened several requests today. Add to an open one instead.', 'daily_limit');
  const context = source === 'form' ? null : await assistantContext(env, userId, b.assistant_session, source === 'creator_assistant' ? 'creator' : 'player');
  const id = 'st_' + rid(20), lang = cleanText(b.lang, 10) || 'en';
  await env.DB.batch([
    env.DB.prepare('INSERT INTO support_tickets (id, user_id, site, source, topic, subject, status, lang, context, last_from, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, userId, site === 'creator' ? 'creator' : 'play', source, isTopic(b.topic) ? b.topic : 'other', subject, 'open', lang, context, 'user', at, at),
    env.DB.prepare('INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind('sm_' + rid(16), id, 'user', userId, body, at),
  ]);
  return (await ticketOf(env, id))!;
}

/** Sorts a new request (AI hints for the queue) and tells support. Runs after the answer has gone back. */
export async function afterCreate(env: Env, t: Ticket, body: string, adminOrigin: string): Promise<void> {
  const s = await getSettings(env);
  let tri: { category: string; urgency: number; human: number; model: string | null } | null = null;
  if (s.support_ai_triage) {
    tri = await triageSupport(env, { subject: t.subject, body, topic: t.topic, site: t.site }).catch(() => null);
    if (tri) await env.DB.prepare('UPDATE support_tickets SET ai_category = ?, ai_urgency = ?, ai_human = ?, ai_model = ? WHERE id = ?').bind(tri.category, tri.urgency, tri.human, tri.model, t.id).run();
    await draftSupportTicketById(env, t.id).catch(() => null);
  }
  const lines = [
    `A ${t.site === 'creator' ? 'creator' : 'player'} wrote to support${t.source !== 'form' ? ' (handed over by the assistant)' : ''}.`,
    ...(tri ? [`Triage: category=${tri.category}, urgency=${tri.urgency}, needs_human=${tri.human}`] : []),
    body.slice(0, 1200),
  ];
  await notifyAdmins(env, {
    category: 'support',
    kind: 'support_new',
    subject: `${s.brand_name || 'HearthCade'} support request: ${t.subject}`,
    lines,
    link: { href: `${adminOrigin}/helpdesk?ticket=${t.id}`, label: 'Answer it in Admin, Helpdesk' },
    dedupeKey: `support_new:${t.id}`,
    cooldownMs: 15 * 60_000,
  }).catch(() => 0);
}

export async function userWrite(env: Env, userId: string, id: string, body: unknown, at = now(), adminOrigin?: string): Promise<Ticket> {
  const t = await ticketOf(env, id);
  if (!t || t.user_id !== userId) throw notFound('No such request.');
  const text = cleanText(body, MAX_BODY);
  if (text.length < 2) throw new AppError(400, 'Write a message first.', 'body');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM support_messages WHERE ticket_id = ?').bind(id).first<{ n: number }>();
  if ((n?.n || 0) >= MAX_MESSAGES) throw new AppError(409, 'This request is full. Open a new one.', 'full');
  const wasClosed = t.status === 'closed';
  await env.DB.batch([
    env.DB.prepare('INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind('sm_' + rid(16), id, 'user', userId, text, at),
    env.DB.prepare("UPDATE support_tickets SET status = 'open', last_from = 'user', closed_at = NULL, updated_at = ? WHERE id = ?").bind(at, id),
  ]);
  const s = await getSettings(env).catch(() => null);
  const baseOrigin = env.PUBLIC_ORIGIN || 'https://hearthcade.com';
  const adminBase = adminOrigin || env.ADMIN_ORIGIN || resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: baseOrigin }, new URL(baseOrigin)).admin;
  await notifyAdmins(env, {
    category: 'support',
    kind: 'support_reply',
    subject: `${s?.brand_name || 'HearthCade'} support ${wasClosed ? 'reopened' : 'reply'}: ${t.subject}`,
    lines: [
      `A ${t.site === 'creator' ? 'creator' : 'player'} ${wasClosed ? 'reopened and replied to' : 'replied to'} support request ${t.id}.`,
      text.slice(0, 1200),
    ],
    link: { href: `${adminBase}/helpdesk?ticket=${t.id}`, label: 'Answer it in Admin, Helpdesk' },
    dedupeKey: `support_reply:${t.id}`,
    cooldownMs: 15 * 60_000,
  }).catch(() => 0);
  return (await ticketOf(env, id))!;
}

export async function userClose(env: Env, userId: string, id: string, at = now()): Promise<Ticket> {
  const t = await ticketOf(env, id);
  if (!t || t.user_id !== userId) throw notFound('No such request.');
  await env.DB.prepare("UPDATE support_tickets SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").bind(at, at, id).run();
  return (await ticketOf(env, id))!;
}

// ----- staff ----------------------------------------------------------------------------------------------------------
export async function adminList(env: Env, opts: { status: 'waiting' | 'answered' | 'closed' | 'all'; limit: number; offset: number }) {
  const where = opts.status === 'waiting' ? "WHERE t.status = 'open'" : opts.status === 'answered' ? "WHERE t.status = 'answered'" : opts.status === 'closed' ? "WHERE t.status = 'closed'" : '';
  // waiting requests: the urgent and the ones that need a person's decision first, then the oldest
  const order = opts.status === 'waiting' ? 'ORDER BY (COALESCE(t.ai_urgency, 0.5) + COALESCE(t.ai_human, 0) * 0.5) DESC, t.created_at ASC' : 'ORDER BY t.updated_at DESC';
  const [rows, count, waiting] = await Promise.all([
    env.DB.prepare(`SELECT t.id, t.subject, t.topic, t.status, t.source, t.site, t.lang, t.ai_category, t.ai_urgency, t.ai_human, t.ai_priority, t.ai_draft_at, t.last_from, t.created_at, t.updated_at, u.name, u.email
      FROM support_tickets t JOIN users u ON u.id = t.user_id ${where} ${order} LIMIT ?1 OFFSET ?2`).bind(opts.limit, opts.offset).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM support_tickets t ${where}`).first<{ n: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'").first<{ n: number }>(),
  ]);
  return { tickets: rows.results, total: count?.n || 0, waiting: waiting?.n || 0 };
}

export async function adminView(env: Env, t: Ticket) {
  const u = await env.DB.prepare('SELECT id, name, email, status, creator, created_at FROM users WHERE id = ?').bind(t.user_id).first<Record<string, unknown>>();
  let context: unknown = null;
  try { context = t.context ? JSON.parse(t.context) : null; } catch { /* bad row */ }
  return {
    ...listView(t),
    site: t.site,
    lang: t.lang,
    ai: t.ai_category ? { category: t.ai_category, about: (SUPPORT_CATEGORIES as Record<string, string>)[t.ai_category] || '', urgency: t.ai_urgency, human: t.ai_human, model: t.ai_model } : null,
    ai_priority: t.ai_priority ?? null,
    ai_draft: t.ai_draft ?? null,
    ai_draft_at: t.ai_draft_at ?? null,
    ai_draft_model: t.ai_draft_model ?? null,
    user: u,
    context,
    messages: await messagesOf(env, t.id),
  };
}

export async function adminReply(env: Env, adminId: string, id: string, body: unknown, close: boolean, playOrigin: string, creatorOrigin: string, at = now()): Promise<Ticket> {
  const t = await ticketOf(env, id);
  if (!t) throw notFound('No such request.');
  const text = cleanText(body, MAX_BODY);
  if (text.length < 2) throw new AppError(400, 'Write the answer first.', 'body');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO support_messages (id, ticket_id, author, user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind('sm_' + rid(16), id, 'support', adminId, text, at),
    env.DB.prepare('UPDATE support_tickets SET status = ?, last_from = ?, closed_at = ?, updated_at = ? WHERE id = ?').bind(close ? 'closed' : 'answered', 'support', close ? at : null, at, id),
  ]);
  const u = await env.DB.prepare('SELECT name, email, status FROM users WHERE id = ?').bind(t.user_id).first<{ name: string; email: string; status: string }>();
  if (u?.email && u.status === 'active') {
    const s = await getSettings(env), brand = String(s.brand_name || 'HearthCade');
    const link = `${t.site === 'creator' ? creatorOrigin : playOrigin}/support?request=${encodeURIComponent(id)}`;
    await sendMail(env, mail(u.email, `${brand}: an answer to "${t.subject}"`,
      [`Hi ${u.name || ''},`, `${brand} support answered your request "${t.subject}".`, text.length > 1500 ? text.slice(0, 1500) + '…' : text, `Read it and reply on the site: ${link}`, `— ${brand}`])).catch(() => false);
  }
  return (await ticketOf(env, id))!;
}

export async function adminSetStatus(env: Env, id: string, status: 'open' | 'closed', at = now()): Promise<Ticket> {
  const t = await ticketOf(env, id);
  if (!t) throw notFound('No such request.');
  await env.DB.prepare('UPDATE support_tickets SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?').bind(status, status === 'closed' ? at : null, at, id).run();
  return (await ticketOf(env, id))!;
}

export async function adminDraft(env: Env, id: string): Promise<string | null> {
  const t = await ticketOf(env, id);
  if (!t) throw notFound('No such request.');
  const s = await getSettings(env);
  const raw = await draftSupportReply(env, { subject: t.subject, lang: t.lang, site: t.site, category: t.ai_category }, await messagesOf(env, id), String(s.brand_name || 'HearthCade'));
  const clean = raw ? scrubSummary(raw, 2000) : null;
  if (clean) {
    await env.DB.prepare('UPDATE support_tickets SET ai_draft = ?, ai_draft_at = ? WHERE id = ?').bind(clean, now(), id).run().catch(() => {});
  }
  return clean;
}

export async function adminTranslate(env: Env, id: string, target: string): Promise<{ id: string; text: string | null }[]> {
  const t = await ticketOf(env, id);
  if (!t) throw notFound('No such request.');
  const msgs = (await messagesOf(env, id)).filter((m) => m.author === 'user').slice(-6);
  const out: { id: string; text: string | null }[] = [];
  for (const m of msgs) out.push({ id: m.id, text: await translateText(env, m.body, target) });
  return out;
}

// ----- the writer's routes: /api/support/* --------------------------------------------------------------------------
type App = { Bindings: Env; Variables: AppVariables };
export const supportApi = new Hono<App>();

supportApi.get('/tickets', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const r = await c.env.DB.prepare('SELECT * FROM support_tickets WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50').bind(u.id).all<Ticket>();
  return c.json({ tickets: r.results.map(listView), max_open: MAX_OPEN });
});
supportApi.post('/tickets', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'support-new:' + u.id, 10, 3600);
  const b: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  const t = await create(c.env, u.id, { ...b, lang: b.lang || u.lang }, c.get('site'));
  const work = afterCreate(c.env, t, cleanText(b.body, MAX_BODY), c.get('sites').admin).catch((e) => console.error('support after-create failed', String(e).slice(0, 300)));
  try { c.executionCtx.waitUntil(work); } catch { await work; }
  return c.json({ ticket: await userView(c.env, t) });
});
supportApi.get('/tickets/:id', async (c) => {
  const u = requireUser(c);
  c.header('cache-control', 'private, no-store');
  const t = await ticketOf(c.env, c.req.param('id'));
  if (!t || t.user_id !== u.id) throw notFound('No such request.');
  return c.json({ ticket: await userView(c.env, t) });
});
supportApi.post('/tickets/:id/messages', async (c) => {
  const u = requireUser(c);
  await rateLimit(c.env, 'support-msg:' + u.id, 30, 3600);
  const b = await c.req.json<{ body?: string }>().catch(() => ({} as { body?: string }));
  return c.json({ ticket: await userView(c.env, await userWrite(c.env, u.id, c.req.param('id'), b.body, undefined, c.get('sites')?.admin)) });
});
supportApi.post('/tickets/:id/close', async (c) => {
  const u = requireUser(c);
  return c.json({ ticket: await userView(c.env, await userClose(c.env, u.id, c.req.param('id'))) });
});
