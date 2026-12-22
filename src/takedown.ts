// Taking a game down, by what was wrong (owner decisions 2026-12-13). A violation is the creator breaking the platform's
// rules, so the creator bears it: buyers of the last 60 days get their money back from the creator's selling account, and
// the platform gives its commission on them back (src/refunds.ts). A buyer who broke the rules (a suspended account) is
// not refunded; a buyer who disputed the payment already has a dispute deciding it.
//
// Every category names the content-review answer (src/content-check.js, Clef) or other check that points to it, so an
// automated finding and a person's decision use the same words. Documented in AGENTS.md "Violation categories".
import { type Env, type Project } from './env';
import { undeployGame } from './deploy';
import { logEvent } from './projects';
import { liftTakedown } from './earnings';
import { clawbackProjectJamAwards, holdProjectJamAwards, reinstateTakedownAwards } from './jam-prizes';
import { withdrawFinding } from './risk';
import { now } from './util';
import { bumpDisposition, endGameSessions } from './disposition';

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
/** SQL (projects, ?3 = this takedown's start): the start of its refund window. An earlier takedown whose refunds are still
 *  running keeps its earlier start; one whose refunds are done does not reach into this one (review 2026-12-19 B3: a second
 *  takedown months later refunded every sale since 60 days before the first). */
const SINCE = 'CASE WHEN removal_refunds = 1 THEN MIN(COALESCE(removal_refund_since, ?3), ?3) ELSE ?3 END';

/** SQL (projects): this takedown replaces one that stands on the same version (its category was corrected), so the
 *  version blocked before either of them is kept. */
const SAME_VERSION = "(status = 'offline' AND takedown_category IS NOT NULL AND violation_version = live_version)";

/**
 * Takes a game offline: off the store and no longer sold. A game that players have bought stays playable by them
 * (a creator may stop selling a game, but buyers keep what they paid for), so its live Worker stays and only owners can
 * start it (projects.owners_only); a game nobody bought is taken down.
 */
export async function takeOffline(env: Env, p: Project, actor: string, note = 'Taken offline') {
  const bought = !!(await env.DB.prepare("SELECT 1 FROM purchases WHERE project_id = ? AND status = 'paid' LIMIT 1").bind(p.id).first());
  await bumpDisposition(env, p.id);
  await env.DB.prepare("UPDATE projects SET status = 'offline', owners_only = ?, updated_at = ? WHERE id = ? AND status = 'live'").bind(bought ? 1 : 0, now(), p.id).run();
  // the decision stands even when the host cannot be reached now (as a removal): the runtime rollout skips offline games
  if (!bought) await undeployGame(env, p.id, 'live').catch((e) => console.error('take offline: undeploy failed', p.id, String(e)));
  await logEvent(env, p.id, 'offline', bought ? `${note}: no longer sold; its buyers keep playing it` : note, p.live_version, actor);
}

/** The confirmed risk finding behind a takedown: its name and its risk_findings id. */
export type TakedownFinding = { name: string; ref: string };

/** A takedown and the game's Game Jam prizes: a serious one takes them back, any other holds them while it lasts. */
const takedownAwards = (env: Env, gameId: string, severity: Severity, why: string, at: number) =>
  severity === 'serious' ? clawbackProjectJamAwards(env, gameId, why, at) : holdProjectJamAwards(env, gameId, at);

/**
 * Takes a game down for a violation. `finding` is the confirmed risk finding behind it (src/risk-admin.ts
 * confirmFinding), null for a direct admin takedown: it is kept on the game (takedown_finding, takedown_finding_ref), so
 * withdrawing the finding undoes the takedown. The refunds are made by the removal refund job. Returns what was done.
 */
export async function takedownGame(env: Env, p: Project, category: Category, reason: string, actor: string, at = now(), finding: TakedownFinding | null = null) {
  const v: Violation = VIOLATIONS[category], why = `${v.label}: ${reason}`.slice(0, 300);
  const fName = finding?.name ?? null, fRef = finding?.ref ?? null;
  // first of all: a release already in flight must not put the game back live over this decision
  await bumpDisposition(env, p.id);
  if (v.severity === 'minor') {
    // An earlier refunding takedown keeps its category and time: they bound its refund window, and moving takedown_at to
    // now let the old refund job refund the buyers of the fixed version (retest 2026-12-14).
    // Its finding is kept as that of a refunding takedown is, so it can be withdrawn as wrong; undoing the earlier
    // takedown leaves this one's version blocked (takedown_prev_violation).
    const running = "removal_refunds = 1 AND takedown_category IS NOT NULL AND takedown_category != 'minor'";
    await env.DB.prepare(`UPDATE projects SET violation_version = MAX(COALESCE(violation_version, 0), COALESCE(live_version, 0)),
        takedown_prev_violation = CASE WHEN ${running} THEN MAX(COALESCE(violation_version, 0), COALESCE(live_version, 0)) WHEN ${SAME_VERSION} THEN takedown_prev_violation ELSE violation_version END,
        takedown_finding = CASE WHEN ${running} THEN takedown_finding ELSE ?4 END,
        takedown_finding_ref = CASE WHEN ${running} THEN takedown_finding_ref ELSE ?5 END,
        takedown_category = CASE WHEN ${running} THEN takedown_category ELSE ?1 END,
        takedown_at = CASE WHEN ${running} THEN takedown_at ELSE ?2 END WHERE id = ?3`).bind(category, at, p.id, fName, fRef).run();
    if (p.status === 'live') await takeOffline(env, p, actor, `Taken offline until fixed (${why})`.slice(0, 300));
    else await logEvent(env, p.id, 'offline', `Held offline until fixed (${why})`.slice(0, 300), p.live_version, actor);
    return { category, severity: v.severity, refunded_from: null as number | null, removed: false };
  }
  // Every buyer-harming or serious takedown refunds the paid purchases of its window, whatever the price is now (risk
  // review v1, P1-11: a game set to free just before a fraud takedown refunded nobody); the job refunds paid purchases only.
  const since = at - TAKEDOWN_REFUND_DAYS * DAY, refund = 1;
  if (v.severity === 'serious') {
    await env.DB.prepare(`UPDATE projects SET status = 'removed', removed_reason = ?1, removal_refunds = ?2, removal_refund_since = ${SINCE}, owners_only = 0, takedown_category = ?4, takedown_at = ?5, updated_at = ?5, takedown_done_at = NULL, takedown_finding = ?7, takedown_finding_ref = ?8 WHERE id = ?6`)
      .bind(why, refund, since, category, at, p.id, fName, fRef).run();
    await undeployGame(env, p.id, 'live').catch(() => 0); await undeployGame(env, p.id, 'preview').catch(() => 0);
    await endGameSessions(env, p.id, at).catch((e) => console.error('takedown: ending sessions failed', p.id, String(e)));
  } else {
    // buyer_harm: the version that harmed buyers goes; a fixed, newer version may come back. Buyers older than the
    // window keep playing meanwhile.
    await env.DB.prepare(`UPDATE projects SET violation_version = MAX(COALESCE(violation_version, 0), COALESCE(live_version, 0)), takedown_prev_violation = CASE WHEN ${SAME_VERSION} THEN takedown_prev_violation ELSE violation_version END, removal_refunds = ?2, removal_refund_since = ${SINCE}, takedown_category = ?4, takedown_at = ?5, takedown_done_at = NULL, takedown_finding = ?7, takedown_finding_ref = ?8 WHERE id = ?6`)
      .bind(null, refund, since, category, at, p.id, fName, fRef).run();
    if (p.status === 'live') await takeOffline(env, p, actor, `Taken offline until fixed (${why})`.slice(0, 300));
  }
  const effectiveSince = (await env.DB.prepare('SELECT removal_refund_since FROM projects WHERE id = ?').bind(p.id).first<{ removal_refund_since: number | null }>())?.removal_refund_since ?? since;
  // takedown_done_at stays NULL until the prizes are dealt with: one that fails here is run again by finishTakedowns
  const jamAwards = await takedownAwards(env, p.id, v.severity, why, at);
  await env.DB.prepare('UPDATE projects SET takedown_done_at = ? WHERE id = ? AND takedown_at = ?').bind(now(), p.id, at).run();
  await logEvent(env, p.id, v.severity === 'serious' ? 'removed' : 'offline', `${why}; purchases since ${new Date(effectiveSince).toISOString().slice(0, 10)} refunded`.slice(0, 300), null, actor);
  return { category, severity: v.severity, refunded_from: effectiveSince, removed: v.severity === 'serious', jam_awards: jamAwards };
}

/** Scheduled: a takedown that stopped before the game's Game Jam prizes were dealt with (the Worker stopped, a database
 *  error) is finished now (review v1 P1-19). Returns how many. */
export async function finishTakedowns(env: Env, max = 10): Promise<number> {
  const rows = (await env.DB.prepare("SELECT id, takedown_category, takedown_at FROM projects WHERE takedown_category IS NOT NULL AND takedown_category != 'minor' AND takedown_done_at IS NULL LIMIT ?").bind(max)
    .all<{ id: string; takedown_category: string; takedown_at: number | null }>()).results;
  let n = 0;
  for (const r of rows) {
    if (!isCategory(r.takedown_category)) continue;
    await takedownAwards(env, r.id, VIOLATIONS[r.takedown_category].severity, `takedown: ${r.takedown_category}`, r.takedown_at || now());
    const u = await env.DB.prepare('UPDATE projects SET takedown_done_at = ? WHERE id = ? AND takedown_done_at IS NULL AND takedown_at IS ?').bind(now(), r.id, r.takedown_at).run();
    if (u.meta.changes) n++;
  }
  return n;
}

/** What undoing a takedown changed; null when the game is not under one, or stays removed for another reason. */
export type Undone = { status: string; awards: number };

/**
 * Undoes a takedown that was wrong (review 2026-12-22, finding 2: a withdrawn finding left the refund job running, so
 * buyers of a game that broke no rule were still refunded from its creator's account, and its Game Jam prizes stayed
 * revoked). The refunds stop first, then the prizes this takedown revoked or held come back, and last its record goes
 * (src/earnings.ts liftTakedown). A removed game goes back offline and one taken
 * offline stays offline: the creator, not this, puts it live again, and the version it blocked may go live. Refunds
 * already made stay made. A game an admin removed for another reason since stays removed. Run again, it finishes what
 * an earlier call left.
 */
export async function undoTakedown(env: Env, gameId: string, at = now()): Promise<Undone | null> {
  const g = await env.DB.prepare('SELECT status, live_version, takedown_category, takedown_at, removed_reason FROM projects WHERE id = ?').bind(gameId)
    .first<{ status: string; live_version: number | null; takedown_category: string | null; takedown_at: number | null; removed_reason: string | null }>();
  if (!g || !isCategory(g.takedown_category)) return null;
  const v = VIOLATIONS[g.takedown_category], serious = v.severity === 'serious', removed = g.status === 'removed';
  if (removed && !(serious && String(g.removed_reason || '').startsWith(`${v.label}: `))) return null;
  const status = removed ? (g.live_version ? 'offline' : 'draft') : g.status;
  // guarded on the takedown read above, so a new one decided meanwhile stands
  const r = await env.DB.prepare(`UPDATE projects SET removal_refunds = 0, status = ?3${removed ? ', removed_reason = NULL, deleted_at = NULL, owners_only = 0' : ''}${serious ? '' : ', violation_version = takedown_prev_violation, takedown_prev_violation = NULL'}
      WHERE id = ?1 AND takedown_at IS ?2 AND status = ?4`).bind(gameId, g.takedown_at, status, g.status).run();
  if (!r.meta.changes) return null;
  const awards = await reinstateTakedownAwards(env, gameId, g.takedown_at ?? 0, at);
  await liftTakedown(env, gameId);
  // prizes the awards job took back between the two steps, while the takedown still stood
  return { status, awards: awards + await reinstateTakedownAwards(env, gameId, g.takedown_at ?? 0, at) };
}

/**
 * A confirmed risk finding was wrong (an admin withdraws it, an appeal is overturned, or a game is restored as wrongly
 * taken down): the finding goes (src/risk.ts withdrawFinding), and so does the takedown it caused, unless another decision took the game down since. `game` is null when no takedown was undone.
 */
export async function withdrawWrongFinding(env: Env, by: string, creatorId: string, ref: string, note: string, at = now(), log = true) {
  const out = await withdrawFinding(env, by, creatorId, ref, note, at);
  const g = await env.DB.prepare('SELECT id FROM projects WHERE takedown_finding_ref = ? AND owner_id = ?').bind(ref, creatorId).first<{ id: string }>();
  const game = g ? await undoTakedown(env, g.id, at) : null;
  if (g && game && log) await logEvent(env, g.id, 'restored', `Takedown withdrawn: the finding behind it was wrong (${note})`.slice(0, 300), null, 'admin:' + by);
  return { ...out, game };
}

/**
 * An admin removes a game (audit H6): `refund` 1 refunds every paid purchase, by the removal refund job. A game taken down
 * before and sold again since (a fixed version came back) still has that takedown's window, which bounds the job: its new
 * buyers were never refunded (review 2026-12-19 B2). Removing it with refunds widens the window to every purchase up to
 * now; the category stays (the takedown happened: src/cleanup.ts keeps its files, a suspended buyer is not refunded).
 */
export async function markRemoved(env: Env, gameId: string, reason: string, refund: 0 | 1, at = now()): Promise<void> {
  await bumpDisposition(env, gameId);
  await env.DB.prepare(`UPDATE projects SET status = 'removed', removed_reason = ?1, removal_refunds = ?2, updated_at = ?3,
      removal_refund_since = CASE WHEN ?2 = 1 AND takedown_category IS NOT NULL AND status != 'removed' THEN NULL ELSE removal_refund_since END,
      takedown_at = CASE WHEN ?2 = 1 AND takedown_category IS NOT NULL AND status != 'removed' THEN ?3 ELSE takedown_at END WHERE id = ?4`)
    .bind(reason, refund, at, gameId).run();
  await endGameSessions(env, gameId, at).catch((e) => console.error('remove: ending sessions failed', gameId, String(e)));
}
