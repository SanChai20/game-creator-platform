// The admin side of the creator risk model (design §8.2, §11): the queue of cases, a case with its evidence, and what a
// reviewer can do. Every action needs a note and is written to risk_events (on top of the admin log every admin request
// gets). Vendor names are fine here: this is the admin backend.
import { AppError, bad, type Env, type Project } from './env';
import { isCategory, takedownGame, VIOLATIONS, withdrawWrongFinding, type Category } from './takedown';
import { clawbackProjectJamAwards, holdProjectJamAwards } from './jam-prizes';
import type { Item } from './earnings';
import { blocklistCreator } from './identity';
import { now, rid } from './util';
import { stripe } from './stripe';
import { recordStripeRefund, settleStripeRefunds, type StripeRefund } from './refunds';
import { releaseRiskHold } from './payouts';
import { businessHours, evaluateCreator, hideOwnerGamesStmt, logRisk, recipientKey, type RiskSettings, SIGNALS } from './risk';
import { holdSale, TAKEDOWN_WAS, withdrawnBySale } from './earnings';
import { logEvent } from './projects';
import { stopWorkbench } from './norulo';
import { undeployGame } from './deploy';
import { suspendedRatingsStmts } from './store-quality';
import { moneyAlertMail } from './mail';
import { EFFECTIVE_HELD, FINDING_STANDS, bookDuePenalties, penaltyRate } from './risk-penalty';

const DAY = 86400000;
const TABLE = (item: string) => (item === 'skill' ? 'skill_purchases' : 'purchases');
type SaleRef = { item: Item; id: string };

/** Cases that need or may need a person: L3, then L2, then Watch, then shadow-only; red lines first within a level. */
export async function riskQueue(env: Env, o: { shadow?: boolean } = {}) {
  const rows = (await env.DB.prepare(`SELECT c.*, u.name, u.email,
      (SELECT COUNT(*) FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status IN ('active', 'confirmed') AND s.redline = 1 AND s.strength != 'weak' AND s.shadow = 0) AS redlines,
      (SELECT GROUP_CONCAT(code, ',') FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status IN ('active', 'confirmed') AND (s.shadow = 0 OR ?1)) AS codes,
      (SELECT COALESCE(SUM(MAX(0, net_cents - hold_free_pence)), 0) FROM purchases WHERE owner_id = c.creator_id AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' AND status = 'paid')
        + (SELECT COALESCE(SUM(MAX(0, net_cents - hold_free_pence)), 0) FROM skill_purchases WHERE owner_id = c.creator_id AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' AND status = 'paid') AS held_pence,
      (SELECT COUNT(*) FROM risk_appeals a WHERE a.creator_id = c.creator_id AND a.status = 'open') AS appeals
    FROM risk_cases c LEFT JOIN users u ON u.id = c.creator_id
    WHERE c.level >= 1 OR (?1 AND c.shadow_level >= 1) OR EXISTS (SELECT 1 FROM risk_appeals a WHERE a.creator_id = c.creator_id AND a.status = 'open') OR held_pence > 0
    ORDER BY c.level DESC, redlines DESC, c.risk_index DESC, c.level_since LIMIT 200`).bind(o.shadow ? 1 : 0).all<Record<string, unknown>>()).results;
  return { cases: rows, overdue: rows.filter((r) => r.review_due_at && Number(r.review_due_at) < now()).length };
}

/** One creator's case: the level, every signal episode with its evidence and sales, the sales in detail, the audit trail. */
export async function riskCase(env: Env, creatorId: string) {
  const [user, kase, signals, links, events, allow, appeals] = await Promise.all([
    env.DB.prepare('SELECT id, name, email, created_at, status FROM users WHERE id = ?').bind(creatorId).first(),
    env.DB.prepare('SELECT * FROM risk_cases WHERE creator_id = ?').bind(creatorId).first(),
    env.DB.prepare('SELECT * FROM risk_signals WHERE creator_id = ? ORDER BY status = \'active\' DESC, last_seen DESC LIMIT 200').bind(creatorId).all<Record<string, any>>(),
    env.DB.prepare('SELECT l.signal_id, l.item, l.sale_id FROM risk_signal_sales l JOIN risk_signals s ON s.id = l.signal_id WHERE s.creator_id = ? LIMIT 2000').bind(creatorId).all<{ signal_id: string; item: Item; sale_id: string }>(),
    env.DB.prepare('SELECT * FROM risk_events WHERE creator_id = ? ORDER BY at DESC LIMIT 200').bind(creatorId).all(),
    env.DB.prepare('SELECT * FROM risk_allow WHERE creator_id = ? ORDER BY at DESC').bind(creatorId).all(),
    env.DB.prepare('SELECT * FROM risk_appeals WHERE creator_id = ? ORDER BY created_at DESC').bind(creatorId).all(),
  ]);
  // confirmed findings, with their penalty parts (src/risk-penalty.ts), so a reviewer can withdraw one that was wrong
  const findings = (await env.DB.prepare(`SELECT f.*, g.title AS game_title,
      (SELECT COALESCE(SUM(${EFFECTIVE_HELD('h')}), 0) FROM risk_penalty_holds h WHERE h.finding_ref = f.id AND h.status = 'held') AS penalty_held,
      (SELECT COALESCE(SUM(h.booked_pence), 0) FROM risk_penalty_holds h WHERE h.finding_ref = f.id AND h.status = 'booked') AS penalty_booked,
      (SELECT MAX(h.due_at) FROM risk_penalty_holds h WHERE h.finding_ref = f.id AND h.status = 'held') AS penalty_until
    FROM risk_findings f LEFT JOIN projects g ON g.id = f.game_id WHERE f.creator_id = ? ORDER BY f.at DESC LIMIT 100`).bind(creatorId).all()).results;
  if (!user) throw new AppError(404, 'No such creator.', 'not_found');
  // every sale of the creator on a risk hold is shown too, also one held for two weak facts with no creator-level signal
  const heldNow = (await env.DB.prepare(`SELECT id FROM purchases WHERE owner_id = ?1 AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'
      UNION ALL SELECT id FROM skill_purchases WHERE owner_id = ?1 AND risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%' LIMIT 500`).bind(creatorId).all<{ id: string }>()).results.map((r) => r.id);
  const ids = [...new Set([...heldNow, ...links.results.map((l) => l.sale_id)])].slice(0, 500), sales: Record<string, unknown>[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50), q = part.map(() => '?').join(',');
    const cols = (item: string) => `'${item}' AS item, x.id, x.project_id, x.user_id, COALESCE(o.user_id, ${item === 'game' ? 'x.gifted_by, ' : ''}x.user_id) AS payer, x.price_cents, x.net_cents, x.status, x.created_at, substr(x.card_fp, -6) AS card, substr(o.buyer_ip_hash, -6) AS net,
      x.radar_level, x.three_ds, x.risk_flags, x.risk_hold, x.efw_ref, x.dispute_reason, x.fraud_refund, x.buyer_account_age_h, x.payment_intent, COALESCE(o.platform_subsidy_pence, 0) AS subsidy`;
    const r = await env.DB.prepare(`SELECT ${cols('game')} FROM purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id IN (${q})
        UNION ALL SELECT ${cols('skill')} FROM skill_purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id IN (${q})`).bind(...part, ...part).all<Record<string, unknown>>();
    sales.push(...r.results);
  }
  const bySignal: Record<string, string[]> = {};
  for (const l of links.results) (bySignal[l.signal_id] ||= []).push(l.sale_id);
  return {
    user, case: kase, appeals: appeals.results, findings, allow: allow.results, events: events.results,
    games: (await env.DB.prepare('SELECT id, title, status, removal_refunds FROM projects WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 100').bind(creatorId).all()).results,
    signals: signals.results.map((s) => ({ ...s, evidence: safeJson(s.evidence), sales: bySignal[s.id] || [] })),
    sales: sales.sort((a, b) => Number(b.created_at) - Number(a.created_at)),
  };
}
const safeJson = (v: unknown) => { try { return JSON.parse(String(v || '{}')); } catch { return {}; } };

/** Allow-list entries written when a signal is cleared as legitimate, so the same innocent fact never fires again. */
async function allowFor(env: Env, s: Record<string, any>, adminId: string, note: string, at: number): Promise<number> {
  const ev = safeJson(s.evidence), put: [string, string][] = [];
  const payerCodes = ['payer_concentration', 'linked_weak_cluster', 'linked_strong', 'refund_cycling', 'value_transfer', 'subsidy_extraction', 'mutual_purchases'];
  if (payerCodes.includes(s.code)) {
    const payers = (await env.DB.prepare(`SELECT DISTINCT COALESCE(o.user_id, x.gifted_by, x.user_id) AS payer, x.card_fp FROM risk_signal_sales l JOIN purchases x ON x.id = l.sale_id LEFT JOIN orders o ON o.id = x.order_id WHERE l.signal_id = ?1
        UNION SELECT DISTINCT COALESCE(o.user_id, x.user_id), x.card_fp FROM risk_signal_sales l JOIN skill_purchases x ON x.id = l.sale_id LEFT JOIN orders o ON o.id = x.order_id WHERE l.signal_id = ?1`).bind(s.id).all<{ payer: string; card_fp: string | null }>()).results;
    for (const p of payers) { put.push(['payer', p.payer]); if (s.code === 'linked_strong' && p.card_fp) put.push(['card', p.card_fp]); }
  }
  for (const c of [...(ev.creators || [])]) put.push(['creator', String(c)]);
  if (s.code.startsWith('content_') || s.code === 'offplatform_payment') for (const g of ev.games || []) put.push(['game', String(g)]);
  if (s.code === 'payee_conflict') put.push(['signal', 'payee_conflict']);
  for (const [kind, value] of put) await env.DB.prepare('INSERT OR IGNORE INTO risk_allow (creator_id, kind, value, note, by, at) VALUES (?, ?, ?, ?, ?, ?)').bind(s.creator_id, kind, value, note.slice(0, 300), adminId, at).run();
  return put.length;
}

/** Releases the model's holds on these sales, unless another active signal in hold mode still names them.
 *  When a takedown wrapped an earlier risk-model hold behind " || was: risk model: ...", strips that wrapped suffix
 *  so lifting the takedown later does not resurrect a cleared hold (#717). */
async function releaseModelHolds(env: Env, st: RiskSettings, sales: SaleRef[], note: string): Promise<number> {
  let n = 0;
  const wrappedModel = ` ${TAKEDOWN_WAS}risk model:`;
  for (const r of sales) {
    const still = await env.DB.prepare(`SELECT s.code FROM risk_signal_sales l JOIN risk_signals s ON s.id = l.signal_id WHERE l.sale_id = ? AND s.status IN ('active', 'confirmed') AND s.shadow = 0 AND s.strength != 'weak'`).bind(r.id).all<{ code: string }>();
    if (still.results.some((x) => (st as Record<string, unknown>)[`risk_mode_${x.code}`] === 'hold')) continue;
    const h = await env.DB.prepare(`SELECT x.risk_hold, EXISTS (SELECT 1 FROM projects g WHERE g.id = x.project_id AND g.takedown_category IS NOT NULL AND g.takedown_category != 'minor' AND x.created_at >= COALESCE(g.removal_refund_since, 0) AND x.created_at <= COALESCE(g.takedown_at, x.created_at)) AS takedown FROM ${TABLE(r.item)} x WHERE x.id = ?`).bind(r.id).first<{ risk_hold: string | null; takedown: number }>();
    if (!h?.risk_hold) continue;
    if (h.risk_hold.startsWith('takedown:')) {
      const idx = h.risk_hold.indexOf(wrappedModel);
      if (idx > 0) {
        const upd = await env.DB.prepare(`UPDATE ${TABLE(r.item)} SET risk_hold = ? WHERE id = ? AND risk_hold = ?`)
          .bind(h.risk_hold.slice(0, idx), r.id, h.risk_hold).run();
        if (upd.meta.changes) n++;
      }
      continue;
    }
    if (!(r.item === 'game' && h.takedown) && h.risk_hold.startsWith('risk model:') && await releaseRiskHold(env, r.item, r.id, note, { onlyPrefix: 'risk model:' })) n++;
  }
  return n;
}

const signalSales = async (env: Env, signalId: string): Promise<SaleRef[]> =>
  (await env.DB.prepare('SELECT item, sale_id AS id FROM risk_signal_sales WHERE signal_id = ?').bind(signalId).all<SaleRef>()).results;

/**
 * A reviewer's action on a case: release or refund selected sales, clear a signal as legitimate (allow-listed, its holds
 * released), confirm it as abuse (kept, never expires), remove an allow-list entry, or add a note.
 */
export async function riskAction(env: Env, st: RiskSettings, adminId: string, creatorId: string, b: Record<string, any>): Promise<Record<string, unknown>> {
  const note = String(b.note || '').trim(), at = now(), action = String(b.action || '');
  if (note.length < 3) throw bad('Write a note: why this decision (it goes in the case record).');
  const own = (r: SaleRef) => env.DB.prepare(`SELECT id FROM ${TABLE(r.item)} WHERE id = ? AND owner_id = ?`).bind(r.id, creatorId).first();
  const pick = async (): Promise<SaleRef[]> => {
    const list = (Array.isArray(b.sales) ? b.sales : []).slice(0, 200).map((x: any) => ({ item: x.item === 'skill' ? 'skill' : 'game', id: String(x.id) }) as SaleRef);
    if (!list.length) throw bad('Select the sales first.');
    for (const r of list) if (!(await own(r))) throw bad(`Sale ${r.id} is not this creator's.`);
    return list;
  };
  let out: Record<string, unknown> = {};
  if (action === 'release') {
    const sales = await pick();
    let n = 0;
    for (const r of sales) if (await releaseRiskHold(env, r.item, r.id, `risk review: ${note}`)) n++;
    out = { released: n };
  } else if (action === 'refund_fraud') {
    const sales = await pick();
    let n = 0;
    for (const r of sales) if (await refundAsFraud(env, r, adminId)) n++;
    out = { refunded: n };
  } else if (action === 'clear' || action === 'confirm') {
    const s = await env.DB.prepare('SELECT * FROM risk_signals WHERE id = ? AND creator_id = ?').bind(String(b.signal), creatorId).first<Record<string, any>>();
    if (!s) throw new AppError(404, 'No such signal on this case.', 'not_found');
    if (action === 'clear') {
      await env.DB.prepare("UPDATE risk_signals SET status = 'cleared', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").bind(adminId, at, note.slice(0, 500), s.id).run();
      let released = await releaseModelHolds(env, st, await signalSales(env, s.id), `risk review: ${note}`);
      // Also strip wrapped takedown suffixes matching this cleared signal code even when not linked in risk_signal_sales.
      const wrappedCode = ` ${TAKEDOWN_WAS}risk model: ${s.code}`;
      for (const item of ['game', 'skill'] as const) {
        const extra = (await env.DB.prepare(`SELECT id FROM ${TABLE(item)} WHERE owner_id = ?1 AND risk_hold LIKE 'takedown:%' AND instr(risk_hold, ?2) > 0`).bind(creatorId, wrappedCode).all<{ id: string }>()).results;
        if (extra.length) released += await releaseModelHolds(env, st, extra.map((x) => ({ item, id: x.id })), `risk review: ${note}`);
      }
      out = { allowed: await allowFor(env, s, adminId, note, at), released };
    } else {
      await env.DB.prepare("UPDATE risk_signals SET status = 'confirmed', expires_at = NULL, decided_by = ?, decided_at = ?, note = ? WHERE id = ?").bind(adminId, at, note.slice(0, 500), s.id).run();
    }
    out = { ...out, code: s.code };
  } else if (action === 'allow_remove') {
    await env.DB.prepare('DELETE FROM risk_allow WHERE creator_id = ? AND kind = ? AND value = ?').bind(creatorId, String(b.kind), String(b.value)).run();
  } else if (action === 'pause' || action === 'resume') {
    // a reviewer pauses withdrawals (the case counts as L3) or takes their own pause off; the signals and any confirmed
    // finding (finding_level) still decide the rest
    await env.DB.prepare(`INSERT INTO risk_cases (creator_id, level, level_since, manual_level, updated_at) VALUES (?1, 0, ?2, ?3, ?2)
        ON CONFLICT(creator_id) DO UPDATE SET manual_level = ?3, updated_at = ?2`).bind(creatorId, at, action === 'pause' ? 3 : null).run();
    out = { paused: action === 'pause' };
  } else if (action === 'finding') {
    out = await confirmFinding(env, adminId, creatorId, String(b.finding || ''), b.game ? String(b.game) : null, note, at, b.category, penaltyRate(st.risk_penalty_percent));
  } else if (action === 'withdraw_finding') {
    // the finding was wrong (owner decision, sanchai 2026-12-21): no penalty for it, its held part paid, a booked part
    // given back, and it no longer counts against the creator (src/risk-penalty.ts)
    out = await withdrawWrongFinding(env, adminId, creatorId, String(b.finding || ''), note, at);
  } else if (action === 'reverse_game') {
    out = await reverseGame(env, creatorId, String(b.game || ''), String(b.typed || ''), note);
  } else if (action === 'answer_appeal') {
    const outcome = b.outcome === 'overturned' ? 'overturned' : 'upheld';
    // The answer is written after its effects (retest 2026-12-14: a Worker stopped after the answer left the pause on,
    // and the retry was refused as "not open"). An overturned answer already written may be sent again to finish them.
    const ap = await env.DB.prepare('SELECT status, outcome, answered_at, finding_ref FROM risk_appeals WHERE id = ? AND creator_id = ?').bind(String(b.appeal || ''), creatorId).first<{ status: string; outcome: string | null; answered_at: number | null; finding_ref: string | null }>();
    if (!ap || !(ap.status === 'open' || (ap.outcome === 'overturned' && outcome === 'overturned'))) throw bad('That request for a review is not open.');
    // Sent again after the answer was written, it answers only what the appeal was about (review 2026-12-15): signals
    // first seen and not decided after the answer. A later signal, a later reviewer pause and later holds stay; the
    // answer is written after its effects, so the holds and the pause were already handled the first time.
    const again = ap.status !== 'open', cutoff = ap.answered_at ?? at;
    // overturned: every active or confirmed signal is cleared as legitimate and the reviewer's pause comes off (design §9;
    // a confirmed signal left behind put the creator straight back at its level, audit A-16); a level set by a confirmed
    // finding stays (its own column), because the appeal answers the signals and the pause, not the finding (audit R04)
    // An appeal about a confirmed finding (src/risk-penalty.ts) answers that finding only: overturned withdraws it (no
    // penalty, its held part paid); upheld books its penalty (below). Signals and a pause are not touched.
    if (ap.finding_ref) { if (outcome === 'overturned') out = { withdrawn: await withdrawWrongFinding(env, adminId, creatorId, ap.finding_ref, `appeal overturned: ${note}`, at) }; }
    else if (outcome === 'overturned') {
      const live = (await env.DB.prepare(`SELECT * FROM risk_signals WHERE creator_id = ? AND status IN ('active', 'confirmed')${again ? ' AND first_seen <= ? AND COALESCE(decided_at, 0) <= ?' : ''}`).bind(creatorId, ...(again ? [cutoff, cutoff] : [])).all<Record<string, any>>()).results;
      for (const sg of live) {
        await env.DB.prepare("UPDATE risk_signals SET status = 'cleared', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").bind(adminId, at, `appeal: ${note}`.slice(0, 500), sg.id).run();
        await allowFor(env, sg, adminId, note, at);
        await releaseModelHolds(env, st, await signalSales(env, sg.id), `risk appeal: ${note}`);
      }
      // sales held for two weak facts have no signal of their own: the appeal answers them too (retest 2026-12-14: £8.50
      // stayed held after an overturned appeal). Also strip ANY wrapped " || was: risk model: ..." suffix from active
      // takedown holds so lifting the takedown later cannot resurrect a cleared risk-model hold (#717).
      if (!again) for (const item of ['game', 'skill'] as const) {
        const twoWeak = 'risk model: two weak facts on one sale';
        const held = (await env.DB.prepare(`SELECT id FROM ${TABLE(item)} WHERE owner_id = ? AND risk_hold = ?`).bind(creatorId, twoWeak).all<{ id: string }>()).results;
        for (const h of held) await releaseRiskHold(env, item, h.id, `risk appeal: ${note}`, { onlyPrefix: 'risk model:' });
        const wrappedModel = ` ${TAKEDOWN_WAS}risk model:`;
        await env.DB.prepare(`UPDATE ${TABLE(item)} SET risk_hold = substr(risk_hold, 1, instr(risk_hold, ?1) - 1) WHERE owner_id = ?2 AND risk_hold LIKE 'takedown:%' AND instr(risk_hold, ?1) > 0`)
          .bind(wrappedModel, creatorId).run();
      }
      if (!again) await env.DB.prepare('UPDATE risk_cases SET manual_level = NULL WHERE creator_id = ?').bind(creatorId).run();
    }
    if (ap.status === 'open') {
      const r = await env.DB.prepare("UPDATE risk_appeals SET status = 'answered', answered_at = ?, outcome = ?, note = ? WHERE id = ? AND creator_id = ? AND status = 'open'").bind(at, outcome, note.slice(0, 1000), String(b.appeal || ''), creatorId).run();
      if (!r.meta.changes) throw bad('That request for a review is not open.');
    }
    // upheld: the finding's penalty parts are booked now, not at the end of their window (src/risk-penalty.ts)
    if (ap.finding_ref && outcome === 'upheld') out = { booked: await bookDuePenalties(env, at, 500, ap.finding_ref) };
    out = { ...out, outcome };
  } else if (action !== 'note') throw bad('Unknown action.');
  await logRisk(env, creatorId, adminId, action, { note, ...out, signal: b.signal || undefined, sales: Array.isArray(b.sales) ? b.sales.length : undefined }, at);
  const r = await evaluateCreator(env, st, creatorId, `admin ${action}`);
  return { ok: true, level: r.level, ...out };
}

/**
 * Refunds a sale as fraudulent (Stripe: reason fraudulent also adds the card and email to Radar's block lists,
 * docs.stripe.com/radar/transaction-risk-prevention). The refund goes back to the payer's own card, so it also ends any
 * transfer of value. Keyed on the sale, so it is sent once; the sale ends through the usual refund records.
 */
export async function refundAsFraud(env: Env, r: SaleRef, adminId: string): Promise<boolean> {
  const p = await env.DB.prepare(`SELECT id, payment_intent, status, provider, dispute_open_at FROM ${TABLE(r.item)} WHERE id = ?`).bind(r.id).first<{ id: string; payment_intent: string | null; status: string; provider: string; dispute_open_at: number | null }>();
  if (!p || p.status !== 'paid' || p.provider !== 'stripe' || !p.payment_intent || p.dispute_open_at != null) return false;
  // marked before Stripe is asked, so the refund's own events already see the reviewer's fraud finding; if Stripe
  // refused (a definite answer), nothing was refunded and the mark is taken off again (daily payment check, low item)
  const marked = await env.DB.prepare(`UPDATE ${TABLE(r.item)} SET fraud_refund = 1 WHERE id = ? AND COALESCE(fraud_refund, 0) = 0 AND status = 'paid' AND dispute_open_at IS NULL`).bind(p.id).run();
  if (!marked.meta.changes) {
    // Already marked: an earlier attempt got no answer (a timeout, a server error), so Stripe may or may not have
    // refunded. While no refund is recorded on the payment it may be sent again; the idempotency key makes the retry
    // return the first refund if there was one (review 2026-12-19: the mark was taken off on a timeout and a retry refused).
    const again = await env.DB.prepare(`SELECT 1 FROM ${TABLE(r.item)} WHERE id = ?1 AND fraud_refund = 1 AND status = 'paid' AND dispute_open_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM stripe_refunds WHERE payment_intent = ?2 AND status IN ('pending', 'requires_action', 'succeeded'))`).bind(p.id, p.payment_intent).first();
    if (!again) return false;
  }
  let refund;
  try { refund = await stripe<StripeRefund>(env, 'POST', '/refunds', { payment_intent: p.payment_intent, reason: 'fraudulent', metadata: { purchase: p.id, risk: 'fraud', by: adminId } }, { idempotencyKey: `risk:fraud:${p.id}` }); }
  catch (e) {
    // only a definite refusal clears the mark: on no answer the refund may have gone through, and its events must still
    // see the fraud finding; the reviewer can send it again (same key)
    const code = (e as AppError)?.code;
    if (code === 'stripe_error' || code === 'payments_unavailable') await env.DB.prepare(`UPDATE ${TABLE(r.item)} SET fraud_refund = 0 WHERE id = ? AND fraud_refund = 1`).bind(p.id).run();
    throw e;
  }
  await recordStripeRefund(env, { ...refund, payment_intent: p.payment_intent }, 'admin');
  await settleStripeRefunds(env, p.payment_intent);
  return true;
}

export const SIGNAL_CODES = Object.keys(SIGNALS);

/** Confirmed red-line findings (design §8.6). The reviewer chooses the finding; the consequence follows from it. */
export const FINDINGS = ['minors', 'content_concealed', 'content_first', 'offplatform', 'money_moving', 'third_party_payout', 'sanctions'] as const;
type Finding = typeof FINDINGS[number];
const CONTENT: Finding[] = ['minors', 'content_concealed', 'content_first'];

async function confirmFinding(env: Env, adminId: string, creatorId: string, finding: string, gameId: string | null, note: string, at: number, category?: unknown, penaltyPct = 0): Promise<Record<string, unknown>> {
  if (!(FINDINGS as readonly string[]).includes(finding)) throw bad('Choose what was found.');
  const f = finding as Finding;
  const game = gameId ? await env.DB.prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?').bind(gameId, creatorId).first<Project>() : null;
  if ((CONTENT.includes(f) || f === 'offplatform') && !game) throw bad('Choose the game this finding is about.');
  // a content finding is taken down by its violation category (owner decision 2026-12-13, src/takedown.ts): sexualised
  // minors is always illegal content; off-platform payments use offplatform_money; otherwise the reviewer says which category it is
  const cat: Category | null = f === 'offplatform' ? 'offplatform_money' : !CONTENT.includes(f) ? null : f === 'minors' ? 'illegal' : isCategory(category) ? category : null;
  if (CONTENT.includes(f) && !cat) throw bad('Choose the violation category of this content finding.');
  // earlier confirmed findings of the same kind decide whether this is a second one; a withdrawn finding was wrong and
  // does not count (src/risk-penalty.ts)
  const prior = (await env.DB.prepare(`SELECT e.detail FROM risk_events e WHERE e.creator_id = ? AND e.type = 'finding' AND ${FINDING_STANDS('e')}`).bind(creatorId).all<{ detail: string }>()).results
    .map((r) => { try { return JSON.parse(r.detail).finding as string; } catch { return ''; } });
  const second = (CONTENT.includes(f) && prior.some((x) => CONTENT.includes(x as Finding))) || (f === 'offplatform' && prior.includes('offplatform')) || (f === 'third_party_payout' && prior.includes('third_party_payout'));
  let level: number | null = null, suspend = false, ban = false, removed = false, hidden = false, held = 0;
  if (f === 'minors') { level = 4; suspend = true; ban = true; }
  else if (f === 'content_concealed') level = 3;
  else if (f === 'content_first') { if (second) level = 3; }
  else if (f === 'offplatform') { if (second) level = 3; }
  else if (f === 'money_moving') { level = 3; ban = true; }
  else if (f === 'third_party_payout') level = 3;
  else if (f === 'sanctions') { level = 4; }
  // the finding's own record: a takedown it causes keeps its id and the penalty rate in effect now, and it can be appealed
  // or withdrawn (owner decision, sanchai 2026-12-21)
  const ref = `fnd_${rid(16)}`;
  await env.DB.prepare('INSERT INTO risk_findings (id, creator_id, finding, game_id, category, level, penalty_pct, by, at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(ref, creatorId, f, game?.id ?? null, cat, level, game && cat ? penaltyPct : 0, adminId, at, note.slice(0, 500)).run();
  let takedown: Record<string, unknown> | null = null;
  if (game && cat) {
    // refunds and holds follow the category (buyers of the last 60 days refunded from the creator's earnings). A minor
    // category holds nothing, the same as a direct takedown (review v1 P2-07, sanchai 2026-12-14).
    // (the hold starts "takedown: <category>" as a direct takedown's does, so its sales outside the refund window are
    // released when the refunds are done: review 2026-12-19 B4)
    const r = await takedownGame(env, game, cat, `risk finding: ${f}`, 'admin', (o, g, why) => holdGameEarnings(env, o, g, `${why} (risk finding: ${f})`), at, { name: f, ref, pct: penaltyPct });
    takedown = r; removed = r.removed; held = r.held;
  }
  if (f === 'sanctions') {
    await hideOwnerGamesStmt(env.DB, creatorId, 'risk_sanctions', at, ['reports', 'admin', 'risk_offplatform', 'owner_suspended']).run();
  }
  if (suspend) await env.DB.batch([
    env.DB.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(creatorId),
    ...suspendedRatingsStmts(env.DB, creatorId, true),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(creatorId),
    hideOwnerGamesStmt(env.DB, creatorId, 'owner_suspended', at, ['reports', 'admin']),
  ]);
  if (suspend) await stopWorkbench(env, creatorId).catch(() => {});
  // a finding's level has its own column: a reviewer taking their pause off, or an overturned appeal about the signals,
  // never lowers it (audit R04)
  if (level != null) await env.DB.prepare(`INSERT INTO risk_cases (creator_id, level, level_since, finding_level, updated_at) VALUES (?1, 0, ?2, ?3, ?2)
      ON CONFLICT(creator_id) DO UPDATE SET finding_level = MAX(COALESCE(finding_level, 0), ?3), updated_at = ?2`).bind(creatorId, at, level).run();
  const banned = ban ? await banCreator(env, creatorId, `finding: ${f}`, at) : 0;
  await logRisk(env, creatorId, adminId, 'finding', { ref, finding: f, game: game?.id, category: cat, second, level, suspended: suspend, banned, removed, hidden, held, note }, at);
  if (f === 'minors' || f === 'sanctions' || level === 4) await moneyAlertMail(env, `risk finding confirmed: ${f}`, [`Creator ${creatorId}: ${f} confirmed by ${adminId}.`, f === 'minors' ? 'The account is suspended and withdrawals stop. Close the account today and report where the law requires (D8).' : 'No payment in any form. Follow counsel\'s instructions on blocking and reporting (D8).', `Note: ${note}`]).catch(() => 0);
  return { ref, finding: f, category: cat, takedown, second, set_level: level, suspended: suspend, banned, removed, hidden, held };
}

/**
 * Holds the earnings of a game's sales that are not yet withdrawn. What was withdrawn comes off the creator's oldest sales
 * first, as in a final settlement (src/settlement.ts): a sale only partly withdrawn still has earnings to hold (external
 * review 2026-12-13: a £170 sale with £100 of it withdrawn kept its £70 available, because only sales made after the
 * last withdrawal were held).
 */
/** Scheduled: a violation takedown whose hold of the game's earnings did not finish (the Worker stopped, a database
 *  error) is held now (review v1 P1-19). Until then the game's sales count towards no withdrawal. */
export async function finishTakedownHolds(env: Env, max = 10): Promise<number> {
  const rows = (await env.DB.prepare("SELECT id, owner_id, takedown_category, takedown_at, takedown_finding FROM projects WHERE takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_held_at IS NULL LIMIT ?").bind(max)
    .all<{ id: string; owner_id: string; takedown_category: string; takedown_at: number; takedown_finding: string | null }>()).results;
  let n = 0;
  for (const r of rows) {
    await holdGameEarnings(env, r.owner_id, r.id, `takedown: ${r.takedown_category}${r.takedown_finding ? ` (risk finding: ${r.takedown_finding})` : ''}`);
    const v = isCategory(r.takedown_category) ? VIOLATIONS[r.takedown_category] : null;
    if (v?.severity === 'serious') {
      await clawbackProjectJamAwards(env, r.id, `takedown: ${r.takedown_category}`, r.takedown_at || now());
    } else {
      await holdProjectJamAwards(env, r.id, r.takedown_at || now());
    }
    const u = await env.DB.prepare('UPDATE projects SET takedown_held_at = ? WHERE id = ? AND takedown_held_at IS NULL AND takedown_at = ?').bind(now(), r.id, r.takedown_at).run();
    if (u.meta.changes) n++;
  }
  return n;
}

export async function holdGameEarnings(env: Env, creatorId: string, gameId: string, reason: string): Promise<number> {
  let n = 0;
  // every sale's share still credited, oldest first, games and build skills alike (audit A-09: skill sales were left
  // out, so a withdrawal was counted against the game's sales and less of the game was held)
  for (const r of await withdrawnBySale(env, creatorId)) {
    if (r.item !== 'game' || r.project_id !== gameId || r.status !== 'paid' || r.left <= 0 || (r.risk_hold && r.risk_hold.startsWith('takedown:'))) continue;
    // exactly what is left of it (owner decision 2026-12-13): £70 of a £170 sale of which £100 was withdrawn. A sale
    // wholly withdrawn is held too, with nothing to take out now, so a withdrawal that comes back stays held with it
    // (risk review v1, P0-04)
    await holdSale(env, 'game', r.ref, reason, r.covered, true);
    // A takedown's hold remembers whether the sale is inside this takedown's refund window, so a later takedown's
    // release (its own window) leaves a sale this one was due to refund (GitHub #678a), and whether the takedown followed
    // a confirmed risk finding (with that finding and its penalty rate), whose release holds the penalty part for its appeal
    // window (sanchai 2026-12-21; src/earnings.ts releaseTakedownRows, src/risk-penalty.ts).
    if (reason.startsWith('takedown:')) await env.DB.prepare(`UPDATE purchases SET
        hold_in_window = (SELECT CASE WHEN purchases.created_at >= COALESCE(g.removal_refund_since, 0) AND purchases.created_at <= COALESCE(g.takedown_at, purchases.created_at) THEN 1 ELSE 0 END FROM projects g WHERE g.id = purchases.project_id),
        hold_penalty = (SELECT CASE WHEN g.takedown_finding_ref IS NOT NULL AND COALESCE(g.takedown_penalty_pct, 0) > 0 THEN 1 ELSE 0 END FROM projects g WHERE g.id = purchases.project_id),
        hold_penalty_pct = (SELECT g.takedown_penalty_pct FROM projects g WHERE g.id = purchases.project_id),
        hold_finding_ref = (SELECT g.takedown_finding_ref FROM projects g WHERE g.id = purchases.project_id)
      WHERE id = ? AND risk_hold LIKE 'takedown:%'`).bind(r.ref).run();
    n++;
  }
  return n;
}

/** Puts the creator's payout recipients, identity reference and own cards on the permanent ban list (design §8.6). */
export async function banCreator(env: Env, creatorId: string, reason: string, at = now()): Promise<number> {
  const recs = (await env.DB.prepare('SELECT recipient_hash, holder, country, currency, last4 FROM payout_recipients WHERE user_id = ?').bind(creatorId).all<Record<string, string | null>>()).results;
  const prof = await env.DB.prepare('SELECT tier2_ref FROM payout_profiles WHERE user_id = ?').bind(creatorId).first<{ tier2_ref: string | null }>();
  const cards = (await env.DB.prepare('SELECT DISTINCT card_fp FROM account_cards WHERE user_id = ?').bind(creatorId).all<{ card_fp: string }>()).results;
  const put: [string, string][] = [...recs.map((r) => ['recipient', recipientKey(r)] as [string, string]), ...(prof?.tier2_ref ? [['identity', prof.tier2_ref] as [string, string]] : []), ...cards.map((c) => ['card', c.card_fp] as [string, string])];
  for (const [kind, value] of put) await env.DB.prepare('INSERT OR IGNORE INTO risk_bans (kind, value, creator_id, reason, at) VALUES (?, ?, ?, ?, ?)').bind(kind, value, creatorId, reason.slice(0, 200), at).run();
  // the same face or document on a new account is declined by the identity check itself (src/identity.ts)
  await blocklistCreator(env, creatorId).catch(async (e) => {
    const msg = String((e as Error)?.message || e || 'unknown');
    console.error('identity blocklist failed', creatorId, msg);
    await moneyAlertMail(env, 'identity blocklist failed', [
      `Could not add banned creator ${creatorId} to the identity blocklist: ${msg}`,
      'Check identity provider settings or retry manually.',
    ]).catch(() => 0);
  });
  return put.length;
}

/**
 * D7, an owner's decision: reverse the sales of a removed game. Every paid sale that is not a gift is refunded to its
 * payer by the scheduled removal-refund job (a refund only goes back to the payer's own payment method, so this also ends
 * any transfer of value). Typed confirmation: the game's title.
 */
async function reverseGame(env: Env, creatorId: string, gameId: string, typed: string, note: string): Promise<Record<string, unknown>> {
  const g = await env.DB.prepare('SELECT id, title, status, removal_refunds FROM projects WHERE id = ? AND owner_id = ?').bind(gameId, creatorId).first<{ id: string; title: string; status: string; removal_refunds: number }>();
  if (!g) throw bad("Choose one of this creator's games.");
  if (g.status !== 'removed') throw bad('Remove the game first (confirm a content finding, or remove it in Games).');
  if (typed.trim() !== g.title.trim()) throw bad("Type the game's title exactly to confirm.");
  await env.DB.prepare('UPDATE projects SET removal_refunds = 1 WHERE id = ?').bind(g.id).run();
  await logEvent(env, g.id, 'removed', `sales reversed (risk review): ${note}`.slice(0, 300), null, 'admin');
  return { reversed: g.id };
}

const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
const p95 = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };

/**
 * Risk metrics (design §10.1): how often the model was right, who it touched who turned out legitimate, how fast people
 * decided, appeals, red-line findings, and the platform guard. Computed from the case records; nothing here acts.
 */
export async function riskMetrics(env: Env, st: RiskSettings, at = now()) {
  const DB = env.DB;
  // signals that hold money (strong or conclusive, not shadow), as decided by a person
  const sig = await DB.prepare("SELECT SUM(status = 'confirmed') AS confirmed, SUM(status = 'cleared') AS cleared FROM risk_signals WHERE shadow = 0 AND strength != 'weak' AND status IN ('confirmed', 'cleared')").first<{ confirmed: number | null; cleared: number | null }>();
  const heldSales = await DB.prepare(`SELECT SUM(s.status = 'confirmed') AS confirmed, SUM(s.status = 'cleared') AS cleared FROM risk_signal_sales l JOIN risk_signals s ON s.id = l.signal_id
      WHERE s.shadow = 0 AND s.strength != 'weak' AND s.status IN ('confirmed', 'cleared')`).first<{ confirmed: number | null; cleared: number | null }>();
  // creators who reached review or restriction and were then cleared with nothing confirmed
  const touched = (await DB.prepare(`SELECT c.creator_id, c.ever_restricted FROM risk_cases c WHERE EXISTS (SELECT 1 FROM risk_events e WHERE e.creator_id = c.creator_id AND e.type = 'level' AND CAST(json_extract(e.detail, '$.to') AS INTEGER) >= 2)
      AND c.level < 2 AND NOT EXISTS (SELECT 1 FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status = 'confirmed')`).all<{ creator_id: string; ever_restricted: number }>()).results;
  const restricted = await DB.prepare(`SELECT COUNT(*) AS n, SUM(EXISTS (SELECT 1 FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status = 'confirmed')) AS confirmed FROM risk_cases c WHERE c.ever_restricted = 1 AND (c.level < 3 OR EXISTS (SELECT 1 FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status = 'confirmed'))`).first<{ n: number; confirmed: number | null }>();
  // review time: from a step up to L2 or L3 to the first person's decision on that creator
  const ev = (await DB.prepare("SELECT creator_id, at, actor, type, detail FROM risk_events WHERE at > ? ORDER BY creator_id, at").bind(at - 180 * DAY).all<{ creator_id: string; at: number; actor: string; type: string; detail: string }>()).results;
  const waits: number[] = []; let inside = 0, open: { at: number; level: number } | null = null, who = '';
  for (const e of ev) {
    if (e.creator_id !== who) { who = e.creator_id; open = null; }
    if (e.type === 'level' && e.actor === 'system') { const to = Number(safeJson(e.detail).to) || 0; if (to >= 2 && !open) open = { at: e.at, level: to }; }
    else if (open && e.actor !== 'system' && e.type !== 'appeal') {
      waits.push(e.at - open.at);
      if (e.at - open.at <= businessHours(open.at, open.level >= 3 ? st.risk_review_sla_hours_l3 : st.risk_review_sla_hours_l2)) inside++;
      open = null;
    }
  }
  const overdue = await DB.prepare('SELECT COUNT(*) AS n FROM risk_cases WHERE review_due_at IS NOT NULL AND review_due_at < ?').bind(at).first<{ n: number }>();
  const appeals = (await DB.prepare('SELECT status, outcome, created_at, answered_at FROM risk_appeals').all<{ status: string; outcome: string | null; created_at: number; answered_at: number | null }>()).results;
  const answered = appeals.filter((a) => a.answered_at);
  const findings = (await DB.prepare(`SELECT e.creator_id, e.detail FROM risk_events e WHERE e.type = 'finding' AND ${FINDING_STANDS('e')}`).all<{ creator_id: string; detail: string }>()).results.map((r) => ({ c: r.creator_id, f: String(safeJson(r.detail).finding || '') }));
  const byFinding: Record<string, number> = {}, perCreator: Record<string, number> = {};
  for (const x of findings) { byFinding[x.f] = (byFinding[x.f] || 0) + 1; perCreator[x.c] = (perCreator[x.c] || 0) + 1; }
  // negative creator balances older than 90 days: what could not be recovered
  const unrecovered = (await DB.prepare(`SELECT user_id, SUM(amount_cents) AS bal, MIN(created_at) AS since FROM creator_ledger WHERE COALESCE(currency, 'gbp') = 'gbp' GROUP BY user_id HAVING bal < 0`).all<{ user_id: string; bal: number; since: number }>()).results
    .filter((r) => (r.since || at) < at - 90 * DAY);
  const shadow = (await DB.prepare("SELECT code, COUNT(*) AS n, COUNT(DISTINCT creator_id) AS creators FROM risk_signals WHERE shadow = 1 AND status = 'active' GROUP BY code ORDER BY n DESC").all<{ code: string; n: number; creators: number }>()).results;
  const guard = safeJson((await DB.prepare("SELECT value FROM settings WHERE key = '_risk_platform_guard'").first<{ value: string }>())?.value);
  const ratio = (a: number | null | undefined, b: number | null | undefined) => { const x = a || 0, y = (a || 0) + (b || 0); return y ? Math.round((x / y) * 1000) / 10 : null; };
  return {
    signal_precision: ratio(sig?.confirmed, sig?.cleared), signals_decided: (sig?.confirmed || 0) + (sig?.cleared || 0),
    hold_precision: ratio(heldSales?.confirmed, heldSales?.cleared), held_sales_decided: (heldSales?.confirmed || 0) + (heldSales?.cleared || 0),
    legitimate_affected: touched.length, legitimate_restricted: touched.filter((t) => t.ever_restricted).length,
    restriction_precision: restricted?.n ? Math.round(((restricted.confirmed || 0) / restricted.n) * 1000) / 10 : null, restrictions_decided: restricted?.n || 0,
    review: { decided: waits.length, median_h: waits.length ? Math.round(median(waits)! / 360000) / 10 : null, p95_h: waits.length ? Math.round(p95(waits)! / 360000) / 10 : null, inside_percent: waits.length ? Math.round((inside / waits.length) * 1000) / 10 : null },
    overdue: overdue?.n || 0,
    appeals: { total: appeals.length, open: appeals.filter((a) => a.status === 'open').length, overturned: answered.filter((a) => a.outcome === 'overturned').length, median_answer_h: answered.length ? Math.round(median(answered.map((a) => a.answered_at! - a.created_at))! / 360000) / 10 : null },
    findings: byFinding, repeat_creators: Object.values(perCreator).filter((n) => n >= 2).length,
    unrecovered: { creators: unrecovered.length, pence: -unrecovered.reduce((n, r) => n + r.bal, 0) },
    shadow, guard: guard && guard.last30 ? guard : null,
  };
}
