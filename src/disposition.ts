// Platform decisions about a game that must win over work already in flight (review 2026-12-20 H2, H3).
import type { Env } from './env';
import { now } from './util';

/** Marks that the platform made a decision about the game (takedown, removal, taking it offline, a copyright hold): a
 *  publish job whose gate passed before it no longer switches the game live (src/go-live.ts switchLive, fence). */
export const bumpDispositionStmt = (env: Env, pid: string) =>
  env.DB.prepare('UPDATE projects SET disposition_gen = COALESCE(disposition_gen, 0) + 1 WHERE id = ?').bind(pid);
export async function bumpDisposition(env: Env, pid: string): Promise<void> { await bumpDispositionStmt(env, pid).run(); }

/**
 * A game was removed or its access disabled: every player clock holding an open session of it confirms the session on the
 * next heartbeat instead of up to a minute later (src/clock-do.ts recheck), and the session binding then refuses it
 * (src/session-binding.js), so games that were already open stop saving at once (review 2026-12-20 H3).
 */
export async function endGameSessions(env: Env, pid: string, at = now()): Promise<number> {
  if (!env.PLAY_CLOCK) return 0;
  const rows = (await env.DB.prepare("SELECT DISTINCT user_id FROM plays WHERE project_id = ? AND kind != 'verify' AND COALESCE(last_beat_at, started_at) > ? LIMIT 2000")
    .bind(pid, at - 2 * 3600_000).all<{ user_id: string }>()).results;
  if (!rows.length) return 0;
  const { playClock } = await import('./clock-do');
  await Promise.all(rows.map((r) => playClock(env, r.user_id).recheck(pid).catch(() => {})));
  return rows.length;
}
