// Game Jam cash prizes, paid by the company straight to the winner (sanchai, 2026-12-22).
//
// A cash prize never enters a creator's balance and never becomes a withdrawal: only royalties can be withdrawn
// (src/payouts.ts). The winner claims the prize and completes the same identity, tax and payout-account checks as a
// creator; the site then tells the admins the prize is ready. An admin starts the payment here (which locks it, so nobody
// else sends it too), sends the money from the business account at the bank or payment service, and records the
// transaction id. Nothing in this file moves money.
//
//   checking + ready ──start──▶ paying ──mark paid──▶ paid  (the award becomes fulfilled)
//                                 │                     └──came back──▶ returned (the award is ready to pay again)
//                                 └──nothing was sent──▶ released
//
// One award has at most one live (paying or paid) row and one transaction id is used once: both are unique indexes.
import { AppError, bad, notFound, type Env } from './env';
import { getSettings, type Settings } from './settings';
import { journal, type JournalLine } from './earnings';
import { payeeOf, prizeWithholding } from './prize-payee';
import { awardStanding, notifyJamAwardEvent, prizeLabel, processCheckingCashAward, type JamAwardRow, type JamRow } from './jam-prizes';
import { notifyAdmins } from './mail';
import { OPERATOR } from './contracts/game';
import { CURRENCY, minorDecimals, money } from './money';
import { now, parseJson, rid } from './util';

const DAY = 86400000;
/** The ways an admin can send a prize. A label on the record, nothing more: no payment service is called from here. */
export const PAY_METHODS = ['wise', 'paypal', 'bank', 'other'] as const;
export type PayMethod = (typeof PAY_METHODS)[number];
/** What prizes are set in today. Every payment row keeps its own currency, so past ones stay right if this changes. */
const prizeCurrency = () => CURRENCY.toUpperCase();
/** An amount typed by an admin ("12", "12.5", "1,200.50") in a currency's minor units, or null. */
export function parseAmount(v: unknown, currency: string): number | null {
  const s = String(v ?? '').trim().replace(/,/g, '');
  if (!/^\d{1,12}(\.\d{1,3})?$/.test(s)) return null;
  return Math.round(Number(s) * 10 ** minorDecimals(currency));
}

export interface PrizePaymentRow {
  id: string; award_id: string; jam_id: string; user_id: string; status: 'paying' | 'paid' | 'released' | 'returned'; method: string; currency: string;
  gross_amount: number; withheld_amount: number; net_amount: number; withholding_basis: string; withholding_percent: number;
  payee_name: string; payee_country: string; tax_form: string; tax_form_ref: string | null; reference: string;
  external_ref: string | null; sent_currency: string | null; sent_amount: number | null; fee_amount: number; funded_from: 'payout_balance' | 'other_account' | null;
  usd_rate: string | null; returned_amount: number | null; note: string | null; started_by: string; started_at: number;
  paid_by: string | null; paid_at: number | null; recorded_at: number | null; closed_by: string | null; closed_at: number | null; closed_reason: string | null;
}

/** The live payment of an award: being sent, or sent. */
export const livePayment = (env: Env, awardId: string) =>
  env.DB.prepare("SELECT * FROM jam_prize_payments WHERE award_id = ? AND status IN ('paying', 'paid')").bind(awardId).first<PrizePaymentRow>();

/** The text to put on the transfer, the same everywhere so it can be found again. No personal details. */
export function transferText(brand: string, jamTitle: string, awardId: string, slug?: string | null): string {
  const tail = ` ${awardId.slice(-6)}`;
  return `${brand} skill contest prize: ${jamTitle}${slug ? ` (${slug})` : ''}`.replace(/\s+/g, ' ').slice(0, 120 - tail.length) + tail;
}

// ---- the admin's steps ----------------------------------------------------------------------------------------------

const noteOf = (v: unknown, max = 500) => String(v ?? '').trim().slice(0, max) || null;
async function cashAward(env: Env, awardId: string): Promise<JamAwardRow> {
  const a = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!a || a.kind !== 'cash_gbp') throw notFound('Prize not found.');
  return a;
}
async function paymentOf(env: Env, id: string): Promise<PrizePaymentRow> {
  const p = await env.DB.prepare('SELECT * FROM jam_prize_payments WHERE id = ?').bind(id).first<PrizePaymentRow>();
  if (!p) throw notFound('Prize payment not found.');
  return p;
}

/** What stops this prize from being paid, in the admin's words. */
const BLOCKED: Record<string, string> = {
  tax_basis_unset: 'Set "Tax on prizes to winners outside the US" in Settings first (ask your tax adviser), then pay winners who gave a W-8BEN.',
};

/** Takes the prize for payment: the checks are run again now, the amounts are fixed, and nobody else can start it. */
export async function startPrizePayment(env: Env, adminId: string, awardId: string, b: { method?: unknown; note?: unknown }, at = now()): Promise<PrizePaymentRow> {
  const method = PAY_METHODS.find((m) => m === (b.method ?? 'wise'));
  if (!method) throw bad('Choose how the prize is sent.');
  const note = noteOf(b.note), award = await cashAward(env, awardId);
  const live = await livePayment(env, awardId);
  if (live) throw new AppError(409, live.status === 'paid' ? 'This prize has already been paid.' : 'This prize is already being paid.', 'prize_payment_exists');
  if (award.status !== 'checking') throw new AppError(409, `This prize cannot be paid (${award.status}).`, 'award_not_payable');
  const s = await getSettings(env, true);
  if (!s.jam_cash_prizes_enabled) throw new AppError(409, 'Cash prizes are switched off.', 'cash_prizes_disabled');
  const st = await awardStanding(env, award);
  if (st.revoke || st.wait) throw new AppError(409, `This prize cannot be paid now (${st.revoke || st.wait}).`, 'award_not_payable');
  const c = await payeeOf(env, s, award.user_id, award.amount_pence, at);
  if (c.reason) throw new AppError(409, BLOCKED[c.reason] || `This prize cannot be paid now (${c.reason}).`, 'award_not_payable');
  const who = c.payee!, w = c.withholding!;
  // the account on file is the usual route; another way needs a word on why
  if (c.account && method === 'wise') throw new AppError(409, `The winner's payout account cannot be used (${c.account}). Wait for it, or pay another way and say why in the note.`, 'prize_account');
  if ((c.account || who.currency === 'CNY') && !note) throw new AppError(409, 'Write a note first: how this winner is paid and who confirmed it.', 'prize_note_required');
  const net = award.amount_pence - w.pence;
  if (net <= 0) throw new AppError(409, 'Nothing is left of this prize after tax.', 'award_not_payable');
  const id = 'jpp_' + rid(14);
  // The award must still be the one checked above; the unique index refuses a second live payment.
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO jam_prize_payments (id, award_id, jam_id, user_id, status, method, currency, gross_amount, withheld_amount, net_amount, withholding_basis, withholding_percent,
      payee_name, payee_country, tax_form, tax_form_ref, reference, note, started_by, started_at)
    SELECT ?1, a.id, a.jam_id, a.user_id, 'paying', ?2, ?18, a.amount_pence, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14
    FROM jam_awards a WHERE a.id = ?15 AND a.kind = 'cash_gbp' AND a.status = 'checking' AND a.user_id = ?16 AND a.amount_pence = ?17`)
    .bind(id, method, w.pence, net, w.basis, w.percent, who.name, who.country, who.tax_form, who.tax_form_ref,
      transferText(String(s.brand_name || 'HearthCade'), st.jam!.title, award.id, st.game?.slug), note, adminId, at, award.id, award.user_id, award.amount_pence, prizeCurrency()).run();
  if (!r.meta.changes) throw new AppError(409, 'This prize is already being paid.', 'prize_payment_exists');
  return paymentOf(env, id);
}

/** Records that the money was sent: the transaction id from the bank or payment service closes the prize. */
export async function markPrizePaid(env: Env, adminId: string, paymentId: string, b: Record<string, unknown>, at = now()): Promise<PrizePaymentRow> {
  const p = await paymentOf(env, paymentId);
  if (p.status !== 'paying') throw new AppError(409, p.status === 'paid' ? 'This prize has already been paid.' : 'This payment is closed.', 'prize_payment_closed');
  const ref = String(b.external_ref ?? '').trim();
  if (!/^[\w#./: -]{4,120}$/.test(ref)) throw bad('Enter the transaction id from the payment service (4 to 120 letters and digits).');
  const day = b.paid_on == null || b.paid_on === '' ? at : Date.parse(`${String(b.paid_on)}T12:00:00Z`);
  // never in the future, and not before the day the payment was started
  const paidAt = Math.min(day, at);
  if (!Number.isFinite(day) || day > at + DAY || day < p.started_at - DAY) throw bad('Enter the day the money was sent (not in the future, not before the payment was started).');
  const cur = String(b.sent_currency || p.currency).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) throw bad('Enter the currency the winner is sent, such as GBP or USD.');
  const sent = cur === p.currency && (b.sent_amount == null || b.sent_amount === '') ? p.net_amount : parseAmount(b.sent_amount, cur);
  if (!sent) throw bad('Enter the amount the winner is sent.');
  if (cur === p.currency && sent !== p.net_amount) throw new AppError(409, `The winner is due ${money(p.net_amount, p.currency)}. Correct the amount, or put this payment back if the wrong sum was sent and settle it first.`, 'prize_amount_mismatch');
  const fee = b.fee == null || b.fee === '' ? 0 : parseAmount(b.fee, p.currency);
  if (fee == null) throw bad('Enter the fee as an amount, such as 1.20.');
  const from = b.funded_from === 'other_account' ? 'other_account' : 'payout_balance';
  if (b.funded_from != null && b.funded_from !== 'other_account' && b.funded_from !== 'payout_balance') throw bad('Choose the account the money came from.');
  const usd = p.currency === 'USD' ? 1 : b.usd_rate == null || b.usd_rate === '' ? null : Number(b.usd_rate);
  if (usd != null && !(usd > 0 && usd < 1000)) throw bad('Enter the rate to US dollars, such as 1.27.');
  const rate = usd == null ? null : String(usd);
  if (await env.DB.prepare('SELECT 1 FROM jam_prize_payments WHERE method = ? AND external_ref = ? AND id != ?').bind(p.method, ref, p.id).first())
    throw new AppError(409, 'This transaction id is already recorded for another prize.', 'prize_ref_used');
  const lines: JournalLine[] = [['platform_prize_expense', p.gross_amount], ['provider_expense', fee], [withholdingAccount(from), -p.withheld_amount], [cashAccount(from), -(p.net_amount + fee)]];
  const guard = { sql: "EXISTS (SELECT 1 FROM jam_prize_payments WHERE id = ? AND status = 'paid' AND recorded_at = ?)", args: [p.id, at] };
  const [u] = await env.DB.batch([
    env.DB.prepare(`UPDATE jam_prize_payments SET status = 'paid', external_ref = ?1, paid_at = ?2, paid_by = ?3, recorded_at = ?4, sent_currency = ?5, sent_amount = ?6, fee_amount = ?7, funded_from = ?8, usd_rate = ?9,
        note = CASE WHEN ?10 IS NULL THEN note WHEN note IS NULL THEN ?10 ELSE note || ' / ' || ?10 END WHERE id = ?11 AND status = 'paying'`)
      .bind(ref, paidAt, adminId, at, cur, sent, fee, from, rate, noteOf(b.note), p.id),
    // A prize revoked or held while the money was on its way keeps that state; the payment is on record all the same.
    env.DB.prepare(`UPDATE jam_awards SET status = CASE WHEN status = 'checking' THEN 'fulfilled' ELSE status END, fulfilled_at = ?1, check_reason = NULL, pay_ready_at = NULL, updated_at = ?1
        WHERE id = ?2 AND EXISTS (SELECT 1 FROM jam_prize_payments WHERE id = ?3 AND status = 'paid' AND recorded_at = ?1)`).bind(at, p.award_id, p.id),
    ...journal(env, p.id, 'prize_paid', lines, { evidence: `${p.method} ${ref}`, currency: p.currency.toLowerCase(), at, guard }),
  ]);
  if (!u.meta.changes) throw new AppError(409, 'This payment is closed.', 'prize_payment_closed');
  const award = await cashAward(env, p.award_id);
  if (award.status === 'fulfilled') await tellWinnerPaid(env, award, await paymentOf(env, p.id), at).catch((e) => console.error('prize paid notice', String(e)));
  else await alertPaidStopped(env, award, money(p.net_amount, p.currency));
  return paymentOf(env, p.id);
}

/** The money was sent for a prize that has been revoked or put on hold: an admin has to ask for it back or restore it. */
export async function alertPaidStopped(env: Env, award: JamAwardRow, net: string): Promise<void> {
  await notifyAdmins(env, {
    category: 'money', kind: 'jam_prize_stopped', subject: 'a prize that was paid has been stopped',
    lines: [`Prize ${award.id} (${net} sent) is now "${award.status}"${award.revoked_reason ? `: ${award.revoked_reason}` : ''}.`, 'The site cannot take the money back. Ask the winner to return it and record the return, or restore the prize.'],
    dedupeKey: `jam_prize_stopped:${award.id}:${award.status}:${award.updated_at}`,
  }).catch(() => 0);
}

/** The books' account the money left: the balance that also pays creators (src/cash.ts), or any other of the company's. */
const cashAccount = (from: PrizePaymentRow['funded_from']) => (from === 'other_account' ? 'company_cash' : 'wise_cash');
/** Tax withheld on a prize paid from the Wise balance stays in Wise GBP cash ('withholding'); tax withheld on an
 *  off-balance payment from another company account is kept separate ('prize_withholding') so it does not inflate the
 *  Wise GBP reserve floor. */
const withholdingAccount = (from: PrizePaymentRow['funded_from']) => (from === 'other_account' ? 'prize_withholding' : 'withholding');

/** The admin started the payment but sent nothing: the prize can be paid again. */
export async function releasePrizePayment(env: Env, adminId: string, paymentId: string, b: { reason?: unknown; nothing_sent?: unknown }, at = now()): Promise<PrizePaymentRow> {
  const p = await paymentOf(env, paymentId);
  if (p.status !== 'paying') throw new AppError(409, p.status === 'paid' ? 'This prize has already been paid.' : 'This payment is closed.', 'prize_payment_closed');
  if (b.nothing_sent !== true) throw bad('Check in the payment account that no money was sent for this prize, and confirm it.');
  const reason = noteOf(b.reason, 300);
  if (!reason) throw bad('Say why the payment was not sent.');
  const r = await env.DB.prepare("UPDATE jam_prize_payments SET status = 'released', closed_by = ?, closed_at = ?, closed_reason = ? WHERE id = ? AND status = 'paying'").bind(adminId, at, reason, p.id).run();
  if (!r.meta.changes) throw new AppError(409, 'This payment is closed.', 'prize_payment_closed');
  await recheck(env, p.award_id, at);
  return paymentOf(env, p.id);
}

/** Money that was sent came back (refused by the bank, or returned by the winner): booked, and the prize can be paid again
 *  unless it was revoked. */
export async function returnPrizePayment(env: Env, adminId: string, paymentId: string, b: { reason?: unknown; returned?: unknown }, at = now()): Promise<PrizePaymentRow> {
  const p = await paymentOf(env, paymentId);
  if (p.status !== 'paid') throw new AppError(409, 'Only a prize that was paid can be recorded as returned.', 'prize_payment_closed');
  const reason = noteOf(b.reason, 300);
  if (!reason) throw bad('Say why the money came back.');
  const back = b.returned == null || b.returned === '' ? p.net_amount : parseAmount(b.returned, p.currency);
  if (back == null || back <= 0 || back > p.net_amount) throw bad(`Enter what came back (at most ${money(p.net_amount, p.currency)}).`);
  const guard = { sql: "EXISTS (SELECT 1 FROM jam_prize_payments WHERE id = ? AND status = 'returned' AND closed_at = ?)", args: [p.id, at] };
  const [u] = await env.DB.batch([
    env.DB.prepare("UPDATE jam_prize_payments SET status = 'returned', closed_by = ?, closed_at = ?, closed_reason = ?, returned_amount = ? WHERE id = ? AND status = 'paid'").bind(adminId, at, reason, back, p.id),
    env.DB.prepare(`UPDATE jam_awards SET status = CASE WHEN status = 'fulfilled' THEN 'checking' ELSE status END, fulfilled_at = NULL, check_reason = NULL, pay_ready_at = NULL, updated_at = ?1 WHERE id = ?2 AND EXISTS (SELECT 1 FROM jam_prize_payments WHERE id = ?3 AND status = 'returned' AND closed_at = ?1)`).bind(at, p.award_id, p.id),
    // what the bank kept on the way back is a cost of sending it, not part of the prize
    ...journal(env, p.id, 'prize_returned', [[cashAccount(p.funded_from), back], ['provider_expense', p.net_amount - back], [withholdingAccount(p.funded_from), p.withheld_amount], ['platform_prize_expense', -p.gross_amount]], { evidence: `${p.method} ${p.external_ref}`, currency: p.currency.toLowerCase(), at, guard }),
  ]);
  if (!u.meta.changes) throw new AppError(409, 'This payment is closed.', 'prize_payment_closed');
  await recheck(env, p.award_id, at);
  return paymentOf(env, p.id);
}
const recheck = (env: Env, awardId: string, at: number) => processCheckingCashAward(env, awardId, at).catch((e) => console.error('prize recheck', String(e)));

async function tellWinnerPaid(env: Env, award: JamAwardRow, p: PrizePaymentRow, at: number): Promise<void> {
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(award.jam_id).first<JamRow>();
  if (!jam) return;
  const game = award.project_id ? await env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(award.project_id).first<{ id: string; slug: string; title: string }>() : null;
  await notifyJamAwardEvent(env, {
    event: 'jam_prize_paid', jam, userId: award.user_id, awardId: award.id, kind: 'cash_gbp', label: await prizeLabel(env, award.prize_id), rank: award.rank, amountPence: award.amount_pence, game, at,
    payment: { id: p.id, net: money(p.net_amount, p.currency), withheld: p.withheld_amount ? money(p.withheld_amount, p.currency) : null, sent: money(p.sent_amount || 0, p.sent_currency || p.currency), ref: p.external_ref || '', day: new Date(p.paid_at || at).toISOString().slice(0, 10) },
  });
}

// ---- what the admins see --------------------------------------------------------------------------------------------

/** Every cash prize with where it stands, newest first; `open` leaves out the ones that are finished. */
export async function prizeQueue(env: Env, o: { open?: boolean } = {}): Promise<Record<string, unknown>[]> {
  const rows = (await env.DB.prepare(`SELECT a.id, a.jam_id, a.project_id, a.user_id, a.rank, a.amount_pence, a.status, a.claim_due_at, a.claimed_at, a.fulfilled_at, a.revoked_reason, a.check_reason, a.pay_ready_at, a.passed_from,
      n.id AS passed_to, j.title AS jam_title, j.slug AS jam_slug, p.title AS game_title, p.slug AS game_slug, u.name AS user_name, u.email AS user_email, pr.label_i18n,
      f.legal_name, f.country, f.tax_form, f.tax_form_ref, f.tax_expires_at, f.tin_match, f.tax_treaty, f.recipient_currency, f.recipient_summary, f.recipient_holder, f.recipient_last4, f.recipient_verified_at,
      y.id AS pay_id, y.status AS pay_status, y.method, y.currency, y.net_amount, y.withheld_amount, y.withholding_basis, y.withholding_percent, y.reference, y.external_ref, y.sent_currency, y.sent_amount, y.fee_amount, y.note, y.started_at, y.paid_at, y.closed_reason, y.returned_amount, y.payee_name, y.payee_country,
      (SELECT name FROM users WHERE id = y.started_by) AS started_by_name, (SELECT name FROM users WHERE id = y.paid_by) AS paid_by_name
    FROM jam_awards a JOIN jams j ON j.id = a.jam_id JOIN jam_prizes pr ON pr.id = a.prize_id LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN users u ON u.id = a.user_id
    LEFT JOIN payout_profiles f ON f.user_id = a.user_id LEFT JOIN jam_awards n ON n.passed_from = a.id
    LEFT JOIN jam_prize_payments y ON y.id = (SELECT id FROM jam_prize_payments WHERE award_id = a.id ORDER BY status IN ('paying', 'paid') DESC, started_at DESC LIMIT 1)
    WHERE a.kind = 'cash_gbp' ${o.open ? "AND (a.status IN ('awaiting_claim', 'checking', 'held') OR (a.status = 'expired' AND n.id IS NULL) OR y.status = 'paying')" : ''}
    ORDER BY y.status = 'paying' DESC, a.pay_ready_at IS NOT NULL DESC, a.updated_at DESC LIMIT 200`).all<Record<string, any>>()).results;
  const s = await getSettings(env);
  return rows.map((r) => {
    const w = r.tax_form ? prizeWithholding(r as any, r.amount_pence, s) : null;
    const labels = parseJson<Record<string, string>>(r.label_i18n, {});
    const { label_i18n: _l, tax_treaty: _t, ...rest } = r;
    return { ...rest, currency: r.currency || prizeCurrency(), label: labels.en || Object.values(labels)[0] || '', due_net_amount: w ? r.amount_pence - w.pence : null, due_withheld_amount: w?.pence ?? null, due_withholding_percent: w?.percent ?? null, sent_text: r.sent_amount ? money(r.sent_amount, r.sent_currency) : null };
  });
}

const cell = (v: unknown) => {
  let t = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
/** The year's prizes for the accountant: one line per payment sent (or sent and returned) in that calendar year. */
export async function prizeCsv(env: Env, year: number): Promise<string> {
  if (!Number.isInteger(year) || year < 2026 || year > 2100) throw bad('Choose a year.');
  const rows = (await env.DB.prepare(`SELECT y.*, j.title AS jam_title, p.title AS game_title, a.status AS award_status FROM jam_prize_payments y JOIN jams j ON j.id = y.jam_id JOIN jam_awards a ON a.id = y.award_id LEFT JOIN projects p ON p.id = a.project_id
    WHERE y.status IN ('paid', 'returned') AND y.paid_at >= ? AND y.paid_at < ? ORDER BY y.paid_at, y.id`).bind(Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1)).all<PrizePaymentRow & { jam_title: string; game_title: string | null; award_status: string }>()).results;
  const amt = (n: number, c: string) => (n / 10 ** minorDecimals(c)).toFixed(minorDecimals(c)), usd = (n: number, r: { currency: string; usd_rate: string | null }) => (Number(r.usd_rate) > 0 ? ((n / 10 ** minorDecimals(r.currency)) * Number(r.usd_rate)).toFixed(2) : '');
  const head = ['payment', 'award', 'event', 'game', 'account', 'legal name', 'country', 'tax form', 'tax form reference', 'paid on', 'currency', 'gross', 'withheld', 'net', 'withholding basis', 'withholding %', 'USD rate', 'gross USD', 'withheld USD', 'sent', 'method', 'transaction id', 'fee', 'status', 'returned', 'note'];
  const day = (n: number | null) => (n ? new Date(n).toISOString().slice(0, 10) : '');
  return [head, ...rows.map((r) => [r.id, r.award_id, r.jam_title, r.game_title, r.user_id, r.payee_name, r.payee_country, r.tax_form, r.tax_form_ref, day(r.paid_at), r.currency, amt(r.gross_amount, r.currency), amt(r.withheld_amount, r.currency), amt(r.net_amount, r.currency), r.withholding_basis, r.withholding_percent,
    r.usd_rate, usd(r.gross_amount, r), usd(r.withheld_amount, r), money(r.sent_amount || 0, r.sent_currency || r.currency), r.method, r.external_ref, amt(r.fee_amount, r.currency), r.status, r.returned_amount == null ? '' : amt(r.returned_amount, r.currency), r.note])]
    .map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
}

// ---- the winner's record --------------------------------------------------------------------------------------------

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
/** A statement of the prize that was paid, for the winner to print. It never names the payment service. */
export async function prizeRecordHtml(env: Env, userId: string, awardId: string): Promise<string> {
  const p = await env.DB.prepare(`SELECT y.*, a.rank, j.title AS jam_title, g.title AS game_title FROM jam_prize_payments y JOIN jam_awards a ON a.id = y.award_id JOIN jams j ON j.id = y.jam_id LEFT JOIN projects g ON g.id = a.project_id
    WHERE y.award_id = ? AND y.user_id = ? AND y.status = 'paid'`).bind(awardId, userId).first<PrizePaymentRow & { rank: number | null; jam_title: string; game_title: string | null }>();
  if (!p) throw new AppError(404, 'There is no record for this prize yet. A record is available once it has been sent.', 'not_found');
  const cn = ['CN', 'HK', 'MO', 'TW'].includes(p.payee_country), brand = String((await getSettings(env)).brand_name || 'HearthCade');
  const zh = (en: string, cnText: string) => (cn ? `${esc(en)}<span class="zh">${esc(cnText)}</span>` : esc(en));
  const row = (en: string, cnText: string, v: string) => `<tr><th>${zh(en, cnText)}</th><td>${v}</td></tr>`;
  const rows = [
    row('Record', '凭证编号', esc(p.id)),
    row('Payer', '付款人', `${esc(OPERATOR.name)}<br>${esc(OPERATOR.address)}`),
    row('Recipient', '收款人', `${esc(p.payee_name)} (${esc(p.payee_country)})`),
    row('Event', '活动', esc(p.jam_title)),
    ...(p.game_title ? [row('Entry', '参赛作品', esc(p.game_title) + (p.rank ? ` (#${p.rank})` : ''))] : []),
    row('What this payment is for', '付款事由', zh('A cash prize in a contest of skill. It is not a royalty and not payment for services.', '技能竞赛的现金奖金，不是版税，也不是服务报酬。')),
    row('Prize', '奖金', esc(money(p.gross_amount, p.currency))),
    ...(p.withheld_amount ? [row('Tax withheld', '预扣税款', esc(money(p.withheld_amount, p.currency)))] : []),
    row('Paid', '实付金额', esc(money(p.net_amount, p.currency))),
    ...(p.sent_currency && p.sent_currency !== p.currency ? [row('Amount sent', '汇出金额', esc(money(p.sent_amount || 0, p.sent_currency)))] : []),
    row('Transaction', '交易编号', esc(p.external_ref)),
    row('Date sent', '付款日期', esc(new Date(p.paid_at || 0).toISOString().slice(0, 10))),
  ].join('');
  return `<!DOCTYPE html><html lang="${cn ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(`Prize record ${p.id}`)}</title><style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1d1d1f;max-width:760px;margin:40px auto;padding:0 20px}
h1{font-size:22px;margin:0 0 4px}p{margin:0 0 20px;color:#555}table{width:100%;border-collapse:collapse}
th,td{text-align:left;vertical-align:top;padding:10px 12px}th{width:34%;font-weight:600}tr:nth-child(odd){background:#f4f4f6}
.zh{display:block;color:#555;font-weight:400}@media print{body{margin:0}}
</style></head><body><h1>${zh('Prize record', '奖金付款凭证')}</h1>
<p>${zh(`Issued by ${OPERATOR.name} for a prize in an official ${brand} event. This is a statement of what we paid, not a tax form.`, `由 ${OPERATOR.name} 就 ${brand} 官方活动的奖金出具。本页为付款说明，不是税务表格。`)}</p>
<table>${rows}</table></body></html>`;
}
