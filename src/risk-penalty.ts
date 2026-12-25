// The risk penalty and its appeal window (owner decisions, sanchai 2026-12-21; Creator Distribution Agreement §7).
//
// - A takedown after a confirmed risk finding holds the game's earnings not yet withdrawn. When a held sale is released
//   to the creator (refunds done, or the game restored), the creator gets its share at once less the penalty part:
//   floor(released share × rate / 100), rounded down in the creator's favour. The rate is the admin setting
//   risk_penalty_percent (0–20, the agreement's "up to 20%") in effect when the takedown was decided, kept on the game and
//   on each sale it holds, so a later change never touches an earlier case. 0 holds nothing.
// - The penalty part stays held, not booked, for 30 days from its release (risk_penalty_holds.due_at), out of the
//   creator's available balance (PENALTY_HELD in src/payouts.ts and src/project-ledger.ts). The creator may appeal the
//   finding in that time from the console (fileFindingAppeal). While an appeal is open, nothing is booked, past day 30
//   too.
// - With no appeal by day 30, or an appeal answered upheld, the scheduled job (bookDuePenalties, money lane) books the
//   penalty once: a 'risk_penalty' ledger line and a balanced journal entry creator_payable -> platform_penalty, keyed on
//   the sale (event key risk_penalty:<id>), never more than what is left of the released share after any later refund.
// - An appeal answered overturned, or an admin withdrawing the finding (withdrawFinding: the 'withdraw_finding' risk
//   action, or restoring the game as "the risk finding was wrong"), releases every held part in full and gives back a
//   part already booked (a 'risk_penalty_reversed' line and its journal entry). The finding no longer sets a finding
//   level or counts as a prior finding.
// - A booked part follows what is left of the sale (review 2026-12-22, finding 3): every later refund, failed refund,
//   dispute and dispute outcome recomputes it in its own batch (penaltyAdjustStmts, src/earnings.ts), and the difference
//   is a ledger line and journal entry of its own. No penalty stands on a refunded or charged-back amount.
import { AppError, type Env } from './env';
import { journal, normalizeCountry } from './earnings';
import { logRisk, businessHours, type RiskSettings } from './risk';
import { moneyAlertMail, riskCreatorMail } from './mail';
import { now } from './util';

const DAY = 86400000;
const CURRENCY = 'gbp';
/** The highest penalty rate the Creator Distribution Agreement allows ("up to 20%"); the setting is capped at it. */
export const RISK_PENALTY_MAX_PCT = 20;
/** Days the penalty part stays held, during which the creator can appeal the finding. */
export const PENALTY_APPEAL_DAYS = 30;

/** A penalty rate as stored: a whole number from 0 to RISK_PENALTY_MAX_PCT. */
export const penaltyRate = (v: unknown) => Math.min(RISK_PENALTY_MAX_PCT, Math.max(0, Math.floor(Number(v) || 0)));
/** The penalty part of a released share, rounded down in the creator's favour. */
export const penaltyOf = (released: number, pct: number) => Math.floor(Math.max(0, Math.round(released)) * penaltyRate(pct) / 100);

/** SQL: the penalty part currently held on hold alias `ph`, capped at what is left of that sale's share beyond
 *  `free_pence` so a full or partial refund during the 30-day appeal window immediately releases the refunded portion. */
export const EFFECTIVE_HELD = (ph: string) => `MIN(${ph}.held_pence, MAX(0, (SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = ${ph}.purchase_id AND l.user_id = ${ph}.owner_id AND l.currency = '${CURRENCY}' AND l.kind NOT IN (${PENALTY_KINDS})) - ${ph}.free_pence) * ${ph}.pct / 100)`;

/** SQL: the penalty parts held now (not booked, not released) for the owner bound at `owner`, optionally by project. */
export const PENALTY_HELD = (owner: string) => `(SELECT COALESCE(SUM(${EFFECTIVE_HELD('ph')}), 0) FROM risk_penalty_holds ph WHERE ph.owner_id = ${owner} AND ph.status = 'held')`;

/** SQL: per project (pid, n), the penalty parts held now for the owner bound at ?1, one project (?2) when `one`
 *  (src/project-ledger.ts). */
export const PENALTY_HELD_BY_PROJECT = (one: boolean) => `SELECT ph.project_id AS pid, COALESCE(SUM(${EFFECTIVE_HELD('ph')}), 0) AS n FROM risk_penalty_holds ph
  WHERE ph.owner_id = ?1 AND ph.status = 'held'${one ? ' AND ph.project_id = ?2' : ''} GROUP BY ph.project_id`;

/** The ledger kinds of a penalty. A sale's share is every other line on it (src/earnings.ts takes back only that). */
export const PENALTY_KINDS = "'risk_penalty', 'risk_penalty_reversed'";

/**
 * Statements that bring a sale's booked penalty in line with what is left of its share, for the end of any batch that
 * changes that share: booked, floor(share left beyond what was withdrawn × rate / 100), never more than the part that was
 * held; withdrawn, nothing. The difference is worked out by the database from the lines on the sale at that moment and
 * written as one ledger line and its journal entry, so a batch that changed nothing, or one run twice, writes nothing.
 * `kind` names the event (penaltyAdjusted, or risk_penalty_reversed once per sale).
 */
export function penaltyAdjustStmts(env: Env, saleId: string, kind: string, at: number, note = 'Risk penalty adjusted to what is left of the sale'): D1PreparedStatement[] {
  const key = `${kind}:${saleId}`;
  const lines = (what: string) => `(SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = h.purchase_id AND l.user_id = h.owner_id AND l.currency = ?4 AND l.kind ${what} (${PENALTY_KINDS}))`;
  return [
    env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country)
        SELECT owner_id, CASE WHEN d > 0 THEN 'risk_penalty_reversed' ELSE 'risk_penalty' END, d, purchase_id, ?3, ?2, ?2, ?4, ?5, (SELECT MIN(c.buyer_country) FROM creator_ledger c WHERE c.ref = ?1 AND c.kind IN (${PENALTY_KINDS}))
        FROM (SELECT h.owner_id, h.purchase_id, -${lines('IN')} - CASE WHEN h.status = 'booked' THEN MIN(h.held_pence, MAX(0, ${lines('NOT IN')} - h.free_pence) * h.pct / 100) ELSE 0 END AS d
          FROM risk_penalty_holds h WHERE h.purchase_id = ?1 AND h.status IN ('booked', 'reversed')) WHERE d != 0`)
      .bind(saleId, at, note, CURRENCY, key),
    ...([['creator_payable', -1], ['platform_penalty', 1]] as const).map(([account, sign]) => env.DB.prepare(`INSERT OR IGNORE INTO finance_journal (entry, ref, kind, account, amount, currency, evidence, created_at)
        SELECT ?2, ?1, ?3, ?4, ?5 * amount_cents, currency, note, created_at FROM creator_ledger WHERE event_key = ?6`).bind(saleId, `${saleId}:${kind}`, kind, account, sign, key)),
    env.DB.prepare(`UPDATE risk_penalty_holds SET booked_pence = -(SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = ?1 AND l.kind IN (${PENALTY_KINDS})) WHERE purchase_id = ?1 AND status = 'booked' AND EXISTS (SELECT 1 FROM creator_ledger WHERE event_key = ?2)`).bind(saleId, key),
    // Also adjust any appeal-window held penalty in place (and restore it up to the original penalty if a refund fails
    // or a dispute is won), so settlement and views never see stale held_pence after a refund during the 30-day window.
    env.DB.prepare(`UPDATE risk_penalty_holds SET held_pence = MIN(MAX(held_pence, base_pence * pct / 100), MAX(0, (SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = risk_penalty_holds.purchase_id AND l.user_id = risk_penalty_holds.owner_id AND l.currency = ?2 AND l.kind NOT IN (${PENALTY_KINDS})) - free_pence) * pct / 100) WHERE purchase_id = ?1 AND status = 'held'`).bind(saleId, CURRENCY),
  ];
}

/** The event name of an adjustment that follows the change `tok` of a sale. */
export const penaltyAdjusted = (tok: string) => `risk_penalty_adjusted:${tok}`;

/** SQL (hold alias h): no open appeal about its finding, and the finding was not withdrawn. */
const BOOKABLE = `NOT EXISTS (SELECT 1 FROM risk_appeals a WHERE a.finding_ref = h.finding_ref AND a.status = 'open')
  AND NOT EXISTS (SELECT 1 FROM risk_findings f WHERE f.id = h.finding_ref AND f.withdrawn_at IS NOT NULL)`;

type Hold = { purchase_id: string; owner_id: string; project_id: string | null; finding_ref: string; pct: number; base_pence: number; free_pence: number; held_pence: number; held_at: number; due_at: number; status: string; booked_pence: number | null };

/** Books one held penalty part, once. Only what is left of the released share is charged: a sale refunded or charged
 *  back since its release carries no penalty for that part (the rest of the held part is released). */
async function bookOne(env: Env, h: Hold, why: string, at: number): Promise<boolean> {
  const p = await env.DB.prepare(`SELECT x.buyer_country, (SELECT COALESCE(SUM(l.amount_cents), 0) FROM creator_ledger l WHERE l.ref = x.id AND l.user_id = ?2 AND l.currency = '${CURRENCY}' AND l.kind NOT IN (${PENALTY_KINDS})) AS share
      FROM purchases x WHERE x.id = ?1`).bind(h.purchase_id, h.owner_id).first<{ buyer_country: string | null; share: number }>();
  const amount = Math.min(h.held_pence, penaltyOf(Math.max(0, (p?.share ?? 0) - h.free_pence), h.pct));
  // written only while the part is still held, no appeal about its finding is open, and the finding stands (the same
  // batch marks it booked, so a second run, or the job racing an admin, writes nothing more)
  const sql = `EXISTS (SELECT 1 FROM risk_penalty_holds h WHERE h.purchase_id = ? AND h.status = 'held' AND ${BOOKABLE})`;
  const guard = { sql, args: [h.purchase_id] };
  const adjust = penaltyAdjustStmts(env, h.purchase_id, penaltyAdjusted(crypto.randomUUID()), at);
  const res = await env.DB.batch([
    ...(amount > 0 ? [
      env.DB.prepare(`INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) SELECT ?, 'risk_penalty', ?, ?, ?, ?, ?, ?, ?, ? WHERE ${sql}`)
        .bind(h.owner_id, -amount, h.purchase_id, `Risk penalty: ${h.pct}% of held earnings released after a confirmed risk finding`, at, at, CURRENCY, `risk_penalty:${h.purchase_id}`, normalizeCountry(p?.buyer_country), h.purchase_id),
      ...journal(env, h.purchase_id, 'risk_penalty', [['creator_payable', amount], ['platform_penalty', -amount]], { guard, at, evidence: `${h.pct}% of ${h.base_pence} pence released; finding ${h.finding_ref}; ${why}`.slice(0, 400) }),
    ] : []),
    env.DB.prepare(`UPDATE risk_penalty_holds SET status = ?, booked_pence = ?, decided_at = ?, note = ? WHERE purchase_id = ? AND status = 'held' AND ${BOOKABLE.replace(/h\.finding_ref/g, 'risk_penalty_holds.finding_ref')}`)
      .bind(amount > 0 ? 'booked' : 'released', amount, at, (amount > 0 ? why : `${why}; nothing left to charge (refunded or charged back)`).slice(0, 300), h.purchase_id),
    // a refund or dispute that landed between the read and this batch: the part just booked follows it
    ...adjust,
  ]);
  return !!res[res.length - adjust.length - 1].meta.changes;
}

/**
 * Scheduled (money lane): books the penalty parts whose appeal window ended with no appeal open, and those of a finding
 * whose appeal was answered upheld; releases the parts of a finding that was withdrawn (a withdrawal the Worker did not
 * finish). Idempotent: each part is booked once, guarded in its own batch. Returns how many parts changed.
 */
export async function bookDuePenalties(env: Env, at = now(), max = 50, finding?: string): Promise<number> {
  let n = 0;
  const due = (await env.DB.prepare(`SELECT h.* FROM risk_penalty_holds h WHERE h.status = 'held' AND ${BOOKABLE}
      AND (h.due_at <= ?1 OR EXISTS (SELECT 1 FROM risk_appeals a WHERE a.finding_ref = h.finding_ref AND a.status = 'answered' AND a.outcome = 'upheld'))
      ${finding ? 'AND h.finding_ref = ?3' : ''} ORDER BY h.due_at LIMIT ?2`).bind(at, max, ...(finding ? [finding] : [])).all<Hold>()).results;
  for (const h of due) if (await bookOne(env, h, h.due_at <= at ? 'no appeal in the appeal window' : 'appeal upheld', at)) n++;
  const gone = (await env.DB.prepare(`SELECT DISTINCT h.finding_ref FROM risk_penalty_holds h JOIN risk_findings f ON f.id = h.finding_ref
      WHERE h.status IN ('held', 'booked') AND f.withdrawn_at IS NOT NULL LIMIT ?`).bind(max).all<{ finding_ref: string }>()).results;
  for (const g of gone) n += await releaseFindingPenalties(env, g.finding_ref, 'finding withdrawn', at);
  return n;
}

/** A finding was withdrawn: its held parts are released in full and any part already booked is given back (a new
 *  'risk_penalty_reversed' line and journal entry; nothing is changed or deleted). Returns how many parts changed. */
async function releaseFindingPenalties(env: Env, ref: string, why: string, at: number): Promise<number> {
  let n = (await env.DB.prepare("UPDATE risk_penalty_holds SET status = 'released', decided_at = ?, note = ? WHERE finding_ref = ? AND status = 'held'").bind(at, why.slice(0, 300), ref).run()).meta.changes || 0;
  const booked = (await env.DB.prepare("SELECT * FROM risk_penalty_holds WHERE finding_ref = ? AND status = 'booked'").bind(ref).all<Hold>()).results;
  for (const h of booked) {
    // what is still charged goes back, not what was first booked: a refund since then already gave part of it back
    const res = await env.DB.batch([
      env.DB.prepare("UPDATE risk_penalty_holds SET status = 'reversed', decided_at = ?, note = ? WHERE purchase_id = ? AND status = 'booked'").bind(at, why.slice(0, 300), h.purchase_id),
      ...penaltyAdjustStmts(env, h.purchase_id, 'risk_penalty_reversed', at, 'Risk penalty given back: the risk finding was withdrawn'),
    ]);
    if (res[0].meta.changes) n++;
  }
  return n;
}

/**
 * Withdraws a confirmed finding that was wrong (an admin's 'withdraw_finding', an appeal answered overturned, or a game
 * restored because the finding was wrong): no penalty is taken for it, its held parts are paid, a part already booked is
 * given back, sales its takedown still holds will be released in full, and it no longer sets a finding level or counts
 * as a prior finding (src/risk-admin.ts confirmFinding). A suspension or ban the finding caused is not undone here.
 * Called through src/takedown.ts withdrawWrongFinding, which also undoes the takedown the finding caused.
 * Sent again, it finishes what an earlier call left. Returns what changed.
 */
export async function withdrawFinding(env: Env, by: string, creatorId: string, ref: string, note: string, at = now()): Promise<{ finding: string; released: number; level: number | null }> {
  const f = await env.DB.prepare('SELECT id, finding, withdrawn_at FROM risk_findings WHERE id = ? AND creator_id = ?').bind(ref, creatorId).first<{ id: string; finding: string; withdrawn_at: number | null }>();
  if (!f) throw new AppError(404, 'No such finding on this case.', 'not_found');
  await env.DB.prepare('UPDATE risk_findings SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_note = ? WHERE id = ? AND withdrawn_at IS NULL').bind(at, by, note.slice(0, 500), ref).run();
  // first the sales still held, so a release racing this one holds no penalty part (its guard reads hold_penalty), then
  // the parts already held
  await env.DB.batch([
    env.DB.prepare('UPDATE purchases SET hold_penalty = 0 WHERE hold_finding_ref = ? AND hold_penalty = 1').bind(ref),
    env.DB.prepare('UPDATE projects SET takedown_penalty_pct = 0 WHERE takedown_finding_ref = ?').bind(ref),
  ]);
  const released = await releaseFindingPenalties(env, ref, `finding withdrawn: ${note}`, at);
  // the finding level comes from the findings that stand (migration 0109 reads the same records)
  const lv = await env.DB.prepare(`SELECT MAX(CAST(json_extract(e.detail, '$.level') AS INTEGER)) AS level FROM risk_events e
      WHERE e.creator_id = ? AND e.type = 'finding' AND json_extract(e.detail, '$.level') IS NOT NULL
        AND COALESCE(json_extract(e.detail, '$.ref'), '') NOT IN (SELECT id FROM risk_findings WHERE withdrawn_at IS NOT NULL)`).bind(creatorId).first<{ level: number | null }>();
  await env.DB.prepare('UPDATE risk_cases SET finding_level = ?, updated_at = ? WHERE creator_id = ?').bind(lv?.level ?? null, at, creatorId).run();
  return { finding: f.finding, released, level: lv?.level ?? null };
}

/** SQL: a risk_events 'finding' row (alias e) whose finding was not withdrawn. */
export const FINDING_STANDS = (e: string) => `COALESCE(json_extract(${e}.detail, '$.ref'), '') NOT IN (SELECT id FROM risk_findings WHERE withdrawn_at IS NOT NULL)`;

/**
 * A creator appeals a confirmed finding while a penalty part of it is still in its appeal window (30 days from the day
 * that part was held). One appeal per finding. Admins are emailed; the answer (src/risk-admin.ts 'answer_appeal') books
 * the penalty (upheld) or withdraws the finding (overturned).
 */
export async function fileFindingAppeal(env: Env, st: RiskSettings, creatorId: string, ref: string, statement: string, at = now()): Promise<{ id: string; due: number }> {
  const f = await env.DB.prepare('SELECT id, withdrawn_at FROM risk_findings WHERE id = ? AND creator_id = ?').bind(ref, creatorId).first<{ id: string; withdrawn_at: number | null }>();
  if (!f || f.withdrawn_at) throw new AppError(409, 'Your account has no open restriction to appeal.', 'appeal_not_needed');
  const open = await env.DB.prepare("SELECT 1 FROM risk_penalty_holds WHERE finding_ref = ? AND owner_id = ? AND status = 'held' AND due_at > ? LIMIT 1").bind(ref, creatorId, at).first();
  if (!open) throw new AppError(409, 'The appeal window for this decision has ended.', 'appeal_window_closed');
  const text = String(statement || '').trim().slice(0, 4000);
  if (text.length < 10) throw new AppError(400, 'Tell us a little more (at least 10 characters).', 'bad_request');
  if (await env.DB.prepare('SELECT 1 FROM risk_appeals WHERE creator_id = ? AND finding_ref = ?').bind(creatorId, ref).first()) throw new AppError(409, 'You already appealed this decision.', 'conflict');
  const id = `ap_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`, due = at + businessHours(at, st.risk_review_sla_hours_appeal);
  await env.DB.prepare("INSERT INTO risk_appeals (id, creator_id, case_ref, statement, status, created_at, finding_ref) VALUES (?, ?, ?, ?, 'open', ?, ?)").bind(id, creatorId, creatorId, text, at, ref).run();
  await logRisk(env, creatorId, creatorId, 'appeal', { id, due, finding_ref: ref }, at);
  await moneyAlertMail(env, 'a creator appealed a risk finding', [`Creator ${creatorId} appealed the confirmed finding ${ref} (${id}). Its penalty stays held until it is answered.`, `Answer by ${new Date(due).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, `Their statement: ${text.slice(0, 1500)}`]).catch(() => 0);
  await riskCreatorMail(env, creatorId, 'appeal').catch(() => false);
  return { id, due };
}

/** What the creator sees of their penalty parts (console earnings): one entry per finding, newest first, with the
 *  amounts held, booked and released, the end of the appeal window, and whether an appeal can be filed. */
export async function creatorPenaltyView(env: Env, creatorId: string, at = now()) {
  const rows = (await env.DB.prepare(`SELECT h.finding_ref, h.pct, h.status, h.held_pence, ${EFFECTIVE_HELD('h')} AS effective_held, COALESCE(h.booked_pence, 0) AS booked, h.held_at, h.due_at, h.decided_at, p.title
      FROM risk_penalty_holds h LEFT JOIN projects p ON p.id = h.project_id WHERE h.owner_id = ? ORDER BY h.held_at DESC LIMIT 500`).bind(creatorId)
    .all<{ finding_ref: string; pct: number; status: string; held_pence: number; effective_held: number; booked: number; held_at: number; due_at: number; decided_at: number | null; title: string | null }>()).results;
  const appeals = (await env.DB.prepare('SELECT finding_ref, status, outcome, created_at, answered_at FROM risk_appeals WHERE creator_id = ? AND finding_ref IS NOT NULL').bind(creatorId)
    .all<{ finding_ref: string; status: string; outcome: string | null; created_at: number; answered_at: number | null }>()).results;
  const by = new Map<string, { finding: string; title: string | null; pct: number; held: number; booked: number; released: number; reversed: number; held_at: number; until: number | null; decided_at: number | null; appeal: { status: string; outcome: string | null; at: number } | null; can_appeal: boolean }>();
  for (const r of rows) {
    let g = by.get(r.finding_ref);
    if (!g) by.set(r.finding_ref, g = { finding: r.finding_ref, title: r.title, pct: r.pct, held: 0, booked: 0, released: 0, reversed: 0, held_at: r.held_at, until: null, decided_at: null, appeal: null, can_appeal: false });
    g.held_at = Math.min(g.held_at, r.held_at);
    if (r.status === 'held') { g.held += r.effective_held; g.until = Math.max(g.until ?? 0, r.due_at); }
    else if (r.status === 'booked') g.booked += r.booked;
    else if (r.status === 'reversed') g.reversed += r.booked;
    else g.released += r.held_pence;
    if (r.decided_at) g.decided_at = Math.max(g.decided_at ?? 0, r.decided_at);
  }
  for (const a of appeals) { const g = by.get(a.finding_ref); if (g) g.appeal = { status: a.status, outcome: a.outcome, at: a.answered_at ?? a.created_at }; }
  for (const g of by.values()) g.can_appeal = !g.appeal && g.held > 0 && (g.until ?? 0) > at;
  return [...by.values()];
}

/** The appeal window of a part held at `at`. */
export const penaltyDue = (at: number) => at + PENALTY_APPEAL_DAYS * DAY;
