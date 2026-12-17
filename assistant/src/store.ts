// Conversations: a row each in D1 (assistant_sessions), pi's session entries in R2. Every query names the user, so a
// conversation id from another account finds nothing. Pure of Cloudflare globals apart from the bindings passed in.
export const MAX_SESSIONS = 100;
export const BUSY_MS = 180_000;
export const TITLE_MAX = 60;

export type Role = 'player' | 'creator';
export interface Row { id: string; user_id: string; role?: Role; handoff?: string | null; title: string; created_at: number; updated_at: number; messages: number; busy_until: number; tokens_in: number; tokens_out: number; compactions: number }
type DB = Pick<D1Database, 'prepare'>;
type Files = Pick<R2Bucket, 'get' | 'put' | 'delete'>;

export const entriesKey = (userId: string, id: string) => `assistant/sessions/${userId}/${id}.json`;
export const newId = () => 'as_' + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
export const titleOf = (text: string) => { const t = text.replace(/\s+/g, ' ').trim(); return Array.from(t).length > TITLE_MAX ? Array.from(t).slice(0, TITLE_MAX - 1).join('') + '…' : t; };

// Every query names the role too: the player assistant and the creator assistant each see only their own conversations.
export async function list(db: DB, userId: string, role: Role = 'creator'): Promise<Row[]> {
  return (await db.prepare('SELECT * FROM assistant_sessions WHERE user_id = ? AND role = ? ORDER BY updated_at DESC LIMIT ?').bind(userId, role, MAX_SESSIONS).all<Row>()).results;
}
export async function get(db: DB, userId: string, id: string, role: Role = 'creator'): Promise<Row | null> {
  return db.prepare('SELECT * FROM assistant_sessions WHERE id = ? AND user_id = ? AND role = ?').bind(id, userId, role).first<Row>();
}
export async function create(db: DB, files: Files, userId: string, role: Role = 'creator', at = Date.now()): Promise<Row> {
  const id = newId();
  await db.prepare('INSERT INTO assistant_sessions (id, user_id, role, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, userId, role, '', at, at).run();
  // past the cap, the oldest conversations go
  const old = (await db.prepare('SELECT id FROM assistant_sessions WHERE user_id = ? AND role = ? ORDER BY updated_at DESC LIMIT -1 OFFSET ?').bind(userId, role, MAX_SESSIONS).all<{ id: string }>()).results;
  for (const o of old) await remove(db, files, userId, o.id);
  return (await get(db, userId, id, role))!;
}
export async function remove(db: DB, files: Files, userId: string, id: string): Promise<boolean> {
  const r = await db.prepare('DELETE FROM assistant_sessions WHERE id = ? AND user_id = ?').bind(id, userId).run();
  if (!r.meta.changes) return false;
  await files.delete(entriesKey(userId, id));
  return true;
}
/** Every conversation of an account with one assistant (the account's own "delete all"). */
export async function removeAll(db: DB, files: Files, userId: string, role: Role = 'creator'): Promise<number> {
  const ids = (await db.prepare('SELECT id FROM assistant_sessions WHERE user_id = ? AND role = ?').bind(userId, role).all<{ id: string }>()).results;
  for (const { id } of ids) await files.delete(entriesKey(userId, id));
  await db.prepare('DELETE FROM assistant_sessions WHERE user_id = ? AND role = ?').bind(userId, role).run();
  // the day's count is metering, not the conversation: deleting conversations never resets it (audit R19/E13)
  return ids.length;
}

// ----- a handover to support the assistant proposed, waiting for the person ----------------------------------------
export interface Handoff { topic: string; subject: string; summary: string; at: number }
export async function setHandoff(db: DB, userId: string, id: string, h: Handoff): Promise<void> {
  await db.prepare('UPDATE assistant_sessions SET handoff = ? WHERE id = ? AND user_id = ?').bind(JSON.stringify(h), id, userId).run();
}
export async function clearHandoff(db: DB, userId: string, id: string): Promise<void> {
  await db.prepare('UPDATE assistant_sessions SET handoff = NULL WHERE id = ? AND user_id = ?').bind(id, userId).run();
}
export const handoffOf = (r: Pick<Row, 'handoff'>): Handoff | null => { try { return r.handoff ? JSON.parse(r.handoff) : null; } catch { return null; } };
/** Takes the conversation for one message; false while another message in it is still being answered. */
export async function lock(db: DB, userId: string, id: string, at = Date.now()): Promise<boolean> {
  const r = await db.prepare('UPDATE assistant_sessions SET busy_until = ? WHERE id = ? AND user_id = ? AND busy_until < ?').bind(at + BUSY_MS, id, userId, at).run();
  return !!r.meta.changes;
}
export async function save(db: DB, userId: string, id: string, p: { title?: string; added: number; tokensIn: number; tokensOut: number; compacted: boolean }, at = Date.now()): Promise<void> {
  await db.prepare(`UPDATE assistant_sessions SET title = CASE WHEN title = '' THEN ? ELSE title END, updated_at = ?, messages = messages + ?, tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, compactions = compactions + ?, busy_until = 0 WHERE id = ? AND user_id = ?`)
    .bind(p.title || '', at, p.added, p.tokensIn, p.tokensOut, p.compacted ? 1 : 0, id, userId).run();
}
export async function unlock(db: DB, userId: string, id: string): Promise<void> {
  await db.prepare('UPDATE assistant_sessions SET busy_until = 0 WHERE id = ? AND user_id = ?').bind(id, userId).run();
}

export const day = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
/** Each assistant has its own daily limit: the player assistant's count is kept under "p:" + the account id. */
export const usageKey = (userId: string, role: Role = 'creator') => role === 'player' ? 'p:' + userId : userId;
const refundedTurnsByDb = new WeakMap<object, Set<string>>();
const MAX_REFUNDED_TURNS = 4096;

/** Counts one message against the account's daily limit; false when the limit is reached (nothing counted). A limit of 0
 *  (or none sent) pauses the assistant: there is always a limit (audit R19/E13). */
export async function spend(db: DB, userId: string, limit: number, at = Date.now()): Promise<boolean> {
  if (!(limit > 0)) return false;
  const r = await db.prepare(`INSERT INTO assistant_usage (user_id, day, messages) VALUES (?1, ?2, 1)
      ON CONFLICT(user_id, day) DO UPDATE SET messages = messages + 1 WHERE messages < ?3`).bind(userId, day(at), limit).run();
  return !!r.meta.changes;
}
/** Refunds one spent daily message quota unit for the given UTC day, idempotently per turnId when supplied. */
export async function refundSpend(db: DB, userId: string, at = Date.now(), turnId?: string): Promise<boolean> {
  const d = day(at);
  let seen: Set<string> | undefined;
  let token = '';
  if (turnId) {
    seen = refundedTurnsByDb.get(db);
    if (!seen) {
      seen = new Set<string>();
      refundedTurnsByDb.set(db, seen);
    }
    token = `${userId}:${d}:${turnId}`;
    if (seen.has(token)) return false;
    if (seen.size >= MAX_REFUNDED_TURNS) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(token);
  }
  try {
    const r = await db.prepare('UPDATE assistant_usage SET messages = MAX(0, messages - 1) WHERE user_id = ? AND day = ? AND messages > 0')
      .bind(userId, d).run();
    return !!r.meta.changes;
  } catch (e) {
    if (seen && token) seen.delete(token);
    throw e;
  }
}
export async function used(db: DB, userId: string, at = Date.now()): Promise<number> {
  return (await db.prepare('SELECT messages FROM assistant_usage WHERE user_id = ? AND day = ?').bind(userId, day(at)).first<{ messages: number }>())?.messages ?? 0;
}

export interface Shown { role: 'user' | 'assistant' | 'note'; text: string; tools?: string[]; at?: number; error?: boolean }
/** The conversation as the panel shows it, from pi's entries: what each side said, the tools used, and where pi summarized. */
export function shown(entries: any[]): Shown[] {
  const out: Shown[] = [];
  for (const e of entries || []) {
    if (e?.type === 'compaction') { out.push({ role: 'note', text: 'compacted', at: Date.parse(e.timestamp) || undefined }); continue; }
    if (e?.type !== 'message' || !e.message) continue;
    const m = e.message, at = Number(m.timestamp) || Date.parse(e.timestamp) || undefined;
    const textOf = (c: any) => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => x.text).join('') : '';
    if (m.role === 'user') out.push({ role: 'user', text: textOf(m.content), at });
    else if (m.role === 'assistant') {
      const tools = Array.isArray(m.content) ? m.content.filter((x: any) => x?.type === 'toolCall').map((x: any) => String(x.name)) : [];
      const last = out[out.length - 1];
      const t = textOf(m.content);
      if (last && last.role === 'assistant') { last.text += (last.text && t ? '\n\n' : '') + t; if (tools.length) last.tools = [...(last.tools || []), ...tools]; if (m.stopReason === 'error') last.error = true; }
      else out.push({ role: 'assistant', text: t, tools: tools.length ? tools : undefined, at, error: m.stopReason === 'error' || undefined });
    }
  }
  return out;
}

/** Model calls a minute the assistant allows itself per model, under Workers AI's 300 per account. */
export const MODEL_RPM = 270;
/** Takes one call of a model's budget for this minute; false when the budget is spent (nothing taken). */
export async function takeCall(db: DB, model: string, rpm = MODEL_RPM, at = Date.now()): Promise<boolean> {
  const r = await db.prepare(`INSERT INTO assistant_load (model, minute, calls) VALUES (?1, ?2, 1)
      ON CONFLICT(model, minute) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`).bind(model, Math.floor(at / 60000), rpm).run();
  return !!r.meta.changes;
}
export async function pruneLoad(db: DB, at = Date.now()): Promise<void> {
  await db.prepare('DELETE FROM assistant_load WHERE minute < ?').bind(Math.floor(at / 60000) - 5).run();
}
