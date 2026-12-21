// Final settlement when a creator's account or agreement ends (re-audit R07; owner's decisions, 2026-12-13).
//
// - Nothing is paid early: the new-creator reserve is paid at its normal date, a sale still clearing when it clears.
// - The creator may no longer be able to sign in, so they confirm who they are through a one-time link sent to the
//   account's email as it was when the settlement started.
// - Money goes only to the payout account linked when the settlement started; it cannot be changed until the settlement
//   ends (src/payouts.ts refuses a new account or new payee details while one is open).
// - Every sale is allocated in three parts: payable now, due later (reserve or clearing, with its date), and held (an
//   identity, tax, legal or risk check, or a sale under review), so the creator and the admin see the same breakdown.
//
// The payment itself is an ordinary final withdrawal (requestPayout with final: no minimum, no fee cap, the agreement
// version the creator accepted), authorised by the creator from the link and funded by the normal payout run, which
// checks everything again before money moves. A daily round sends a new link when another part becomes payable and
// closes the settlement once nothing is owed and nothing is on its way.
import { AppError, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { CURRENCY } from './money';
import { CLEARED, OPEN, authorizePayout, cancelFinalUnfunded, disclosure, eligible, newCreatorReserve, payoutGate, profileOf, requestPayout, withdrawable, type PayoutKind, type PayoutProfile } from './payouts';
import { sanctionsHold, sanctionsHoldOnRecord } from './sanctions';
import { openSafetyCheck } from './safety';
import { moneyAlertMail, settlementLinkMail } from './mail';
import { wise, type WiseApi } from './wise';
import { now, rid, sha256, token } from './util';

const DAY = 86400000;
export const LINK_DAYS = 7;

export interface SettlementRow {
  id: string; user_id: string; status: 'open' | 'done' | 'canceled'; reason: string; recipient_id: string; recipient_summary: string | null;
  email: string; created_by: string; created_at: number; closed_at: number | null; note: string | null;
  link_hash: string | null; link_expires_at: number | null; link_sent_at: number | null; links_sent: number; verified_at: number | null; alerted_payout: string | null;
}

/** One sale (or a positive adjustment) split into what is payable now, what follows later and what is held. */
export interface SaleAllocation {
  ref: string; kind: string; created_at: number; earned: number;
  paid: number; now: number; reserve: number; reserve_due: number | null; clearing: number; clearing_due: number | null; held: number; held_reason: string | null;
}

export interface Allocation {
  sales: SaleAllocation[];
  totals: { earned: number; paid: number; now: number; reserve: number; clearing: number; held: number; offset: number };
  /** what a final withdrawal can be asked for now: 0 while a hold applies */
  payable_now: number;
  /** payable_now split by withdrawal pool: sales earnings and contest cash prizes are paid as two separate final
   *  withdrawals, sales earnings first (owner's decision, 2026-12-19; review 2026-12-19 A1) */
  payable_parts: { royalty: number; prize: number };
  /** the contest prize part that would be payable now but waits because contest prize payments are switched off
   *  (jam_cash_prizes_enabled): it is not in payable_now, and no link is sent for it until they open */
  prize_waiting: number;
  /** an identity, tax, legal or risk reason every part payable now waits for */
  hold: string | null;
  next_due: number | null;
}

type Row = { kind: string; amount: number; ref: string | null; available_at: number; created_at: number; cleared: number };

/** Why nothing can be paid to this creator now, read without side effects (the payout run checks it all again). */
async function holdReason(env: Env, s: Settings, userId: string, prof: PayoutProfile | null, recipientId: string | null, at: number, view = false): Promise<string | null> {
  if (!s.payouts_enabled) return 'payouts_off';
  const e = eligible(env, prof, { final: true });
  if (!e.ok) return e.reason || 'payout_review_pending';
  if (!prof!.wise_recipient_id || !prof!.recipient_verified_at) return 'recipient_required';
  if (recipientId && prof!.wise_recipient_id !== recipientId) return 'recipient_changed';
  if ((prof as PayoutProfile & { payout_locked_at?: number | null }).payout_locked_at) return 'safety_no';
  // a page that only shows the settlement reads the state on record: it never screens again or writes (list 3)
  const sx = view ? await sanctionsHoldOnRecord(env, userId) : await sanctionsHold(env, userId);
  if (sx) return sx;
  const gate = await payoutGate(env, s, prof!, at);
  if (gate) return gate.reason;
  if (await openSafetyCheck(env, userId)) return 'safety_hold';
  const rc = await env.DB.prepare('SELECT level, manual_level, finding_level FROM risk_cases WHERE creator_id = ?').bind(userId).first<{ level: number | null; manual_level: number | null; finding_level: number | null }>();
  if (Math.max(rc?.manual_level ?? 0, rc?.finding_level ?? 0, s.risk_model_enabled ? rc?.level ?? 0 : 0) >= 3) return 'risk_review';
  return null;
}

/**
 * The per-sale allocation. What has already gone out (withdrawals, negative adjustments) is taken from the oldest sales
 * first. The new-creator reserve is spread over the sales in its window and falls due at the earlier of the sale's own
 * reserve period ending and the creator no longer counting as new. The total payable now is exactly what a withdrawal
 * may be asked for (src/payouts.ts withdrawable), so the breakdown never offers more than can be paid.
 */
export async function allocation(env: Env, s: Settings, userId: string, recipientId: string | null = null, at = now(), view = false): Promise<Allocation> {
  const rows = (await env.DB.prepare(`SELECT l.kind, l.amount_cents AS amount, l.ref, l.available_at, l.created_at, CASE WHEN ${CLEARED} THEN 1 ELSE 0 END AS cleared
      FROM creator_ledger l WHERE l.user_id = ?2 AND l.currency = ?3 ORDER BY l.created_at, l.id`).bind(at, userId, CURRENCY).all<Row>()).results;
  const items = new Map<string, { ref: string; kind: string; created_at: number; earned: number; cleared: number; uncleared: number; available_at: number; past: boolean }>();
  // a sale and everything booked against it (refund, dispute, restoration), or a jam prize and its clawback, share one ref; a positive adjustment stands alone
  const heads = new Set(rows.filter((r) => r.ref && (r.kind === 'sale' || r.kind === 'skill_sale' || r.kind === 'jam_prize' || (r.kind === 'adjustment' && r.amount > 0))).map((r) => r.ref!));
  let pool = 0;
  for (const r of rows) {
    if (!r.ref || !heads.has(r.ref)) { pool += r.amount; continue; }
    let it = items.get(r.ref);
    if (!it) items.set(r.ref, it = { ref: r.ref, kind: r.kind, created_at: r.created_at, earned: 0, cleared: 0, uncleared: 0, available_at: 0, past: true });
    if (r.kind === 'sale' || r.kind === 'skill_sale' || r.kind === 'jam_prize') it.kind = r.kind;
    it.earned += r.amount;
    if (r.cleared) it.cleared += r.amount; else { it.uncleared += r.amount; it.available_at = Math.max(it.available_at, r.available_at); if (r.available_at > at) it.past = false; }
  }
  // a held sale's or held prize's part already withdrawn when the hold began counts as cleared (src/payouts.ts HOLD_FREE), as in balanceOf
  const free = (await env.DB.prepare(`SELECT id, hold_free_pence AS n FROM purchases WHERE owner_id = ?1 AND hold_free_pence > 0 AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'
      UNION ALL SELECT id, hold_free_pence FROM skill_purchases WHERE owner_id = ?1 AND hold_free_pence > 0 AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'
      UNION ALL SELECT id, hold_free_pence FROM jam_awards WHERE user_id = ?1 AND status = 'held' AND hold_free_pence > 0`).bind(userId).all<{ id: string; n: number }>()).results;
  for (const f of free) {
    const it = items.get(f.id);
    if (!it) continue;
    const due = rows.filter((r) => r.ref === f.id && !r.cleared && r.available_at <= at).reduce((n, r) => n + r.amount, 0);
    const move = Math.min(f.n, Math.max(0, due));
    it.cleared += move; it.uncleared -= move;
  }
  // a risk penalty part in its appeal window (src/risk-penalty.ts) is held, as in balanceOf: under review, not payable
  const penalties = (await env.DB.prepare("SELECT purchase_id AS id, held_pence AS n FROM risk_penalty_holds WHERE owner_id = ? AND status = 'held'").bind(userId).all<{ id: string; n: number }>()).results;
  for (const p of penalties) {
    const it = items.get(p.id);
    if (!it) continue;
    const move = Math.min(p.n, Math.max(0, it.cleared));
    it.cleared -= move; it.uncleared += move;
  }
  const list = [...items.values()].sort((a, b) => a.created_at - b.created_at);
  // a sale whose debits exceed its credits (refunded after it was paid) adds its shortfall to what went out
  for (const it of list) if (it.earned < 0) { pool += it.earned; it.cleared = 0; it.uncleared = 0; it.earned = 0; }
  const sales: SaleAllocation[] = list.map((it) => ({ ref: it.ref, kind: it.kind, created_at: it.created_at, earned: it.earned, paid: 0, now: 0, reserve: 0, reserve_due: null,
    clearing: 0, clearing_due: null, held: 0, held_reason: null }));
  // what is left of each sale after what went out, oldest first, cleared parts before uncleared ones
  let out = Math.max(0, -pool);
  const left = list.map((it) => ({ cleared: Math.max(0, it.cleared), uncleared: Math.max(0, it.earned - Math.max(0, it.cleared)) }));
  for (const part of ['cleared', 'uncleared'] as const) for (let i = 0; i < list.length && out > 0; i++) {
    const take = Math.min(out, left[i][part]);
    left[i][part] -= take; sales[i].paid += take; out -= take;
  }
  // the new-creator reserve, spread over the sales in its window, newest first so a rounding remainder lands on the newest
  const nr = await newCreatorReserve(env, s, userId, at);
  const first = list.filter((it) => it.kind === 'sale' || it.kind === 'skill_sale').reduce((m, it) => Math.min(m, it.created_at), Infinity);
  const windowStart = at - Math.max(0, s.new_creator_reserve_days) * DAY, newUntil = first + Math.max(0, s.new_creator_days) * DAY;
  let reserve = nr.reserve;
  const inWindow = list.map((it, i) => ({ it, i })).filter(({ it }) => (it.kind === 'sale' || it.kind === 'skill_sale') && it.created_at > windowStart).reverse();
  const share = (n: number) => Math.round(n * Math.min(100, Math.max(0, s.new_creator_reserve_percent)) / 100);
  const dueOf = (created: number) => Math.min(created + Math.max(0, s.new_creator_reserve_days) * DAY, newUntil);
  // each sale's share is kept from its own cleared part; a share it cannot cover (the sale is still clearing, or was
  // already paid out) is kept from the newest other cleared parts, due with the sale it belongs to
  const short: { due: number; n: number }[] = [];
  for (const { it, i } of inWindow) {
    const want = Math.min(reserve, share(Math.max(0, it.earned)));
    if (want <= 0) continue;
    const r = Math.min(want, left[i].cleared);
    reserve -= want;
    if (r > 0) { left[i].cleared -= r; sales[i].reserve += r; sales[i].reserve_due = dueOf(it.created_at); }
    if (want > r) short.push({ due: dueOf(it.created_at), n: want - r });
  }
  if (reserve > 0) short.push({ due: dueOf(at), n: reserve });
  for (const sh of short) for (let i = list.length - 1; i >= 0 && sh.n > 0; i--) {
    const r = Math.min(sh.n, left[i].cleared);
    if (r <= 0) continue;
    left[i].cleared -= r; sh.n -= r; sales[i].reserve += r;
    sales[i].reserve_due = Math.max(sales[i].reserve_due || 0, sh.due);
  }
  const prof = await profileOf(env, userId);
  const hold = await holdReason(env, s, userId, prof, recipientId, at, view);
  list.forEach((it, i) => {
    const a = sales[i];
    if (left[i].uncleared > 0) {
      // still in its review period: due when it ends; past it and still not cleared: under review (refund, dispute, hold)
      if (it.past) { a.held += left[i].uncleared; a.held_reason = it.kind === 'jam_prize' ? 'prize_review' : 'sale_review'; } else { a.clearing = left[i].uncleared; a.clearing_due = it.available_at; }
    }
    if (left[i].cleared > 0) { if (hold) { a.held += left[i].cleared; a.held_reason = a.held_reason || hold; } else a.now = left[i].cleared; }
  });
  // the total payable now is what a withdrawal may be asked for: anything above it waits (a withdrawal on its way, a
  // rounding difference) and is shown as held by the reserve, newest first
  const w = await withdrawable(env, s, userId, at);
  let over = sales.reduce((n, a) => n + a.now, 0) - (hold ? 0 : w.available);
  for (let i = sales.length - 1; i >= 0 && over > 0; i--) {
    const take = Math.min(over, sales[i].now);
    sales[i].now -= take; sales[i].reserve += take; over -= take;
    if (take > 0) sales[i].reserve_due = sales[i].reserve_due || dueOf(at);
  }
  const sum = (k: 'earned' | 'paid' | 'now' | 'reserve' | 'clearing' | 'held') => sales.reduce((n, a) => n + a[k], 0);
  const dues = sales.flatMap((a) => [a.reserve ? a.reserve_due : null, a.clearing ? a.clearing_due : null]).filter((x): x is number => !!x && x > at);
  const payable = hold ? 0 : Math.min(sum('now'), w.available);
  // each pool is paid by its own final withdrawal (its own withholding and transfer purpose), so the total is split by
  // what each pool can be withdrawn for; sales earnings come first
  const parts = { royalty: 0, prize: 0 };
  let prizeWaiting = 0;
  if (payable > 0) {
    const [wr, wp] = await Promise.all([withdrawable(env, s, userId, at, 'royalty'), withdrawable(env, s, userId, at, 'prize')]);
    parts.royalty = Math.max(0, Math.min(payable, wr.available));
    const prize = Math.max(0, Math.min(payable - parts.royalty, wp.available));
    // while contest prize payments are off a prize withdrawal is refused (prize_payouts_off), so the prize part waits:
    // the sales earnings part still pays, and the settlement stays open without a link for the prize (review 34570a7a)
    if (s.jam_cash_prizes_enabled) parts.prize = prize; else prizeWaiting = prize;
  }
  return {
    sales: sales.filter((a) => a.earned > 0).reverse(),
    totals: { earned: sum('earned'), paid: sum('paid'), now: sum('now'), reserve: sum('reserve'), clearing: sum('clearing'), held: sum('held'), offset: Math.max(0, out) },
    payable_now: payable - prizeWaiting, payable_parts: parts, prize_waiting: prizeWaiting, hold, next_due: dues.length ? Math.min(...dues) : null,
  };
}

const masked = (p: PayoutProfile | null) => p ? [p.recipient_summary, p.recipient_last4 ? `••${p.recipient_last4}` : null].filter(Boolean).join(' ') || 'your linked account' : 'your linked account';

export async function openSettlement(env: Env, userId: string): Promise<SettlementRow | null> {
  return env.DB.prepare("SELECT * FROM final_settlements WHERE user_id = ? AND status = 'open'").bind(userId).first<SettlementRow>();
}

/** A new one-time link, emailed to the address recorded when the settlement started. */
async function sendLink(env: Env, row: SettlementRow, first: boolean): Promise<boolean> {
  const tok = token(32), t = now(), until = t + LINK_DAYS * DAY;
  const r = await env.DB.prepare("UPDATE final_settlements SET link_hash = ?, link_expires_at = ?, link_sent_at = ?, links_sent = links_sent + 1 WHERE id = ? AND status = 'open'")
    .bind(await sha256(tok), until, t, row.id).run();
  if (!r.meta.changes) return false;
  const u = await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(row.user_id).first<{ name: string | null }>();
  return settlementLinkMail(env, row.email, u?.name || '', tok, { until, first, account: row.recipient_summary || 'your linked account' });
}

/** An admin starts the settlement: the payout account linked now is the only one paid, and the creator is emailed a link. */
export async function startSettlement(env: Env, adminId: string, userId: string, reason: string): Promise<SettlementRow> {
  const why = String(reason || '').trim().slice(0, 500);
  if (!why) throw new AppError(400, 'Say why the account or agreement ended.', 'settlement_reason');
  const prof = await profileOf(env, userId);
  if (!prof?.wise_recipient_id || !prof.recipient_verified_at) throw new AppError(409, 'This creator has no confirmed payout account to settle to.', 'recipient_required');
  const u = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string | null }>();
  if (!u?.email) throw new AppError(409, 'This creator has no email address to send the settlement link to.', 'settlement_no_email');
  const id = 'fs_' + rid(16), t = now();
  await env.DB.prepare("INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, recipient_summary, email, created_by, created_at) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?)")
    .bind(id, userId, why, prof.wise_recipient_id, masked(prof), u.email, adminId, t).run()
    .catch((e) => { if (/UNIQUE/i.test(String(e))) throw new AppError(409, 'A final settlement is already open for this creator.', 'settlement_open'); throw e; });
  const row = (await env.DB.prepare('SELECT * FROM final_settlements WHERE id = ?').bind(id).first<SettlementRow>())!;
  await sendLink(env, row, true);
  return (await env.DB.prepare('SELECT * FROM final_settlements WHERE id = ?').bind(id).first<SettlementRow>())!;
}

export async function resendSettlement(env: Env, userId: string): Promise<void> {
  const row = await openSettlement(env, userId);
  if (!row) throw new AppError(404, 'No final settlement is open for this creator.', 'not_found');
  await sendLink(env, row, false);
}

export async function cancelSettlement(env: Env, adminId: string, userId: string, note: string): Promise<void> {
  const r = await env.DB.prepare("UPDATE final_settlements SET status = 'canceled', closed_at = ?, note = ?, link_hash = NULL WHERE user_id = ? AND status = 'open'")
    .bind(now(), `${adminId}: ${String(note || '').trim().slice(0, 500)}`, userId).run();
  if (!r.meta.changes) throw new AppError(404, 'No final settlement is open for this creator.', 'not_found');
  // its final withdrawals not yet at Wise end with it (risk review v1, P0-08); one already at Wise is cancelled there
  // by the next payout run
  await cancelFinalUnfunded(env, userId, 'Cancelled: the final settlement it belonged to was cancelled');
}

/** What the admin sees: the open settlement (or none), the allocation, and the settlement's withdrawals. */
export async function settlementView(env: Env, userId: string) {
  const s = await getSettings(env), row = await openSettlement(env, userId);
  const last = row || await env.DB.prepare('SELECT * FROM final_settlements WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(userId).first<SettlementRow>();
  const payouts = (await env.DB.prepare('SELECT id, status, amount_pence, net_pence, hold_reason, requested_at, authorized_at, closed_at FROM payouts WHERE user_id = ? AND final = 1 ORDER BY requested_at DESC LIMIT 20').bind(userId).all()).results;
  return {
    settlement: last ? { ...last, link_hash: undefined, link_active: !!(last.link_hash && (last.link_expires_at || 0) > now()) } : null,
    allocation: await allocation(env, s, userId, row?.recipient_id ?? null, now(), true), payouts,
  };
}

/** The settlement a link opens, or an error a creator can read. */
async function byLink(env: Env, tok: string): Promise<SettlementRow> {
  const t = String(tok || '');
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(t)) throw new AppError(404, 'This link is not valid. Ask support for a new one.', 'settlement_link');
  const row = await env.DB.prepare("SELECT * FROM final_settlements WHERE link_hash = ? AND status = 'open'").bind(await sha256(t)).first<SettlementRow>();
  if (!row) throw new AppError(404, 'This link is not valid. Ask support for a new one.', 'settlement_link');
  if ((row.link_expires_at || 0) <= now()) throw new AppError(410, 'This link has expired. Ask support for a new one.', 'settlement_link_expired');
  return row;
}

async function waiting(env: Env, userId: string) {
  return env.DB.prepare("SELECT * FROM payouts WHERE user_id = ? AND final = 1 AND status IN ('quoted', 'reauth') ORDER BY requested_at DESC LIMIT 1").bind(userId).first<any>();
}

/** The creator opens the link: the breakdown, the account it goes to, and the payment waiting for their authorisation. */
export async function linkView(env: Env, tok: string) {
  const row = await byLink(env, tok), s = await getSettings(env);
  // when the creator first opened the link: later visits keep it (review 2026-12-15)
  await env.DB.prepare('UPDATE final_settlements SET verified_at = COALESCE(verified_at, ?) WHERE id = ?').bind(now(), row.id).run();
  const quote = await waiting(env, row.user_id);
  const busy = !quote && !!(await env.DB.prepare(`SELECT 1 FROM payouts WHERE user_id = ? AND status IN ${OPEN}`).bind(row.user_id).first());
  return { account: row.recipient_summary, until: row.link_expires_at, allocation: await allocation(env, s, row.user_id, row.recipient_id, now(), true), quote: quote ? disclosure(quote) : null, in_progress: busy };
}

/** The creator asks for what is payable now, to the locked account only: the sales earnings part first, then the
 *  contest prize part as its own final withdrawal (a final withdrawal has no minimum, so the prize floor does not apply). */
export async function linkQuote(env: Env, tok: string, api: WiseApi = wise(env)) {
  const row = await byLink(env, tok), s = await getSettings(env);
  const prof = await profileOf(env, row.user_id);
  if (prof?.wise_recipient_id !== row.recipient_id) throw new AppError(409, 'Your payout account changed after the settlement started. Contact support.', 'recipient_changed');
  const a = await allocation(env, s, row.user_id, row.recipient_id);
  if (a.hold || a.payable_now <= 0) throw new AppError(409, 'Nothing can be paid right now.', 'payout_amount');
  const kind = a.payable_parts.royalty > 0 ? 'royalty' : 'prize', amount = a.payable_parts[kind];
  if (amount <= 0) throw new AppError(409, 'Nothing can be paid right now.', 'payout_amount');
  return requestPayout(env, s, row.user_id, amount, api, { final: true, payoutKind: kind });
}

/** The creator authorises the payment they saw. The link is spent once it is authorised; the next part gets a new one. */
export async function linkAuthorize(env: Env, tok: string, payoutId: string, api: WiseApi = wise(env), seen?: { quote?: string | null; receive?: number | null }) {
  const row = await byLink(env, tok), s = await getSettings(env);
  const p = await env.DB.prepare("SELECT recipient_id FROM payouts WHERE id = ? AND user_id = ? AND final = 1").bind(String(payoutId || ''), row.user_id).first<{ recipient_id: string }>();
  if (!p) throw new AppError(404, 'No payment waits for your authorisation.', 'not_found');
  if (p.recipient_id !== row.recipient_id) throw new AppError(409, 'Your payout account changed after the settlement started. Contact support.', 'recipient_changed');
  const r = await authorizePayout(env, row.user_id, String(payoutId), api, s, seen);
  if (r.authorized) await env.DB.prepare('UPDATE final_settlements SET link_hash = NULL, link_expires_at = NULL WHERE id = ?').bind(row.id).run();
  return r;
}

/**
 * The daily round over open settlements: closes one once nothing is owed and nothing is on its way, tells admins once
 * about a settlement payment that came back or failed, and emails a new link when another part has become payable
 * (at most one live link, and not more than once a week).
 */
export async function settlementRounds(env: Env, s?: Settings, at = now()): Promise<Record<string, number>> {
  const st = s || await getSettings(env), out = { done: 0, links: 0, alerts: 0, reopened: 0 };
  // A settlement closes once its last payment was sent, but a bank can still send a payment back after that (external
  // review 2026-12-13: £170 came back after the close and nothing reopened it or told anyone). A final payment that was
  // returned or failed after the settlement closed opens it again, so the round below tells the admins and the creator
  // gets a new link to the same locked account.
  const back = (await env.DB.prepare(`SELECT fs.id, fs.user_id FROM final_settlements fs WHERE fs.status = 'done' AND fs.closed_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM payouts p WHERE p.user_id = fs.user_id AND p.final = 1 AND p.status IN ('returned', 'failed') AND p.requested_at >= fs.created_at AND p.closed_at >= fs.closed_at)
      AND NOT EXISTS (SELECT 1 FROM final_settlements o WHERE o.user_id = fs.user_id AND o.status = 'open') ORDER BY fs.closed_at DESC LIMIT 50`).all<{ id: string; user_id: string }>()).results;
  // Money that came back to a closed settlement another way (audit A-07: a chargeback won after the close) opens it
  // again too: the creator is owed it, and only the settlement can pay a terminated account.
  back.push(...(await env.DB.prepare(`SELECT fs.id, fs.user_id FROM final_settlements fs WHERE fs.status = 'done' AND fs.closed_at IS NOT NULL
      AND (SELECT COALESCE(SUM(amount_cents), 0) FROM creator_ledger l WHERE l.user_id = fs.user_id AND l.currency = ?1) > 0
      AND EXISTS (SELECT 1 FROM creator_ledger l WHERE l.user_id = fs.user_id AND l.currency = ?1 AND l.created_at > fs.closed_at AND l.amount_cents > 0)
      AND fs.id = (SELECT id FROM final_settlements x WHERE x.user_id = fs.user_id ORDER BY x.created_at DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM final_settlements o WHERE o.user_id = fs.user_id AND o.status = 'open') LIMIT 50`).bind(CURRENCY).all<{ id: string; user_id: string }>()).results.filter((r) => !back.some((b) => b.id === r.id)));
  for (const r of back) {
    const u = await env.DB.prepare("UPDATE final_settlements SET status = 'open', closed_at = NULL, link_hash = NULL, link_expires_at = NULL, link_sent_at = NULL, note = COALESCE(note || ' ', '') || ? WHERE id = ? AND status = 'done'")
      .bind(`Reopened ${new Date(at).toISOString().slice(0, 10)}: a final payment came back after the settlement closed.`, r.id).run().catch(() => ({ meta: { changes: 0 } }));
    if (u.meta.changes) out.reopened++;
  }
  const rows = (await env.DB.prepare("SELECT * FROM final_settlements WHERE status = 'open' ORDER BY created_at LIMIT 50").all<SettlementRow>()).results;
  for (const row of rows) {
    const bad = await env.DB.prepare("SELECT id, status FROM payouts WHERE user_id = ? AND final = 1 AND status IN ('returned', 'failed') AND requested_at >= ? ORDER BY closed_at DESC LIMIT 1").bind(row.user_id, row.created_at).first<{ id: string; status: string }>();
    if (bad && bad.id !== row.alerted_payout) {
      await env.DB.prepare('UPDATE final_settlements SET alerted_payout = ? WHERE id = ?').bind(bad.id, row.id).run();
      await moneyAlertMail(env, 'a final settlement payment did not arrive', [`Final settlement ${row.id} for ${row.user_id}: payment ${bad.id} was ${bad.status}. The amount is back in their balance. Check the payout account, then send the creator a new link from Admin, Money.`]).catch(() => 0);
      out.alerts++;
    }
    const open = await env.DB.prepare(`SELECT 1 FROM payouts WHERE user_id = ? AND status IN ${OPEN}`).bind(row.user_id).first();
    const bal = (await env.DB.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ? AND currency = ?').bind(row.user_id, CURRENCY).first<{ n: number }>())?.n || 0;
    // A sale still in dispute, or a refund still on its way, may yet give money back to the creator (audit A-07): the
    // settlement stays open until they end.
    const pending = !!(await env.DB.prepare(`SELECT 1 FROM purchases WHERE owner_id = ?1 AND status = 'paid' AND dispute_open_at IS NOT NULL
        UNION ALL SELECT 1 FROM skill_purchases WHERE owner_id = ?1 AND status = 'paid' AND dispute_open_at IS NOT NULL
        UNION ALL SELECT 1 FROM stripe_refunds r JOIN purchases p ON p.id = r.purchase_id WHERE p.owner_id = ?1 AND r.status IN ('pending', 'requires_action')
        UNION ALL SELECT 1 FROM stripe_refunds r JOIN skill_purchases p ON p.id = r.purchase_id WHERE p.owner_id = ?1 AND r.status IN ('pending', 'requires_action')
        UNION ALL SELECT 1 FROM jam_awards WHERE user_id = ?1 AND status = 'held' LIMIT 1`).bind(row.user_id).first());
    if (!open && bal <= 0 && !pending) {
      const r = await env.DB.prepare("UPDATE final_settlements SET status = 'done', closed_at = ?, link_hash = NULL WHERE id = ? AND status = 'open'").bind(at, row.id).run();
      if (r.meta.changes) out.done++;
      continue;
    }
    // a final withdrawal whose new, lower amount waits for the creator (risk review v1, P1-15): the authorisation spent
    // the link, and a creator who can no longer sign in has no other way to confirm, so a new link goes out at once
    const reauth = await env.DB.prepare("SELECT 1 FROM payouts WHERE user_id = ? AND final = 1 AND status = 'reauth' AND requested_at >= ?").bind(row.user_id, row.created_at).first();
    if (reauth && !(row.link_hash && (row.link_expires_at || 0) > at)) { if (await sendLink(env, row, false)) out.links++; continue; }
    if (open || (row.link_hash && (row.link_expires_at || 0) > at)) continue;
    // the weekly limit on links does not hold back the second payment of a settlement that pays sales earnings and
    // contest prizes separately: once one pool's payment went out on the last link, the other pool's gets a link at once
    const last = (row.link_sent_at || 0) > at - LINK_DAYS * DAY
      ? await env.DB.prepare("SELECT COALESCE(payout_kind, 'royalty') AS kind FROM payouts WHERE user_id = ? AND final = 1 AND authorized_at >= ? AND status NOT IN ('canceled', 'failed', 'returned') ORDER BY authorized_at DESC LIMIT 1")
        .bind(row.user_id, row.link_sent_at || 0).first<{ kind: string }>()
      : null;
    if ((row.link_sent_at || 0) > at - LINK_DAYS * DAY && !last) continue;
    const a = await allocation(env, st, row.user_id, row.recipient_id, at);
    // only parts that can be withdrawn now count: a prize part waiting for contest prize payments to open gets no link
    const other = last ? (last.kind === 'prize' ? a.payable_parts.royalty : a.payable_parts.prize) : a.payable_parts.royalty + a.payable_parts.prize;
    if (!a.hold && a.payable_now > 0 && other > 0 && await sendLink(env, row, false)) out.links++;
  }
  return out;
}
