// Runtime API called from inside games (cross-origin, authenticated by the signed play token):
// the game's heartbeat (started, errors), cloud saves, leaderboards, realtime rooms, and the store used by game server code.
import { LevelError, get as getLevel, levelsOpen, list as listLevels, publish as publishLevel, rate as rateLevel, recordPlay as recordLevelPlay, remove as removeLevel, supportsLevels } from '../levels.js';
import { conditionalStatus, preconditionStatus, readOptions } from '../file-read';
import { Hono, type Context } from 'hono';
import { AppError, bad, type Env } from '../env';
import { dailyFor, recordScore as recordDailyScore } from '../challenges.js';
import { isGuestId, netOf, rateLimit, userById } from '../auth';
import { playKey, storeKey } from '../deploy';
import { getSettings } from '../settings';
import { playClock } from '../clock-do';
import { assertGameDataRoom } from '../db-guard';
import { owns } from '../earnings';
import { TRIAL_MIN_CHARGE_S, chargeTrialUse, trialOpenStmts } from '../trials';
import { clamp, hmacHex, now, readCapped, safeEqual } from '../util';
import { authorizeAndMintWatchTicket, verifyWatchTicket } from '../services/orders';
import { regionHint } from '../placement';
import { cleanRanking, eloChanges, matchRequest } from '../match-making';
import { getProject, getVersion, verKey } from '../projects';
import { TICKET_TTL_S, matchTicketKey, type Seat } from '../matchmaker';
import { newLobbyCode, readLobby, signLobby, type Lobby } from '../lobby';
import { socialHub } from '../social';
import { lobbyData, sendInvite } from './social';
// @ts-ignore plain JS module
import { forGame } from '../presence.js';
// @ts-ignore plain JS module
import { acceptedInvite, listFriends } from '../social-rules.js';
import { botFriends, followCreator, inviteBot } from '../bots';
// @ts-ignore plain JS module
import { DataError, authToken, playerOf, playerSummary, resumeOp, saveOp, scopeOf, serverStoreOp, statOp } from '../player-data.js';
// @ts-ignore plain JS module
import { EventError, trackOp } from '../events.js';
// @ts-ignore plain JS module
import { keepsUnlocks, rarityOf, reachedBy, unlock, unlocksOf, viewOf } from '../achievements.js';
// @ts-ignore plain JS module
import { bindingProblem } from '../session-binding.js';
import { accessFor } from '../collab';
import { can } from '../collab-core';
// @ts-ignore plain JS module
import { PLAYER_NEW_BOARDS_PER_DAY, assertClientBoard, assertClientStat, assertClientUnlock, clientUnlockable, declaredBoard, rulesFor, serverPlayer, serverScore } from '../server-services.js';
// @ts-ignore plain JS module
import { currentMatch } from '../match-seats.js';
// @ts-ignore plain JS module
import { STALE_GRACE_S, isServerPath, signPlayToken } from '../runtime/game-worker.js';
import { playerKey } from '../player-build.js';

// How long one play token lasts. Short, because a token is what opens a game's files (src/runtime/game-worker.js): a
// sign-out, a refund or "Require login to play" switched on stops new file reads within this time. The SDK renews it
// while the session goes on, and the game Worker has a token that ran out renewed for files the page asks for with it.
export const PLAY_SESSION_S = 30 * 60;    // an account's play token; renewed while the sign-in lasts
export const GUEST_SESSION_S = 30 * 60;   // a guest's; renewed while guest play is allowed
interface Tok { g: string; e: 'preview' | 'live'; u: string; n: string; k: 'player' | 'owner' | 'verify' | 'bot'; s: string; x: number; tr?: 1; dbg?: 1 }

// The token names its own game and environment; the signature is checked against that game's key.
// Every per-player read and write below takes the game, environment and player from this token, never from the request body.
/** One call against a rate limit binding; a platform without the binding (local, tests) is not limited. */
async function throttle(rl: RateLimit | undefined, key: string): Promise<void> {
  if (!rl) return;
  const { success } = await rl.limit({ key });
  if (!success) throw new AppError(429, 'Too many calls to the game services. Slow down and try again in a minute.', 'rate_limited');
}
/** Game data is written only while the database has room for it (src/db-guard.ts). */
const roomForGameData = async (env: Env) => assertGameDataRoom(env, Number((await getSettings(env)).game_data_max_db_gb) || 0);
const READ_OPS = new Set(['get', 'list', 'all', 'top']);

async function authAny(env: Env, token: unknown, graceS = 0): Promise<Tok> {
  const tok = await guard(() => authToken(token, (g: string, e: string) => playKey(env, g, e), graceS)) as Tok;
  // Guest sessions exist only while "Require login to play" is off; switching it on ends them for every service at once.
  if (isGuestId(tok.u) && (await getSettings(env)).require_login_to_play) throw new AppError(401, 'Sign in to play.', 'unauthenticated');
  // The session must still belong to the identity that started it: the same sign-in for an account (not signed out, not
  // switched to another account in this browser), an unclaimed guest id for a guest. Checked on every call.
  // A free-trial token at work is proof its session is still running (review 2026-12-20 F1): charged up to now (never
  // past its own end) before anything else, so a session that was closed, and is refused just below, still pays for the
  // time it went on being used. Before this, a page could send its own last check-in 30 seconds in, play on with a
  // token good until the trial's end, and start the next session charged only those 30 seconds.
  if (tok.tr) await chargeTrialUse(env.DB, tok.s, tok.g, now(), (tok.x - 20) * 1000);
  // A closed live session (or trial session) is refused here (bindingProblem), as in rooms, matches and the game's files (/check).
  const at = now();
  const problem = await bindingProblem(env.DB, tok, at);
  if (problem) {
    // Late runtime activity well after a final check-in proves the session kept running past its reported close,
    // so automatic refunds must defer to a person even when the call itself is rejected.
    if (problem.reason === 'session_closed') {
      await env.DB.prepare('UPDATE plays SET renewed_at = MAX(COALESCE(renewed_at, 0), ?1) WHERE id = ?2 AND closed = 1 AND ?1 > COALESCE(seen_at, started_at) + 90000')
        .bind(at, tok.s).run().catch(() => null);
    }
    throw new AppError(401, problem.message, problem.code, problem.reason);
  }
  await throttle(env.PLAY_RL, 'play:' + tok.s);
  return tok;
}
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) { if (e instanceof DataError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; }
}

// A free-trial token works for the platform services only while the player's trial has time left (or once they bought the game).
async function trialLeft(env: Env, tok: Tok): Promise<number | null> {
  if (!tok.tr) return null;
  const r = await env.DB.prepare('SELECT p.trial_minutes, p.price_cents, t.seconds FROM projects p LEFT JOIN trials t ON t.project_id = p.id AND t.user_id = ? WHERE p.id = ?').bind(tok.u, tok.g).first<{ trial_minutes: number; price_cents: number; seconds: number | null }>();
  const s = await getSettings(env), mins = r && r.price_cents > 0 && s.trials_enabled ? Math.min(r.trial_minutes, s.trial_max_minutes) : 0;
  return Math.max(0, mins * 60 - (r?.seconds || 0));
}
async function inReserve(env: Env, tok: Tok): Promise<boolean> {
  const p = await env.DB.prepare('SELECT started_at FROM plays WHERE id = ?').bind(tok.s).first<{ started_at: number }>();
  return !!p && now() - p.started_at < TRIAL_MIN_CHARGE_S * 1000;
}
async function authPlay(env: Env, token: unknown): Promise<Tok> {
  const tok = await authAny(env, token), left = await trialLeft(env, tok);
  // A session may still use the minimum it was charged when it started, even if that brought the trial to zero.
  if (left !== null && left <= 0 && !(await inReserve(env, tok)) && !(await owns(env, tok.u, tok.g))) throw new AppError(402, 'The free trial is over. Buy the game to keep playing.', 'trial_over');
  return tok;
}


export const rt = new Hono<{ Bindings: Env }>();
/** Work that must not hold up the player's request (in tests there is no execution context: it just runs). */
const inBackground = (c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }, p: Promise<unknown>) => { try { c.executionCtx.waitUntil(p); } catch { void p; } };

rt.use('*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-gcp-game, x-gcp-env, x-gcp-key', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-max-age': '86400' } });
  await next();
  if (c.res.status !== 101) {
    try {
      c.res.headers.set('access-control-allow-origin', '*');
    } catch {
      const h = new Headers(c.res.headers);
      h.set('access-control-allow-origin', '*');
      c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers: h });
    }
  }
});

const MAX_ERROR_KINDS = 200;
const MAX_BOARDS = 50, MAX_SCORE = 1e15;
// Every call's body is read before its token can be checked (the token travels in it), so it is read only up to a cap:
// a stranger posting a huge body must not make the Worker hold and parse it. The largest legitimate body is one save
// value (256 KB of JSON) with its key and token.
export const RT_BODY_MAX = 1024 * 1024;
const body = async (c: { req: { raw: Request } }) => {
  const raw = await readCapped(c.req.raw, RT_BODY_MAX);
  if (!raw) throw new AppError(413, 'Request body too large (1 MB at most).', 'too_large');
  try { return JSON.parse(new TextDecoder().decode(raw)) as Record<string, any>; } catch { throw bad('Body must be JSON.'); }
};

// The game's heartbeat. It reports what only the game knows: that it started (GCP.ready), its frame count and the errors
// it hit, which the creator's analytics show as reported by the game. It moves no play number: sessions, counted plays,
// play time, players online and the player's record come from the platform's own clock (src/play-clock.ts).
rt.post('/beat', async (c) => {
  const b = await body(c), env = c.env, s = await getSettings(env), t = now();
  // At scale (play_clock_do) the heartbeat goes to the player's clock, which confirms the session binding once a minute
  // instead of on every beat (src/clock-do.ts). Free-trial and verifier sessions stay on the database path below.
  if (s.play_clock_do && env.PLAY_CLOCK) {
    const tok = await guard(() => authToken(b.t, (g: string, e: string) => playKey(env, g, e))) as Tok;
    if (!tok.tr && tok.k !== 'verify') {
      if (isGuestId(tok.u) && s.require_login_to_play) throw new AppError(401, 'Sign in to play.', 'unauthenticated');
      await throttle(env.PLAY_RL, 'play:' + tok.s);
      const errors: string[] = Array.isArray(b.errors) ? b.errors.map((e: unknown) => String(e)) : [];
      // verifyPlayToken returns a null-prototype object (I.own); Workers RPC rejects null-prototype objects with DataCloneError.
      const plainTok = { g: tok.g, e: tok.e, u: tok.u, k: tok.k, s: tok.s };
      const r = await playClock(env, tok.u).beat({ sid: tok.s, player: tok.u, frames: Number(b.frames) || 0, errors, fatal: !!b.fatal, t, human_min_seconds: s.verify_human_min_seconds, tok: plainTok });
      if (r.ok) return c.json({ ok: true, seconds: r.seconds });
      if (r.reason === 'ended') throw new AppError(401, r.message || 'This play session ended.', r.code || 'session_ended');
      if (r.reason === 'unknown') throw new AppError(401, 'Unknown play session.', 'bad_token');
    }
  }
  return legacyBeat(c, b, s, t);
});

async function legacyBeat(c: Context<{ Bindings: Env }>, b: Record<string, any>, s: Awaited<ReturnType<typeof getSettings>>, t: number) {
  const env = c.env, tok = await authAny(env, b.t);
  const play = await env.DB.prepare('SELECT * FROM plays WHERE id = ?').bind(tok.s).first<{ id: string; project_id: string; version: number; env: string; user_id: string; kind: string; last_beat_at: number; seconds: number; counted: number; ready: number; errors: number; trial: number; trial_seconds: number; trial_until: number | null; started_at: number }>();
  if (!play || play.project_id !== tok.g) throw new AppError(401, 'Unknown play session.', 'bad_token');
  const errs: string[] = Array.isArray(b.errors) ? b.errors.slice(0, 5).map((e: unknown) => String(e).slice(0, 500)) : [];
  const nerr = play.errors + errs.length + (b.fatal ? 1 : 0);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare('UPDATE plays SET last_beat_at = ?, frames = ?, ready = 1, errors = ? WHERE id = ?').bind(t, Number(b.frames) || 0, nerr, play.id),
  ];
  if (play.kind !== 'verify') for (const m of errs) {
    // at most MAX_ERROR_KINDS different messages per version: a game (or a script) cannot fill the table with unique strings
    stmts.push(env.DB.prepare(`INSERT INTO client_errors (project_id, version, env, message, first_at, last_at) SELECT ?1, ?2, ?3, ?4, ?5, ?5
      WHERE (SELECT COUNT(*) FROM client_errors WHERE project_id = ?1 AND version = ?2 AND env = ?3) < ?6
         OR EXISTS (SELECT 1 FROM client_errors WHERE project_id = ?1 AND version = ?2 AND env = ?3 AND message = ?4)
      ON CONFLICT(project_id, version, env, message) DO UPDATE SET count = count + 1, last_at = excluded.last_at`).bind(play.project_id, play.version, play.env, m, t, MAX_ERROR_KINDS));
  }
  // A creator playing their own preview cleanly, in a real browser, qualifies the version when the automated browser cannot.
  // How long it has been open is the server's clock since the platform started the session, not a figure from the game.
  if (play.kind === 'owner' && play.env === 'preview' && (t - play.started_at) / 1000 >= s.verify_human_min_seconds && nerr === 0) {
    stmts.push(env.DB.prepare('UPDATE versions SET human_ok = 1 WHERE project_id = ? AND n = ? AND human_ok = 0').bind(play.project_id, play.version));
  }
  // A free-trial session uses up the player's trial by wall-clock time while the game is open, visible or not, by the
  // server's clock from the start of the session (a slow start and gaps between heartbeats count too); the token caps it.
  let trial: { remaining_seconds: number; over: boolean; bought: boolean } | undefined;
  const until = play.trial_until ?? (tok.x - 20) * 1000;
  if (play.trial) stmts.push(...trialOpenStmts(env.DB, play, t, until));
  await env.DB.batch(stmts);
  if (play.trial) {
    const open = Math.max(play.trial_seconds, Math.round((Math.max(play.started_at, Math.min(t, until)) - play.started_at) / 1000));
    const left = (await trialLeft(env, tok))!, bought = left <= 0 && await owns(env, play.user_id, play.project_id);
    // The up-front minimum charge is time this session has paid for but not used yet, so it is still this session's to play.
    const mine = t >= until ? 0 : left + Math.max(0, TRIAL_MIN_CHARGE_S - open);   // past the session's own end, nothing is left
    trial = { remaining_seconds: mine, over: mine <= 0 && !bought, bought };
  }
  // seconds: the play time the platform has measured for this session so far (from the page's check-ins)
  return c.json({ ok: true, seconds: play.seconds, ...(trial ? { trial } : {}) });
}

// Is this play token still good? The game Worker asks before it serves a game page from the token it kept in a cookie
// (a reload), so a page reopened after signing out or switching accounts never starts as the previous player.
rt.post('/check', async (c) => {
  const b = await body(c), tok = await authAny(c.env, b.t);
  return c.json({ ok: true, player: { id: tok.u, name: tok.n, guest: isGuestId(tok.u) } });
});

// A fresh token for a session that is still bound, so a long session never loses its saves when its token runs out.
// Same session, player and game; a free-trial token is never renewed (it ends with the trial), and a paid game is renewed
// only while the player still owns it (a refund ends access here too).
const RENEW_WITHIN_S = 20 * 60;
// A token that ran out is renewed too, for STALE_GRACE_S: a phone that put the game to sleep for an hour, and the game
// Worker asking for a file a page requested with an old token (game-worker.js renewedToken). The session must still be
// bound to its sign-in (authAny) and, below, a paid game still owned: the same checks as for a current token.
rt.post('/renew', async (c) => {
  const b = await body(c), env = c.env, tok = await authAny(env, b.t, STALE_GRACE_S);
  if (tok.tr) throw new AppError(409, 'A free-trial session is not renewed.', 'trial');
  if (tok.k !== 'player' && tok.k !== 'owner') throw new AppError(409, 'This session is not renewed.', 'not_renewable');
  const left = tok.x - Math.floor(now() / 1000);
  if (left > RENEW_WITHIN_S) return c.json({ token: null, expires_in: left });
  const p = await env.DB.prepare('SELECT price_cents, owner_id, status, owners_only, live_version, copyright_hold FROM projects WHERE id = ?').bind(tok.g).first<{ price_cents: number; owner_id: string; status: string; owners_only: number | null; live_version: number | null; copyright_hold: string | null }>();
  // a game taken offline for its buyers only (a creator's own unlisting, a fixable takedown) keeps its buyers' sessions
  // going, as starting one does (api.ts ownersOnly; AGENTS.md: buyers keep playing); ownership is checked below
  const buyersOnly = !!p && p.status === 'offline' && !!p.owners_only && !!p.live_version && !p.copyright_hold && (tok.k === 'owner' ? tok.u === p.owner_id : await owns(env, tok.u, tok.g));
  if (!p || (tok.e === 'live' && p.status !== 'live' && !buyersOnly)) throw new AppError(409, 'This game is offline.', 'offline');
  // A preview session of a paid game is a playtest tester's (audit L7): it is renewed while their playtest is open, not
  // on ownership of the live game, which a tester does not need.
  if (tok.k === 'player' && p.price_cents > 0) {
    // ...or a team member who may open the preview from the console (review 2026-12-20 F8: their preview token is a
    // player's too, and was refused after 30 minutes)
    const ok = tok.e === 'preview'
      ? await env.DB.prepare("SELECT 1 FROM playtests pt JOIN playtest_testers tt ON tt.playtest_id = pt.id WHERE pt.project_id = ? AND tt.user_id = ? AND pt.status = 'open' AND pt.closes_at > ?").bind(tok.g, tok.u, now()).first()
        || can(await accessFor(env, { id: tok.u }, { id: tok.g, owner_id: p.owner_id }), 'dev_read')
      : await owns(env, tok.u, tok.g);
    if (!ok) throw new AppError(402, tok.e === 'preview' ? 'This playtest has closed.' : 'Buy the game to keep playing.', 'not_owned');
  }
  // a renewal is proof the session is still running: refunds then never take an earlier "page left" as its end (list 3)
  if (tok.k === 'player' && tok.e === 'live') await env.DB.prepare('UPDATE plays SET renewed_at = ? WHERE id = ? AND user_id = ?').bind(now(), tok.s, tok.u).run().catch(() => null);
  const life = isGuestId(tok.u) ? GUEST_SESSION_S : PLAY_SESSION_S, x = Math.floor(now() / 1000) + life;
  const token = await signPlayToken({ g: tok.g, e: tok.e, u: tok.u, n: tok.n, k: tok.k, s: tok.s, x, ...(tok.dbg ? { dbg: 1 } : {}) }, await playKey(env, tok.g, tok.e));
  return c.json({ token, expires_in: life });
});

rt.post('/save', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  if (b.op === 'set') await roomForGameData(c.env);
  return c.json(await guard(() => saveOp(c.env.DB, tok, b, now())));
});

// GCP.playerStats: named numbers per player and game.
rt.post('/stats', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  const write = !READ_OPS.has(b.op), rules = write ? await rulesFor(c.env.DB, tok.g, tok.e) : null;
  // a stat the game's server code keeps is not the page's to change (gcp.json "services", src/server-services.js)
  if (write) { await guard(async () => assertClientStat(rules, b.name)); await roomForGameData(c.env); }
  const r = await guard(() => statOp(c.env.DB, tok, b, now())) as { ok?: boolean; value?: number };
  // A stat that reaches an achievement's goal unlocks it (src/achievements.js); the answer names what was new. Never a
  // server-only achievement: a page's stat is not proof of it.
  if (r.ok && typeof r.value === 'number' && rules) {
    const defs = rules.achievements;
    const ids = clientUnlockable(rules, reachedBy(defs, b.name, r.value) as string[]) as string[];
    if (ids.length) {
      const u = await guard(() => unlock(c.env.DB, scopeOf(tok.g, tok.e), playerOf(tok), defs, ids, now(), keepsUnlocks(tok))) as { unlocked: string[] };
      if (u.unlocked.length) return c.json({ ...r, unlocked: u.unlocked });
    }
  }
  return c.json(r);
});

// GCP.track: the game's own analytics events, batched by the SDK (src/events.js). Counted for the creator's funnels.
rt.post('/track', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  await roomForGameData(c.env);
  try { return c.json(await trackOp(c.env.DB, scopeOf(tok.g, tok.e), playerOf(tok), b.events, now(), keepsUnlocks(tok))); }
  catch (e) { if (e instanceof EventError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; }
});

// GCP.achievements: unlock what the version declares in gcp.json "achievements", list them with the player's unlocks and rarity.
rt.post('/achievements', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t), db = c.env.DB;
  const scope = scopeOf(tok.g, tok.e), me = playerOf(tok), rules = await rulesFor(db, tok.g, tok.e), defs = rules.achievements;
  if (b.op === 'unlock') {
    await guard(async () => assertClientUnlock(rules, b.id ?? b.ids));
    await roomForGameData(c.env);
    return c.json(await guard(() => unlock(db, scope, me, defs, b.id ?? b.ids, now(), keepsUnlocks(tok))));
  }
  if (b.op !== 'list') throw bad('op must be unlock or list.');
  const [mine, rarity] = await Promise.all([unlocksOf(db, scope, me), rarityOf(db, scope)]);
  return c.json(viewOf(defs, mine, rarity, typeof b.lang === 'string' ? b.lang : 'en'));
});

// GCP.playRecord(): what the platform recorded for this player in this game.
rt.post('/record', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  return c.json(await playerSummary(c.env.DB, scopeOf(tok.g, tok.e), playerOf(tok)));
});

// GCP.resume: where the player left off, shown on their Continue row ("Act 2, Floor 14").
rt.post('/resume', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  if (b.op === 'set') await roomForGameData(c.env);
  return c.json(await guard(() => resumeOp(c.env.DB, tok, b, now())));
});

// The seed of the day (GCP.daily): the same for every player of this game today, and whether the game is today's daily
// challenge (src/challenges.js). A preview gets the seed too, never the challenge.
rt.post('/daily', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  const d = await dailyFor(c.env.DB, tok.g);
  return c.json(tok.e === 'live' ? d : { ...d, challenge: false, board: null });
});

/** A first place on a board with this many other players needs a session open at least this long (audit D3). */
export const TOP_SCORE_BOARD_MIN = 5, TOP_SCORE_MIN_SESSION_MS = 15_000;
rt.post('/score', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  const board = String(b.board || 'default').slice(0, 40), scope = scopeOf(tok.g, tok.e), me = playerOf(tok), db = c.env.DB;
  // A board's order is fixed by the first submit to it (boards table), so a later call cannot flip lowest-wins and
  // highest-wins; a game has at most MAX_BOARDS boards per environment.
  // A game that declares its boards in gcp.json "leaderboards" fixes their order itself, and its page writes only to
  // them; otherwise each player's page may make only a few boards a day (audit 2026-12-06 F-01, src/server-services.js).
  const rules = await rulesFor(db, tok.g, tok.e), declared = declaredBoard(rules.boards, board);
  const fixed = await db.prepare('SELECT asc, server_only FROM boards WHERE project_id = ? AND board = ?').bind(scope, board).first<{ asc: number; server_only: number }>();
  let asc = declared ? declared.asc : fixed ? !!fixed.asc : b.order === 'asc';
  // The verification browser's scores are never kept; an agent's debug_preview session (dbg) is a test the agent reads
  // back with game_data, so its scores are kept on the preview's boards (preview only: its token names the preview).
  const keeps = tok.k !== 'verify' || (!!tok.dbg && tok.e === 'preview');
  if (b.op === 'submit') {
    // A board the game's server code keeps (declared in gcp.json "services", or made by server code) is never written
    // from the page: a page's score is whatever the player sends (audit 2026-12-06 H-02, src/server-services.js).
    await guard(async () => assertClientBoard(db, scope, rules, board));
    if (rules.boards && !declared) throw new AppError(403, `The leaderboard "${board}" is not one this game declares in gcp.json "leaderboards".`, 'undeclared_board');
    await roomForGameData(c.env);
    const score = Number(b.score);
    if (!Number.isFinite(score) || Math.abs(score) > MAX_SCORE) throw bad(`score must be a number between -${MAX_SCORE} and ${MAX_SCORE}.`);
    if (!fixed && keeps) {
      // undeclared boards: a player's page (a guest's never) makes at most a few new ones a day in this game, so one
      // player cannot fill the game's board slots; the game's owner and the debug session are not counted
      if (!declared && (tok.k === 'player' || isGuestId(tok.u))) {
        if (isGuestId(tok.u)) throw new AppError(403, 'A guest cannot start a new leaderboard. Sign in, or the game can declare its boards in gcp.json "leaderboards".', 'new_board_refused');
        try { await rateLimit(c.env, `newboard:${scope}:${me}`, PLAYER_NEW_BOARDS_PER_DAY, 86400); }
        catch (e) { if (e instanceof AppError && e.status === 429) throw new AppError(429, `This player already started ${PLAYER_NEW_BOARDS_PER_DAY} new leaderboards in this game today. Submit to an existing one.`, 'new_board_limit'); throw e; }
      }
      await db.prepare('INSERT INTO boards (project_id, board, asc, created_at) SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM boards WHERE project_id = ?1) < ?5 ON CONFLICT DO NOTHING')
        .bind(scope, board, asc ? 1 : 0, now(), MAX_BOARDS).run();
      const row = await db.prepare('SELECT asc, server_only FROM boards WHERE project_id = ? AND board = ?').bind(scope, board).first<{ asc: number; server_only: number }>();
      if (!row) throw bad(`This game already has ${MAX_BOARDS} leaderboards. Reuse one of them.`);
      // server code made it a moment ago
      if (row.server_only) throw new AppError(403, `The leaderboard "${board}" is written only by this game's server code.`, 'server_only');
      asc = declared ? declared.asc : !!row.asc;
    }
    // a board made the wrong way round before the game declared it is turned the declared way
    if (declared && fixed && !!fixed.asc !== declared.asc) await db.prepare('UPDATE boards SET asc = ? WHERE project_id = ? AND board = ?').bind(declared.asc ? 1 : 0, scope, board).run();
    // A score that would take first place on a board other players are on must come from a session that has been open a
    // while (by the platform's clock, not the game's): a script cannot start a session and post a record at once (audit D3).
    if (keeps && tok.k === 'player') {
      const top = await db.prepare(`SELECT COUNT(*) AS n, ${asc ? 'MIN' : 'MAX'}(score) AS best FROM scores WHERE project_id = ? AND board = ? AND user_id != ?`).bind(scope, board, me).first<{ n: number; best: number | null }>();
      if (top && top.n >= TOP_SCORE_BOARD_MIN && top.best != null && (asc ? score < top.best : score > top.best)) {
        const play = await db.prepare('SELECT started_at FROM plays WHERE id = ?').bind(tok.s).first<{ started_at: number }>();
        if (!play || now() - play.started_at < TOP_SCORE_MIN_SESSION_MS) throw new AppError(409, 'A new first place needs a longer play session. Keep playing and submit it again.', 'score_too_soon');
      }
    }
    if (keeps) await c.env.DB.prepare(`INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, board, user_id) DO UPDATE SET score = ${asc ? 'MIN' : 'MAX'}(score, excluded.score), name = excluded.name, updated_at = excluded.updated_at`).bind(scope, board, me, tok.n, score, now()).run();
    const mine = await c.env.DB.prepare('SELECT score FROM scores WHERE project_id = ? AND board = ? AND user_id = ?').bind(scope, board, me).first<{ score: number }>();
    // a page's score is the player's word: never verified, never on the daily challenge (only server code's scores are)
    return c.json({ ok: true, best: mine?.score ?? score, verified: false, ...(keeps ? {} : { recorded: false }) });
  }
  const rows = await c.env.DB.prepare(`SELECT name, score, user_id = ?4 AS me FROM scores WHERE project_id = ?1 AND board = ?2 ORDER BY score ${asc ? 'ASC' : 'DESC'} LIMIT ?3`).bind(scope, board, clamp(Number(b.limit) || 10, 1, 100), me).all();
  // verified: the board is written only by the game's server code
  return c.json({ rows: rows.results, verified: !!fixed?.server_only });
});

// Game server code (running in the game's own Worker) reads and writes game data with the game's key.
/** A call from a game's own Worker (its server code or a running match), authenticated with the game's store key. */
async function gameWorker(c: { env: Env; req: { header(n: string): string | undefined } }): Promise<{ g: string; e: 'live' | 'preview' }> {
  const g = c.req.header('x-gcp-game') || '', e = c.req.header('x-gcp-env') || 'live', key = c.req.header('x-gcp-key') || '';
  if (!/^[a-z0-9]{6,16}$/.test(g) || (e !== 'live' && e !== 'preview')) throw new AppError(401, 'Bad game key.');
  // The store key names one game AND environment, so a preview's server code cannot reach live data. Nothing else is
  // taken: a play key (which signs play tokens) never opens the store (audit 2026-12-06 L-02).
  if (!safeEqual(key, await storeKey(c.env, g, e))) throw new AppError(401, 'Bad game key.');
  return { g, e };
}

/** The play token of the player whose request the game's server code is answering, as the runtime forwards it
    (x-gcp-play; src/runtime/game-worker.js), when it is genuine and for this game and environment. Server code never
    sees the header: the runtime adds it to its own calls. */
async function callerOf(c: { env: Env; req: { header(n: string): string | undefined } }, g: string, e: string): Promise<Tok | null> {
  const t = c.req.header('x-gcp-play') || '';
  if (!t || t.length > 4096) return null;
  try {
    const tok = await authToken(t, (gg: string, ee: string) => playKey(c.env, gg, ee), STALE_GRACE_S) as Tok;
    return tok.g === g && tok.e === e ? tok : null;
  } catch { return null; }
}

// Whether a token's session is still bound to its player (signed in, not refunded, not a guest who signed in since):
// checked for server code's calls too (audit 2026-12-06 F-07), and kept a short while per session, so a busy game does
// not read the database for every call. An ended session is answered as a call without a player.
const BOUND_CACHE_MS = 30_000, bound = new Map<string, { ok: boolean; until: number }>();
async function stillBound(env: Env, tok: Tok): Promise<boolean> {
  const key = `${tok.g}:${tok.e}:${tok.s}:${tok.u}`, t = now(), hit = bound.get(key);
  if (hit && hit.until > t) return hit.ok;
  const ok = !(await bindingProblem(env.DB, tok, t));
  if (bound.size > 10_000) bound.clear();
  bound.set(key, { ok, until: t + BOUND_CACHE_MS });
  return ok;
}
/** The play token of a server code call, or null when there is none or its session ended. */
async function boundCallerOf(c: { env: Env; req: { header(n: string): string | undefined } }, g: string, e: string): Promise<{ caller: Tok | null; unbound: boolean }> {
  const tok = await callerOf(c, g, e);
  if (!tok) return { caller: null, unbound: false };
  return (await stillBound(c.env, tok)) ? { caller: tok, unbound: false } : { caller: null, unbound: true };
}

// Calls to a game's server code and its store calls are limited per player (audit 2026-12-06 M-03, F-02): one player,
// however many sessions they open, or one network without a session, can never use up what the game's other players
// need. A player's calls count against their own allowance (by account or guest id, not by session), against their
// network's, and the store calls against the game's; calls with no session against their network (an IPv6 address as
// its /64, F-06), and the store calls they make against an allowance for anonymous calls of their own (a separate key).
async function throttleServer(env: Env, g: string, e: string, caller: Tok | null, what: 'call' | 'store', ip = '') {
  const net = ip ? netOf(ip).slice(0, 64) : '';
  if (caller) {
    await throttle(env.GAME_SESSION_RL, `${what}:${g}:${e}:${playerOf(caller)}`);
    if (net) await throttle(env.GAME_NET_RL, `${what}:${g}:${e}:${net}`);
    if (what === 'store') await throttle(env.SERVER_RL, `store:${g}:${e}`);
  } else if (what === 'call') await throttle(env.GAME_ANON_RL, `call:${g}:${e}:${net || 'unknown'}`);
  else await throttle(env.SERVER_RL, `store-anon:${g}:${e}`);
}

// The runtime asks before it runs the game's server code for a request: 429 means the caller is over its allowance, and
// x-gcp-unbound: 1 that the token's session ended, so the request runs without a player.
rt.post('/server-call', async (c) => {
  const { g, e } = await gameWorker(c);
  const { caller, unbound } = await boundCallerOf(c, g, e);
  await throttleServer(c.env, g, e, caller, 'call', c.req.header('x-gcp-ip') || '');
  return c.body(null, 204, unbound ? { 'x-gcp-unbound': '1' } : {});
});

// Leaderboards, stats and achievements written by the game's server code (env.leaderboard, env.stats,
// env.achievements; src/server-services.js). The player is the one whose request it answers, or another player of this
// game and environment it names.
rt.post('/server-services', async (c) => {
  const { g, e } = await gameWorker(c), db = c.env.DB;
  // a session that ended (signed out, refunded, a guest who signed in) is nobody's any more
  const { caller } = await boundCallerOf(c, g, e);
  await throttleServer(c.env, g, e, caller, 'store', c.req.header('x-gcp-ip') || '');
  const b = await body(c);
  const who = await guard(() => serverPlayer(db, g, e, b.player, caller)) as { id: string; user: string; name: string; kind: string; keeps: boolean };
  if (b.op === 'score') {
    if (who.keeps) await roomForGameData(c.env);
    const r = await guard(async () => serverScore(db, g, e, who, b, now(), (await rulesFor(db, g, e)).boards)) as { ok: boolean; best: number; board?: string; recorded?: boolean };
    // today's daily challenge (src/challenges.js): a signed-in player's score on its board also goes on the day's board
    const daily = r.board && e === 'live' && (who.kind === 'player' || who.kind === 'guest_extra') && !isGuestId(who.user) ? await recordDailyScore(db, g, r.board, who.user, who.name, Number(b.score)) : false;
    return c.json({ ok: true, best: r.best, verified: true, ...(daily ? { daily: true } : {}), ...(r.recorded === false ? { recorded: false } : {}) });
  }
  if (b.op === 'stat') {
    if (!['add', 'set', 'max', 'min', 'get'].includes(b.stat)) throw bad('stat must be add, set, max, min or get.');
    if (b.stat !== 'get') await roomForGameData(c.env);
    const tok = { g, e, u: who.id, k: 'player' } as unknown as Tok;
    if (!who.keeps && b.stat !== 'get') return c.json({ ok: true, value: null, recorded: false });
    const r = await guard(() => statOp(db, tok, { op: b.stat, name: b.name, value: b.value }, now())) as { ok?: boolean; value?: number };
    if (r.ok && typeof r.value === 'number') {
      const rules = await rulesFor(db, g, e), ids = reachedBy(rules.achievements, b.name, r.value) as string[];
      if (ids.length) {
        const u = await guard(() => unlock(db, scopeOf(g, e), who.id, rules.achievements, ids, now(), true)) as { unlocked: string[] };
        if (u.unlocked.length) return c.json({ ...r, unlocked: u.unlocked });
      }
    }
    return c.json(r);
  }
  if (b.op === 'unlock') {
    await roomForGameData(c.env);
    const rules = await rulesFor(db, g, e);
    return c.json(await guard(() => unlock(db, scopeOf(g, e), who.id, rules.achievements, b.ids, now(), who.keeps)));
  }
  throw bad('op must be score, stat or unlock.');
});

rt.post('/server-store', async (c) => {
  const { g, e } = await gameWorker(c);
  await throttleServer(c.env, g, e, (await boundCallerOf(c, g, e)).caller, 'store', c.req.header('x-gcp-ip') || '');
  const b = await body(c);
  if (b.op === 'set') await roomForGameData(c.env);
  return c.json(await guard(() => serverStoreOp(c.env.DB, g, e, b, now())));
});

// The bundle of a version, read by the game's own Worker. A game Worker has no bucket binding (its server code shares the
// isolate with the runtime, so a binding would be the creator's too): it reads its files here with its store key, which
// opens only this game's versions, never another game's files, covers or anything else in the bucket.
rt.get('/file/:n/*', async (c) => {
  const { g } = await gameWorker(c);
  const n = Number(c.req.param('n'));
  const raw = new URL(c.req.url).pathname.replace(/^\/api(?:\/v1)?\/rt\/file\/[^/]+\//, '');
  let path: string;
  try { path = raw.split('/').map((s) => decodeURIComponent(s)).join('/'); } catch { throw bad('Bad path.'); }
  if (!Number.isInteger(n) || n < 1 || !path || path.includes('..') || path.includes('\0') || path.startsWith('/') || isServerPath(path)) throw new AppError(404, 'Not found.', 'not_found');
  // Conditions and ranges are handed to R2 as parsed values, not as the request's headers: given the headers of a browser's
  // revalidation (If-None-Match, sent when a game fetch()es a file it already has in its cache, as the SDK does to embed
  // fonts in a feedback picture) R2 failed with an internal error, and every such file read came back 500. A read that
  // still fails with a condition or range is served whole instead: a file read never fails because of how it was asked.
  // ?copy=player: the minified copy players are served (src/player-build.js), kept beside the version's own files
  const key = c.req.query('copy') === 'player' ? playerKey(g, n, path) : verKey(g, n, path), opts = readOptions(c.req.raw.headers);
  let obj: R2Object | R2ObjectBody | null;
  try { obj = await c.env.FILES.get(key, opts); }
  catch (e) { if (!opts.onlyIf && !opts.range) throw e; console.warn('file read retried without conditions', key, String((e as Error).message || e)); obj = await c.env.FILES.get(key); }
  if (!obj) throw new AppError(404, 'Not found.', 'not_found');
  // A precompressed file (.br, .gz) goes as stored and with no Content-Encoding here, so nothing decodes it on the way:
  // the game Worker knows the encoding from the path (assetOf) and sends it to the browser with it.
  const headers = new Headers({ etag: obj.httpEtag, 'x-gcp-size': String(obj.size), 'cache-control': 'no-store' });
  if (obj.httpMetadata?.contentType) headers.set('x-gcp-type', obj.httpMetadata.contentType);
  if (!('body' in obj) || !(obj as R2ObjectBody).body) return new Response(null, { status: preconditionStatus(c.req.raw.headers, obj), headers });
  const body = (obj as R2ObjectBody).body;
  const cond = conditionalStatus(c.req.raw.headers, obj);
  if (cond !== null) {
    if (typeof (body as ReadableStream | undefined)?.cancel === 'function') Promise.resolve(body.cancel()).catch(() => {});
    return new Response(null, { status: cond, headers });
  }
  const range = obj.range as { offset?: number; length?: number } | undefined;
  if (range && c.req.header('range')) {
    const off = range.offset ?? 0, len = range.length ?? obj.size - off;
    headers.set('content-range', `bytes ${off}-${off + len - 1}/${obj.size}`);
    return new Response(body, { status: 206, headers });
  }
  return new Response(body, { headers });
});

rt.get('/room', async (c) => {
  const tok = await authPlay(c.env, c.req.query('t')), s = await getSettings(c.env);
  const code = String(c.req.query('room') || 'lobby').slice(0, 40);
  const watchTicket = c.req.query('watch_ticket') || c.req.query('ticket') || '';
  const watch = c.req.query('watch') === '1' || !!watchTicket;   // a spectator (src/room.ts)
  let wts = 0, wsig = '';
  if (watch) {
    if (!watchTicket) throw new AppError(403, 'There is nothing to watch right now.', 'not_watchable');
    const wt = await verifyWatchTicket(c.env, watchTicket, { gameId: tok.g, userId: tok.u, consume: true });
    if (!wt || (wt.scope !== `watch:${code}` && wt.scope !== code && wt.scope !== 'watch' && wt.scope !== '*')) {
      throw new AppError(403, 'There is nothing to watch right now.', 'not_watchable');
    }
    if (c.env.SESSION_SECRET) {
      wts = Date.now();
      wsig = await hmacHex(c.env.SESSION_SECRET, `room-watch|${tok.g}|${tok.e}|${code}|${tok.u}|${wts}`);
    }
  }
  const want = Number(c.req.query('max')) || s.room_max_peers;
  const id = c.env.ROOMS.idFromName(`${tok.g}:${tok.e}:${code}`);
  // Only the first get() of a room uses the hint, so the room is created in the region of the player who opens it
  // rather than wherever that player's request happened to land.
  const hint = regionHint((c.req.raw as any).cf);
  // the game's owner opened a room in their preview: test bots that follow them join it too (src/bots.ts)
  if (!watch && tok.e === 'preview' && tok.k === 'owner') inBackground(c, followCreator(c.env, tok.g, tok.u, { kind: 'room', room: code, max: c.req.query('max') ? Number(c.req.query('max')) : undefined, label: `room ${code}` }));
  const u = new URL(c.req.url);
  // The room keeps who this socket belongs to (session, kind, token end, trial), and checks it again while it is open.
  u.search = `?uid=${encodeURIComponent(tok.u)}&name=${encodeURIComponent(tok.n)}&cap=${clamp(Math.round(want), 2, s.room_max_peers)}&g=${tok.g}&e=${tok.e}&r=${encodeURIComponent(code)}&s=${encodeURIComponent(tok.s)}&k=${tok.k}&x=${tok.x}${tok.tr ? '&tr=1' : ''}&mr=${clamp(Math.round(Number(s.room_msgs_per_second) || 60), 5, 240)}${watch ? `&w=1${wsig ? `&wts=${wts}&wsig=${wsig}` : ''}` : ''}`;
  return c.env.ROOMS.get(id, hint ? { locationHint: hint as DurableObjectLocationHint } : undefined).fetch(new Request(u, c.req.raw));
});

// A fresh watch ticket for a spectator socket (GCP.room(code, { watch: true })). A ticket is single use, so the SDK asks
// for a new one each time it (re)connects as a spectator: after a network blip, or when the game opens a spectator room
// it was not launched into. The ticket is for the play session's own account and game, and whether this player may
// watch that room is decided again on every call, exactly as for the web app's POST /api/games/:slug/watch-ticket
// (review 2026-12-19 D1).
rt.post('/watch-ticket', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t);
  if (isGuestId(tok.u)) throw new AppError(403, 'Sign in to watch.', 'guest');
  if (tok.k === 'verify') throw new AppError(403, 'There is nothing to watch right now.', 'not_watchable');
  const room = String(b.room || '');
  if (!/^[A-Za-z0-9_.:-]{1,40}$/.test(room)) throw bad('room must be the code of the room to watch.');
  await rateLimit(c.env, 'watchticket:' + tok.u, 60, 600);
  const [u, p] = await Promise.all([userById(c.env, tok.u), getProject(c.env, tok.g)]);
  if (!u) throw new AppError(401, 'Sign in to watch.', 'unauthenticated');
  if (!p || p.status === 'removed') throw new AppError(409, 'This game is offline.', 'offline');
  const minted = await authorizeAndMintWatchTicket(c.env, u, p, { room });
  return c.json({ ok: true, ticket: minted.ticket, expires_at: minted.expires_at });
});

// ----- server-run matches (GCP.match) ------------------------------------------------------------------------------
// Matchmaking: a WebSocket to the Matchmaker Durable Object for this game, environment and queue shape (or private code).
rt.get('/match', async (c) => {
  const tok = await authPlay(c.env, c.req.query('t')), s = await getSettings(c.env);
  if (!s.allow_matches) throw new AppError(403, 'Server-run matches are switched off on this platform.', 'matches_off');
  // Three ways in: a public queue; a private lobby of one's own (private=1), which only invited friends can enter; or the
  // lobby of an invite this player accepted (invite=<id>), whose shape comes from the lobby, not from the request.
  // (code=<typed code> is the older private lobby, kept working for games that still use it.)
  const inviteId = c.req.query('invite'), own = c.req.query('private') === '1' && !inviteId;
  let lobby: Lobby | null = null;
  if (inviteId) {
    if (isGuestId(tok.u)) throw new AppError(403, 'Sign in to join friends.', 'guest');
    const inv = await acceptedInvite(c.env.DB, tok.u, inviteId, tok.g, tok.e) as { lobby: string } | null;
    lobby = inv ? await readLobby(c.env, inv.lobby, tok.g, tok.e) : null;
    if (!lobby) throw new AppError(409, 'This invite cannot be used any more: the match has started or ended, or the invite is older than half an hour. Ask your friend for a new one.', 'lobby_gone');
  }
  const q = lobby ? matchRequest({ queue: lobby.q, size: String(lobby.n), min: String(lobby.m), teams: String(lobby.t), mode: lobby.o }, s.match_max_players)
    : matchRequest({ queue: c.req.query('queue'), size: c.req.query('players'), min: c.req.query('min'), teams: c.req.query('teams'), code: own ? null : c.req.query('code'), mode: c.req.query('mode'), wait: c.req.query('wait'), settle: c.req.query('settle') }, s.match_max_players);
  if (!q.ok) throw bad(q.error);
  if (own) lobby = { typ: 'lobby', g: tok.g, e: tok.e, c: newLobbyCode(), q: q.queue, n: q.size, m: q.min, t: q.teams, o: q.mode, x: 0 };
  // only a version that ships server/match.js can run the match the tickets lead to
  const p = await getProject(c.env, tok.g);
  const n = p && (tok.e === 'live' ? p.live_version : p.preview_version);
  const v = p && n ? await getVersion(c.env, p.id, n) : null;
  let hasMatch = false; try { hasMatch = !!JSON.parse(v?.manifest || '{}').hasMatch; } catch { /* old manifest */ }
  if (!hasMatch) throw new AppError(409, 'This version of the game has no server/match.js, so it cannot run matches.', 'no_match_code');
  const row = await c.env.DB.prepare('SELECT rating FROM match_ratings WHERE project_id = ? AND env = ? AND queue = ? AND user_id = ?').bind(tok.g, tok.e, q.queue, tok.u).first<{ rating: number }>().catch(() => null);
  const seat: Seat = { u: tok.u, n: tok.n, s: tok.s, k: tok.k, px: tok.x, tr: !!tok.tr, g: tok.g, e: tok.e, q: q.queue, size: q.size, min: q.min, teams: q.teams, mode: q.mode, code: q.code,
    region: regionHint((c.req.raw as any).cf), rating: row?.rating ?? 1000, at: 0, wait: q.wait, settle: q.settle };
  if (lobby) {
    seat.code = lobby.c; seat.priv = true; seat.own = own;
    seat.lk = await signLobby(c.env, { g: tok.g, e: tok.e, c: lobby.c, q: q.queue, n: q.size, m: q.min, t: q.teams, o: q.mode });
  }
  const name = lobby ? `${tok.g}:${tok.e}:pcode:${lobby.c}` : q.code ? `${tok.g}:${tok.e}:code:${q.code}` : `${tok.g}:${tok.e}:q:${q.queue}:${q.size}:${q.min}:${q.teams}:${q.mode}`;
  // the game's owner searched in their preview: test bots that follow them search the same queue or enter the same
  // lobby code. A private lobby of their own is entered by invite only, by bots as by friends (src/bots.ts inviteBot).
  if (tok.e === 'preview' && tok.k === 'owner') {
    const follow = new URL(c.req.url).searchParams; follow.delete('t');
    inBackground(c, followCreator(c.env, tok.g, tok.u, own ? { kind: 'private' } : { kind: 'match', query: follow.toString(), label: q.code ? `your lobby ${q.code}` : `your search (${q.queue}, ${q.size} players)` }));
  }
  const u = new URL(c.req.url);
  u.search = `?seat=${encodeURIComponent(JSON.stringify(seat))}`;
  return c.env.MATCHMAKER.get(c.env.MATCHMAKER.idFromName(name)).fetch(new Request(u, c.req.raw));
});

// Coming back to a running match (GCP.match.rejoin): after a reload or a closed browser the page has lost its ticket, so
// it asks for the match this player was last put in. While that match has not ended, the answer is a fresh ticket for
// it, bound to the play session that asks. The ticket is marked rj: the game's Worker lets it into a match that is
// running and never starts one with it (src/runtime/game-worker.js). Whether the player may still come back (they did
// not leave on purpose, the game's rejoinMs has not run out) is decided there, by the match itself.
rt.post('/match-current', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t), t = now();
  const m = await currentMatch(c.env.DB, tok, t) as { id: string; queue: string; mode: string; region: string | null; started: number; roster: { id: string; name: string; team: unknown }[] } | null;
  if (!m) return c.json({ match: null });
  const ticket = await signPlayToken({ typ: 'match', rj: 1, g: tok.g, e: tok.e, m: m.id, u: tok.u, n: tok.n, s: tok.s, k: tok.k, px: tok.x, tr: tok.tr ? 1 : 0,
    x: Math.floor(t / 1000) + TICKET_TTL_S, h: m.region, q: m.queue, r: m.roster, o: m.mode ? { mode: m.mode } : {} }, await matchTicketKey(c.env, tok.g, tok.e));
  return c.json({ match: m.id, ticket, queue: m.queue, mode: m.mode, region: m.region, players: m.roster, started: m.started });
});

// A running match asks which of its players' play sessions have ended (signed out, suspended, trial over).
rt.post('/match-check', async (c) => {
  const { g, e } = await gameWorker(c), b = await body(c), t = now();
  const players = Array.isArray(b.players) ? b.players.slice(0, 64) : [];
  const ended: string[] = [];
  for (const p of players) {
    if (!p || typeof p.u !== 'string') continue;
    if (p.tr && Number(p.px) && t / 1000 > Number(p.px)) { ended.push(p.u); continue; }
    const problem = await bindingProblem(c.env.DB, { g, e, u: p.u, k: String(p.k || 'player'), s: String(p.s || ''), tr: p.tr ? 1 : 0 }, t).catch(() => null);
    // a closed free-trial session still in a running match was played until now (review 2026-12-20 F1)
    if (problem?.reason === 'trial_closed') await chargeTrialUse(c.env.DB, String(p.s || ''), g, t).catch(() => null);
    if (problem) ended.push(p.u);
  }
  return c.json({ ended });
});

/** Rated matches a day between exactly the same players (audit M11). */
const PAIR_RATED_PER_DAY = 3;
// A match reports its result once; ratings move for ranked players (never for the verifier's throwaway sessions).
rt.post('/match-result', async (c) => {
  const { g, e } = await gameWorker(c), b = await body(c), t = now();
  const id = String(b.match || '');
  if (!/^[a-f0-9]{16,40}$/.test(id)) throw bad('Unknown match.');
  const m = await c.env.DB.prepare('SELECT m.queue, m.roster, m.ended_at, m.lobby, p.owner_id FROM matches m JOIN projects p ON p.id = m.project_id WHERE m.id = ? AND m.project_id = ? AND m.env = ?').bind(id, g, e).first<{ queue: string; roster: string; ended_at: number | null; lobby: number; owner_id: string }>();
  if (!m) throw new AppError(404, 'Unknown match.', 'not_found');
  if (m.ended_at) return c.json({ ok: true, already: true });
  const roster = JSON.parse(m.roster || '[]') as { id: string; k?: string }[];
  // The verifier's throwaway sessions and preview test bots never move a rating, and neither does the game's own creator,
  // whose game server reports the result (audit M11).
  const ranked = new Set(roster.filter((r) => r.k !== 'verify' && r.k !== 'bot' && r.id !== m.owner_id).map((r) => r.id));
  const result = b.result && typeof b.result === 'object' ? b.result : {};
  const ranking = cleanRanking(result.ranking, ranked);   // each real player once, at their best place
  const done = await c.env.DB.prepare('UPDATE matches SET ended_at = ?, result = ? WHERE id = ? AND ended_at IS NULL').bind(t, JSON.stringify(result).slice(0, 16_000), id).run();
  if (!done.meta.changes) return c.json({ ok: true, already: true });
  if (result.aborted || ranking.length < 2) return c.json({ ok: true, rated: 0 });
  // Players who picked each other (a private lobby or a code) play unrated (audit M11). In a queue, the same group rates
  // at most PAIR_RATED_PER_DAY matches together a day, so two accounts cannot trade wins for rating.
  if (m.lobby) return c.json({ ok: true, rated: 0, unrated: 'lobby' });
  const ids = ranking.flat();
  const key = [...ids].sort().join(',');
  const together = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM matches WHERE project_id = ? AND env = ? AND queue = ? AND created_at > ? AND ended_at IS NOT NULL AND id != ? AND (CASE WHEN json_valid(result) THEN json_extract(result, '$.rated') END) = ?`).bind(g, e, m.queue, t - 86400_000, id, key).first<{ n: number }>();
  if ((together?.n || 0) >= PAIR_RATED_PER_DAY) return c.json({ ok: true, rated: 0, unrated: 'same_players' });
  await c.env.DB.prepare("UPDATE matches SET result = json_set(CASE WHEN json_valid(result) THEN result ELSE '{}' END, '$.rated', ?) WHERE id = ?").bind(key, id).run();
  const rows = await c.env.DB.prepare(`SELECT user_id, rating FROM match_ratings WHERE project_id = ? AND env = ? AND queue = ? AND user_id IN (${ids.map(() => '?').join(',')})`).bind(g, e, m.queue, ...ids).all<{ user_id: string; rating: number }>();
  const ratings = new Map(rows.results.map((r) => [r.user_id, r.rating]));
  const delta = eloChanges(ranking, ratings);
  // the change is added to the stored rating, so two matches of the same player ending at once both count
  const stmts = ids.map((u) => c.env.DB.prepare(`INSERT INTO match_ratings (project_id, env, queue, user_id, rating, games, wins, updated_at) VALUES (?1, ?2, ?3, ?4, 1000 + ?5, 1, ?6, ?7)
      ON CONFLICT(project_id, env, queue, user_id) DO UPDATE SET rating = ROUND(rating + ?5, 1), games = games + 1, wins = wins + ?6, updated_at = ?7`)
    .bind(g, e, m.queue, u, Math.round((delta.get(u) || 0) * 10) / 10, ranking[0].includes(u) ? 1 : 0, t));
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, rated: ids.length });
});

// ----- player-made levels (GCP.levels, src/levels.js) ---------------------------------------------------------------
// The game's own level JSON, shared with everyone who plays the same game and environment (a preview's levels stay in
// the preview). Anyone playing reads the shelf and opens a level; signed-in players publish, rate and delete their own.
const levelErr = (e: unknown): never => { if (e instanceof LevelError) throw new AppError((e as any).status, e.message, (e as any).code); throw e; };
rt.post('/levels', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t), db = c.env.DB, t = now();
  const col = tok.e === 'preview' ? 'preview_version' : 'live_version';
  const p = await db.prepare(`SELECT p.id, p.status, p.hidden_at, p.levels_off, p.age, p.${col} AS n, v.manifest FROM projects p LEFT JOIN versions v ON v.project_id = p.id AND v.n = p.${col} WHERE p.id = ?`).bind(tok.g).first<{ id: string; status: string; hidden_at: number | null; levels_off: number; age: number | null; n: number | null; manifest: string | null }>();
  if (!p) throw new AppError(404, 'Unknown game.', 'not_found');
  const open = tok.e === 'preview' ? supportsLevels(p.manifest) : levelsOpen(p, p.manifest);
  const me = isGuestId(tok.u) ? null : tok.u;
  const id = String(b.id || '');
  if (b.op === 'list') return c.json({ ok: true, open, ...await listLevels(db, p.id, tok.e, { sort: b.sort, offset: b.offset, limit: b.limit, me }) });
  if (b.op === 'get') {
    const l = await getLevel(db, id, { projectId: p.id, env: tok.e, me, withData: true });
    if (!l) return c.json({ ok: false, code: 'not_found', error: 'That level is gone or hidden.' }, 404);
    if (tok.k !== 'verify' && !l.mine && await recordLevelPlay(db, l.id, me, t)) l.plays += 1;
    return c.json({ ok: true, level: l });
  }
  if (b.op === 'publish') {
    if (me) await rateLimit(c.env, 'level:' + me, 30, 3600);
    return c.json({ ok: true, ...await publishLevel(db, { id: tok.u, kind: tok.k }, { id: p.id, open, age: p.age, version: p.n }, tok.e, b, t).catch(levelErr) });
  }
  if (b.op === 'rate') {
    // a level of this game and environment only, like get and remove (audit 2026-12-06 I-01)
    if (!(await getLevel(db, id, { projectId: p.id, env: tok.e, me }))) throw new AppError(404, 'No such level.', 'not_found');
    return c.json({ ok: true, ...await rateLevel(db, id, me, b.stars, t).catch(levelErr) });
  }
  if (b.op === 'remove') {
    const l = await getLevel(db, id, { projectId: p.id, env: tok.e, me });
    if (!l) throw new AppError(404, 'No such level.', 'not_found');
    await removeLevel(db, id, me || '').catch(levelErr);
    return c.json({ ok: true });
  }
  throw bad('op must be list, get, publish, rate or remove.');
});

// ----- friends (GCP.friends) -------------------------------------------------------------------------------------
// The player's platform friends as the game sees them: name, an id (the same id match rosters use), status, and what
// they play only as "this game" or its title. Invites from a game go to friends who are online, away or busy; a match
// invite carries the private lobby the player is in (GCP.match.find({ private: true })), so only invitees can enter it.
// Guests and the verifier have no friends: the list is empty and invites are refused with a code the game can show.
rt.post('/friends', async (c) => {
  const b = await body(c), tok = await authPlay(c.env, b.t), s = await getSettings(c.env), env = c.env;
  const none = (code: string, message: string) => c.json({ ok: false, friends: [], code, error: message });
  if (!s.social_enabled) return none('social_off', 'Friends are switched off on this platform.');
  if (isGuestId(tok.u)) return none('guest', 'Sign in to play with friends.');
  if (tok.k === 'verify') return none('verify', 'The verification browser has no friends.');
  if (b.op === 'list') {
    // The friend list is the player's to give (audit D4): a live game sees it only after the player shared it with this
    // game from the friends panel. Inviting through the panel (GCP.friends.open) works without sharing.
    if (tok.e === 'live' && !(await env.DB.prepare('SELECT 1 FROM friend_shares WHERE user_id = ? AND project_id = ?').bind(tok.u, tok.g).first())) {
      return none('not_shared', 'The player has not shared their friends with this game. GCP.friends.open() lets them invite friends from the platform.');
    }
    const list = await listFriends(env.DB, tok.u, 500) as { id: string; name: string }[];
    const pres = env.SOCIAL && list.length ? await socialHub(env, tok.u).snapshot(list.map((f) => f.id)).catch(() => ({} as Record<string, unknown>)) : {};
    const rank: Record<string, number> = { online: 0, away: 1, busy: 2, offline: 3 };
    const friends: Record<string, unknown>[] = list.map((f) => {
      const p = forGame((pres as Record<string, unknown>)[f.id], tok.g) as { status: string; playing: unknown; since: number | null; joinable: boolean };
      return { id: f.id, name: f.name, ...p, invitable: p.status !== 'offline' && tok.e === 'live' };
    }).sort((a, b2) => (rank[a.status] ?? 3) - (rank[b2.status] ?? 3) || a.name.localeCompare(b2.name));
    // the owner's preview: their running test bots are friends they can invite (real friends never meet a preview)
    if (tok.e === 'preview' && tok.k === 'owner') friends.unshift(...await botFriends(env, tok.g, tok.u));
    return c.json({ ok: true, friends });
  }
  if (b.op === 'invite') {
    const to = String(b.to || '');
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(to)) throw bad('to must be a friend\'s id from GCP.friends.list().');
    const data = b.lobby ? await lobbyData(env, b.lobby, tok.g, tok.e, b.label) : { ...(b.label != null ? { label: b.label } : {}) };
    if (b.data !== undefined) (data as Record<string, unknown>).data = b.data;
    if (to.startsWith('bot_') && tok.e === 'preview' && tok.k === 'owner') {
      await rateLimit(env, 'botinvite:' + tok.u, 120, 600);
      return c.json(await inviteBot(env, tok.g, tok.u, to, data as Record<string, unknown>));
    }
    const me = await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(tok.u).first<{ name: string }>();
    return c.json(await sendInvite(env, s, { id: tok.u, name: me?.name || tok.n }, to, tok.g, tok.e, data));
  }
  throw bad('op must be list or invite.');
});
