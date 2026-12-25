// Independent & internal jam judge helpers shared by the judge-facing API (/api/jams/:slug/judge/*).
// Reuses the exact roster, impersonation, conflict-of-interest, criteria, and entered_by rules as src/routes/admin.ts.
import { AppError, bad, notFound } from './env';
import { media } from './services/games';
import { now, parseJson } from './util';

export interface JamJudgeRow {
  jam_id: string;
  user_id: string;
  is_independent: number;
  added_by: string;
  added_at: number;
}

export interface JamJudgeEntry {
  project_id: string;
  slug: string;
  title: string;
  tagline: string | null;
  author: string;
  cover: string | null;
  price_cents: number;
  locked_version: number | null;
  submitted_at: number;
  has_conflict: boolean;
}

/** The judge of a jury score or ranking is always the signed-in user: nobody can score in another judge's name. */
export function actingJudge(meId: string, raw: unknown): string {
  const named = raw == null ? '' : String(raw).trim();
  if (named && named !== meId) {
    throw new AppError(403, 'Scores and rankings can only be entered by the judge themselves.', 'not_this_judge');
  }
  return meId;
}

export async function findJamJudge(db: D1Database, jamId: string, userId: string): Promise<JamJudgeRow | null> {
  return db
    .prepare('SELECT jam_id, user_id, is_independent, added_by, added_at FROM jam_judges WHERE jam_id = ? AND user_id = ? LIMIT 1')
    .bind(jamId, userId)
    .first<JamJudgeRow>();
}

export async function assertJamJudge(db: D1Database, jamId: string, userId: string): Promise<{ is_independent: boolean; added_at: number }> {
  const row = await findJamJudge(db, jamId, userId);
  if (!row) throw new AppError(403, "Judge must be on this jam's official judge roster.", 'not_a_judge');
  return { is_independent: !!row.is_independent, added_at: row.added_at };
}

function entryHasConflict(
  entry: { user_id: string; owner_id: string; locked_members_json: string | null },
  isMember: boolean,
  judgeId: string,
): boolean {
  const locked = parseJson<unknown>(entry.locked_members_json, []);
  const lockedList = Array.isArray(locked) ? locked : [];
  return entry.owner_id === judgeId || entry.user_id === judgeId || isMember || lockedList.includes(judgeId);
}

/**
 * Returns the judging workspace data for a single signed-in judge on the event's roster.
 * Never returns other judges' scores or rankings so judging stays independent.
 */
export async function getJudgeView(
  db: D1Database,
  jam: { id: string; results_status?: string | null; results_frozen_at?: number | null },
  meId: string,
  origin: string,
) {
  const judge = await assertJamJudge(db, jam.id, meId);
  const [entriesRes, scoresRes, rankingsRes] = await Promise.all([
    db
      .prepare(
        `SELECT e.project_id, e.user_id, e.locked_version, e.locked_members_json, e.submitted_at,
                p.slug, p.title, p.tagline, p.cover_key, p.price_cents, p.owner_id,
                u.name AS author,
                EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = e.project_id AND m.user_id = ?) AS is_member
         FROM jam_entries e
         JOIN projects p ON p.id = e.project_id
         LEFT JOIN users u ON u.id = p.owner_id
         WHERE e.jam_id = ? AND e.disqualified_at IS NULL
         ORDER BY e.submitted_at ASC`,
      )
      .bind(meId, jam.id)
      .all<Record<string, any>>(),
    db
      .prepare(
        `SELECT project_id, criterion, score, note, at
         FROM jam_jury_scores
         WHERE jam_id = ? AND judge_id = ?
         ORDER BY at DESC`,
      )
      .bind(jam.id, meId)
      .all<{ project_id: string; criterion: string; score: number; note: string | null; at: number }>(),
    db
      .prepare(
        `SELECT batch_id, project_id, rank_pos, note, at
         FROM jam_jury_rankings
         WHERE jam_id = ? AND judge_id = ?
         ORDER BY batch_id ASC, rank_pos ASC`,
      )
      .bind(jam.id, meId)
      .all<{ batch_id: string; project_id: string; rank_pos: number; note: string | null; at: number }>(),
  ]);

  const entries: JamJudgeEntry[] = entriesRes.results.map((r) => ({
    project_id: r.project_id,
    slug: r.slug,
    title: r.title,
    tagline: r.tagline ?? null,
    author: r.author || r.owner_id,
    cover: media(origin, r.cover_key ?? null),
    price_cents: Number(r.price_cents) || 0,
    locked_version: r.locked_version ?? null,
    submitted_at: r.submitted_at,
    has_conflict: entryHasConflict(
      { user_id: r.user_id, owner_id: r.owner_id, locked_members_json: r.locked_members_json ?? null },
      !!r.is_member,
      meId,
    ),
  }));

  const myScoresMap = new Map<string, { project_id: string; scores: Record<string, number>; note: string | null; at: number }>();
  for (const s of scoresRes.results) {
    let rec = myScoresMap.get(s.project_id);
    if (!rec) {
      rec = { project_id: s.project_id, scores: {}, note: s.note ?? null, at: s.at };
      myScoresMap.set(s.project_id, rec);
    }
    rec.scores[s.criterion] = Number(s.score);
    if (s.at > rec.at) {
      rec.at = s.at;
      rec.note = s.note ?? null;
    }
  }

  const myRankingsMap = new Map<string, { batch_id: string; round: 1 | 2; order: string[]; note: string | null; at: number }>();
  for (const r of rankingsRes.results) {
    let rec = myRankingsMap.get(r.batch_id);
    if (!rec) {
      rec = {
        batch_id: r.batch_id,
        round: /^(r2|round2|final)[:_-]/i.test(r.batch_id) ? 2 : 1,
        order: [],
        note: r.note ?? null,
        at: r.at,
      };
      myRankingsMap.set(r.batch_id, rec);
    }
    rec.order.push(r.project_id);
    if (r.at > rec.at) {
      rec.at = r.at;
      rec.note = r.note ?? null;
    }
  }

  const frozen = jam.results_status === 'frozen';
  return {
    judge: { user_id: meId, is_independent: judge.is_independent, added_at: judge.added_at },
    entries,
    my_scores: [...myScoresMap.values()],
    my_rankings: [...myRankingsMap.values()],
    frozen,
    results_status: jam.results_status || 'open',
    results_frozen_at: jam.results_frozen_at ?? null,
  };
}

export async function saveJuryScore(
  db: D1Database,
  jam: { id: string; criteria?: string; results_status?: string | null },
  meId: string,
  b: { judge_id?: unknown; project_id?: unknown; scores?: unknown; note?: unknown; comment?: unknown },
  t = now(),
): Promise<void> {
  const judgeId = actingJudge(meId, b.judge_id);
  await assertJamJudge(db, jam.id, judgeId);
  if (jam.results_status === 'frozen') {
    throw new AppError(409, 'Cannot submit jury scores after results are frozen.', 'results_frozen');
  }
  const projectId = String(b.project_id || '').trim();
  if (!projectId) throw bad('project_id is required.');
  const entry = await db
    .prepare(
      `SELECT e.user_id, e.locked_members_json, p.owner_id
       FROM jam_entries e JOIN projects p ON p.id = e.project_id
       WHERE e.jam_id = ? AND e.project_id = ? AND e.disqualified_at IS NULL`,
    )
    .bind(jam.id, projectId)
    .first<{ user_id: string; locked_members_json: string | null; owner_id: string }>();
  if (!entry) throw notFound('Active jam entry not found.');
  const isMember = !!(await db
    .prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1')
    .bind(projectId, judgeId)
    .first());
  if (entryHasConflict(entry, isMember, judgeId)) {
    throw new AppError(403, 'A judge cannot score a project they own or collaborate on.', 'conflict_of_interest');
  }
  const scoresObj = b.scores && typeof b.scores === 'object' && !Array.isArray(b.scores) ? (b.scores as Record<string, unknown>) : null;
  if (!scoresObj) throw bad('scores object is required.');
  const pairs: [string, number][] = [];
  const jamCriteria = parseJson<string[]>(jam.criteria, []);
  for (const [k, raw] of Object.entries(scoresObj)) {
    const crit = String(k || '').trim().slice(0, 60);
    if (jamCriteria.length && !jamCriteria.includes(crit)) {
      throw bad(`Unknown criterion for this event: ${crit || 'empty'}.`);
    }
    const val = Math.round(Number(raw));
    if (!crit || !Number.isInteger(val) || val < 1 || val > 5) {
      throw bad(`Each criterion score must be an integer from 1 to 5 (invalid: ${crit || 'empty'}).`);
    }
    pairs.push([crit, val]);
  }
  if (!pairs.length) throw bad('Provide at least one criterion score.');
  const note = String(b.note ?? b.comment ?? '').trim().slice(0, 1000) || null;
  await db.batch(
    pairs.map(([crit, val]) =>
      db
        .prepare(
          `INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, note, at, entered_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (jam_id, project_id, judge_id, criterion)
           DO UPDATE SET score = excluded.score, note = excluded.note, at = excluded.at, entered_by = excluded.entered_by`,
        )
        .bind(jam.id, projectId, judgeId, crit, val, note, t, meId),
    ),
  );
}

export async function saveJuryRanking(
  db: D1Database,
  jam: { id: string; results_status?: string | null },
  meId: string,
  b: { judge_id?: unknown; batch_id?: unknown; round?: unknown; order?: unknown; note?: unknown; comment?: unknown },
  t = now(),
): Promise<{ batch_id: string; count: number }> {
  const judgeId = actingJudge(meId, b.judge_id);
  await assertJamJudge(db, jam.id, judgeId);
  if (jam.results_status === 'frozen') {
    throw new AppError(409, 'Cannot submit jury rankings after results are frozen.', 'results_frozen');
  }
  const rawBatch = String(b.batch_id || '').trim().slice(0, 64);
  if (!rawBatch) throw bad('batch_id is required.');
  const roundNum = b.round != null ? Number(b.round) : null;
  if (roundNum !== null && roundNum !== 1 && roundNum !== 2) throw bad('round must be 1 or 2.');
  const batchId = roundNum === 2 && !/^(r2|round2|final)[:_-]/i.test(rawBatch) ? `r2:${rawBatch}`.slice(0, 64) : rawBatch;
  if (!Array.isArray(b.order)) throw bad('order must be an array of project IDs.');
  const order: string[] = b.order.map((x: unknown) => String(x || '').trim()).filter(Boolean);
  if (order.length < 2 || new Set(order).size !== order.length) {
    throw bad('order must list at least 2 distinct project IDs.');
  }
  const CHUNK = 80;
  const validSet = new Set<string>();
  for (let i = 0; i < order.length; i += CHUNK) {
    const chunk = order.slice(i, i + CHUNK);
    const rows = (
      await db
        .prepare(
          `SELECT project_id FROM jam_entries
           WHERE jam_id = ? AND disqualified_at IS NULL AND project_id IN (${chunk.map(() => '?').join(',')})`,
        )
        .bind(jam.id, ...chunk)
        .all<{ project_id: string }>()
    ).results;
    for (const r of rows) validSet.add(r.project_id);
  }
  const missing = order.filter((pid) => !validSet.has(pid));
  if (missing.length) throw bad(`Unknown or disqualified jam entries in order: ${missing.join(', ')}.`);
  const conflicts: { project_id: string }[] = [];
  for (let i = 0; i < order.length; i += CHUNK) {
    const chunk = order.slice(i, i + CHUNK);
    const rows = (
      await db
        .prepare(
          `SELECT e.project_id, e.user_id, e.locked_members_json, p.owner_id,
                  EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = e.project_id AND m.user_id = ?) AS member
           FROM jam_entries e JOIN projects p ON p.id = e.project_id
           WHERE e.jam_id = ? AND e.project_id IN (${chunk.map(() => '?').join(',')})`,
        )
        .bind(judgeId, jam.id, ...chunk)
        .all<{ project_id: string; user_id: string; locked_members_json: string | null; owner_id: string; member: number }>()
    ).results;
    for (const r of rows) if (entryHasConflict(r, !!r.member, judgeId)) conflicts.push(r);
  }
  if (conflicts.length) {
    throw new AppError(403, 'A judge cannot rank a project they own or collaborate on.', 'conflict_of_interest');
  }
  const note = String(b.note ?? b.comment ?? '').trim().slice(0, 1000) || null;
  const rankedJson = JSON.stringify(order.map((pid, idx) => ({ pid, rank: idx + 1 })));
  await db.batch([
    db.prepare('DELETE FROM jam_jury_rankings WHERE jam_id = ? AND batch_id = ? AND judge_id = ?').bind(jam.id, batchId, judgeId),
    db
      .prepare(
        `INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, note, at, entered_by)
         SELECT ?1, ?2, ?3, CAST(json_extract(value, '$.pid') AS TEXT), CAST(json_extract(value, '$.rank') AS INTEGER), ?4, ?5, ?6
         FROM json_each(?7)`,
      )
      .bind(jam.id, batchId, judgeId, note, t, meId, rankedJson),
  ]);
  return { batch_id: batchId, count: order.length };
}
