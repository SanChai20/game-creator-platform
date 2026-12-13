// Purchase help: the buyer and the creator talk about a purchase, and the platform steps in when they cannot agree.
//
// The creator made the game (the platform sells it on its own Stripe account, docs/stripe.md), so a question about a
// game or build skill someone bought goes to them first. The buyer writes from Purchases; the creator is emailed and
// answers from Sales. Neither sees the other's email address: everything goes through the site. The creator can refund
// a game sale in one step (on the platform's account, taking back their share of it, as any refund: src/refunds.ts).
//
// When they cannot agree, the buyer asks the platform to step in ("escalate"): at once once the creator has answered, or
// when the creator has not answered within purchase_help_escalate_hours. The case then waits under Admin, Money, where an
// admin reads the whole conversation, writes to both, refunds the purchase whatever the policy says (adminRefund), or
// closes the case without a refund. Build skills are non-refundable on the site; an admin who must refund one does it in
// the Stripe Dashboard, whose webhook takes the skill back.
import { AppError, notFound, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { adminRefund, type RefundPay, type RefundSettings } from './refunds';
import { balanceOf } from './payouts';
import { sendMail } from './mail';
import { resolveSiteOrigins } from './sites';
import { now, rid } from './util';

export type CaseTopic = 'not_working' | 'refund' | 'other';
export type CaseStatus = 'open' | 'escalated' | 'resolved';
export type CaseAuthor = 'buyer' | 'creator' | 'platform';
export const CASE_TOPICS: CaseTopic[] = ['not_working', 'refund', 'other'];
/** The longest message, and how many messages a case can hold (a case is a conversation, not a chat room). */
export const MAX_BODY = 2000;
export const MAX_MESSAGES = 60;

export interface CaseRow {
  id: string; purchase_id: string; item: 'game' | 'skill'; buyer_id: string; owner_id: string; project_id: string;
  refund_request_by?: string | null; refund_request_at?: number | null; refund_request_note?: string | null;
  topic: CaseTopic; status: CaseStatus; escalated_at: number | null; escalation_note: string | null;
  resolution: string | null; resolved_by: string | null; resolved_at: number | null; last_from: CaseAuthor;
  creator_replied_at: number | null; created_at: number; updated_at: number;
  draft_body?: string | null; draft_source?: string | null; draft_at?: number | null;
}
export interface CaseMessage { id: string; author: CaseAuthor; kind: string; body: string; created_at: number; name?: string | null }

interface PurchaseInfo { id: string; item: 'game' | 'skill'; user_id: string; owner_id: string; project_id: string; status: string; price_cents: number; provider: string; gifted_by: string | null; created_at: number; title: string; slug: string }

const cleanBody = (b: unknown) => String(b ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_BODY);

async function purchaseOf(env: Env, purchaseId: string): Promise<PurchaseInfo | null> {
  return env.DB.prepare(`SELECT * FROM (
      SELECT x.id, 'game' AS item, x.user_id, x.owner_id, x.project_id, x.status, x.price_cents, x.provider, x.gifted_by, x.created_at, p.title, p.slug FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.id = ?1
      UNION ALL
      SELECT x.id, 'skill' AS item, x.user_id, x.owner_id, x.project_id, x.status, x.price_cents, x.provider, NULL AS gifted_by, x.created_at, p.title, p.slug FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.id = ?1
    ) LIMIT 1`).bind(purchaseId).first<PurchaseInfo>();
}

/** Whether the buyer may ask the platform to step in now, and from when they may if not yet. */
export function canEscalate(c: Pick<CaseRow, 'status' | 'creator_replied_at' | 'created_at'>, hours: number, at = now()): { ok: boolean; from: number | null } {
  if (c.status !== 'open') return { ok: false, from: null };
  if (c.creator_replied_at) return { ok: true, from: c.created_at };
  const from = c.created_at + Math.max(0, hours) * 3600000;
  return { ok: at >= from, from };
}

async function messages(env: Env, caseId: string): Promise<CaseMessage[]> {
  const r = await env.DB.prepare('SELECT id, author, kind, body, created_at FROM purchase_case_messages WHERE case_id = ? ORDER BY created_at, rowid').bind(caseId).all<CaseMessage>();
  return r.results;
}

async function addMessage(env: Env, caseId: string, author: CaseAuthor, userId: string | null, body: string, kind = 'message', t = now()): Promise<void> {
  await env.DB.prepare('INSERT INTO purchase_case_messages (id, case_id, author, user_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind('pcm_' + rid(16), caseId, author, userId, kind, body, t).run();
}

async function roomLeft(env: Env, caseId: string): Promise<void> {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_case_messages WHERE case_id = ? AND kind = 'message'").bind(caseId).first<{ n: number }>();
  if ((n?.n || 0) >= MAX_MESSAGES) throw new AppError(409, 'This conversation is full. Ask the platform to step in, or contact support.', 'case_full');
}

/** One case with its conversation and purchase, as each side sees it. The buyer and creator see each other's display
 *  names only; the admin also sees both emails. */
export async function caseView(env: Env, c: CaseRow, viewer: 'buyer' | 'creator' | 'admin', s?: Pick<Settings, 'purchase_help_escalate_hours'>) {
  const set = s || await getSettings(env);
  const [p, msgs, people] = await Promise.all([
    purchaseOf(env, c.purchase_id),
    messages(env, c.id),
    env.DB.prepare('SELECT id, name, email, status FROM users WHERE id IN (?, ?)').bind(c.buyer_id, c.owner_id).all<{ id: string; name: string; email: string; status: string }>(),
  ]);
  const who = new Map(people.results.map((u) => [u.id, u]));
  const nameOf = (id: string) => { const u = who.get(id); return !u ? 'Deleted account' : u.status === 'active' ? u.name : 'Deleted account'; };
  const esc = canEscalate(c, set.purchase_help_escalate_hours);
  return {
    id: c.id, item: c.item, topic: c.topic, status: c.status, resolution: c.resolution, resolved_at: c.resolved_at,
    escalated_at: c.escalated_at, escalation_note: c.escalation_note, created_at: c.created_at, updated_at: c.updated_at, last_from: c.last_from,
    can_escalate: viewer === 'buyer' ? esc.ok : false, escalate_from: viewer === 'buyer' ? esc.from : null,
    purchase: p ? { id: p.id, item: p.item, title: p.title, slug: p.slug, price_cents: p.price_cents, status: p.status, gift: !!p.gifted_by || p.provider !== 'stripe', created_at: p.created_at,
      // a game sale paid by card can be refunded from a case: by its creator, or by an admin
      refundable: p.item === 'game' && p.status === 'paid' && p.provider === 'stripe' && !p.gifted_by && p.price_cents > 0 } : null,
    buyer: { name: nameOf(c.buyer_id), ...(viewer === 'admin' ? { id: c.buyer_id, email: who.get(c.buyer_id)?.email || null } : {}) },
    creator: { name: nameOf(c.owner_id), ...(viewer === 'admin' ? { id: c.owner_id, email: who.get(c.owner_id)?.email || null } : {}) },
    messages: msgs.map((m) => ({ id: m.id, author: m.author, kind: m.kind, body: m.body, created_at: m.created_at })),
    // a reply drafted for the creator to review: only the creator sees it, and only they can send it
    draft: viewer === 'creator' && c.draft_body && c.status !== 'resolved' ? { body: c.draft_body, source: c.draft_source || 'assistant', at: c.draft_at } : null,
    // a team member's request that the sale be refunded: the team sees it, the buyer never does
    refund_request: viewer !== 'buyer' && c.refund_request_at ? { by: await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(c.refund_request_by).first<{ name: string }>().then((r) => r?.name || 'A team member'), at: c.refund_request_at, note: c.refund_request_note || null } : null,
  };
}

export async function caseById(env: Env, id: string): Promise<CaseRow | null> {
  return env.DB.prepare('SELECT * FROM purchase_cases WHERE id = ?').bind(id).first<CaseRow>();
}

/** The buyer's case about one of their purchases (null when they have not written about it). */
export async function buyerCase(env: Env, buyerId: string, purchaseId: string): Promise<CaseRow | null> {
  return env.DB.prepare('SELECT * FROM purchase_cases WHERE purchase_id = ? AND buyer_id = ?').bind(purchaseId, buyerId).first<CaseRow>();
}

/**
 * The buyer writes to the creator about a purchase: opens the case, adds to it, or opens it again when it was resolved.
 * A buyer cannot write to themselves (a creator who bought their own game).
 */
export async function buyerWrite(env: Env, buyerId: string, purchaseId: string, input: { body?: unknown; topic?: unknown }, origin?: string): Promise<CaseRow> {
  const body = cleanBody(input.body);
  if (body.length < 2) throw new AppError(400, 'Write a message first.', 'bad_request');
  const p = await purchaseOf(env, purchaseId);
  if (!p || p.user_id !== buyerId) throw notFound('No such purchase.');
  if (p.owner_id === buyerId) throw new AppError(409, 'This is your own game.', 'own_game');
  const t = now();
  let c = await buyerCase(env, buyerId, purchaseId);
  if (!c) {
    const topic = CASE_TOPICS.includes(input.topic as CaseTopic) ? input.topic as CaseTopic : 'other';
    const id = 'pcs_' + rid(16);
    const ins = await env.DB.prepare(`INSERT INTO purchase_cases (id, purchase_id, item, buyer_id, owner_id, project_id, topic, status, last_from, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'buyer', ?, ?) ON CONFLICT (purchase_id) DO NOTHING`).bind(id, p.id, p.item, buyerId, p.owner_id, p.project_id, topic, t, t).run();
    c = await buyerCase(env, buyerId, purchaseId);
    if (!c) throw new AppError(409, 'Could not open the conversation. Try again.', 'conflict');
    if (ins.meta.changes) {
      await addMessage(env, c.id, 'buyer', buyerId, body, 'message', t);
      await notify(env, c, 'buyer', 'opened', body, origin);
      return (await caseById(env, c.id))!;
    }
  }
  await roomLeft(env, c.id);
  if (c.status === 'resolved') {
    await env.DB.prepare("UPDATE purchase_cases SET status = 'open', resolution = NULL, resolved_by = NULL, resolved_at = NULL, escalated_at = NULL, escalation_note = NULL WHERE id = ?").bind(c.id).run();
    await addMessage(env, c.id, 'buyer', buyerId, '', 'reopened', t);
  }
  await addMessage(env, c.id, 'buyer', buyerId, body, 'message', t);
  await env.DB.prepare("UPDATE purchase_cases SET last_from = 'buyer', updated_at = ? WHERE id = ?").bind(t, c.id).run();
  c = (await caseById(env, c.id))!;
  await notify(env, c, 'buyer', 'message', body, origin);
  return c;
}

/** The creator answers a case about one of their sales. */
/** creatorId is the game's owner (whose conversation it is); actorId who wrote it: the owner or a project member who may
 *  answer buyers (src/routes/api.ts checks that). */
export async function creatorWrite(env: Env, creatorId: string, caseId: string, input: { body?: unknown }, origin?: string, actorId = creatorId): Promise<CaseRow> {
  const body = cleanBody(input.body);
  if (body.length < 2) throw new AppError(400, 'Write a message first.', 'bad_request');
  const c = await caseById(env, caseId);
  if (!c || c.owner_id !== creatorId) throw notFound('No such conversation.');
  if (c.status === 'resolved') throw new AppError(409, 'This conversation is closed. The buyer can open it again by writing to you.', 'case_closed');
  await roomLeft(env, c.id);
  const t = now();
  await addMessage(env, c.id, 'creator', actorId, body, 'message', t);
  await env.DB.prepare("UPDATE purchase_cases SET last_from = 'creator', creator_replied_at = COALESCE(creator_replied_at, ?1), updated_at = ?1, draft_body = NULL, draft_source = NULL, draft_at = NULL WHERE id = ?2").bind(t, c.id).run();
  const out = (await caseById(env, c.id))!;
  await notify(env, out, 'creator', 'message', body, origin);
  return out;
}

export type DraftSource = 'assistant' | 'agent';
/** Keeps a reply drafted for the creator (by the creator assistant or their own agent), or clears it (body empty).
 *  Nothing is sent: the creator reviews the draft in the conversation and sends it themselves (creatorWrite). */
export async function saveDraft(env: Env, creatorId: string, caseId: string, input: { body?: unknown }, source: DraftSource): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.owner_id !== creatorId) throw notFound('No such conversation.');
  const body = cleanBody(input.body);
  if (body && c.status === 'resolved') throw new AppError(409, 'This conversation is closed, so there is nothing to reply to.', 'case_closed');
  if (body && body.length < 2) throw new AppError(400, 'Write a reply first.', 'bad_request');
  await env.DB.prepare('UPDATE purchase_cases SET draft_body = ?1, draft_source = ?2, draft_at = ?3 WHERE id = ?4')
    .bind(body || null, body ? source : null, body ? now() : null, c.id).run();
  return (await caseById(env, c.id))!;
}

/** The buyer asks the platform to step in. */
export async function escalate(env: Env, buyerId: string, caseId: string, note: unknown, origin?: string): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.buyer_id !== buyerId) throw notFound('No such conversation.');
  if (c.status === 'escalated') return c;
  const s = await getSettings(env), e = canEscalate(c, s.purchase_help_escalate_hours);
  if (!e.ok) throw new AppError(409, c.status === 'resolved' ? 'This conversation is closed.' : `Give the creator time to answer first. You can ask the platform to step in from ${new Date(e.from || 0).toUTCString()}.`, 'too_soon');
  const why = cleanBody(note).slice(0, 1000), t = now();
  const r = await env.DB.prepare("UPDATE purchase_cases SET status = 'escalated', escalated_at = ?, escalation_note = ?, last_from = 'buyer', updated_at = ? WHERE id = ? AND status = 'open'").bind(t, why || null, t, c.id).run();
  if (!r.meta.changes) return (await caseById(env, c.id))!;
  await addMessage(env, c.id, 'buyer', buyerId, why, 'escalated', t);
  const out = (await caseById(env, c.id))!;
  await notify(env, out, 'buyer', 'escalated', why, origin);
  return out;
}

/** The buyer says it is sorted. */
export async function buyerResolve(env: Env, buyerId: string, caseId: string): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.buyer_id !== buyerId) throw notFound('No such conversation.');
  if (c.status !== 'resolved') await close(env, c, 'resolved', 'buyer', 'buyer', buyerId, '');
  return (await caseById(env, c.id))!;
}

async function close(env: Env, c: CaseRow, resolution: 'resolved' | 'refunded' | 'closed', by: string, author: CaseAuthor, userId: string | null, note: string, t = now()) {
  await env.DB.prepare("UPDATE purchase_cases SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ?, last_from = ?, updated_at = ?, refund_request_by = NULL, refund_request_at = NULL, refund_request_note = NULL WHERE id = ? AND status != 'resolved'")
    .bind(resolution, by, t, author, t, c.id).run();
  await addMessage(env, c.id, author, userId, note, resolution, t);
}

/**
 * The creator refunds the sale a case is about (on the platform's Stripe account; their share of the sale comes off
 * their earnings once the refund succeeds). Games only: build skills are non-refundable on the site, and gifts are refunded only by the platform.
 * When the creator's earnings would not cover their share of the sale (it was already paid out), the refund is not sent
 * at once: it becomes a refund request the platform finishes, and the case goes to the platform (audit R16). The buyer
 * still gets the refund; the platform first checks it, since the platform would carry the creator's share.
 */
export async function creatorRefund(env: Env, s: RefundSettings, creatorId: string, caseId: string, note: unknown, pay: RefundPay, origin?: string, actorId = creatorId): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.owner_id !== creatorId) throw notFound('No such conversation.');
  const p = await purchaseOf(env, c.purchase_id);
  if (!p || p.item !== 'game') throw new AppError(409, 'Build skills are non-refundable on the site.', 'skill_non_refundable');
  if (p.status !== 'paid') throw new AppError(409, 'This purchase was already refunded or disputed.', 'not_paid');
  if (p.gifted_by || p.provider !== 'stripe' || !(p.price_cents > 0)) throw new AppError(409, 'Nothing was paid for this copy, or it was a gift: ask the platform if it must be refunded.', 'not_charged');
  const text = cleanBody(note);
  if (await shortOfShare(env, creatorId, p.id)) {
    if (c.status === 'escalated') throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
    await adminRefund(env, s, creatorId, p.id, pay, origin, { as: 'creator', hold: 'creator_short' });
    const t = now();
    await env.DB.prepare("UPDATE purchase_cases SET status = 'escalated', escalated_at = ?, escalation_note = ?, last_from = 'creator', updated_at = ? WHERE id = ? AND status != 'resolved'").bind(t, text || null, t, c.id).run();
    await addMessage(env, c.id, 'creator', actorId, text, 'refund_agreed', t);
    await clearRefundRequest(env, c.id);
    const out = (await caseById(env, c.id))!;
    await notify(env, out, 'creator', 'refund_agreed', text, origin);
    return out;
  }
  await adminRefund(env, s, creatorId, p.id, pay, origin, { as: 'creator' });
  await clearRefundRequest(env, c.id);
  await closeIfRefunded(env, c, 'creator:' + actorId, 'creator', actorId, text);
  return (await caseById(env, c.id))!;
}

const clearRefundRequest = (env: Env, id: string) =>
  env.DB.prepare('UPDATE purchase_cases SET refund_request_by = NULL, refund_request_at = NULL, refund_request_note = NULL WHERE id = ?').bind(id).run();

/**
 * A project member who may answer buyers but not refund (buyer messages edit without finance edit) asks for the refund
 * instead (sanchai 2026-12-13): the owner, an admin or a member with both edits then sends it with creatorRefund. Only
 * the team sees the request, never the buyer; no money moves here. A refund or the case closing clears it.
 */
export async function teamRefundRequest(env: Env, ownerId: string, caseId: string, userId: string, note: unknown): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.owner_id !== ownerId) throw notFound('No such conversation.');
  if (c.status === 'resolved') throw new AppError(409, 'This conversation is closed. The buyer can open it again by writing to you.', 'case_closed');
  const p = await purchaseOf(env, c.purchase_id);
  if (!p || p.item !== 'game') throw new AppError(409, 'Build skills are non-refundable on the site.', 'skill_non_refundable');
  if (p.status !== 'paid') throw new AppError(409, 'This purchase was already refunded or disputed.', 'not_paid');
  if (p.gifted_by || p.provider !== 'stripe' || !(p.price_cents > 0)) throw new AppError(409, 'Nothing was paid for this copy, or it was a gift: ask the platform if it must be refunded.', 'not_charged');
  await env.DB.prepare('UPDATE purchase_cases SET refund_request_by = ?, refund_request_at = ?, refund_request_note = ? WHERE id = ?')
    .bind(userId, now(), cleanBody(note).slice(0, 1000) || null, c.id).run();
  return (await caseById(env, c.id))!;
}

/**
 * After a refund is sent from a case, the case is closed as refunded only when the sale is refunded (audit R16 re-review).
 * A refund Stripe has accepted but not finished leaves the case open with a 'refund_sent' note; Stripe's answer then
 * closes it, or reopens it if the refund failed (caseRefundOutcome). Returns whether the case was closed now.
 */
async function closeIfRefunded(env: Env, c: CaseRow, by: string, author: CaseAuthor, userId: string | null, text: string, t = now()): Promise<boolean> {
  const p = await purchaseOf(env, c.purchase_id);
  if (!p || p.status !== 'paid') { await close(env, c, 'refunded', by, author, userId, text, t); return true; }
  await addMessage(env, c.id, author, userId, text, 'refund_sent', t);
  await env.DB.prepare('UPDATE purchase_cases SET last_from = ?, updated_at = ? WHERE id = ?').bind(author, t, c.id).run();
  return false;
}

/**
 * Stripe's answer on the refund of a sale reaches the case about it: a refund sent from the case that succeeded closes it
 * as refunded and tells both sides; one that failed is written into the case, and a case already closed as refunded is
 * opened again, so it never says refunded while the buyer still has not got the money (audit R16 re-review).
 */
export async function caseRefundOutcome(env: Env, purchaseId: string, outcome: 'refunded' | 'failed', origin?: string): Promise<void> {
  const c = await env.DB.prepare('SELECT * FROM purchase_cases WHERE purchase_id = ?').bind(purchaseId).first<CaseRow>();
  if (!c) return;
  const sent = await env.DB.prepare("SELECT 1 FROM purchase_case_messages WHERE case_id = ? AND kind = 'refund_sent' AND created_at >= COALESCE(?, 0)").bind(c.id, c.resolved_at).first();
  const t = now();
  if (outcome === 'refunded') {
    if (c.status === 'resolved' || !sent) return;
    await close(env, c, 'refunded', 'payment', 'platform', null, '', t);
    await notify(env, (await caseById(env, c.id))!, 'platform', 'refunded', '', origin);
    return;
  }
  if (c.status === 'resolved' && c.resolution === 'refunded') {
    await env.DB.prepare("UPDATE purchase_cases SET status = 'open', resolution = NULL, resolved_by = NULL, resolved_at = NULL, last_from = 'platform', updated_at = ? WHERE id = ? AND status = 'resolved'").bind(t, c.id).run();
    await addMessage(env, c.id, 'platform', null, 'The refund failed, so no money went back yet. The platform will look at it.', 'reopened', t);
  } else if (c.status !== 'resolved' && sent) {
    await addMessage(env, c.id, 'platform', null, 'The refund failed, so no money went back yet. The platform will look at it.', 'refund_failed', t);
    await env.DB.prepare("UPDATE purchase_cases SET last_from = 'platform', updated_at = ? WHERE id = ?").bind(t, c.id).run();
  }
}

/** Whether taking the creator's share of this sale back would leave their earnings below zero (the share was already
 *  paid out and nothing else covers it). */
async function shortOfShare(env: Env, creatorId: string, purchaseId: string): Promise<boolean> {
  const share = (await env.DB.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ? AND user_id = ?').bind(purchaseId, creatorId).first<{ n: number }>())?.n || 0;
  return share > 0 && (await balanceOf(env, creatorId)).total < share;
}

/** An admin acts on a case: writes to both sides, refunds the purchase (whatever the refund policy says), or closes it. */
export async function adminAct(env: Env, s: RefundSettings, adminId: string, caseId: string, action: 'reply' | 'refund' | 'close', note: unknown, pay: RefundPay, origin?: string): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c) throw notFound('No such case.');
  const text = cleanBody(note), t = now();
  if (action === 'reply') {
    if (text.length < 2) throw new AppError(400, 'Write a message first.', 'bad_request');
    await addMessage(env, c.id, 'platform', adminId, text, 'message', t);
    await env.DB.prepare("UPDATE purchase_cases SET last_from = 'platform', updated_at = ? WHERE id = ?").bind(t, c.id).run();
    const out = (await caseById(env, c.id))!;
    await notify(env, out, 'platform', 'message', text, origin);
    return out;
  }
  if (c.status === 'resolved') throw new AppError(409, 'This case is already closed.', 'case_closed');
  if (action === 'refund') {
    const p = await purchaseOf(env, c.purchase_id);
    if (!p) throw notFound('The purchase is gone.');
    if (p.item === 'skill') throw new AppError(409, 'Build skills are non-refundable on the site. If a refund is required, refund the payment in the Stripe Dashboard: access follows it. Then close the case.', 'skill_non_refundable');
    // the buyer asked for it in their case: it is their own refund, even though an admin made it (audit E05)
    if (p.status === 'paid') await adminRefund(env, s, adminId, p.id, pay, origin, { origin: 'buyer' });
    // closed as refunded once the sale is; a refund still on its way at Stripe closes it when it succeeds
    if (!(await closeIfRefunded(env, c, 'admin:' + adminId, 'platform', adminId, text, t))) return (await caseById(env, c.id))!;
  } else {
    await close(env, c, 'closed', 'admin:' + adminId, 'platform', adminId, text, t);
  }
  const out = (await caseById(env, c.id))!;
  await notify(env, out, 'platform', action === 'refund' ? 'refunded' : 'closed', text, origin);
  return out;
}

// ---- lists ----------------------------------------------------------------------------------------------------------

const LIST_COLS = `c.id, c.purchase_id, c.item, c.topic, c.status, c.resolution, c.last_from, c.escalated_at, c.created_at, c.updated_at, c.draft_at, c.refund_request_at, c.project_id, p.title, p.slug,
  (SELECT body FROM purchase_case_messages m WHERE m.case_id = c.id AND m.kind = 'message' ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body`;

/** The creator's inbox views: waiting for their answer, answered (still open or with the platform), and closed. */
export type CaseFilter = 'pending' | 'handled' | 'closed';
export const CASE_FILTERS: CaseFilter[] = ['pending', 'handled', 'closed'];
const FILTER_SQL: Record<CaseFilter, string> = {
  pending: "c.status != 'resolved' AND c.last_from = 'buyer'",
  handled: "c.status != 'resolved' AND c.last_from != 'buyer'",
  closed: "c.status = 'resolved'",
};

/** A creator's cases: open ones first (the ones waiting for their answer at the top), or one inbox view of them. The
 *  counts of each view come back with every page, for the inbox's tabs and badge. */
/** The owner's conversations, or with opts.project one game's (its page for the team: a member sees only that game's). */
export async function creatorCases(env: Env, creatorId: string, opts: { limit: number; offset: number; filter?: CaseFilter | null; project?: string | null; projects?: string[] | null }) {
  // one game, or the games a connection is limited to: the list, the counts and the total all count only those
  const scope = opts.project ? [opts.project] : opts.projects ?? null;
  const where = (opts.filter && FILTER_SQL[opts.filter] ? ` AND ${FILTER_SQL[opts.filter]}` : '') + (scope ? ' AND c.project_id IN (SELECT value FROM json_each(?4))' : '');
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT ${LIST_COLS}, b.name AS buyer_name FROM purchase_cases c JOIN projects p ON p.id = c.project_id LEFT JOIN users b ON b.id = c.buyer_id
      WHERE c.owner_id = ?1${where} ORDER BY (c.status != 'resolved') DESC, (c.status != 'resolved' AND c.last_from = 'buyer') DESC, c.updated_at DESC LIMIT ?2 OFFSET ?3`).bind(...[creatorId, opts.limit, opts.offset, ...(scope ? [JSON.stringify(scope)] : [])]).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n,
        SUM(CASE WHEN ${FILTER_SQL.pending} THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN ${FILTER_SQL.handled} THEN 1 ELSE 0 END) AS handled,
        SUM(CASE WHEN ${FILTER_SQL.closed} THEN 1 ELSE 0 END) AS closed
      FROM purchase_cases c WHERE c.owner_id = ?1${scope ? ' AND c.project_id IN (SELECT value FROM json_each(?2))' : ''}`).bind(...[creatorId, ...(scope ? [JSON.stringify(scope)] : [])]).first<{ n: number; pending: number | null; handled: number | null; closed: number | null }>(),
  ]);
  const counts = { pending: tot?.pending || 0, handled: tot?.handled || 0, closed: tot?.closed || 0 };
  const total = opts.filter && FILTER_SQL[opts.filter] ? counts[opts.filter] : tot?.n || 0;
  return { cases: rows.results, total, all: tot?.n || 0, waiting: counts.pending, counts };
}

/** Every case for the admin console: the ones the platform was asked to step in first. */
export async function adminCases(env: Env, opts: { limit: number; offset: number; all?: boolean }) {
  const where = opts.all ? '' : "WHERE c.status = 'escalated' OR (c.status = 'resolved' AND c.escalated_at IS NOT NULL)";
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT ${LIST_COLS}, b.email AS buyer, o.email AS creator FROM purchase_cases c JOIN projects p ON p.id = c.project_id LEFT JOIN users b ON b.id = c.buyer_id LEFT JOIN users o ON o.id = c.owner_id
      ${where} ORDER BY (c.status = 'escalated') DESC, c.updated_at DESC LIMIT ?1 OFFSET ?2`).bind(opts.limit, opts.offset).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n, (SELECT COUNT(*) FROM purchase_cases WHERE status = 'escalated') AS waiting FROM purchase_cases c ${where}`).first<{ n: number; waiting: number }>(),
  ]);
  return { cases: rows.results, total: tot?.n || 0, waiting: tot?.waiting || 0 };
}

/** The case of each of these purchases, for the buyer's purchase history: its id, status and who wrote last. */
export async function casesOfPurchases(env: Env, buyerId: string, purchaseIds: string[]): Promise<Map<string, { id: string; status: CaseStatus; last_from: CaseAuthor }>> {
  const out = new Map<string, { id: string; status: CaseStatus; last_from: CaseAuthor }>();
  if (!purchaseIds.length) return out;
  const r = await env.DB.prepare('SELECT id, purchase_id, status, last_from FROM purchase_cases WHERE buyer_id = ? AND purchase_id IN (SELECT value FROM json_each(?))').bind(buyerId, JSON.stringify(purchaseIds)).all<{ id: string; purchase_id: string; status: CaseStatus; last_from: CaseAuthor }>();
  for (const x of r.results) out.set(x.purchase_id, { id: x.id, status: x.status, last_from: x.last_from });
  return out;
}

// ---- email ----------------------------------------------------------------------------------------------------------

const escHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const quote = (s: string) => s.length > 600 ? s.slice(0, 600) + '…' : s;

async function mailTo(env: Env, to: string, name: string, subject: string, lines: string[], quoted: string, link: { href: string; label: string }) {
  const brand = (await getSettings(env)).brand_name || 'HearthCade';
  return sendMail(env, {
    to, subject: `${brand}: ${subject}`,
    text: [`Hi ${name},`, ...lines, ...(quoted ? [quoted.split('\n').map((l) => '> ' + l).join('\n')] : []), `${link.label}: ${link.href}`, 'Please answer on the site: replies to this email are not delivered to the other side.', `— ${brand}`].join('\n\n'),
    html: `<p>Hi ${escHtml(name)},</p>${lines.map((l) => `<p>${escHtml(l)}</p>`).join('')}${quoted ? `<blockquote style="margin:0 0 1em;padding:8px 12px;background:#f4f4f5;border-radius:8px;white-space:pre-wrap">${escHtml(quoted)}</blockquote>` : ''}<p><a href="${escHtml(link.href)}">${escHtml(link.label)}</a></p><p style="color:#71717a">Please answer on the site: replies to this email are not delivered to the other side.</p><p>— ${escHtml(brand)}</p>`,
  });
}

/** Emails whoever should hear about a change to a case. Courtesy email: a failure is logged and passed over. */
async function notify(env: Env, c: CaseRow, from: CaseAuthor, what: 'opened' | 'message' | 'escalated' | 'refund_agreed' | 'refunded' | 'closed', body: string, origin?: string): Promise<void> {
  try {
    const base = env.PUBLIC_ORIGIN || origin || 'https://hearthcade.com';
    const sites = resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: base }, new URL(base));
    const play = sites.play || base, creatorSite = sites.creator || base, adminSite = sites.admin || base;
    const r = await env.DB.prepare(`SELECT p.title, b.email AS be, b.name AS bn, b.status AS bs, o.email AS oe, o.name AS on_, o.status AS os FROM purchase_cases c JOIN projects p ON p.id = c.project_id
        LEFT JOIN users b ON b.id = c.buyer_id LEFT JOIN users o ON o.id = c.owner_id WHERE c.id = ?`).bind(c.id).first<{ title: string; be: string; bn: string; bs: string; oe: string; on_: string; os: string }>();
    if (!r) return;
    const toBuyer = { href: `${play}/purchases?case=${encodeURIComponent(c.purchase_id)}`, label: 'Open the conversation' };
    const toCreator = { href: `${creatorSite}/console/messages?case=${encodeURIComponent(c.id)}`, label: 'Open your buyer messages' };
    const buyer = r.bs === 'active' && r.be ? (lines: string[], q = '') => mailTo(env, r.be, r.bn || '', `about your purchase of ${r.title}`, lines, q, toBuyer) : null;
    const creator = r.os === 'active' && r.oe ? (subject: string, lines: string[], q = '') => mailTo(env, r.oe, r.on_ || '', subject, lines, q, toCreator) : null;
    const jobs: Promise<unknown>[] = [];
    if (what === 'opened' || (what === 'message' && from === 'buyer')) {
      creator && jobs.push(creator(`a buyer of ${r.title} wrote to you`, [`${r.bn || 'A buyer'} bought ${r.title} and wrote to you about it. As the game's creator you know it best, so they come to you first: answer within ${(await getSettings(env)).purchase_help_escalate_hours} hours, or they can ask the platform to step in. If a refund is fair, you can refund the sale from the conversation in one step.`], quote(body)));
    } else if (what === 'message' && from === 'creator') {
      buyer && jobs.push(buyer([`The creator of ${r.title} answered you.`, 'If you cannot sort it out together, you can ask the platform to step in from the conversation.'], quote(body)));
    } else if (what === 'message' && from === 'platform') {
      buyer && jobs.push(buyer([`The platform wrote in the conversation about ${r.title}.`], quote(body)));
      creator && jobs.push(creator(`the platform wrote about a sale of ${r.title}`, [`The platform wrote in a buyer's conversation about ${r.title}.`], quote(body)));
    } else if (what === 'escalated') {
      buyer && jobs.push(buyer([`You asked the platform to step in about ${r.title}. A person reads the whole conversation, usually within 2 business days, and writes to you both. You can keep writing in the conversation meanwhile.`]));
      creator && jobs.push(creator(`a buyer of ${r.title} asked the platform to step in`, [`The buyer of ${r.title} asked the platform to step in. A person reads the conversation and writes to you both. You can still answer, or refund the sale, from the conversation.`], quote(body)));
      const support = String((await getSettings(env)).support_email || '');
      if (support) jobs.push(mailTo(env, support, 'support', `purchase case needs a decision: ${r.title}`, [`A buyer asked the platform to step in about a purchase of ${r.title}. Admin, Money, Purchase help has the conversation, a refund button and a close button.`], quote(body), { href: `${adminSite}/money?case=${encodeURIComponent(c.id)}`, label: 'Open the case' }));
    } else if (what === 'refund_agreed') {
      buyer && jobs.push(buyer([`The creator of ${r.title} agreed to refund your purchase. The platform finishes the refund, usually within 2 business days, and you get a separate email when it is done.`], quote(body)));
      const support = String((await getSettings(env)).support_email || '');
      if (support) jobs.push(mailTo(env, support, 'support', `creator refund needs a decision: ${r.title}`, [`The creator of ${r.title} agreed to refund a sale, but their earnings would not cover their share of it. Admin, Money, Purchase help has the case: refund it there to send the refund, or close it.`], quote(body), { href: `${adminSite}/money?case=${encodeURIComponent(c.id)}`, label: 'Open the case' }));
    } else if (what === 'refunded') {
      buyer && jobs.push(buyer([`The platform decided to refund your purchase of ${r.title}. You get a separate email about the refund itself.`], quote(body)));
      creator && jobs.push(creator(`the platform refunded a sale of ${r.title}`, [`After reading the conversation, the platform refunded a sale of ${r.title} Your share of that sale comes off your earnings; no fee is charged to you for the refund.`], quote(body)));
    } else if (what === 'closed') {
      buyer && jobs.push(buyer([`The platform closed the conversation about ${r.title} without a refund.`, 'If you think this is wrong, write in the conversation again and it opens again.'], quote(body)));
      creator && jobs.push(creator(`the platform closed a buyer's case about ${r.title}`, [`The platform closed a buyer's case about ${r.title} without a refund.`], quote(body)));
    }
    await Promise.all(jobs.map((j) => j.catch(() => false)));
  } catch (e) { console.error('purchase help mail failed', c.id, (e as Error).message); }
}
