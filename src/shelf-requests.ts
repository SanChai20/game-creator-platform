// Requests to move a game from the New shelf to the main store (src/store-quality.ts, "New shelf"). A game normally moves
// by itself once players stick with it; a creator who thinks theirs belongs on the main store anyway can ask, and an admin
// approves (the game moves at once) or declines with a reason the creator sees. One waiting request per game; after a
// decline the creator can ask again once shelf_request_cooldown_days have passed. Admins are emailed about each request,
// the creator about the decision, and both are on the game's event log.
import { bad, forbidden, notFound, type Env, type Project, type User } from './env';
import type { Settings } from './settings';
import { getSettings } from './settings';
import { logEvent } from './projects';
import { rid, now } from './util';
import { shelfRequestAdminMail, shelfRequestDecidedMail } from './mail';
import { triageShelfRequestById } from './ai-triage';

export function triageShelfRequest(env: Env, requestId: string) {
  return triageShelfRequestById(env, requestId);
}

const DAY = 86400000;
export const NOTE_MIN = 20, NOTE_MAX = 1000, ANSWER_MIN = 10, ANSWER_MAX = 500;

export interface ShelfRequest { id: string; project_id: string; user_id: string; note: string; status: 'pending' | 'approved' | 'declined' | 'closed'; answer: string | null; decided_by: string | null; decided_at: number | null; created_at: number }
type S = Pick<Settings, 'new_shelf' | 'shelf_requests_open' | 'shelf_request_cooldown_days'>;
type P = Pick<Project, 'id' | 'status'> & { shelf?: string; hidden_at?: number | null };

export async function latestShelfRequest(env: Env, pid: string): Promise<ShelfRequest | null> {
  return env.DB.prepare('SELECT * FROM shelf_requests WHERE project_id = ? ORDER BY created_at DESC LIMIT 1').bind(pid).first<ShelfRequest>();
}

/** Pure: whether the creator can ask now, and if not why (a refusal code) and from when. */
export function canAsk(s: S, p: P, last: ShelfRequest | null, t = now()): { ok: true } | { ok: false; why: 'closed' | 'not_live' | 'on_main' | 'hidden' | 'waiting' | 'cooldown'; from?: number } {
  if (!s.shelf_requests_open || s.new_shelf === false) return { ok: false, why: 'closed' };
  if (p.status !== 'live') return { ok: false, why: 'not_live' };
  if (p.shelf === 'main') return { ok: false, why: 'on_main' };
  if (p.hidden_at) return { ok: false, why: 'hidden' };
  if (last?.status === 'pending') return { ok: false, why: 'waiting' };
  if (last?.status === 'declined' && last.decided_at) {
    const from = last.decided_at + Math.max(0, Number(s.shelf_request_cooldown_days) || 0) * DAY;
    if (t < from) return { ok: false, why: 'cooldown', from };
  }
  return { ok: true };
}

/** What the console shows: the latest request (with the admin's answer) and whether the creator can ask now. */
export async function shelfRequestView(env: Env, s: S, p: P, t = now()) {
  const last = await latestShelfRequest(env, p.id), can = canAsk(s, p, last, t);
  return {
    last: last ? { status: last.status, note: last.note, answer: last.answer, created_at: last.created_at, decided_at: last.decided_at } : null,
    can_ask: can.ok, ...(can.ok ? {} : { why: can.why, ...(can.from ? { from: can.from } : {}) }),
  };
}

/** A creator asks for their game to move to the main store. */
export async function askShelf(env: Env, user: User, p: Project, note: unknown, origin?: string, t = now()) {
  const s = await getSettings(env), q = p as Project & { shelf?: string; hidden_at?: number | null };
  const can = canAsk(s, q, await latestShelfRequest(env, p.id), t);
  if (!can.ok) {
    if (can.why === 'closed') throw forbidden('Requests to move a game to the main store are turned off on this platform.');
    if (can.why === 'not_live') throw bad('Only a live game can ask to move to the main store.');
    if (can.why === 'on_main') throw bad('This game is already on the main store.');
    if (can.why === 'hidden') throw bad('A game hidden from the store cannot ask to move to the main store.');
    if (can.why === 'waiting') throw bad('This game already has a request waiting for an admin.');
    const day = new Date(can.from!).toISOString().slice(0, 10);
    throw bad(`The last request was declined. You can ask again from ${day}.`);
  }
  const text = String(note ?? '').trim();
  if (text.length < NOTE_MIN) throw bad('Tell the admins in a few words why the game belongs on the main store (at least 20 characters).');
  const id = rid(12);
  // one waiting request per game, even when two asks race: the insert only happens while none is pending
  const r = await env.DB.prepare(`INSERT INTO shelf_requests (id, project_id, user_id, note, status, created_at)
      SELECT ?1, ?2, ?3, ?4, 'pending', ?5 WHERE NOT EXISTS (SELECT 1 FROM shelf_requests WHERE project_id = ?2 AND status = 'pending')`)
    .bind(id, p.id, user.id, text.slice(0, NOTE_MAX), t).run();
  if (!r.meta.changes) throw bad('This game already has a request waiting for an admin.');
  await logEvent(env, p.id, 'shelf_request', 'Asked the platform to move it to the main store.', null, 'console');
  await shelfRequestAdminMail(env, { title: p.title, slug: p.slug, author: user.name || user.email, note: text.slice(0, NOTE_MAX) }, origin).catch(() => 0);
  try { await triageShelfRequestById(env, id).catch(() => null); } catch { /* best-effort */ }
  return { ok: true, id };
}

/** An admin approves (the game moves to the main store now) or declines (with a reason the creator sees). */
export async function decideShelf(env: Env, admin: User, id: string, approve: boolean, answer: unknown, t = now()) {
  const r = await env.DB.prepare('SELECT * FROM shelf_requests WHERE id = ?').bind(id).first<ShelfRequest>();
  if (!r) throw notFound();
  if (r.status !== 'pending') throw bad('Only a waiting request can be decided.');
  const text = String(answer ?? '').trim().slice(0, ANSWER_MAX) || null;
  if (!approve && (!text || text.length < ANSWER_MIN)) throw bad('Give the reason the creator will see (at least 10 characters).');
  const upd = env.DB.prepare(`UPDATE shelf_requests SET status = ?1, answer = ?2, decided_by = ?3, decided_at = ?4 WHERE id = ?5 AND status = 'pending'`).bind(approve ? 'approved' : 'declined', text, admin.id, t, id);
  if (approve) await env.DB.batch([upd, env.DB.prepare("UPDATE projects SET shelf = 'main', shelf_at = ? WHERE id = ?").bind(t, r.project_id)]);
  else await upd.run();
  await logEvent(env, r.project_id, 'shelf', approve ? 'Request approved: moved to the main store by a platform admin.' : `Request to move to the main store declined${text ? `: ${text}` : '.'}`, null, 'admin:' + admin.id);
  await shelfRequestDecidedMail(env, r.project_id, approve, text).catch(() => false);
}

/** A game that reached the main store another way (players, or an admin's move) closes its waiting request. */
export function closeShelfRequestsStmt(env: Env, pid: string | null, t = now()) {
  return pid
    ? env.DB.prepare("UPDATE shelf_requests SET status = 'closed', decided_at = ? WHERE project_id = ? AND status = 'pending'").bind(t, pid)
    : env.DB.prepare("UPDATE shelf_requests SET status = 'closed', decided_at = ? WHERE status = 'pending' AND project_id IN (SELECT id FROM projects WHERE shelf = 'main')").bind(t);
}
