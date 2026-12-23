// The platform's play clock: every play number comes from the platform's own observations, never from the game.
// Proves: play time is credited only from check-ins of the page showing the game, capped by the server's clock; a play
// counts once it passes the minimum and only once; a game's heartbeat claims move nothing; a session can only be checked
// in by the player it belongs to; racing check-ins credit time once; the daily totals, the game's totals and the
// player's record follow the check-ins; free-trial time is charged by the server's clock up to the session's end.
// Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { checkIn, creditSeconds, openSeconds, sessionStartStmt, MAX_CREDIT_MS } = await import('../src/play-clock.ts');
const { beginTrial, trialOpenStmts, TRIAL_MIN_CHARGE_S } = await import('../src/trials.ts');
const { playedSeconds } = await import('../src/earnings.ts');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}

const S = { play_min_seconds: 30 };
const T0 = Date.parse('2026-11-19T10:00:00Z');
function setup({ kind = 'player', env = 'live', trial = 0, trialUntil = null } = {}) {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 0, 0, 0)").run();
  DB.sql.prepare('INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)').run('ps1', 'g1', env, 'u_p', kind, T0, T0, trial, trialUntil);
  return { DB };
}
const row = (env, q) => env.DB.sql.prepare(q).get();
const play = (env) => row(env, "SELECT * FROM plays WHERE id = 'ps1'");

test('one check-in credits what the page saw on screen, never more than the server clock or the cap', () => {
  assert.equal(creditSeconds(0, 15000, 15000), 15);
  assert.equal(creditSeconds(0, 15000, 9000), 9);
  assert.equal(creditSeconds(0, 15000, 3_600_000), 15, 'a page cannot claim more time than has passed');
  assert.equal(creditSeconds(0, 600_000, 600_000), MAX_CREDIT_MS / 1000, 'a long gap (sleep, throttled tab) credits at most the cap');
  assert.equal(creditSeconds(0, 15000, -5), 0);
  assert.equal(creditSeconds(0, 15000, 'lots'), 0);
  assert.equal(creditSeconds(20000, 15000, 15000), 0, 'a clock that went backwards credits nothing');
  assert.equal(openSeconds({ started_at: 1000, seen_at: null }), 0);
  assert.equal(openSeconds({ started_at: 1000, seen_at: 91000 }), 90);
});

test('play time, counted plays and the totals come only from the page check-ins', async () => {
  const env = setup();
  await env.DB.batch([sessionStartStmt(env.DB, 'g1', T0)]);
  // first check-in right after launch: the session is open, no time yet, the player's record starts
  let r = await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000);
  assert.deepEqual(r, { ok: true, counted: false, seconds: 0 });
  assert.equal(row(env, "SELECT sessions FROM player_games WHERE user_id = 'u_p'").sessions, 1);
  r = await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 16000);
  assert.deepEqual(r, { ok: true, counted: false, seconds: 15 });
  r = await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 31000);
  assert.deepEqual(r, { ok: true, counted: true, seconds: 30 }, 'counted once it reaches the minimum');
  r = await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 46000);
  assert.equal(r.seconds, 45);
  const p = play(env);
  assert.equal(p.counted, 1); assert.equal(p.seconds, 45); assert.equal(p.seen_at, T0 + 46000);
  const g = row(env, "SELECT plays, seconds FROM projects WHERE id = 'g1'");
  assert.deepEqual({ ...g }, { plays: 1, seconds: 45 }, 'the play counted exactly once');
  const day = row(env, "SELECT sessions, plays, seconds FROM game_daily WHERE project_id = 'g1'");
  assert.deepEqual({ ...day }, { sessions: 1, plays: 1, seconds: 45 });
  const rec = row(env, "SELECT sessions, seconds, last_at FROM player_games WHERE user_id = 'u_p'");
  assert.deepEqual({ ...rec }, { sessions: 1, seconds: 45, last_at: T0 + 46000 });
});

test('a hidden tab keeps the session open but credits no play time', async () => {
  const env = setup();
  await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000);
  for (let i = 1; i <= 10; i++) await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000 + i * 60000);
  const p = play(env);
  assert.equal(p.seconds, 0); assert.equal(p.counted, 0);
  assert.equal(openSeconds(p), 601, 'open time (refunds, trials) still runs by the server clock');
});

test('only the player the session belongs to can check it in; verifier sessions take none; old sessions stop', async () => {
  const env = setup();
  assert.deepEqual(await checkIn(env, S, 'ps1', 'u_other', 15000, T0 + 15000), { ok: false, reason: 'unknown' });
  assert.deepEqual(await checkIn(env, S, 'nope', 'u_p', 15000, T0 + 15000), { ok: false, reason: 'unknown' });
  assert.equal(await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 13 * 3600_000).then((r) => r.reason), 'too_old');
  assert.equal(play(env).seen_at, null);
  const v = setup({ kind: 'verify', env: 'preview' });
  assert.equal((await checkIn(v, S, 'ps1', 'u_p', 15000, T0 + 15000)).reason, 'unknown');
});

test('check-ins sent twice or racing each other credit the time once', async () => {
  const env = setup();
  await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000);
  const [a, b] = await Promise.all([checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 16000), checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 16500)]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal(play(env).seconds, 15);
  assert.equal((await checkIn(env, S, 'ps1', 'u_p', 1000, T0 + 17000)).reason, 'too_soon');
});

test('the creator\'s own sessions keep a play record but never count as plays', async () => {
  const env = setup({ kind: 'owner' });
  await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000);
  await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 16000);
  await checkIn(env, S, 'ps1', 'u_p', 15000, T0 + 31000);
  assert.equal(play(env).counted, 0);
  assert.deepEqual({ ...row(env, "SELECT plays, seconds FROM projects WHERE id = 'g1'") }, { plays: 0, seconds: 0 });
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM game_daily").n, 0);
});

test('what a game claims about itself moves no play number', async () => {
  const env = setup();
  // a game that reports heartbeats for an hour (or keeps a stolen token alive) after the store page closed
  await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 1000);
  await checkIn(env, S, 'ps1', 'u_p', 10000, T0 + 11000);
  env.DB.sql.prepare("UPDATE plays SET last_beat_at = ?, ready = 1, frames = 999999 WHERE id = 'ps1'").run(T0 + 3600_000);
  assert.equal(play(env).seconds, 10);
  assert.equal(await playedSeconds(env, 'u_p', 'g1'), 11, 'refund play time stops at the page\'s last check-in');
});

test('a free-trial session is charged by the server clock, up to its end, from heartbeats or check-ins alike', async () => {
  const env = setup({ trial: 1, trialUntil: T0 + 120_000 });
  env.DB.sql.prepare("INSERT INTO trials (project_id, user_id, seconds, sessions, started_at, last_at) VALUES ('g1', 'u_p', ?, 1, ?, ?)").run(TRIAL_MIN_CHARGE_S, T0, T0);
  const used = () => row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds;
  await checkIn(env, S, 'ps1', 'u_p', 0, T0 + 20_000);
  assert.equal(used(), TRIAL_MIN_CHARGE_S, 'the first 30 s were charged up front');
  await checkIn(env, S, 'ps1', 'u_p', 15_000, T0 + 60_000);
  assert.equal(used(), 60);
  // a heartbeat at the same moment charges nothing more (guarded on the value read)
  const p = play(env);
  await env.DB.batch(trialOpenStmts(env.DB, p, T0 + 60_000, p.trial_until));
  assert.equal(used(), 60);
  // a stale read racing a newer charge is refused
  await env.DB.batch(trialOpenStmts(env.DB, { ...p, trial_seconds: 30 }, T0 + 60_000, p.trial_until));
  assert.equal(used(), 60);
  // never past the session's end, however late the check-in
  await checkIn(env, S, 'ps1', 'u_p', 15_000, T0 + 600_000);
  assert.equal(used(), 120);
  assert.equal(play(env).trial_seconds, 120);
});

test('sessions a player opens side by side share one clock: the same minute is never credited twice', async () => {
  const env = setup();
  for (const id of ['ps2', 'ps3']) env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, 'g1', 1, 'live', 'u_p', 'player', ?, ?)").run(id, T0, T0);
  for (const id of ['ps1', 'ps2', 'ps3']) await checkIn(env, S, id, 'u_p', 0, T0 + 1000);
  for (let i = 1; i <= 4; i++) for (const [j, id] of ['ps1', 'ps2', 'ps3'].entries()) await checkIn(env, S, id, 'u_p', 15000, T0 + 1000 + i * 15000 + j * 100);
  const total = row(env, "SELECT SUM(seconds) AS s FROM plays").s;
  assert.ok(total <= 61, `three tabs for one minute credited ${total} s`);
  assert.equal(row(env, "SELECT plays FROM projects WHERE id = 'g1'").plays, 1, 'and count one play, not three');
  assert.equal(row(env, "SELECT seconds FROM projects WHERE id = 'g1'").seconds, total);
});

test('a player adds at most one counted play per game an hour, however many sessions they start', async () => {
  const env = setup();
  const run = async (id, start) => {
    if (id !== 'ps1') env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, 'g1', 1, 'live', 'u_p', 'player', ?, ?)").run(id, start, start);
    else env.DB.sql.prepare("UPDATE plays SET started_at = ?, last_beat_at = ? WHERE id = 'ps1'").run(start, start);
    await checkIn(env, S, id, 'u_p', 0, start + 1000);
    for (let i = 1; i <= 3; i++) await checkIn(env, S, id, 'u_p', 15000, start + 1000 + i * 15000);
  };
  await run('ps1', T0);
  await run('ps2', T0 + 120_000);
  await run('ps3', T0 + 240_000);
  assert.equal(row(env, "SELECT plays FROM projects WHERE id = 'g1'").plays, 1);
  assert.equal(row(env, "SELECT seconds FROM projects WHERE id = 'g1'").seconds, 135, 'their play time still counts');
  await run('ps4', T0 + 3700_000);
  assert.equal(row(env, "SELECT plays FROM projects WHERE id = 'g1'").plays, 2, 'an hour later it counts again');
});

test('item 4: trial launch retries charge floor once on dropped response or failed plays insert, while independent tabs charge per launch', async () => {
  const DB = d1();
  const env = { DB };
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, trial_minutes, live_version, created_at, updated_at) VALUES ('g_paid', 'u_maker', 'paid', 'Paid', 'live', 500, 2, 1, 0, 0)").run();
  // a trial needs a confirmed email (src/trials.ts)
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES ('u_p', 'p@x.test', 'P', '', 'user', 'active', 0, 1)").run();
  const proj = { id: 'g_paid', price_cents: 500, trial_minutes: 2, live_version: 1 };
  const settings = { trials_enabled: true, trial_max_minutes: 30 };

  // Helper simulating the exact startPlay trial persistence step from src/routes/api.ts
  async function commitPlayRow(tr, failPlaysInsert = false) {
    if (failPlaysInsert) throw new Error('D1 transient write error');
    const ins = await DB.prepare(
      'INSERT OR IGNORE INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, login_id, ua) VALUES (?, ?, 1, \'live\', ?, \'player\', ?, ?, 1, ?, NULL, NULL)',
    ).bind(tr.play_id, proj.id, 'u_p', tr.started_at, tr.started_at, tr.trial_until).run();
    if (ins.meta.changes > 0) await sessionStartStmt(DB, proj.id, tr.started_at).run();
    return ins.meta.changes;
  }

  // 1. Plays insert fails AFTER beginTrial charged 30s -> client retries with SAME launch_key
  const key1 = 'lk_click_attempt_1';
  const tr1a = await beginTrial(env, proj, settings, 'u_p', { launchKey: key1, now: T0 });
  assert.equal(tr1a.remaining_seconds, 120);
  assert.equal(tr1a.resumed, false);
  await assert.rejects(() => commitPlayRow(tr1a, true), /transient write error/);
  assert.equal(row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds, 30);
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM plays WHERE project_id = 'g_paid'").n, 0);

  // Retry 1: same launch_key recovers exact play_id & 120s remaining with ZERO second deduction, then writes plays row once
  const tr1b = await beginTrial(env, proj, settings, 'u_p', { launchKey: key1, now: T0 + 100 });
  assert.equal(tr1b.resumed, true);
  assert.equal(tr1b.play_id, tr1a.play_id);
  assert.equal(tr1b.remaining_seconds, 120);
  assert.equal(await commitPlayRow(tr1b, false), 1);
  assert.equal(row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds, 30, 'floor charged only once');
  assert.equal(row(env, "SELECT sessions FROM trials WHERE user_id = 'u_p'").sessions, 1);
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM plays WHERE project_id = 'g_paid'").n, 1);
  assert.equal(row(env, "SELECT sessions FROM game_daily WHERE project_id = 'g_paid'").sessions, 1);

  // 2. Response lost AFTER plays insert succeeded -> retry with SAME launch_key recovers same session without charging or double-counting
  const tr1c = await beginTrial(env, proj, settings, 'u_p', { launchKey: key1, now: T0 + 200 });
  assert.equal(tr1c.resumed, true);
  assert.equal(tr1c.play_id, tr1a.play_id);
  assert.equal(tr1c.remaining_seconds, 120);
  assert.equal(await commitPlayRow(tr1c, false), 0, 'INSERT OR IGNORE does not duplicate plays or daily session count');
  assert.equal(row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds, 30, 'still charged only 30s');
  assert.equal(row(env, "SELECT sessions FROM trials WHERE user_id = 'u_p'").sessions, 1);
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM plays WHERE project_id = 'g_paid'").n, 1);
  assert.equal(row(env, "SELECT sessions FROM game_daily WHERE project_id = 'g_paid'").sessions, 1);

  // 3. Second independent tab clicks Play -> generates a distinct launch_key -> obeys original per-launch trial timing rules!
  const key2 = 'lk_tab_two_launch';
  const tr2 = await beginTrial(env, proj, settings, 'u_p', { launchKey: key2, now: T0 + 500 });
  assert.equal(tr2.resumed, false);
  assert.notEqual(tr2.play_id, tr1a.play_id);
  assert.equal(tr2.remaining_seconds, 90, 'independent second session gets 90s remaining after first 30s floor');
  assert.equal(row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds, 60);
  assert.equal(row(env, "SELECT sessions FROM trials WHERE user_id = 'u_p'").sessions, 2);

  // 4. Exhausted trial refuses new launch_key without inserting trial_launches
  await beginTrial(env, proj, settings, 'u_p', { launchKey: 'lk_tab_three_99', now: T0 + 600 });
  await beginTrial(env, proj, settings, 'u_p', { launchKey: 'lk_tab_four_999', now: T0 + 700 });
  assert.equal(row(env, "SELECT seconds FROM trials WHERE user_id = 'u_p'").seconds, 120);
  await assert.rejects(() => beginTrial(env, proj, settings, 'u_p', { launchKey: 'lk_tab_five_over', now: T0 + 800 }), /free trial is used up/);
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM trial_launches WHERE launch_key = 'lk_tab_five_over'").n, 0);
});

// Audit R17: the refund play time counts only what the platform saw open, by server timestamps.
const { verifiedSeconds, gapAfter } = await import('../src/play-clock.ts');
const core = await import('../src/clock-core.ts');

test('R17: two tabs open at the same time count their shared time once for the refund play time', async () => {
  const env = setup();
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('ps2', 'g1', 1, 'live', 'u_p', 'player', ?, ?)").run(T0, T0);
  for (let k = 1; k <= 10; k++) for (const sid of ['ps1', 'ps2']) await checkIn(env, S, sid, 'u_p', 30_000, T0 + k * 30_000 + (sid === 'ps2' ? 100 : 0));
  // 5 minutes in two tabs is 5 minutes of play, not 10
  assert.equal(await playedSeconds(env, 'u_p', 'g1'), 300);
});

test('R17: a computer that slept for hours does not add the sleep to the refund play time', async () => {
  const env = setup();
  for (let k = 1; k <= 4; k++) await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + k * 30_000);   // 2 minutes
  const back = T0 + 120_000 + 8 * 3600_000;                                                         // slept 8 hours
  await checkIn(env, S, 'ps1', 'u_p', 30_000, back);
  await checkIn(env, S, 'ps1', 'u_p', 30_000, back + 30_000);
  // 2 minutes, the 60 s grace for the check-in after the sleep, and 30 s after it
  assert.equal(await playedSeconds(env, 'u_p', 'g1'), 120 + 60 + 30);
  assert.equal(play(env).gap_ms, 8 * 3600_000 - MAX_CREDIT_MS);
});

test('R17: a short network drop stays inside the grace and is counted', async () => {
  const env = setup();
  await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + 30_000);
  await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + 85_000);   // one check-in lost: 55 s apart
  await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + 115_000);
  assert.equal(play(env).gap_ms, 0);
  assert.equal(await playedSeconds(env, 'u_p', 'g1'), 115);
});

test('R17: verifiedSeconds takes the smaller of the sessions summed and the union of their spans', () => {
  assert.equal(verifiedSeconds([]), 0);
  assert.equal(verifiedSeconds([{ started_at: 0, seen_at: null }]), 0);
  assert.equal(verifiedSeconds([{ started_at: 0, seen_at: 60_000 }, { started_at: 120_000, seen_at: 180_000 }]), 120);
  assert.equal(verifiedSeconds([{ started_at: 0, seen_at: 60_000 }, { started_at: 30_000, seen_at: 90_000 }]), 90);
  assert.equal(verifiedSeconds([{ started_at: 0, seen_at: 3600_000, gap_ms: 3500_000 }]), 100);
  assert.equal(gapAfter(0, MAX_CREDIT_MS), 0);
  assert.equal(gapAfter(0, MAX_CREDIT_MS + 5000), 5000);
});

test('R17: the play clock at scale records the same gaps as the database clock', async () => {
  const env = setup();
  const r = play(env), book = core.emptyBook();
  book.scopes.g1 = { clock_at: 0, last_counted_at: 0, clock_saved: 0 };
  const s = core.openInBook(book, r, T0);
  const times = [T0 + 30_000, T0 + 60_000, T0 + 3600_000, T0 + 3630_000];
  for (const t of times) { core.checkInBook(book, 'ps1', 'u_p', 30_000, t, 30); await checkIn(env, S, 'ps1', 'u_p', 30_000, t); }
  assert.equal(s.gap_ms, play(env).gap_ms);
  assert.ok(core.dirtySessions(book).includes(s));
  core.markFlushed(book, [s], T0 + 3630_000);
  assert.equal(s.saved.gap_ms, s.gap_ms);
  // a book saved before gap_ms existed carries on from zero
  delete s.gap_ms;
  core.checkInBook(book, 'ps1', 'u_p', 30_000, T0 + 3660_000, 30);
  assert.equal(s.gap_ms, 0);
});

test('R17: the page\'s last check-in (final) marks the session closed, on the database clock and the clock at scale', async () => {
  const env = setup();
  await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + 30_000);
  assert.equal(play(env).closed, 0);
  await checkIn(env, S, 'ps1', 'u_p', 10_000, T0 + 40_000, true);
  assert.equal(play(env).closed, 1);
  const afterClose = await checkIn(env, S, 'ps1', 'u_p', 30_000, T0 + 70_000);
  assert.equal(afterClose.ok, false);
  assert.equal(afterClose.reason, 'ended');
  const r = { ...play(env), closed: 0, seen_at: null }, book = core.emptyBook();
  book.scopes.g1 = { clock_at: 0, last_counted_at: 0, clock_saved: 0 };
  const s = core.openInBook(book, r, T0);
  core.checkInBook(book, 'ps1', 'u_p', 30_000, T0 + 30_000, 30);
  assert.ok(!s.closed);
  core.markFlushed(book, [s], T0 + 30_000);
  core.checkInBook(book, 'ps1', 'u_p', 10_000, T0 + 40_000, 30, true);
  assert.equal(s.closed, 1);
  assert.ok(core.dirtySessions(book).includes(s), 'the close is written out');
  assert.match(readFileSync(new URL('../web/src/play-clock.ts', import.meta.url), 'utf8'), /final: true/);
});
