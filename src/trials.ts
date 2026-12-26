// Free trials for paid games. The creator sets a number of minutes; a signed-in player who has not bought the game
// may play that long, in total, before the game asks them to buy it.
//
// Enforced on the server:
//  - the allowance is kept per account (play always needs a signed-in player), so reloading, clearing the browser,
//    another browser or another device all draw from the same minutes;
//  - time is wall-clock time while the game is open, by the server's clock, charged at each check-in of the page showing
//    the game and at each heartbeat of the game (whichever comes; neither can stretch it, see trialOpenStmts); every trial
//    session also costs at least TRIAL_MIN_CHARGE_S up front, so reloading over and over (or blocking heartbeats)
//    cannot stretch the trial;
//  - a trial play token expires when the remaining time runs out, so the game document cannot be reopened and the
//    platform services (saves, leaderboards, rooms) refuse it once the trial is over;
//  - no new trial session starts once the minutes are used;
//  - only an account whose email is confirmed (users.email_verified_at) starts one (2026-12-09), so a throwaway address
//    that never received our mail cannot open a fresh trial; see emailConfirmed.
import { deletedAbuseMatch } from './account';
import { AppError, type Env, type Project } from './env';
import type { Settings } from './settings';
import { now, rid } from './util';

export const TRIAL_MIN_CHARGE_S = 30;
const ABUSE_COOLDOWN_MS = 30 * 86400_000;

export interface TrialState {
  minutes: number;
  used_seconds: number;
  remaining_seconds: number;
  over: boolean;
  play_id?: string;
  started_at?: number;
  trial_until?: number;
  resumed?: boolean;
}
export interface BeginTrialOptions {
  launchKey?: string | null;
  playId?: string;
  version?: number;
  loginId?: string | null;
  ua?: string | null;
  now?: number;
}
export function cleanLaunchKey(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return /^[a-zA-Z0-9_-]{8,80}$/.test(s) ? s : null;
}

/** Whether this account has confirmed its email: the condition for starting a free trial. */
export async function emailConfirmed(env: Env, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare('SELECT email_verified_at FROM users WHERE id = ?').bind(userId).first<{ email_verified_at: number | null }>())?.email_verified_at;
}

/** The trial a game offers right now, in minutes (0 when it offers none). */
export function trialMinutes(p: Pick<Project, 'price_cents' | 'trial_minutes'>, s: Settings): number {
  if (!s.trials_enabled || !(p.price_cents > 0)) return 0;
  return Math.max(0, Math.min(Number(p.trial_minutes) || 0, s.trial_max_minutes));
}

export async function trialState(env: Env, p: Project, s: Settings, userId: string | null): Promise<TrialState | null> {
  const minutes = trialMinutes(p, s);
  if (!minutes) return null;
  const used = userId ? (await env.DB.prepare('SELECT seconds FROM trials WHERE project_id = ? AND user_id = ?').bind(p.id, userId).first<{ seconds: number }>())?.seconds || 0 : 0;
  const remaining = Math.max(0, minutes * 60 - used);
  return { minutes, used_seconds: used, remaining_seconds: remaining, over: remaining <= 0 };
}

/** Starts a trial session: charges the minimum up front and returns what is left after it.
 *  When `launchKey` is supplied, binds the up-front deduction and play session ID in `trial_launches` so retries after
 *  dropped responses or failed play-row inserts recover the same session without charging twice. */
export async function beginTrial(env: Env, p: Project, s: Settings, userId: string, opts: BeginTrialOptions = {}): Promise<TrialState> {
  const minutes = trialMinutes(p, s);
  if (!minutes) throw new AppError(402, 'Buy this game to play it.', 'purchase_required');
  if (!(await emailConfirmed(env, userId))) throw new AppError(403, 'Confirm your email to start the free trial.', 'email_unverified');
  const t = opts.now ?? now();
  const abuse = await deletedAbuseMatch(env, { userId });
  if (abuse?.ban_flag) throw new AppError(403, 'Free trials are not available on this account.', 'abuse_blocked');
  if (abuse?.deleted_at != null && abuse.deleted_at > t - ABUSE_COOLDOWN_MS) {
    throw new AppError(409, 'Free trials are not available because an earlier account with your details was recently closed.', 'deleted_account_cooldown');
  }
  const limit = minutes * 60;
  const key = cleanLaunchKey(opts.launchKey);
  type LaunchRow = { play_id: string; remaining_seconds: number; started_at: number; trial_until: number };

  const settleOpenPlays = async (excludePlayId?: string) => {
    const openPlays = (await env.DB.prepare(
      `SELECT pl.id, pl.project_id, pl.user_id, pl.started_at, pl.trial_seconds,
              COALESCE(pl.trial_until, tl.trial_until) AS trial_until
       FROM plays pl
       LEFT JOIN trial_launches tl ON tl.play_id = pl.id
       WHERE pl.project_id = ? AND pl.user_id = ? AND pl.trial = 1 AND pl.closed = 0`,
    ).bind(p.id, userId).all<{ id: string; project_id: string; user_id: string; started_at: number; trial_seconds: number; trial_until: number | null }>()).results;
    const stmts: D1PreparedStatement[] = [];
    for (const op of openPlays) {
      if (excludePlayId && op.id === excludePlayId && (op.trial_until == null || op.trial_until > t)) continue;
      if (op.trial_until != null) stmts.push(...trialOpenStmts(env.DB, op, t, op.trial_until));
      stmts.push(env.DB.prepare('UPDATE plays SET closed = 1 WHERE id = ? AND closed = 0').bind(op.id));
    }
    if (stmts.length) await env.DB.batch(stmts);
  };

  if (key) {
    const existing = await env.DB.prepare(
      'SELECT play_id, remaining_seconds, started_at, trial_until FROM trial_launches WHERE project_id = ? AND user_id = ? AND launch_key = ?',
    ).bind(p.id, userId, key).first<LaunchRow>();
    if (existing) {
      await settleOpenPlays(existing.play_id);
      const pl = await env.DB.prepare('SELECT closed FROM plays WHERE id = ?').bind(existing.play_id).first<{ closed: number }>();
      // the same launch again (a retry after a lost answer) of a session its page had closed: it was open all along by
      // the clock, so charge it up to now BEFORE checking whether the trial is exhausted (A084 F1 edge bug)
      if (pl?.closed) await chargeTrialUse(env.DB, existing.play_id, p.id, t, existing.trial_until);
      const st = (await trialState(env, p, s, userId))!;
      const left = Math.max(0, Math.ceil((existing.trial_until - t) / 1000));
      const elapsed = Math.max(0, Math.floor((t - existing.started_at) / 1000));
      // The up-front TRIAL_MIN_CHARGE_S charge is already part of this launch's allowance; once elapsed >= TRIAL_MIN_CHARGE_S,
      // remaining time is capped strictly by Math.min(left, st.remaining_seconds).
      const remaining = Math.min(left, st.remaining_seconds + Math.max(0, TRIAL_MIN_CHARGE_S - elapsed));
      if (left <= 0 || remaining <= 0 || (pl?.closed && st.over)) {
        throw new AppError(402, `Your ${st.minutes}-minute free trial is used up. Buy the game to keep playing.`, 'trial_over');
      }
      const capUntil = Math.min(existing.trial_until, t + remaining * 1000);
      if (pl?.closed) {
        await env.DB.prepare('UPDATE plays SET closed = 0, trial_until = MIN(COALESCE(trial_until, ?1), ?1) WHERE id = ?2').bind(capUntil, existing.play_id).run();
      }
      return { ...st, remaining_seconds: remaining, over: false, play_id: existing.play_id, started_at: existing.started_at, trial_until: capUntil, resumed: true };
    }
    await settleOpenPlays();
    const st = (await trialState(env, p, s, userId))!;
    if (st.over) throw new AppError(402, `Your ${st.minutes}-minute free trial is used up. Buy the game to keep playing.`, 'trial_over');
    const playId = opts.playId || ('ps_' + rid(16));
    const version = Number(opts.version ?? p.live_version ?? 0) || 0;
    const loginId = opts.loginId ?? null;
    const ua = opts.ua ?? null;
    // Atomically charge TRIAL_MIN_CHARGE_S (only if launch_key has not been claimed and seconds < limit)
    // and bind the play_id + remaining_seconds in trial_launches using SQLite changes() in the same batch.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO trials (project_id, user_id, seconds, sessions, started_at, last_at)
         SELECT ?1, ?2, ?3, 1, ?4, ?4
         WHERE NOT EXISTS (SELECT 1 FROM trial_launches WHERE project_id = ?1 AND user_id = ?2 AND launch_key = ?5)
         ON CONFLICT(project_id, user_id) DO UPDATE
           SET seconds = seconds + excluded.seconds, sessions = sessions + 1, last_at = excluded.last_at
           WHERE trials.seconds < ?6
             AND NOT EXISTS (SELECT 1 FROM trial_launches WHERE project_id = ?1 AND user_id = ?2 AND launch_key = ?5)`,
      ).bind(p.id, userId, TRIAL_MIN_CHARGE_S, t, key, limit),
      env.DB.prepare(
        `INSERT OR IGNORE INTO trial_launches
           (project_id, user_id, launch_key, play_id, version, remaining_seconds, started_at, trial_until, login_id, ua)
         SELECT ?1, ?2, ?3, ?4, ?5,
                MAX(0, ?6 - (tr.seconds - ?7)),
                ?8,
                ?8 + MAX(0, ?6 - (tr.seconds - ?7)) * 1000,
                ?9, ?10
         FROM trials tr
         WHERE tr.project_id = ?1 AND tr.user_id = ?2 AND changes() > 0`,
      ).bind(p.id, userId, key, playId, version, limit, TRIAL_MIN_CHARGE_S, t, loginId, ua),
    ]);
    const bound = await env.DB.prepare(
      'SELECT play_id, remaining_seconds, started_at, trial_until FROM trial_launches WHERE project_id = ? AND user_id = ? AND launch_key = ?',
    ).bind(p.id, userId, key).first<LaunchRow>();
    if (!bound) throw new AppError(402, `Your ${st.minutes}-minute free trial is used up. Buy the game to keep playing.`, 'trial_over');
    const curUsed = (await env.DB.prepare('SELECT seconds FROM trials WHERE project_id = ? AND user_id = ?').bind(p.id, userId).first<{ seconds: number }>())?.seconds || 0;
    const left = Math.max(0, Math.ceil((bound.trial_until - t) / 1000));
    return {
      ...st,
      used_seconds: Math.min(limit, curUsed),
      remaining_seconds: left,
      over: false,
      play_id: bound.play_id,
      started_at: bound.started_at,
      trial_until: bound.trial_until,
      resumed: bound.play_id !== playId,
    };
  }

  await settleOpenPlays();
  const st = (await trialState(env, p, s, userId))!;
  if (st.over) throw new AppError(402, `Your ${st.minutes}-minute free trial is used up. Buy the game to keep playing.`, 'trial_over');
  // Checked and charged in one statement, so sessions started at the same moment cannot all pass on the same last seconds.
  const row = await env.DB.prepare(`INSERT INTO trials (project_id, user_id, seconds, sessions, started_at, last_at) VALUES (?1, ?2, ?3, 1, ?4, ?4)
      ON CONFLICT(project_id, user_id) DO UPDATE SET seconds = seconds + excluded.seconds, sessions = sessions + 1, last_at = excluded.last_at WHERE trials.seconds < ?5
      RETURNING seconds`).bind(p.id, userId, TRIAL_MIN_CHARGE_S, t, limit).first<{ seconds: number }>();
  if (!row) throw new AppError(402, `Your ${st.minutes}-minute free trial is used up. Buy the game to keep playing.`, 'trial_over');
  // The session may stay open for the time that was left; the up-front charge is part of that time, not on top of it.
  const before = row.seconds - TRIAL_MIN_CHARGE_S;
  return { ...st, used_seconds: Math.min(limit, row.seconds), remaining_seconds: Math.max(0, limit - before), over: false };
}

/** Extra seconds to add to the allowance after a heartbeat moved a trial session from `before` to `after` open seconds. */
export const trialCharge = (before: number, after: number) => Math.max(0, after - TRIAL_MIN_CHARGE_S) - Math.max(0, before - TRIAL_MIN_CHARGE_S);

/**
 * Charges a free-trial session for the wall-clock time it has been open, by the server's clock: from when the platform
 * started it to `t`, never past `until` (when the session's time runs out). Called from the game's heartbeat and from the
 * store page's check-ins, so the trial is used up even if the game stops sending heartbeats. Guarded on the value read,
 * so two calls at once charge the time once.
 */
export function trialOpenStmts(db: D1Database, play: { id: string; project_id: string; user_id: string; started_at: number; trial_seconds: number }, t: number, until: number): D1PreparedStatement[] {
  const end = Math.max(play.started_at, Math.min(t, until));
  const open = Math.max(play.trial_seconds, Math.round((end - play.started_at) / 1000)), extra = trialCharge(play.trial_seconds, open);
  if (open === play.trial_seconds) return [];
  return [
    ...(extra ? [db.prepare('UPDATE trials SET seconds = seconds + ?1, last_at = ?2 WHERE project_id = ?3 AND user_id = ?4 AND (SELECT trial_seconds FROM plays WHERE id = ?5) = ?6')
      .bind(extra, t, play.project_id, play.user_id, play.id, play.trial_seconds)] : []),
    db.prepare('UPDATE plays SET trial_seconds = ?1 WHERE id = ?2 AND trial_seconds = ?3').bind(open, play.id, play.trial_seconds),
  ];
}

/**
 * Charges a free-trial session for being used after it was closed (review 2026-12-20 F1): a call, a room or a match still
 * running on it proves the game was open until `t`, so it is charged up to then (never past its own end). Nothing for a
 * session that is not a trial of this game; guarded like trialOpenStmts, so two at once charge the time once.
 */
export async function chargeTrialUse(db: D1Database, playId: string, projectId: string, t: number, fallbackUntil?: number): Promise<void> {
  const play = await db.prepare('SELECT id, project_id, user_id, started_at, trial_seconds, trial_until FROM plays WHERE id = ? AND project_id = ? AND trial = 1')
    .bind(playId, projectId).first<{ id: string; project_id: string; user_id: string; started_at: number; trial_seconds: number; trial_until: number | null }>();
  const until = play?.trial_until ?? fallbackUntil;
  if (!play || until == null) return;
  const stmts = trialOpenStmts(db, play, t, until);
  if (stmts.length) await db.batch(stmts);
}
