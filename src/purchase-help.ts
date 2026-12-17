// Purchase help: the buyer writes to the platform about a purchase; our support team handles support and refunds
// directly, and brings in the creator when game-specific technical troubleshooting is needed (owner decision D1).
//
// Neither the buyer nor the creator sees the other's email address: everything goes through the site. When asked to
// step in, the creator answers from Sales (or Buyer messages) and can refund a game sale in one step (taking back their
// share of it, as any refund: src/refunds.ts). An admin reads the whole conversation under Admin, Money, writes to both,
// asks the creator to help, refunds the purchase whatever the policy says (adminRefund), or closes the case without a
// refund. Build skills are non-refundable on the site.
import { AppError, notFound, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { adminRefund, type RefundPay, type RefundSettings } from './refunds';
import { balanceOf } from './payouts';
import { withdrawnBySale } from './earnings';
import { acquire, release } from './locks';
import { notifyAdmins, sendMail } from './mail';
import { triageSupport } from './ai-tasks';
import { triagePurchaseCaseById } from './ai-triage';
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
  creator_replied_at: number | null; creator_requested_at?: number | null; ai_triage?: string | null;
  created_at: number; updated_at: number;
  draft_body?: string | null; draft_source?: string | null; draft_at?: number | null;
}
export interface CaseMessage { id: string; author: CaseAuthor; kind: string; body: string; created_at: number; name?: string | null }

interface PurchaseInfo { id: string; item: 'game' | 'skill'; user_id: string; owner_id: string; project_id: string; status: string; price_cents: number; provider: string; gifted_by: string | null; dispute_open_at: number | null; created_at: number; title: string; slug: string }

const cleanBody = (b: unknown) => String(b ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_BODY);

function parseAiTriage(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
}

async function purchaseOf(env: Env, purchaseId: string): Promise<PurchaseInfo | null> {
  return env.DB.prepare(`SELECT * FROM (
      SELECT x.id, 'game' AS item, x.user_id, x.owner_id, x.project_id, x.status, x.price_cents, x.provider, x.gifted_by, x.dispute_open_at, x.created_at, p.title, p.slug FROM purchases x JOIN projects p ON p.id = x.project_id WHERE x.id = ?1
      UNION ALL
      SELECT x.id, 'skill' AS item, x.user_id, x.owner_id, x.project_id, x.status, x.price_cents, x.provider, NULL AS gifted_by, x.dispute_open_at, x.created_at, p.title, p.slug FROM skill_purchases x JOIN projects p ON p.id = x.project_id WHERE x.id = ?1
    ) LIMIT 1`).bind(purchaseId).first<PurchaseInfo>();
}

/** Whether the buyer may ask the platform to step in now (immediate; no creator-first wait). */
export function canEscalate(c: Pick<CaseRow, 'status' | 'creator_replied_at' | 'created_at'>, _hours?: number, _at = now()): { ok: boolean; from: number | null } {
  if (c.status !== 'open') return { ok: false, from: null };
  return { ok: true, from: null };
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
    escalated_at: c.escalated_at, escalation_note: c.escalation_note, creator_requested_at: c.creator_requested_at ?? null,
    created_at: c.created_at, updated_at: c.updated_at, last_from: c.last_from,
    can_escalate: viewer === 'buyer' ? esc.ok : false, escalate_from: viewer === 'buyer' ? esc.from : null,
    ...(viewer === 'admin' ? { ai_triage: parseAiTriage(c.ai_triage) } : {}),
    purchase: p ? { id: p.id, item: p.item, title: p.title, slug: p.slug, price_cents: p.price_cents, status: p.status, gift: !!p.gifted_by || p.provider !== 'stripe', created_at: p.created_at,
      // a game sale paid by card with no open dispute can be refunded from a case: by its creator, or by an admin
      refundable: p.item === 'game' && p.status === 'paid' && p.provider === 'stripe' && !p.gifted_by && p.price_cents > 0 && p.dispute_open_at == null } : null,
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
 * The buyer writes to the platform about a purchase: opens the case directly in 'escalated' (platform-first), adds to it,
 * or opens it again when it was resolved. A buyer cannot write to themselves (a creator who bought their own game).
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
    const ins = await env.DB.prepare(`INSERT INTO purchase_cases (id, purchase_id, item, buyer_id, owner_id, project_id, topic, status, escalated_at, last_from, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'escalated', ?, 'buyer', ?, ?) ON CONFLICT (purchase_id) DO NOTHING`).bind(id, p.id, p.item, buyerId, p.owner_id, p.project_id, topic, t, t, t).run();
    c = await buyerCase(env, buyerId, purchaseId);
    if (!c) throw new AppError(409, 'Could not open the conversation. Try again.', 'conflict');
    if (ins.meta.changes) {
      await addMessage(env, c.id, 'buyer', buyerId, body, 'message', t);
      try {
        const set = await getSettings(env);
        if (set.support_ai_triage) {
          const tri = await triageSupport(env, { subject: `Purchase help: ${p.title} (${topic})`, body, topic, site: 'play' });
          if (tri) await env.DB.prepare('UPDATE purchase_cases SET ai_triage = ? WHERE id = ?').bind(JSON.stringify(tri), c.id).run();
        }
        await triagePurchaseCaseById(env, c.id).catch(() => null);
      } catch { /* AI triage is best-effort */ }
      const fresh = (await caseById(env, c.id))!;
      await notify(env, fresh, 'buyer', 'opened', body, origin);
      return fresh;
    }
  }
  await roomLeft(env, c.id);
  if (c.status === 'resolved') {
    await env.DB.prepare("UPDATE purchase_cases SET status = 'escalated', resolution = NULL, resolved_by = NULL, resolved_at = NULL, escalated_at = COALESCE(escalated_at, ?), escalation_note = NULL WHERE id = ?").bind(t, c.id).run();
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

/** The buyer asks the platform to step in (immediate on any open case). */
export async function escalate(env: Env, buyerId: string, caseId: string, note: unknown, origin?: string): Promise<CaseRow> {
  const c = await caseById(env, caseId);
  if (!c || c.buyer_id !== buyerId) throw notFound('No such conversation.');
  if (c.status === 'escalated') return c;
  if (!canEscalate(c).ok) throw new AppError(409, 'This case is already closed.', 'case_closed');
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
  if (p.status !== 'paid' || p.dispute_open_at != null) throw new AppError(409, 'This purchase was already refunded or disputed.', 'not_paid');
  if (p.gifted_by || p.provider !== 'stripe' || !(p.price_cents > 0)) throw new AppError(409, 'Nothing was paid for this copy, or it was a gift: ask the platform if it must be refunded.', 'not_charged');
  const text = cleanBody(note);
  // One creator refund decision at a time per creator (review 2026-12-15 Z4): two refunds sent at once each saw the
  // other's share still in the balance. The lease covers the check and the request's claim, so the second one sees the
  // first as in flight; one that cannot take it is asked to try again, nothing is sent.
  const lease = await acquire(env, `creator-refund:${creatorId}`, 60000);
  if (!lease) throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
  try { return await creatorRefundLocked(env, s, creatorId, c, p, text, pay, origin, actorId); }
  finally { await release(env, lease).catch(() => 0); }
}

async function creatorRefundLocked(env: Env, s: RefundSettings, creatorId: string, c: CaseRow, p: NonNullable<Awaited<ReturnType<typeof purchaseOf>>>, text: string, pay: RefundPay, origin: string | undefined, actorId: string): Promise<CaseRow> {
  if (await shortOfShare(env, creatorId, p.id)) {
    const pendingShort = await env.DB.prepare("SELECT 1 FROM refund_requests WHERE purchase_id = ? AND status = 'pending' AND review_reason = 'creator_short' LIMIT 1").bind(p.id).first();
    if (pendingShort) throw new AppError(409, 'This refund is already being processed.', 'refund_in_progress');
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
  if (p.status !== 'paid' || p.dispute_open_at != null) throw new AppError(409, 'This purchase was already refunded or disputed.', 'not_paid');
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
  if (p?.status === 'refunded') { await close(env, c, 'refunded', by, author, userId, text, t); return true; }
  if (!p || p.status !== 'paid') {
    if (p?.status === 'dispute_lost') await close(env, c, 'closed', by, author, userId, text, t);
    return false;
  }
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
    await env.DB.prepare("UPDATE purchase_cases SET status = 'escalated', resolution = NULL, resolved_by = NULL, resolved_at = NULL, escalated_at = COALESCE(escalated_at, ?), last_from = 'platform', updated_at = ? WHERE id = ? AND status = 'resolved'").bind(t, t, c.id).run();
    await addMessage(env, c.id, 'platform', null, 'The refund failed, so no money went back yet. The platform will look at it.', 'reopened', t);
  } else if (c.status !== 'resolved' && sent) {
    await addMessage(env, c.id, 'platform', null, 'The refund failed, so no money went back yet. The platform will look at it.', 'refund_failed', t);
    await env.DB.prepare("UPDATE purchase_cases SET last_from = 'platform', updated_at = ? WHERE id = ?").bind(t, c.id).run();
  }
}

/** Whether taking the creator's share of this sale back would leave their earnings below zero (the share was already
 *  paid out and nothing else covers it). */
/**
 * Whether the creator's earnings cannot carry this sale's share, so the platform checks the refund first (audit R16).
 * A creator refunds directly only from this very sale's unpaid share (review 2026-12-15 Z4): part of it already paid
 * out, or used to cover an offset, goes to the platform whatever else is in the balance, so a "cushion" sale bought by
 * a second account can never pay for refunding one that was withdrawn. The balance must also still cover it after the
 * shares of the creator's other refunds still in flight (not yet taken off their earnings).
 */
async function shortOfShare(env: Env, creatorId: string, purchaseId: string): Promise<boolean> {
  const share = (await env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ? AND user_id = ? AND COALESCE(currency, 'gbp') = 'gbp'").bind(purchaseId, creatorId).first<{ n: number }>())?.n || 0;
  if (!(share > 0)) return false;
  const sale = (await withdrawnBySale(env, creatorId)).find((r) => r.ref === purchaseId);
  if (!sale || sale.covered > 0 || sale.offset > 0) return true;
  const inFlight = (await env.DB.prepare(`SELECT COALESCE(SUM(l.amount_cents), 0) AS n FROM refund_requests q JOIN creator_ledger l ON l.ref = q.purchase_id AND l.user_id = q.owner_id AND COALESCE(l.currency, 'gbp') = 'gbp'
      WHERE q.owner_id = ?1 AND q.purchase_id != ?2 AND q.status = 'refunding'`).bind(creatorId, purchaseId).first<{ n: number }>())?.n || 0;
  return (await balanceOf(env, creatorId)).total - Math.max(0, inFlight) < share;
}

/** An admin acts on a case: writes to both sides, asks the creator to help, refunds the purchase (whatever the refund policy says), or closes it. */
export async function adminAct(env: Env, s: RefundSettings, adminId: string, caseId: string, action: 'reply' | 'refund' | 'close' | 'ask_creator', note: unknown, pay: RefundPay, origin?: string): Promise<CaseRow> {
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
  if (action === 'ask_creator') {
    await addMessage(env, c.id, 'platform', adminId, text, 'creator_requested', t);
    await env.DB.prepare("UPDATE purchase_cases SET creator_requested_at = ?1, last_from = 'platform', updated_at = ?1 WHERE id = ?2").bind(t, c.id).run();
    const out = (await caseById(env, c.id))!;
    await notify(env, out, 'platform', 'creator_requested', text, origin);
    return out;
  }
  if (action === 'refund') {
    const p = await purchaseOf(env, c.purchase_id);
    if (!p) throw notFound('The purchase is gone.');
    if (p.item === 'skill') throw new AppError(409, 'Build skills are non-refundable on the site. If a refund is required, refund the payment in the Stripe Dashboard: access follows it. Then close the case.', 'skill_non_refundable');
    if (p.status === 'dispute_lost' || p.dispute_open_at != null) throw new AppError(409, 'This purchase was already refunded or disputed.', 'not_paid');
    // the buyer asked for it in their case: it is their own refund, even though an admin made it (audit E05)
    if (p.status === 'paid' || p.status === 'won_duplicate') await adminRefund(env, s, adminId, p.id, pay, origin, { origin: 'buyer' });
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

const LIST_COLS = `c.id, c.purchase_id, c.item, c.topic, c.status, c.resolution, c.last_from, c.escalated_at, c.creator_requested_at, c.ai_triage, c.created_at, c.updated_at, c.draft_at, c.refund_request_at, c.project_id, p.title, p.slug,
  (SELECT body FROM purchase_case_messages m WHERE m.case_id = c.id AND m.kind = 'message' ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_body`;

/** Platform-first cases stay hidden from creators until the platform asks them to step in (creator_requested_at). */
const CREATOR_VISIBLE = "(c.status = 'open' OR c.creator_requested_at IS NOT NULL OR c.creator_replied_at IS NOT NULL)";
const CREATOR_PENDING = `${CREATOR_VISIBLE} AND c.status != 'resolved' AND c.last_from != 'creator' AND (c.last_from = 'buyer' OR (c.creator_requested_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM purchase_case_messages m WHERE m.case_id = c.id AND m.author = 'creator' AND m.rowid > COALESCE((SELECT MAX(m2.rowid) FROM purchase_case_messages m2 WHERE m2.case_id = c.id AND m2.kind = 'creator_requested'), 0))))`;

/** The creator's inbox views: waiting for their answer, answered (still open or with the platform), and closed. */
export type CaseFilter = 'pending' | 'handled' | 'closed';
export const CASE_FILTERS: CaseFilter[] = ['pending', 'handled', 'closed'];
const FILTER_SQL: Record<CaseFilter, string> = {
  pending: CREATOR_PENDING,
  handled: `${CREATOR_VISIBLE} AND c.status != 'resolved' AND NOT (${CREATOR_PENDING})`,
  closed: `${CREATOR_VISIBLE} AND c.status = 'resolved'`,
};

/** A creator's cases: open ones first (the ones waiting for their answer at the top), or one inbox view of them. The
 *  counts of each view come back with every page, for the inbox's tabs and badge. */
/** The owner's conversations, or with opts.project one game's (its page for the team: a member sees only that game's). */
export async function creatorCases(env: Env, creatorId: string, opts: { limit: number; offset: number; filter?: CaseFilter | null; project?: string | null; projects?: string[] | null }) {
  // one game, or the games a connection is limited to: the list, the counts and the total all count only those
  const scope = opts.project ? [opts.project] : opts.projects ?? null;
  const where = ` AND ${CREATOR_VISIBLE}` + (opts.filter && FILTER_SQL[opts.filter] ? ` AND ${FILTER_SQL[opts.filter]}` : '') + (scope ? ' AND c.project_id IN (SELECT value FROM json_each(?4))' : '');
  const [rows, tot] = await Promise.all([
    env.DB.prepare(`SELECT ${LIST_COLS}, b.name AS buyer_name FROM purchase_cases c JOIN projects p ON p.id = c.project_id LEFT JOIN users b ON b.id = c.buyer_id
      WHERE c.owner_id = ?1${where} ORDER BY (c.status != 'resolved') DESC, (${CREATOR_PENDING}) DESC, c.updated_at DESC LIMIT ?2 OFFSET ?3`).bind(...[creatorId, opts.limit, opts.offset, ...(scope ? [JSON.stringify(scope)] : [])]).all<Record<string, unknown>>(),
    env.DB.prepare(`SELECT COUNT(*) AS n,
        SUM(CASE WHEN ${FILTER_SQL.pending} THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN ${FILTER_SQL.handled} THEN 1 ELSE 0 END) AS handled,
        SUM(CASE WHEN ${FILTER_SQL.closed} THEN 1 ELSE 0 END) AS closed
      FROM purchase_cases c WHERE c.owner_id = ?1 AND ${CREATOR_VISIBLE}${scope ? ' AND c.project_id IN (SELECT value FROM json_each(?2))' : ''}`).bind(...[creatorId, ...(scope ? [JSON.stringify(scope)] : [])]).first<{ n: number; pending: number | null; handled: number | null; closed: number | null }>(),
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
async function notify(env: Env, c: CaseRow, from: CaseAuthor, what: 'opened' | 'message' | 'escalated' | 'creator_requested' | 'refund_agreed' | 'refunded' | 'closed', body: string, origin?: string): Promise<void> {
  try {
    const base = env.PUBLIC_ORIGIN || origin || 'https://hearthcade.com';
    const sites = resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: base }, new URL(base));
    const play = sites.play || base, creatorSite = sites.creator || base, adminSite = sites.admin || base;
    const r = await env.DB.prepare(`SELECT p.title, b.email AS be, b.name AS bn, b.status AS bs, o.email AS oe, o.name AS on_, o.status AS os FROM purchase_cases c JOIN projects p ON p.id = c.project_id
        LEFT JOIN users b ON b.id = c.buyer_id LEFT JOIN users o ON o.id = c.owner_id WHERE c.id = ?`).bind(c.id).first<{ title: string; be: string; bn: string; bs: string; oe: string; on_: string; os: string }>();
    if (!r) return;
    const toBuyer = { href: `${play}/purchases?case=${encodeURIComponent(c.purchase_id)}`, label: 'Open the conversation' };
    const toCreator = { href: `${creatorSite}/console/messages?case=${encodeURIComponent(c.id)}`, label: 'Open your buyer messages' };
    const adminLink = { href: `${adminSite}/money?case=${encodeURIComponent(c.id)}`, label: 'Open the case' };
    const buyer = r.bs === 'active' && r.be ? (lines: string[], q = '') => mailTo(env, r.be, r.bn || '', `about your purchase of ${r.title}`, lines, q, toBuyer) : null;
    const creator = r.os === 'active' && r.oe ? (subject: string, lines: string[], q = '') => mailTo(env, r.oe, r.on_ || '', subject, lines, q, toCreator) : null;
    const creatorInvolved = c.creator_requested_at != null || c.creator_replied_at != null || c.status === 'open';
    const triage = parseAiTriage(c.ai_triage);
    const triageLine = triage ? `AI triage: category=${String(triage.category || 'other')}, urgency=${String(triage.urgency ?? '')}, needs_human=${String(triage.human ?? '')}` : null;
    const jobs: Promise<unknown>[] = [];
    if (what === 'opened') {
      jobs.push(notifyAdmins(env, {
        category: 'support',
        kind: 'purchase_case_new',
        subject: `New purchase help request: ${r.title}`,
        lines: [`${r.bn || 'A buyer'} opened a purchase help case for ${r.title} (${c.topic}).`, ...(triageLine ? [triageLine] : []), ...(body ? [quote(body)] : [])],
        link: adminLink,
        dedupeKey: `case_open:${c.id}`,
        cooldownMs: 15 * 60_000,
      }));
    } else if (what === 'message' && from === 'buyer') {
      if (creatorInvolved && creator) {
        jobs.push(creator(`a buyer of ${r.title} replied`, [`${r.bn || 'A buyer'} replied in the purchase help conversation about ${r.title}.`], quote(body)));
      }
      jobs.push(notifyAdmins(env, {
        category: 'support',
        kind: 'purchase_case_reply',
        subject: `Buyer replied on purchase help: ${r.title}`,
        lines: [`${r.bn || 'A buyer'} wrote in purchase help case ${c.id} for ${r.title}.`, ...(body ? [quote(body)] : [])],
        link: adminLink,
        dedupeKey: `case_msg:${c.id}`,
        cooldownMs: 15 * 60_000,
      }));
    } else if (what === 'message' && from === 'creator') {
      buyer && jobs.push(buyer([`The creator of ${r.title} replied in your purchase help conversation.`], quote(body)));
    } else if (what === 'message' && from === 'platform') {
      buyer && jobs.push(buyer([`The platform wrote in the conversation about ${r.title}.`], quote(body)));
      if (creatorInvolved && creator) {
        jobs.push(creator(`the platform wrote about a sale of ${r.title}`, [`The platform wrote in a buyer's conversation about ${r.title}.`], quote(body)));
      }
    } else if (what === 'creator_requested') {
      creator && jobs.push(creator(
        `technical help requested for ${r.title}`,
        [`Our support team asked you to step in on a buyer's purchase help conversation for ${r.title} to help with game-specific technical troubleshooting.`, 'Please check the conversation and reply on the site.'],
        quote(body),
      ));
    } else if (what === 'escalated') {
      buyer && jobs.push(buyer([`You asked the platform to step in about ${r.title}. A person reads the whole conversation, usually within 2 business days, and writes back here. You can keep writing in the conversation meanwhile.`]));
      if (creatorInvolved && creator) {
        jobs.push(creator(`a buyer of ${r.title} asked the platform to step in`, [`The buyer of ${r.title} asked the platform to step in. A person reads the conversation and writes back. You can still answer, or refund the sale, from the conversation.`], quote(body)));
      }
      jobs.push(notifyAdmins(env, {
        category: 'support',
        kind: 'purchase_case_escalated',
        subject: `Purchase case needs a decision: ${r.title}`,
        lines: [`A buyer asked the platform to step in about a purchase of ${r.title}. Admin, Money, Purchase help has the conversation, a refund button and a close button.`, ...(body ? [quote(body)] : [])],
        link: adminLink,
        dedupeKey: `case_escalated:${c.id}`,
        cooldownMs: 15 * 60_000,
      }));
    } else if (what === 'refund_agreed') {
      buyer && jobs.push(buyer([`The creator of ${r.title} agreed to refund your purchase. The platform finishes the refund, usually within 2 business days, and you get a separate email when it is done.`], quote(body)));
      jobs.push(notifyAdmins(env, {
        category: 'support',
        kind: 'purchase_case_refund_agreed',
        subject: `Creator refund needs a decision: ${r.title}`,
        lines: [`The creator of ${r.title} agreed to refund a sale, but their earnings would not cover their share of it. Admin, Money, Purchase help has the case: refund it there to send the refund, or close it.`, ...(body ? [quote(body)] : [])],
        link: adminLink,
        dedupeKey: `case_refund_agreed:${c.id}`,
        cooldownMs: 15 * 60_000,
      }));
    } else if (what === 'refunded') {
      // Refund confirmation emails are already sent by refunds.ts (refundDecidedMail / saleRefundedMail).
    } else if (what === 'closed') {
      buyer && jobs.push(buyer([`The platform closed the conversation about ${r.title} without a refund.`, 'If you think this is wrong, write in the conversation again and it opens again.'], quote(body)));
      if (creatorInvolved && creator) {
        jobs.push(creator(`the platform closed a buyer's case about ${r.title}`, [`The platform closed a buyer's case about ${r.title} without a refund.`], quote(body)));
      }
    }
    await Promise.all(jobs.map((j) => j.catch(() => false)));
  } catch (e) { console.error('purchase help mail failed', c.id, (e as Error).message); }
}
