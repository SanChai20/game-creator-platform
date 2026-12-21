// Each project's own ledger (owner's decision, 2026-12-13): the owner keeps one balance and one payout account, and
// every line of it that belongs to a game's sale (the sale, its processing fee, refunds, disputes, a takedown's fee) is
// that game's. Withdrawals and admin adjustments belong to the owner's account, not to a game. Nothing is booked here:
// the figures are read from creator_ledger with the same rules as balanceOf (src/payouts.ts), so the games' figures plus
// the account's own lines always add up to the owner's total. A project's finance member sees only that project's
// figures, never the owner's total, withdrawals or other games.
import type { Env } from './env';
import { CLEARED } from './payouts';
import { PENALTY_HELD_BY_PROJECT } from './risk-penalty';
import { now } from './util';

const CURRENCY = 'gbp';

/** SQL: creator_ledger rows of one owner (?2, currency ?3), each with the project its sale belongs to (pid; null for
 *  withdrawals, adjustments, and official contest prizes). Aliased l so CLEARED applies unchanged. */
const ROWS = `(SELECT l.*, CASE WHEN l.kind IN ('jam_prize', 'jam_prize_clawback') THEN NULL ELSE COALESCE(pu.project_id, sp.project_id, tf.project_id) END AS pid FROM creator_ledger l
    LEFT JOIN purchases pu ON pu.id = l.ref LEFT JOIN skill_purchases sp ON sp.id = l.ref
    LEFT JOIN purchases tf ON l.ref LIKE 'takedown_fee:%' AND tf.id = substr(l.ref, 14)
    WHERE l.user_id = ?2 AND l.currency = ?3)`;

/** SQL: per project, the part of its held sales already withdrawn when the hold began (HOLD_FREE in src/payouts.ts).
 *  Strictly excludes jam_awards.hold_free_pence: contest prizes belong only to the owner's account, never to a project's
 *  finance view (AGENTS.md team finance isolation). */
const FREE = ['purchases', 'skill_purchases'].map((t) => `SELECT x.project_id AS pid, MIN(x.hold_free_pence, MAX(0, (SELECT COALESCE(SUM(h.amount_cents), 0) FROM creator_ledger h
    WHERE h.ref = x.id AND h.user_id = ?2 AND h.currency = ?3 AND h.available_at <= ?1))) AS free FROM ${t} x
    WHERE x.owner_id = ?2 AND x.hold_free_pence > 0 AND x.risk_hold IS NOT NULL AND x.risk_hold NOT LIKE 'resolved:%' AND (x.settlement_issue IS NULL OR x.settlement_issue LIKE 'resolved:%')`).join(' UNION ALL ');

/** In GBP pence. earned: the project's net (sales less fees, refunds, disputes); cleared: the part past its review period
 *  and not held, counting towards the owner's withdrawable balance; waiting: the rest; held: the part of waiting held
 *  for review. sales/fees/refunds/disputes/other split earned by kind. */
export interface ProjectFigures { earned: number; cleared: number; waiting: number; held: number; sales: number; fees: number; refunds: number; disputes: number; other: number }

const KIND: Record<string, keyof Pick<ProjectFigures, 'sales' | 'fees' | 'refunds' | 'disputes'>> = {
  sale: 'sales', skill_sale: 'sales', processing_fee: 'fees', refund: 'refunds', partial_refund: 'refunds', refund_failed: 'refunds', dispute: 'disputes', dispute_won: 'disputes', dispute_lost: 'disputes', dispute_fee: 'disputes',
};

type Raw = { pid: string | null; kind: string; total: number; available: number; held: number };

async function raw(env: Env, ownerId: string, at: number, projectId?: string) {
  const only = projectId ? ' WHERE l.pid = ?4' : '';
  const args: unknown[] = [at, ownerId, CURRENCY, ...(projectId ? [projectId] : [])];
  const [rows, free, penalty] = await Promise.all([
    env.DB.prepare(`SELECT l.pid, l.kind, COALESCE(SUM(l.amount_cents), 0) AS total, COALESCE(SUM(CASE WHEN ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS available,
        COALESCE(SUM(CASE WHEN (l.amount_cents > 0 OR l.ref IS NOT NULL) AND l.available_at <= ?1 AND NOT ${CLEARED} THEN l.amount_cents ELSE 0 END), 0) AS held
      FROM ${ROWS} l${only} GROUP BY l.pid, l.kind`).bind(...args).all<Raw>(),
    env.DB.prepare(`SELECT pid, COALESCE(SUM(free), 0) AS free FROM (${FREE})${projectId ? ' WHERE pid = ?4' : ''} GROUP BY pid`).bind(...args).all<{ pid: string; free: number }>(),
    env.DB.prepare(PENALTY_HELD_BY_PROJECT(!!projectId)).bind(ownerId, ...(projectId ? [projectId] : [])).all<{ pid: string; n: number }>(),
  ]);
  return { rows: rows.results, free: new Map(free.results.map((r) => [r.pid, r.free])), penalty: new Map(penalty.results.map((r) => [r.pid, r.n])) };
}

/** One project's figures from its rows, clamped the way balanceOf clamps the owner's total. */
function figures(rows: Raw[], free: number, penalty = 0): ProjectFigures {
  const f: ProjectFigures = { earned: 0, cleared: 0, waiting: 0, held: 0, sales: 0, fees: 0, refunds: 0, disputes: 0, other: 0 };
  let available = 0, held = 0;
  for (const r of rows) {
    f.earned += r.total; available += r.available; held += r.held;
    const k = KIND[r.kind];
    if (k) f[k] += r.total; else f.other += r.total;
  }
  // a risk penalty part in its appeal window is held (src/risk-penalty.ts), as in balanceOf
  f.cleared = Math.max(0, Math.min(f.earned, available + free - penalty));
  f.waiting = Math.max(0, f.earned - f.cleared);
  f.held = Math.max(0, held - free) + penalty;
  return f;
}

/** One project's figures (for its Finance page): its owner's rows for this project only. */
export async function projectFigures(env: Env, ownerId: string, projectId: string, at = now()): Promise<ProjectFigures> {
  const { rows, free, penalty } = await raw(env, ownerId, at, projectId);
  return figures(rows, free.get(projectId) || 0, penalty.get(projectId) || 0);
}

/** The owner's ledger split by project, and the lines of the account itself (withdrawals, returned withdrawals,
 *  adjustments, contest prizes). total = the projects' earned + account's lines = balanceOf(...).total. */
export async function ownerLedger(env: Env, ownerId: string, at = now()) {
  const { rows, free, penalty } = await raw(env, ownerId, at);
  const by = new Map<string, Raw[]>(), account = { withdrawn: 0, adjustments: 0, prizes: 0, other: 0, total: 0 };
  for (const r of rows) {
    if (r.pid) { by.set(r.pid, [...(by.get(r.pid) || []), r]); continue; }
    account.total += r.total;
    if (r.kind === 'payout' || r.kind === 'payout_returned') account.withdrawn += r.total;
    else if (r.kind === 'adjustment') account.adjustments += r.total;
    else if (r.kind === 'jam_prize' || r.kind === 'jam_prize_clawback') account.prizes += r.total;
    else account.other += r.total;
  }
  const ids = [...by.keys()];
  const titles = new Map<string, { title: string; slug: string }>();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const r = await env.DB.prepare(`SELECT id, title, slug FROM projects WHERE id IN (${part.map(() => '?').join(', ')})`).bind(...part).all<{ id: string; title: string; slug: string }>();
    for (const p of r.results) titles.set(p.id, p);
  }
  const projects = ids.map((id) => ({ id, title: titles.get(id)?.title || id, slug: titles.get(id)?.slug || null, ...figures(by.get(id)!, free.get(id) || 0, penalty.get(id) || 0) }))
    .sort((a, b) => b.earned - a.earned || a.title.localeCompare(b.title));
  return { projects, account, total: projects.reduce((n, p) => n + p.earned, 0) + account.total };
}

/** One project's ledger lines, newest first. */
export async function projectEntries(env: Env, ownerId: string, projectId: string, limit: number, offset: number) {
  const args = [now(), ownerId, CURRENCY, projectId];
  const [rows, n] = await Promise.all([
    env.DB.prepare(`SELECT l.id, l.kind, l.amount_cents, l.note, l.available_at, l.created_at, CASE WHEN ${CLEARED} THEN 1 ELSE 0 END AS cleared FROM ${ROWS} l WHERE l.pid = ?4 ORDER BY l.created_at DESC, l.id DESC LIMIT ${Math.max(1, Math.min(100, limit | 0))} OFFSET ${Math.max(0, offset | 0)}`).bind(...args).all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM ${ROWS} l WHERE l.pid = ?4`).bind(...args).first<{ n: number }>(),
  ]);
  return { entries: rows.results, total: n?.n || 0 };
}
