// The admin side of the creator risk model (design §8.2, §11): the queue of cases, a case with its evidence, and what a
// reviewer can do. Every action needs a note and is written to risk_events (on top of the admin log every admin request
// gets). Vendor names are fine here: this is the admin backend.
import { AppError, bad, type Env, type Project } from './env';
import { isCategory, takedownGame, withdrawWrongFinding, type Category } from './takedown';
import type { Item } from './earnings';
import { now, rid } from './util';
import { stripe } from './stripe';
import { recordStripeRefund, settleStripeRefunds, type StripeRefund } from './refunds';
import { businessHours, evaluateCreator, FINDING_STANDS, flagSale, hideOwnerGamesStmt, logRisk, type RiskSettings, SIGNALS, TO_REVIEW } from './risk';
import { logEvent } from './projects';
import { stopWorkbench } from './norulo';
import { suspendedRatingsStmts } from './store-quality';
import { moneyAlertMail } from './mail';

const DAY = 86400000;
const TABLE = (item: string) => (item === 'skill' ? 'skill_purchases' : 'purchases');
type SaleRef = { item: Item; id: string };

/** Cases that need or may need a person: L3, then L2, then Watch, then shadow-only; red lines first within a level. */
export async function riskQueue(env: Env, o: { shadow?: boolean } = {}) {
  const rows = (await env.DB.prepare(`SELECT c.*, u.name, u.email,
      (SELECT COUNT(*) FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status IN ('active', 'confirmed') AND s.redline = 1 AND s.strength != 'weak' AND s.shadow = 0) AS redlines,
      (SELECT GROUP_CONCAT(code, ',') FROM risk_signals s WHERE s.creator_id = c.creator_id AND s.status IN ('active', 'confirmed') AND (s.shadow = 0 OR ?1)) AS codes,
      (SELECT COUNT(*) FROM purchases WHERE owner_id = c.creator_id AND ${TO_REVIEW}) + (SELECT COUNT(*) FROM skill_purchases WHERE owner_id = c.creator_id AND ${TO_REVIEW}) AS flagged,
      (SELECT COUNT(*) FROM risk_appeals a WHERE a.creator_id = c.creator_id AND a.status = 'open') AS appeals
    FROM risk_cases c LEFT JOIN users u ON u.id = c.creator_id
    WHERE c.level >= 1 OR (?1 AND c.shadow_level >= 1) OR EXISTS (SELECT 1 FROM risk_appeals a WHERE a.creator_id = c.creator_id AND a.status = 'open') OR flagged > 0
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
  // confirmed findings, so a reviewer can withdraw one that was wrong
  const findings = (await env.DB.prepare('SELECT f.*, g.title AS game_title FROM risk_findings f LEFT JOIN projects g ON g.id = f.game_id WHERE f.creator_id = ? ORDER BY f.at DESC LIMIT 100').bind(creatorId).all()).results;
  if (!user) throw new AppError(404, 'No such creator.', 'not_found');
  // the sales still to be looked at are shown too, also when no signal names them
  const toReview = (await env.DB.prepare(`SELECT id FROM purchases WHERE owner_id = ?1 AND ${TO_REVIEW} UNION ALL SELECT id FROM skill_purchases WHERE owner_id = ?1 AND ${TO_REVIEW} LIMIT 500`).bind(creatorId).all<{ id: string }>()).results.map((r) => r.id);
  const ids = [...new Set([...toReview, ...links.results.map((l) => l.sale_id)])].slice(0, 500), waiting = new Set(toReview), sales: Record<string, unknown>[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50), q = part.map(() => '?').join(',');
    const cols = (item: string) => `'${item}' AS item, x.id, x.project_id, x.user_id, COALESCE(o.user_id, ${item === 'game' ? 'x.gifted_by, ' : ''}x.user_id) AS payer, x.price_cents, x.net_cents, x.currency, x.status, x.created_at, substr(x.card_fp, -6) AS card, substr(o.buyer_ip_hash, -6) AS net,
      x.radar_level, x.three_ds, x.risk_flags, x.efw_ref, x.dispute_reason, x.fraud_refund, x.buyer_account_age_h, x.payment_intent, x.stripe_account, COALESCE(o.platform_subsidy_cents, 0) AS subsidy`;
    const r = await env.DB.prepare(`SELECT ${cols('game')} FROM purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id IN (${q})
        UNION ALL SELECT ${cols('skill')} FROM skill_purchases x LEFT JOIN orders o ON o.id = x.order_id WHERE x.id IN (${q})`).bind(...part, ...part).all<Record<string, unknown>>();
    sales.push(...r.results.map((x) => ({ ...x, to_review: waiting.has(String(x.id)) })));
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
  for (const [kind, value] of put) await env.DB.prepare('INSERT OR IGNORE INTO risk_allow (creator_id, kind, value, note, by, at) VALUES (?, ?, ?, ?, ?, ?)').bind(s.creator_id, kind, value, note.slice(0, 300), adminId, at).run();
  return put.length;
}

/**
 * A reviewer's action on a case: refund the selected sales as fraud or dismiss them (looked at, nothing wrong), clear a
 * signal as legitimate (allow-listed), confirm it as abuse (kept, never expires), remove an allow-list entry, or add a note.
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
  if (action === 'dismiss') {
    const sales = await pick();
    for (const r of sales) await flagSale(env, r.item, r.id, 'reviewed');
    out = { dismissed: sales.length };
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
      out = { allowed: await allowFor(env, s, adminId, note, at) };
    } else {
      await env.DB.prepare("UPDATE risk_signals SET status = 'confirmed', expires_at = NULL, decided_by = ?, decided_at = ?, note = ? WHERE id = ?").bind(adminId, at, note.slice(0, 500), s.id).run();
    }
    out = { ...out, code: s.code };
  } else if (action === 'allow_remove') {
    await env.DB.prepare('DELETE FROM risk_allow WHERE creator_id = ? AND kind = ? AND value = ?').bind(creatorId, String(b.kind), String(b.value)).run();
  } else if (action === 'pause' || action === 'resume') {
    // a reviewer pauses new sales (the case counts as L3) or takes their own pause off; the signals and any confirmed
    // finding (finding_level) still decide the rest
    await env.DB.prepare(`INSERT INTO risk_cases (creator_id, level, level_since, manual_level, updated_at) VALUES (?1, 0, ?2, ?3, ?2)
        ON CONFLICT(creator_id) DO UPDATE SET manual_level = ?3, updated_at = ?2`).bind(creatorId, at, action === 'pause' ? 3 : null).run();
    out = { paused: action === 'pause' };
  } else if (action === 'finding') {
    out = await confirmFinding(env, adminId, creatorId, String(b.finding || ''), b.game ? String(b.game) : null, note, at, b.category);
  } else if (action === 'withdraw_finding') {
    // the finding was wrong (owner decision, sanchai 2026-12-21): it no longer counts against the creator, and the
    // takedown it caused is undone
    out = await withdrawWrongFinding(env, adminId, creatorId, String(b.finding || ''), note, at);
  } else if (action === 'reverse_game') {
    out = await reverseGame(env, creatorId, String(b.game || ''), String(b.typed || ''), note);
  } else if (action === 'answer_appeal') {
    const outcome = b.outcome === 'overturned' ? 'overturned' : 'upheld';
    // The answer is written after its effects (retest 2026-12-14: a Worker stopped after the answer left the pause on,
    // and the retry was refused as "not open"). An overturned answer already written may be sent again to finish them.
    const ap = await env.DB.prepare('SELECT status, outcome, answered_at FROM risk_appeals WHERE id = ? AND creator_id = ?').bind(String(b.appeal || ''), creatorId).first<{ status: string; outcome: string | null; answered_at: number | null }>();
    if (!ap || !(ap.status === 'open' || (ap.outcome === 'overturned' && outcome === 'overturned'))) throw bad('That request for a review is not open.');
    // Sent again after the answer was written, it answers only what the appeal was about (review 2026-12-15): signals
    // first seen and not decided after the answer. A later signal and a later reviewer pause stay; the answer is written
    // after its effects, so the pause was already handled the first time.
    const again = ap.status !== 'open', cutoff = ap.answered_at ?? at;
    // overturned: every active or confirmed signal is cleared as legitimate and the reviewer's pause comes off (design §9;
    // a confirmed signal left behind put the creator straight back at its level, audit A-16); a level set by a confirmed
    // finding stays (its own column), because the appeal answers the signals and the pause, not the finding (audit R04):
    // a wrong finding is withdrawn with its own action, which also undoes its takedown
    if (outcome === 'overturned') {
      const live = (await env.DB.prepare(`SELECT * FROM risk_signals WHERE creator_id = ? AND status IN ('active', 'confirmed')${again ? ' AND first_seen <= ? AND COALESCE(decided_at, 0) <= ?' : ''}`).bind(creatorId, ...(again ? [cutoff, cutoff] : [])).all<Record<string, any>>()).results;
      for (const sg of live) {
        await env.DB.prepare("UPDATE risk_signals SET status = 'cleared', decided_by = ?, decided_at = ?, note = ? WHERE id = ?").bind(adminId, at, `appeal: ${note}`.slice(0, 500), sg.id).run();
        await allowFor(env, sg, adminId, note, at);
      }
      if (!again) await env.DB.prepare('UPDATE risk_cases SET manual_level = NULL WHERE creator_id = ?').bind(creatorId).run();
    }
    if (ap.status === 'open') {
      const r = await env.DB.prepare("UPDATE risk_appeals SET status = 'answered', answered_at = ?, outcome = ?, note = ? WHERE id = ? AND creator_id = ? AND status = 'open'").bind(at, outcome, note.slice(0, 1000), String(b.appeal || ''), creatorId).run();
      if (!r.meta.changes) throw bad('That request for a review is not open.');
    }
    out = { ...out, outcome };
  } else if (action !== 'note') throw bad('Unknown action.');
  await logRisk(env, creatorId, adminId, action, { note, ...out, signal: b.signal || undefined, sales: Array.isArray(b.sales) ? b.sales.length : undefined }, at);
  const r = await evaluateCreator(env, st, creatorId, `admin ${action}`);
  return { ok: true, level: r.level, ...out };
}

/**
 * Refunds a sale as fraudulent (Stripe: reason fraudulent also adds the card and email to Radar's block lists,
 * docs.stripe.com/radar/transaction-risk-prevention). It is made on the selling account the sale was paid to, with the
 * platform's commission given back, and goes to the payer's own card, so it also ends any transfer of value. Keyed on the
 * sale, so it is sent once; the sale ends through the usual refund records.
 */
export async function refundAsFraud(env: Env, r: SaleRef, adminId: string): Promise<boolean> {
  const p = await env.DB.prepare(`SELECT id, payment_intent, stripe_account, fee_cents, status, provider, dispute_open_at FROM ${TABLE(r.item)} WHERE id = ?`).bind(r.id).first<{ id: string; payment_intent: string | null; stripe_account: string | null; fee_cents: number; status: string; provider: string; dispute_open_at: number | null }>();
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
  try { refund = await stripe<StripeRefund>(env, 'POST', '/refunds', { payment_intent: p.payment_intent, reason: 'fraudulent', ...(p.stripe_account && p.fee_cents > 0 ? { refund_application_fee: true } : {}), metadata: { purchase: p.id, risk: 'fraud', by: adminId } }, { idempotencyKey: `risk:fraud:${p.id}`, account: p.stripe_account }); }
  catch (e) {
    // only a definite refusal clears the mark: on no answer the refund may have gone through, and its events must still
    // see the fraud finding; the reviewer can send it again (same key)
    const code = (e as AppError)?.code;
    if (code === 'stripe_error' || code === 'payments_unavailable') await env.DB.prepare(`UPDATE ${TABLE(r.item)} SET fraud_refund = 0 WHERE id = ? AND fraud_refund = 1`).bind(p.id).run();
    throw e;
  }
  await recordStripeRefund(env, { ...refund, payment_intent: p.payment_intent, account: p.stripe_account }, 'admin');
  await settleStripeRefunds(env, p.payment_intent);
  return true;
}

export const SIGNAL_CODES = Object.keys(SIGNALS);

/** Confirmed red-line findings (design §8.6). The reviewer chooses the finding; the consequence follows from it. */
export const FINDINGS = ['minors', 'content_concealed', 'content_first', 'offplatform', 'money_moving', 'sanctions'] as const;
type Finding = typeof FINDINGS[number];
const CONTENT: Finding[] = ['minors', 'content_concealed', 'content_first'];

async function confirmFinding(env: Env, adminId: string, creatorId: string, finding: string, gameId: string | null, note: string, at: number, category?: unknown): Promise<Record<string, unknown>> {
  if (!(FINDINGS as readonly string[]).includes(finding)) throw bad('Choose what was found.');
  const f = finding as Finding;
  const game = gameId ? await env.DB.prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?').bind(gameId, creatorId).first<Project>() : null;
  if ((CONTENT.includes(f) || f === 'offplatform') && !game) throw bad('Choose the game this finding is about.');
  // a content finding is taken down by its violation category (owner decision 2026-12-13, src/takedown.ts): sexualised
  // minors is always illegal content; off-platform payments use offplatform_money; otherwise the reviewer says which category it is
  const cat: Category | null = f === 'offplatform' ? 'offplatform_money' : !CONTENT.includes(f) ? null : f === 'minors' ? 'illegal' : isCategory(category) ? category : null;
  if (CONTENT.includes(f) && !cat) throw bad('Choose the violation category of this content finding.');
  // earlier confirmed findings of the same kind decide whether this is a second one; a withdrawn finding was wrong and
  // does not count
  const prior = (await env.DB.prepare(`SELECT e.detail FROM risk_events e WHERE e.creator_id = ? AND e.type = 'finding' AND ${FINDING_STANDS('e')}`).bind(creatorId).all<{ detail: string }>()).results
    .map((r) => { try { return JSON.parse(r.detail).finding as string; } catch { return ''; } });
  const second = (CONTENT.includes(f) && prior.some((x) => CONTENT.includes(x as Finding))) || (f === 'offplatform' && prior.includes('offplatform'));
  let level: number | null = null, suspend = false, ban = false, removed = false;
  if (f === 'minors') { level = 4; suspend = true; ban = true; }
  else if (f === 'content_concealed') level = 3;
  else if (f === 'content_first') { if (second) level = 3; }
  else if (f === 'offplatform') { if (second) level = 3; }
  else if (f === 'money_moving') { level = 3; ban = true; }
  else if (f === 'sanctions') { level = 4; }
  // the finding's own record: a takedown it causes keeps its id, so withdrawing it undoes both (owner decision, sanchai
  // 2026-12-21)
  const ref = `fnd_${rid(16)}`;
  await env.DB.prepare('INSERT INTO risk_findings (id, creator_id, finding, game_id, category, level, by, at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(ref, creatorId, f, game?.id ?? null, cat, level, adminId, at, note.slice(0, 500)).run();
  let takedown: Record<string, unknown> | null = null;
  if (game && cat) {
    // the refunds follow the category, the same as a direct takedown's
    takedown = await takedownGame(env, game, cat, `risk finding: ${f}`, 'admin', at, { name: f, ref });
    removed = !!takedown.removed;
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
  await logRisk(env, creatorId, adminId, 'finding', { ref, finding: f, game: game?.id, category: cat, second, level, suspended: suspend, banned, removed, note }, at);
  if (f === 'minors' || f === 'sanctions' || level === 4) await moneyAlertMail(env, `risk finding confirmed: ${f}`, [`Creator ${creatorId}: ${f} confirmed by ${adminId}.`, f === 'minors' ? 'The account is suspended and nothing of theirs is sold. Close their selling account today and report where the law requires (D8).' : 'Nothing of theirs is sold any more. Close their selling account and follow counsel\'s instructions on blocking and reporting (D8).', `Note: ${note}`]).catch(() => 0);
  return { ref, finding: f, category: cat, takedown, second, set_level: level, suspended: suspend, banned, removed };
}

/** Puts the cards the creator's account paid with on the permanent ban list (design §8.6): a new account paying with one of
 *  them is linked to this one. */
export async function banCreator(env: Env, creatorId: string, reason: string, at = now()): Promise<number> {
  const cards = (await env.DB.prepare('SELECT DISTINCT card_fp FROM account_cards WHERE user_id = ?').bind(creatorId).all<{ card_fp: string }>()).results;
  for (const c of cards) await env.DB.prepare("INSERT OR IGNORE INTO risk_bans (kind, value, creator_id, reason, at) VALUES ('card', ?, ?, ?, ?)").bind(c.card_fp, creatorId, reason.slice(0, 200), at).run();
  return cards.length;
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
  // signals that make a case (strong or conclusive, not shadow), as decided by a person
  const sig = await DB.prepare("SELECT SUM(status = 'confirmed') AS confirmed, SUM(status = 'cleared') AS cleared FROM risk_signals WHERE shadow = 0 AND strength != 'weak' AND status IN ('confirmed', 'cleared')").first<{ confirmed: number | null; cleared: number | null }>();
  const named = await DB.prepare(`SELECT SUM(s.status = 'confirmed') AS confirmed, SUM(s.status = 'cleared') AS cleared FROM risk_signal_sales l JOIN risk_signals s ON s.id = l.signal_id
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
  const shadow = (await DB.prepare("SELECT code, COUNT(*) AS n, COUNT(DISTINCT creator_id) AS creators FROM risk_signals WHERE shadow = 1 AND status = 'active' GROUP BY code ORDER BY n DESC").all<{ code: string; n: number; creators: number }>()).results;
  const guard = safeJson((await DB.prepare("SELECT value FROM settings WHERE key = '_risk_platform_guard'").first<{ value: string }>())?.value);
  const ratio = (a: number | null | undefined, b: number | null | undefined) => { const x = a || 0, y = (a || 0) + (b || 0); return y ? Math.round((x / y) * 1000) / 10 : null; };
  return {
    signal_precision: ratio(sig?.confirmed, sig?.cleared), signals_decided: (sig?.confirmed || 0) + (sig?.cleared || 0),
    sales_precision: ratio(named?.confirmed, named?.cleared), sales_decided: (named?.confirmed || 0) + (named?.cleared || 0),
    legitimate_affected: touched.length, legitimate_restricted: touched.filter((t) => t.ever_restricted).length,
    restriction_precision: restricted?.n ? Math.round(((restricted.confirmed || 0) / restricted.n) * 1000) / 10 : null, restrictions_decided: restricted?.n || 0,
    review: { decided: waits.length, median_h: waits.length ? Math.round(median(waits)! / 360000) / 10 : null, p95_h: waits.length ? Math.round(p95(waits)! / 360000) / 10 : null, inside_percent: waits.length ? Math.round((inside / waits.length) * 1000) / 10 : null },
    overdue: overdue?.n || 0,
    appeals: { total: appeals.length, open: appeals.filter((a) => a.status === 'open').length, overturned: answered.filter((a) => a.outcome === 'overturned').length, median_answer_h: answered.length ? Math.round(median(answered.map((a) => a.answered_at! - a.created_at))! / 360000) / 10 : null },
    findings: byFinding, repeat_creators: Object.values(perCreator).filter((n) => n >= 2).length,
    shadow, guard: guard && guard.last30 ? guard : null,
  };
}
