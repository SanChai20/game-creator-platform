// Taking a game down, by what was wrong (owner decisions 2026-12-13). A violation is the creator breaking the platform's
// rules, so the creator bears it: buyers of the last 60 days get their money back, the refunds come out of the game's held
// earnings first and then the creator's other and future earnings (a shortfall is an offset), and the payment fees the
// refunds do not get back are charged to the creator too. A buyer who broke the rules (a suspended account) is not
// refunded; a buyer who disputed the payment already has a dispute deciding it.
//
// Every category names the content-review answer (src/content-check.js, Clef) or other check that points to it, so an
// automated finding and a person's decision use the same words. Documented in AGENTS.md "Violation categories".
import { type Env, type Project } from './env';
import { undeployGame } from './deploy';
import { logEvent } from './projects';
import { journal } from './earnings';
import { CURRENCY } from './money';
import { now } from './util';

export type Severity = 'serious' | 'buyer_harm' | 'minor';
export interface Violation { severity: Severity; label: string; zh: string; source: string }

/** The categories. serious: removed; buyer_harm: offline until a fixed newer version; minor: offline until fixed, no refund. */
export const VIOLATIONS = {
  illegal: { severity: 'serious', label: 'Illegal content', zh: '违法内容', source: 'Clef verdict "dangerous" (sexual content involving minors, real illegal trade, self-harm promotion, sexual content of real people)' },
  infringing: { severity: 'serious', label: 'Infringes someone\'s rights', zh: '侵权', source: 'originality check (a copy of another game), a valid copyright notice' },
  fraud: { severity: 'serious', label: 'Fraud: does not work as sold', zh: '诈骗：无法按描述游玩', source: 'Clef verdict "scam"; verification: does not boot or is not playable' },
  malware: { severity: 'serious', label: 'Malware or phishing', zh: '恶意软件或钓鱼', source: 'Clef verdict "deceptive"; conduct check: downloads, password fields, sign-in imitation' },
  hate: { severity: 'serious', label: 'Hateful content', zh: '仇恨内容', source: 'Clef verdict "hate"' },
  undeclared_mature: { severity: 'buyer_harm', label: 'Adult content not declared', zh: '未申报的成人内容', source: 'Clef sexual / violence answer above what the version declares' },
  misleading: { severity: 'buyer_harm', label: 'Misleading listing', zh: '商品页误导', source: 'the listing (title, description, cover, screenshots) does not match the game' },
  broken: { severity: 'buyer_harm', label: 'A core feature is broken', zh: '核心功能损坏', source: 'verification or player reports: a feature the listing sells does not work' },
  offplatform_money: { severity: 'buyer_harm', label: 'Real money outside the platform', zh: '平台外真钱交易', source: 'Clef verdict "money"; the off-platform payment finding' },
  minor: { severity: 'minor', label: 'Minor, can be fixed', zh: '轻微违规，可修正', source: 'metadata, cover or declaration gaps that did not harm buyers' },
} as const satisfies Record<string, Violation>;
export type Category = keyof typeof VIOLATIONS;
export const CATEGORIES = Object.keys(VIOLATIONS) as Category[];
export const isCategory = (c: unknown): c is Category => typeof c === 'string' && c in VIOLATIONS;

/** How far back a takedown refunds buyers. */
export const TAKEDOWN_REFUND_DAYS = 60;
/** SQL (purchase p, its game g): a purchase a takedown refunds: made inside the takedown's window, from its start
 *  (removal_refund_since) up to the takedown itself (risk review v1, P0-03: a buyer of the fixed version that came back
 *  was refunded by the old takedown's job). */
export const TAKEDOWN_PURCHASE = "g.takedown_category IS NOT NULL AND g.takedown_category != 'minor' AND p.created_at >= COALESCE(g.removal_refund_since, 0) AND p.created_at <= COALESCE(g.takedown_at, p.created_at)";
const DAY = 86400000;

/**
 * Takes a game offline: off the store and no longer sold. A game that players have bought stays playable by them
 * (a creator may stop selling a game, but buyers keep what they paid for), so its live Worker stays and only owners can
 * start it (projects.owners_only); a game nobody bought is taken down.
 */
export async function takeOffline(env: Env, p: Project, actor: string, note = 'Taken offline') {
  const bought = !!(await env.DB.prepare("SELECT 1 FROM purchases WHERE project_id = ? AND status = 'paid' LIMIT 1").bind(p.id).first());
  await env.DB.prepare("UPDATE projects SET status = 'offline', owners_only = ?, updated_at = ? WHERE id = ? AND status = 'live'").bind(bought ? 1 : 0, now(), p.id).run();
  // the decision stands even when the host cannot be reached now (as a removal): the runtime rollout skips offline games
  if (!bought) await undeployGame(env, p.id, 'live').catch((e) => console.error('take offline: undeploy failed', p.id, String(e)));
  await logEvent(env, p.id, 'offline', bought ? `${note}: no longer sold; its buyers keep playing it` : note, p.live_version, actor);
}

/**
 * Takes a game down for a violation. `hold` holds the game's earnings not yet withdrawn (src/risk-admin.ts
 * holdGameEarnings), passed in so this module needs nothing from the risk code. Returns what was done.
 */
export async function takedownGame(env: Env, p: Project, category: Category, reason: string, actor: string, hold: (ownerId: string, gameId: string, why: string) => Promise<number>, at = now()) {
  const v = VIOLATIONS[category], why = `${v.label}: ${reason}`.slice(0, 300);
  if (v.severity === 'minor') {
    await env.DB.prepare('UPDATE projects SET violation_version = MAX(COALESCE(violation_version, 0), COALESCE(live_version, 0)), takedown_category = ?, takedown_at = ? WHERE id = ?').bind(category, at, p.id).run();
    if (p.status === 'live') await takeOffline(env, p, actor, `Taken offline until fixed (${why})`.slice(0, 300));
    else await logEvent(env, p.id, 'offline', `Held offline until fixed (${why})`.slice(0, 300), p.live_version, actor);
    return { category, severity: v.severity, refunded_from: null as number | null, held: 0, removed: false };
  }
  // Every buyer-harming or serious takedown refunds the paid purchases of its window, whatever the price is now (risk
  // review v1, P1-11: a game set to free just before a fraud takedown refunded nobody); the job refunds paid purchases only.
  const since = at - TAKEDOWN_REFUND_DAYS * DAY, refund = 1;
  if (v.severity === 'serious') {
    await env.DB.prepare("UPDATE projects SET status = 'removed', removed_reason = ?, removal_refunds = ?, removal_refund_since = ?, owners_only = 0, takedown_category = ?, takedown_at = ?, updated_at = ?, takedown_held_at = NULL WHERE id = ?")
      .bind(why, refund, since, category, at, at, p.id).run();
    await undeployGame(env, p.id, 'live').catch(() => 0); await undeployGame(env, p.id, 'preview').catch(() => 0);
  } else {
    // buyer_harm: the version that harmed buyers goes; a fixed, newer version may come back. Buyers older than the
    // window keep playing meanwhile.
    await env.DB.prepare('UPDATE projects SET violation_version = MAX(COALESCE(violation_version, 0), COALESCE(live_version, 0)), removal_refunds = ?, removal_refund_since = ?, takedown_category = ?, takedown_at = ?, takedown_held_at = NULL WHERE id = ?')
      .bind(refund, since, category, at, p.id).run();
    if (p.status === 'live') await takeOffline(env, p, actor, `Taken offline until fixed (${why})`.slice(0, 300));
  }
  // Until the hold has run, the game's sales count towards no withdrawal (takedown_held_at is NULL, src/payouts.ts
  // CLEARED); a hold that fails here is run again by the scheduled job (review v1 P1-19).
  const held = await hold(p.owner_id, p.id, `takedown: ${category}`);
  await env.DB.prepare('UPDATE projects SET takedown_held_at = ? WHERE id = ? AND takedown_at = ?').bind(now(), p.id, at).run();
  await logEvent(env, p.id, v.severity === 'serious' ? 'removed' : 'offline', `${why}; purchases since ${new Date(since).toISOString().slice(0, 10)} refunded`.slice(0, 300), null, actor);
  return { category, severity: v.severity, refunded_from: since, held, removed: v.severity === 'serious' };
}

/**
 * Charges the creator the payment fee of each sale a takedown refunded: Stripe keeps its fee on a refund, and the
 * violation was the creator's. A debit of its own (not on the sale, which may stay held), once per purchase; a fee not
 * read from Stripe yet is charged once it is. Runs with the removal-refund job.
 */
export async function chargeTakedownFees(env: Env, max = 50): Promise<number> {
  // Only sales the takedown's own refund job refunded (risk review v1, P0-03/D2): bought inside the takedown's window
  // (before it, not after a fixed version came back) and refunded by a removal request. Each charge is keyed on the
  // refund that made it (the sale's refund_token), so a refund that later fails gives the fee back (below) and a refund
  // made again charges it again once.
  const rows = (await env.DB.prepare(`SELECT p.id, p.owner_id, p.processing_cents AS fee, g.takedown_category AS cat, p.refund_token AS tok FROM purchases p JOIN projects g ON g.id = p.project_id
      WHERE ${TAKEDOWN_PURCHASE} AND p.status = 'refunded' AND p.refunded_at >= g.takedown_at
        AND EXISTS (SELECT 1 FROM refund_requests q WHERE q.purchase_id = p.id AND q.origin = 'removal' AND q.status = 'refunded')
        AND p.processing_cents > 0 AND p.currency = ?1 AND NOT EXISTS (SELECT 1 FROM creator_ledger l WHERE l.event_key IN ('takedown_fee:' || p.id, 'takedown_fee:' || p.id || ':' || COALESCE(p.refund_token, ''))) LIMIT ?2`).bind(CURRENCY, max).all<{ id: string; owner_id: string; fee: number; cat: string; tok: string | null }>()).results;
  let n = 0;
  // a fee charged for a refund that did not stand (the sale is paid again, or refunded again by another refund) comes back
  const back = (await env.DB.prepare(`SELECT l.user_id, l.amount_cents, l.event_key, l.ref FROM creator_ledger l JOIN purchases p ON l.event_key LIKE 'takedown_fee:' || p.id || ':%'
      WHERE l.kind = 'adjustment' AND l.amount_cents < 0 AND (p.status != 'refunded' OR l.event_key != 'takedown_fee:' || p.id || ':' || COALESCE(p.refund_token, ''))
        AND NOT EXISTS (SELECT 1 FROM creator_ledger b WHERE b.event_key = 'back:' || l.event_key) LIMIT ?1`).bind(max).all<{ user_id: string; amount_cents: number; event_key: string; ref: string }>()).results;
  for (const b of back) {
    const t = now();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES (?, 'adjustment', ?, ?, 'Takedown refund did not go through: payment fee given back', ?, ?, ?, ?)")
        .bind(b.user_id, -b.amount_cents, b.ref, t, t, CURRENCY, `back:${b.event_key}`),
      ...journal(env, `back:${b.ref}`, 'adjustment', [['creator_payable', b.amount_cents], ['platform_adjustment', -b.amount_cents]], { evidence: `refund of ${b.ref} did not stand`, at: t }),
    ]);
  }
  for (const r of rows) {
    const ref = `takedown_fee:${r.id}:${r.tok || ''}`, t = now();
    const [ins] = await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, ?)")
        .bind(r.owner_id, -r.fee, ref, `Payment fee of a sale refunded after a takedown (${r.cat})`, t, t, CURRENCY, ref),
      ...journal(env, ref, 'adjustment', [['creator_payable', r.fee], ['platform_adjustment', -r.fee]], { evidence: `takedown ${r.cat}: fee of ${r.id}`, at: t }),
    ]);
    if (ins.meta.changes) n++;
  }
  return n;
}
