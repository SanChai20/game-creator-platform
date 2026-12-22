// Keeps hosting within its limits (security review, finding 3). Every project can hold two game Workers and every
// version keeps a full copy of its files, and a standard Workers account allows 500 Workers in all. Run from the daily
// scheduled handler, a few at a time.
//   - A preview Worker that nobody opened and nothing deployed for IDLE_DAYS is deleted. game_workers.idle_at marks it,
//     so the runtime rollout leaves it alone, and the next preview launch deploys it again (ensurePreview).
//   - The files of old versions are deleted: everything but the live and preview versions, the newest KEEP_VERSIONS,
//     versions that were live in the last LIVE_KEEP_DAYS (what a rollback may go back to), the one live before the
//     current one, and the versions a Game Jam froze (src/game-host.ts lockedJamVersion serves them).
//     versions.purged_at marks them, and publishing or rolling back to one is refused with a clear message.
import type { Env, Project } from './env';
import { deployGame, undeployGame, waitHealthy } from './deploy';
import { getVersion } from './projects';
import { now } from './util';
import { CATEGORIES } from './takedown';

export const IDLE_DAYS = 14, KEEP_VERSIONS = 5, VERSION_MIN_AGE_DAYS = 30, LIVE_KEEP_DAYS = 90;
const DAY = 86400000;

export async function retireIdlePreviews(env: Env, max = 20): Promise<string[]> {
  const t = now(), before = t - IDLE_DAYS * DAY;
  const rows = await env.DB.prepare(`SELECT w.project_id FROM game_workers w
    WHERE w.env = 'preview' AND w.idle_at IS NULL AND w.deployed_at < ?1
      AND NOT EXISTS (SELECT 1 FROM plays pl WHERE pl.project_id = w.project_id AND pl.env = 'preview' AND pl.kind != 'verify' AND pl.started_at >= ?1)
    LIMIT ?2`).bind(before, max).all<{ project_id: string }>();
  const out: string[] = [];
  for (const r of rows.results) {
    try {
      await undeployGame(env, r.project_id, 'preview');
      await env.DB.prepare("UPDATE game_workers SET idle_at = ? WHERE project_id = ? AND env = 'preview'").bind(t, r.project_id).run();
      out.push(r.project_id);
    } catch (e) { console.error('retiring idle preview failed', r.project_id, e); }
  }
  if (out.length) console.log(JSON.stringify({ idle_previews_retired: out }));
  return out;
}

/** Before a preview is opened: a preview Worker removed for being idle is deployed again first. */
export async function ensurePreview(env: Env, origin: string, p: Project): Promise<void> {
  if (!p.preview_version) return;
  const row = await env.DB.prepare("SELECT idle_at FROM game_workers WHERE project_id = ? AND env = 'preview'").bind(p.id).first<{ idle_at: number | null }>().catch(() => null);
  if (!row?.idle_at) return;
  const v = await getVersion(env, p.id, p.preview_version);
  if (!v) return;
  const url = await deployGame(env, origin, p, v, 'preview');
  await env.DB.prepare("UPDATE game_workers SET idle_at = NULL WHERE project_id = ? AND env = 'preview'").bind(p.id).run();
  await waitHealthy(env, url, v.n, 30000);
}

export async function purgeOldVersions(env: Env, max = 20): Promise<string[]> {
  const t = now();
  const rows = await env.DB.prepare(`SELECT v.project_id, v.n FROM versions v JOIN projects p ON p.id = v.project_id
    WHERE v.purged_at IS NULL AND v.created_at < ?1
      AND v.n != COALESCE(p.live_version, 0) AND v.n != COALESCE(p.preview_version, 0)
      AND v.n <= p.next_version - 1 - ?2
      AND v.n != COALESCE(p.ws_base, 0)
      -- versions collaboration still needs (src/collab.ts): main's newest, and each open branch's merge base, newest and
      -- the version its workspace is based on, since merges and updates read their files
      AND v.n != COALESCE((SELECT MAX(x.n) FROM versions x WHERE x.project_id = v.project_id AND x.branch IS NULL), 0)
      AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.project_id = v.project_id AND b.status = 'open'
        AND v.n IN (COALESCE(b.base_version, 0), COALESCE(b.head_version, 0), COALESCE(b.ws_base, 0)))
      -- published_at is when a version last STARTED being live. It stopped at the earliest when the next one was
      -- published, so the last LIVE_KEEP_DAYS count from there (review 2026-12-22: a version live for 100 days lost its
      -- files the night after it was replaced). A version nothing replaced yet, and the one the latest replaced, stay.
      AND (v.published_at IS NULL OR (
        (SELECT MIN(x.published_at) FROM versions x WHERE x.project_id = v.project_id AND x.published_at > v.published_at) < ?3
        AND (SELECT COUNT(*) FROM versions x WHERE x.project_id = v.project_id AND x.published_at > v.published_at) > 1))
      AND NOT EXISTS (SELECT 1 FROM jam_entries e JOIN jams j ON j.id = e.jam_id WHERE e.project_id = v.project_id
        AND ((v.n IN (COALESCE(e.locked_version, 0), COALESCE(e.version, 0)) AND COALESCE(j.voting_ends_at, j.ends_at) > ?3)
          -- an official jam's page plays the frozen version for as long as the jam is up (lockedJamVersion)
          OR (v.n = e.locked_version AND e.disqualified_at IS NULL AND j.status = 'active' AND j.kind = 'jam' AND j.featured = 1)))
      AND v.status NOT IN ('queued', 'deploying', 'verifying') AND (v.review IS NULL OR v.review != 'pending') AND (v.orig_review IS NULL OR v.orig_review != 'pending')
    ORDER BY v.created_at LIMIT ?4`).bind(t - VERSION_MIN_AGE_DAYS * DAY, KEEP_VERSIONS, t - LIVE_KEEP_DAYS * DAY, max).all<{ project_id: string; n: number }>();
  const out: string[] = [];
  for (const r of rows.results) {
    try {
      // the version's files, and the player copies served in their place (src/player-build.js)
      for (const prefix of [`v/${r.project_id}/${r.n}/`, `pv/${r.project_id}/${r.n}/`]) {
        let cursor: string | undefined;
        do {
          const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
          if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
      await env.DB.prepare('UPDATE versions SET purged_at = ? WHERE project_id = ? AND n = ?').bind(t, r.project_id, r.n).run();
      out.push(`${r.project_id}/${r.n}`);
    } catch (e) { console.error('purging version failed', r.project_id, r.n, e); }
  }
  if (out.length) console.log(JSON.stringify({ versions_purged: out }));
  return out;
}

export const REMOVED_DATA_DAYS = 30;

/** Deletes every R2 object under `prefix` in batches of 1000. */
export async function deletePrefix(env: Env, prefix: string): Promise<number> {
  if (!env.FILES) return 0;
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await env.FILES.list({ prefix, cursor, limit: 1000 });
    if (page.objects.length) {
      await env.FILES.delete(page.objects.map((o) => o.key));
      removed += page.objects.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return removed;
}

async function deleteGameR2(env: Env, gameId: string): Promise<void> {
  if (!env.FILES) return;
  try {
    const clips = (await env.DB.prepare('SELECT r2_key FROM clips WHERE project_id = ?').bind(gameId).all<{ r2_key: string }>()).results;
    const keys = clips.map((c) => c.r2_key).filter(Boolean);
    for (let i = 0; i < keys.length; i += 1000) await env.FILES.delete(keys.slice(i, i + 1000)).catch(() => {});
  } catch { /* clips table absent in minimal unit test schemas */ }
  for (const prefix of [
    `v/${gameId}/`,
    `pv/${gameId}/`,
    `ws/${gameId}/`,
    `ws/${gameId}~`,
    `covers/${gameId}-`,
    `shots/${gameId}/`,
    `feedback/${gameId}/`,
  ]) {
    await deletePrefix(env, prefix).catch((e) => console.error('R2 prefix delete failed', prefix, e));
  }
}

/** Permanently deletes all R2 artifacts and non-financial D1 child rows for a deleted/removed game. */
export async function forgetGame(env: Env, gameId: string): Promise<void> {
  for (const e of ['live', 'preview'] as const) {
    try { await undeployGame(env, gameId, e); } catch { /* already undeployed or unconfigured */ }
  }
  await deleteGameR2(env, gameId);
  const db = env.DB;
  const branchPat = `${gameId}~%`;
  // FK-safe order (deepest child rows first); runs resiliently so optional/missing tables in partial test schemas never abort cleanup.
  const stmts: D1PreparedStatement[] = [
    db.prepare('DELETE FROM watch_tickets WHERE game_id = ?').bind(gameId),
    db.prepare('DELETE FROM clip_reports WHERE clip_id IN (SELECT id FROM clips WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM clips WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM level_plays WHERE level_id IN (SELECT id FROM levels WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM level_reports WHERE level_id IN (SELECT id FROM levels WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM levels WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM board_reports WHERE post_id IN (SELECT id FROM board_posts WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM board_posts WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM review_translations WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM review_replies WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM reviews WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM change_reviews WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM change_requests WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM branches WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM ws_locks WHERE ws = ? OR ws LIKE ?').bind(gameId, branchPat),
    db.prepare('DELETE FROM workspace_revs WHERE ws = ? OR ws LIKE ?').bind(gameId, branchPat),
    db.prepare('DELETE FROM files WHERE project_id = ? OR project_id LIKE ?').bind(gameId, branchPat),
    db.prepare('DELETE FROM release_waivers WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM pipeline_jobs WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM versions WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM uploads WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM debug_sessions WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM feedback WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM playtest_testers WHERE playtest_id IN (SELECT id FROM playtests WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM playtests WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM jam_votes WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM jam_entries WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM coupon_uses WHERE coupon_id IN (SELECT id FROM coupons WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM coupon_holds WHERE coupon_id IN (SELECT id FROM coupons WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM coupons WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM bundle_games WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM collection_games WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM devlogs WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_events_daily WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM event_players WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM event_names WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM plays WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_daily WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM client_errors WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_online WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM room_presence WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_workers WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM achievement_unlocks WHERE project_id = ?').bind(gameId),
    db.prepare("DELETE FROM saves WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare("DELETE FROM player_stats WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare("DELETE FROM player_games WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare("DELETE FROM scores WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare("DELETE FROM match_ratings WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare("DELETE FROM boards WHERE project_id IN (?1, ?1 || ':preview')").bind(gameId),
    db.prepare('DELETE FROM match_seats WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM matches WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM library_games WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM wishlists WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM rec_dismissed WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM push_outbox WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_invites WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM friend_shares WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM implementations WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM fp_index WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM id_index WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM fingerprints WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM downloads WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM gift_requests WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM challenge_scores WHERE day IN (SELECT day FROM daily_challenges WHERE project_id = ?)').bind(gameId),
    db.prepare('DELETE FROM daily_challenges WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM weekly_goals WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_skill_i18n WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_skills WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM project_invites WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM project_members WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM storage_requests WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM shelf_requests WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM game_reports WHERE project_id = ?').bind(gameId),
    // (refund_requests are kept: they are the record of each refund and hold back the earnings of one still open,
    // src/payouts.ts CLEARED; review 2026-12-19 D4/E7)
    db.prepare('DELETE FROM trials WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM trial_launches WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM bot_fleets WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM daily_picks WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM events WHERE project_id = ?').bind(gameId),
    db.prepare('DELETE FROM project_audit WHERE project_id = ?').bind(gameId),
  ];
  await eachStmt(stmts);
}

/** How long a game removed for a violation (a takedown_category of src/takedown.ts VIOLATIONS) keeps its stored files:
 *  its versions, cover and screenshots are the evidence for a dispute, chargeback or copyright counter-notice (owner
 *  decision 5, sanchai 2026-12-19). Other removed games lose them after REMOVED_DATA_DAYS. */
export const VIOLATION_FILES_DAYS = 365;
/** SQL (projects): the game was removed for a violation. */
const VIOLATION_REMOVAL = `takedown_category IN (${CATEGORIES.map((c) => `'${c}'`).join(', ')})`;

/** Players' data of games removed from the platform more than REMOVED_DATA_DAYS ago (security review, finding 12; the
 *  privacy policy says so). Until then an admin can still restore the game with its players' progress. Purchases and
 *  refund records stay (review 2026-12-19 D4/E7: deleting an open refund request let its held earnings be withdrawn and
 *  left the buyer unrefunded). The game's stored files go with its players' data, or after VIOLATION_FILES_DAYS for a
 *  game removed for a violation. */
export async function purgeRemovedGameData(env: Env, max = 20): Promise<string[]> {
  const t = now();
  const rows = await env.DB.prepare(`SELECT id, ${VIOLATION_REMOVAL} AS violation FROM projects WHERE status = 'removed' AND updated_at < ?1
    AND (data_purged_at IS NULL OR data_purged_at < updated_at) LIMIT ?2`).bind(t - REMOVED_DATA_DAYS * DAY, max).all<{ id: string; violation: number }>();
  for (const { id, violation } of rows.results) {
    // live data is scoped "<id>", preview data "<id>:preview"
    await env.DB.batch([
      ...['saves', 'player_stats', 'player_games', 'scores', 'match_ratings'].map((tb) => env.DB.prepare(`DELETE FROM ${tb} WHERE project_id IN (?1, ?1 || ':preview')`).bind(id)),
      env.DB.prepare('DELETE FROM library_games WHERE project_id = ?').bind(id),
      env.DB.prepare('UPDATE projects SET data_purged_at = ? WHERE id = ?').bind(t, id),
    ]);
    if (!violation) await purgeGameFiles(env, id, t);
    for (const tb of ['watch_tickets', 'rec_dismissed', 'push_outbox', 'game_invites', 'debug_sessions', 'uploads', 'game_online', 'room_presence', 'project_invites', 'wishlists']) {
      const col = tb === 'watch_tickets' ? 'game_id' : 'project_id';
      await env.DB.prepare(`DELETE FROM ${tb} WHERE ${col} = ?`).bind(id).run().catch(() => {});
    }
    const branchPat = `${id}~%`;
    await env.DB.prepare('DELETE FROM ws_locks WHERE ws = ? OR ws LIKE ?').bind(id, branchPat).run().catch(() => {});
    await env.DB.prepare('DELETE FROM workspace_revs WHERE ws = ? OR ws LIKE ?').bind(id, branchPat).run().catch(() => {});
    await env.DB.prepare('DELETE FROM files WHERE project_id = ? OR project_id LIKE ?').bind(id, branchPat).run().catch(() => {});
  }
  // the stored files of games removed for a violation, a year on
  const kept = await env.DB.prepare(`SELECT id FROM projects WHERE status = 'removed' AND ${VIOLATION_REMOVAL} AND updated_at < ?1
    AND data_purged_at >= updated_at AND (files_purged_at IS NULL OR files_purged_at < updated_at) LIMIT ?2`).bind(t - VIOLATION_FILES_DAYS * DAY, max).all<{ id: string }>();
  for (const { id } of kept.results) await purgeGameFiles(env, id, t);
  return [...rows.results.map((r) => r.id), ...kept.results.map((r) => r.id).filter((id) => !rows.results.some((r) => r.id === id))];
}

async function purgeGameFiles(env: Env, id: string, t: number): Promise<void> {
  await deleteGameR2(env, id).catch(() => {});
  await env.DB.prepare('UPDATE projects SET files_purged_at = ? WHERE id = ?').bind(t, id).run();
}

/** Runs independent statements one by one; every one is tried, and the job fails afterwards if any of them did. */
export async function eachStmt(stmts: D1PreparedStatement[]): Promise<number> {
  const failed: string[] = [];
  let changes = 0;
  for (const st of stmts) {
    try { changes += (await st.run()).meta.changes || 0; }
    catch (e) { failed.push(String((e as Error).message || e).slice(0, 200)); }
  }
  if (failed.length) throw new Error(`${failed.length} of ${stmts.length} cleanup statements failed: ${failed.join('; ')}`);
  return changes;
}
