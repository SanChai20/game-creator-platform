// Regression tests for the whole-codebase review of 2026-12-20 (main 4a885aa, findings F1-F13). Each test names the
// finding it covers and fails on the code before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { rt } = await import('../src/routes/rt.ts');
const { playKey } = await import('../src/deploy.ts');
const { Hono } = await import('hono');
const { signPlayToken, trialStillOpen } = await import('../src/runtime/game-worker.js');
const { checkIn } = await import('../src/play-clock.ts');
const clips = await import('../src/clips.js');
const levels = await import('../src/levels.js');
const { skillCopied } = await import('../src/skills.ts');
const { getSettings } = await import('../src/settings.ts');
const { hideOwnerGamesStmt, unhideOwnerGamesStmt } = await import('../src/risk.ts');
const { reviewReports } = await import('../src/store-quality.ts');
const jams = await import('../src/jams.js');

const app = new Hono().route('/', rt);
app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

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
  return { prepare: (q) => stmt(q), batch: async (l) => { const out = []; for (const s of l) out.push(await s.run()); return out; }, sql };
}
const code = (c) => (e) => e.code === c;

// ---- F1: a free trial cannot be stretched by closing its session early -------------------------------------------------
async function trialWorld() {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES ('u_p', 'p@x', 'P', '', 'active', 1, 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, trial_minutes, created_at, updated_at) VALUES ('game01', 'u_maker', 'g', 'G', 'live', 1, 500, 60, 0, 0)").run();
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('login_p', 'u_p', ?, ?)").run(t, t + 86400000);
  const started = t - 10 * 60_000, until = started + 60 * 60_000;
  // a trial session 10 minutes old, charged only its 30-second minimum so far
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id, trial, trial_seconds, trial_until) VALUES ('ps_1', 'game01', 1, 'live', 'u_p', 'player', ?, ?, 'login_p', 1, 30, ?)").run(started, started, until);
  DB.sql.prepare("INSERT INTO trials (project_id, user_id, seconds, sessions, started_at, last_at) VALUES ('game01', 'u_p', 30, 1, ?, ?)").run(started, started);
  const key = await playKey(env, 'game01', 'live');
  const token = await signPlayToken({ g: 'game01', e: 'live', u: 'u_p', n: 'P', k: 'player', s: 'ps_1', x: Math.floor(until / 1000) + 20, tr: 1 }, key);
  const call = async (path, body = {}) => { const r = await app.request(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ t: token, ...body }) }, env); return { status: r.status, body: await r.json() }; };
  const used = () => DB.sql.prepare("SELECT seconds FROM trials WHERE project_id = 'game01' AND user_id = 'u_p'").get().seconds;
  return { DB, env, t, token, call, used };
}

test('F1: a trial session closed by its own last check-in refuses its token, and the time it was used is charged', async () => {
  const w = await trialWorld();
  // the page's last check-in (pagehide), sent early by the player: the session is closed
  const r = await checkIn(w.env, { play_min_seconds: 30 }, 'ps_1', 'u_p', 1000, Date.now(), true);
  assert.equal(r.ok, true);
  assert.ok(w.DB.sql.prepare("SELECT closed FROM plays WHERE id = 'ps_1'").get().closed > 0);
  const before = w.used();
  // the game goes on calling the services (and the game Worker asks /check before serving files): all refused now
  for (const path of ['/check', '/save', '/beat']) {
    const res = await w.call(path, path === '/save' ? { op: 'get', key: 'k' } : {});
    assert.equal(res.status, 401, path); assert.equal(res.body.code, 'session_ended', path);
  }
  // and the 10 minutes it was open are charged, so the next session starts from what was really played
  assert.ok(w.used() >= 590, `charged ${w.used()} s (was ${before})`);
});

test('F1: an open trial session is charged whenever its token calls the services, and keeps working', async () => {
  const w = await trialWorld();
  const res = await w.call('/check');
  assert.equal(res.status, 200);
  assert.ok(w.used() >= 590, `charged ${w.used()} s`);
  // a second call at once charges nothing more
  const u = w.used(); await w.call('/check'); assert.ok(w.used() - u <= 1);
});

test('F1: the game Worker serves a trial\'s files only on a clear yes, keeps a refusal, and asks again after no answer', async () => {
  let asked = 0, answer = 200, fail = false;
  const env = { PLATFORM: 'https://platform.test', __testFetch: async () => { asked++; if (fail) throw new Error('timeout'); return new Response('{}', { status: answer }); } };
  const p = { g: 'g9', e: 'live', s: 'ps_f1', u: 'u_p', tr: 1 };
  assert.equal(await trialStillOpen(env, 'tok', p), true);
  assert.equal(await trialStillOpen(env, 'tok', p), true);
  assert.equal(asked, 1, 'a yes is kept for a few seconds');
  const q = { ...p, s: 'ps_f2' };
  answer = 401;
  assert.equal(await trialStillOpen(env, 'tok', q), false);
  answer = 200;
  assert.equal(await trialStillOpen(env, 'tok', q), false, 'a closed session never reopens');
  // the platform out of reach or answering oddly: refused (fails closed), and asked again next time
  const r = { ...p, s: 'ps_f3' };
  fail = true; asked = 0;
  assert.equal(await trialStillOpen(env, 'tok', r), false);
  fail = false; answer = 500;
  assert.equal(await trialStillOpen(env, 'tok', r), false);
  answer = 200;
  assert.equal(await trialStillOpen(env, 'tok', r), true);
  assert.equal(asked, 3);
  const src = readFileSync(new URL('../src/runtime/game-worker.js', import.meta.url), 'utf8');
  assert.match(src, /fileAuth\.tr && !\(await trialStillOpen\(env, token, fileAuth\)\)/);
  assert.match(src, /auth\.tr \? trialStillOpen\(env, token, auth\) : stillBound\(env, token\)/);
});

test('F1: a closed trial session ends in rooms and matches too (the shared session check), and its use is charged', async () => {
  const { bindingProblem } = await import('../src/session-binding.js');
  const { chargeTrialUse } = await import('../src/trials.ts');
  const w = await trialWorld();
  const tok = { g: 'game01', e: 'live', u: 'u_p', k: 'player', s: 'ps_1', tr: 1 };
  assert.equal(await bindingProblem(w.DB, tok, Date.now()), null, 'open: fine');
  // the page's last check-in 30 seconds in (or a newer trial session) closes it
  w.DB.sql.prepare("UPDATE plays SET closed = 1 WHERE id = 'ps_1'").run();
  for (const closed of [1, 2]) {
    w.DB.sql.prepare("UPDATE plays SET closed = ? WHERE id = 'ps_1'").run(closed);
    const pr = await bindingProblem(w.DB, tok, Date.now());
    assert.equal(pr?.code, 'session_ended'); assert.equal(pr?.reason, 'trial_closed');
  }
  // the room, the matchmaker and a running match charge it for being still in use when they find it
  await chargeTrialUse(w.DB, 'ps_1', 'game01', Date.now());
  assert.ok(w.used() >= 590, `charged ${w.used()} s`);
  // a non-trial session is never charged as a trial (closed live sessions still return session_closed, open ones pass)
  w.DB.sql.prepare("UPDATE plays SET trial = 0 WHERE id = 'ps_1'").run();
  assert.equal((await bindingProblem(w.DB, { ...tok, tr: 0 }, Date.now()))?.reason, 'session_closed');
  w.DB.sql.prepare("UPDATE plays SET closed = 0 WHERE id = 'ps_1'").run();
  assert.equal(await bindingProblem(w.DB, { ...tok, tr: 0 }, Date.now()), null);
  for (const f of ['../src/room.ts', '../src/matchmaker.ts', '../src/routes/rt.ts']) {
    assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /reason === 'trial_closed'\) await chargeTrialUse/, f);
  }
});

test('F1: the same launch again (a retry) of a session its page closed is charged to now and opened again', async () => {
  const { beginTrial } = await import('../src/trials.ts');
  const w = await trialWorld();
  const p = w.DB.sql.prepare("SELECT * FROM projects WHERE id = 'game01'").get(), S = { trials_enabled: true, trial_max_minutes: 120 };
  const first = await beginTrial(w.env, p, S, 'u_p', { launchKey: 'launch-key-0001', playId: 'ps_2' });
  w.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_seconds, trial_until) VALUES ('ps_2', 'game01', 1, 'live', 'u_p', 'player', ?, ?, 1, 30, ?)").run(first.started_at, first.started_at, first.trial_until);
  w.DB.sql.prepare("UPDATE plays SET closed = 1 WHERE id = 'ps_2'").run();
  const again = await beginTrial(w.env, p, S, 'u_p', { launchKey: 'launch-key-0001', playId: 'ps_3' });
  assert.equal(again.play_id, 'ps_2'); assert.equal(again.resumed, true);
  assert.equal(w.DB.sql.prepare("SELECT closed FROM plays WHERE id = 'ps_2'").get().closed, 0);
});

// ---- F2: the creator cannot lift the platform's hiding of a clip or level ---------------------------------------------
function contentWorld() {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  for (const u of ['u_a', 'u_c']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", u, u + '@x', u);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 1)");
  return { db, q };
}

test('F2: hiding an already hidden clip keeps who hid it, so the creator cannot then show it', async () => {
  for (const by of ['moderation_pending', 'admin', 'reports']) {
    const { db, q } = contentWorld();
    q("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, reports, hidden_at, hidden_by, created_at) VALUES ('c1', 'g1', 'u_a', 'k', 'video/webm', 1, 5000, ?, 5, ?, 1)", by === 'reports' ? 3 : 0, by);
    await clips.setHidden(db, 'c1', 'u_c', true);
    const row = db.sql.prepare("SELECT hidden_by, hidden_at, reports FROM clips WHERE id = 'c1'").get();
    assert.equal(row.hidden_by, by, by); assert.equal(row.hidden_at, 5);
    await assert.rejects(clips.setHidden(db, 'c1', 'u_c', false), code('forbidden'), by);
    // an admin's own hide takes it over, and an admin can show it
    await clips.setHidden(db, 'c1', 'u_x', true, true);
    assert.equal(db.sql.prepare("SELECT hidden_by FROM clips WHERE id = 'c1'").get().hidden_by, 'admin');
    await clips.setHidden(db, 'c1', 'u_x', false, true);
    assert.equal(db.sql.prepare("SELECT hidden_at FROM clips WHERE id = 'c1'").get().hidden_at, null);
  }
});

test('F2: a clip reported while the creator had it hidden stays hidden for the reports; showing keeps the reports', async () => {
  const { db, q } = contentWorld();
  q("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, reports, hidden_at, hidden_by, created_at) VALUES ('c1', 'g1', 'u_a', 'k', 'video/webm', 1, 5000, 3, 5, 'creator', 1)");
  await assert.rejects(clips.setHidden(db, 'c1', 'u_c', false), code('forbidden'));
  assert.equal(db.sql.prepare("SELECT hidden_by FROM clips WHERE id = 'c1'").get().hidden_by, 'reports');
  q("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, reports, hidden_at, hidden_by, created_at) VALUES ('c2', 'g1', 'u_a', 'k2', 'video/webm', 1, 5000, 2, 5, 'creator', 1)");
  q("INSERT INTO clip_reports (clip_id, user_id, reason, created_at) VALUES ('c2', 'u_x', 'x', 1)");
  await clips.setHidden(db, 'c2', 'u_c', false);
  assert.equal(db.sql.prepare("SELECT reports FROM clips WHERE id = 'c2'").get().reports, 2, 'the creator does not clear the reports');
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM clip_reports WHERE clip_id = 'c2'").get().n, 1);
});

test('F2: the same for levels', async () => {
  for (const by of ['admin', 'reports']) {
    const { db, q } = contentWorld();
    q("INSERT INTO levels (id, project_id, user_id, title, data, bytes, reports, hidden_at, hidden_by, created_at, updated_at) VALUES ('l1', 'g1', 'u_a', 'Level', '{}', 2, ?, 5, ?, 1, 1)", by === 'reports' ? 3 : 0, by);
    await levels.setHidden(db, 'l1', 'u_c', true);
    assert.equal(db.sql.prepare("SELECT hidden_by FROM levels WHERE id = 'l1'").get().hidden_by, by, by);
    await assert.rejects(levels.setHidden(db, 'l1', 'u_c', false), code('forbidden'), by);
  }
});

// ---- F3: build-skill copies never write to the settings table ---------------------------------------------------------
test('F3: copy marks expire in rate_limits, count once an hour per reader, and settings reads skip internal rows', async () => {
  const DB = d1(), env = { DB };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_c', 'c@x', 'C', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 0, 1, 1)").run();
  for (let i = 0; i < 5; i++) await skillCopied(env, null, 'g1', 'net:10.0.0.' + i);
  await skillCopied(env, null, 'g1', 'net:10.0.0.1');
  assert.equal(DB.sql.prepare("SELECT skill_copies FROM projects WHERE id = 'g1'").get().skill_copies, 5);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE '\\_skill%' ESCAPE '\\'").get().n, 0);
  assert.ok(DB.sql.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE k LIKE 'skill_copy:%'").get().n === 5);
  // a network past the cap is not counted, and not refused
  for (let i = 0; i < 70; i++) await skillCopied(env, null, 'g1', 'net:10.9.9.9');
  // getSettings never reads internal state rows, however many there are
  DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('_junk', '1', 1), ('trials_enabled', 'false', 1)").run();
  const s = await getSettings(env, true);
  assert.equal(s.trials_enabled, false);
  // and the migration clears the rows the old code left
  const m = readFileSync(new URL('../migrations/0156_skill_copy_marks.sql', import.meta.url), 'utf8');
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
  sql.exec("INSERT INTO settings VALUES ('_skill_copy:g1:net:1', '1', 1), ('_workers_subdomain', '\"x\"', 1), ('trials_enabled', 'true', 1)");
  sql.exec(m);
  assert.deepEqual(sql.prepare('SELECT key FROM settings ORDER BY key').all().map((r) => r.key), ['_workers_subdomain', 'trials_enabled']);
});

// ---- F4: a disqualified jam entry cannot be withdrawn and entered again -----------------------------------------------
test('F4: withdrawing a disqualified entry is refused, so the disqualification stays', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a), T = 1_800_000_000_000, H = 3600_000, D = 86400_000;
  q("INSERT INTO users (id, email, name, pw_hash, status, role, creator, created_at, email_verified_at) VALUES ('u_admin', 'a@x', 'A', '', 'active', 'admin', 0, 1, 1)");
  q("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at, email_verified_at) VALUES ('u_c1', 'c@x', 'C', '', 'active', 1, 1, 1)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, created_at, updated_at) VALUES ('new1', 'u_c1', 'new1', 'N', 'live', 1, ?, 0, ?, ?)", T + H, T + H, T + H);
  const jam = await jams.bySlug(db, (await jams.hostJam(db, 'u_admin', { title: 'Winter Jam', theme: 'Frozen', starts_at: T, ends_at: T + 2 * D, voting_ends_at: T + 4 * D, criteria: ['Fun'] }, T - D)).slug);
  await jams.submit(db, jam, 'u_c1', db.sql.prepare("SELECT * FROM projects WHERE id = 'new1'").get(), T + 3 * H);
  q("UPDATE jam_entries SET disqualified_at = ?, disqualified_reason = 'vote ring' WHERE project_id = 'new1'", T + 4 * H);
  await assert.rejects(jams.withdraw(db, jam, 'u_c1', 'new1', T + 5 * H), code('disqualified'));
  assert.ok(db.sql.prepare("SELECT disqualified_at FROM jam_entries WHERE project_id = 'new1'").get().disqualified_at);
  // an entry that was not disqualified is still withdrawn as before
  q("UPDATE jam_entries SET disqualified_at = NULL WHERE project_id = 'new1'");
  await jams.withdraw(db, jam, 'u_c1', 'new1', T + 5 * H);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM jam_entries WHERE project_id = 'new1'").get().n, 0);
});

// ---- F5: lifting a suspension restores each game's own earlier hiding ------------------------------------------------
test('F5: a game hidden before the suspension stays hidden after it is lifted; the rest come back', async () => {
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  const game = (id, hiddenAt, reason) => q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, hidden_at, hidden_reason, created_at, updated_at) VALUES (?, 'u_c', ?, 'G', 'live', 1, 0, ?, ?, 1, 1)", id, id, hiddenAt, reason);
  game('clean', null, null); game('reported', 10, 'reports'); game('byadmin', 20, 'admin'); game('offplat', 30, 'risk_offplatform');
  await hideOwnerGamesStmt(DB, 'u_c', 'owner_suspended', 100, ['reports', 'admin']).run();
  const rows = () => Object.fromEntries(DB.sql.prepare('SELECT id, hidden_at, hidden_reason FROM projects ORDER BY id').all().map((r) => [r.id, [r.hidden_at, r.hidden_reason]]));
  assert.deepEqual(rows(), { byadmin: [20, 'owner_suspended'], clean: [100, 'owner_suspended'], offplat: [30, 'risk_offplatform'], reported: [10, 'owner_suspended'] });
  await unhideOwnerGamesStmt(DB, 'u_c', 'owner_suspended').run();
  assert.deepEqual(rows(), { byadmin: [20, 'admin'], clean: [null, null], offplat: [30, 'risk_offplatform'], reported: [10, 'reports'] });
});

test('F5: an admin\'s report decision made during the suspension is what remains once it is lifted', async () => {
  const DB = d1(), env = { DB }, q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, hidden_at, hidden_reason, created_at, updated_at) VALUES ('a', 'u_c', 'a', 'G', 'live', 1, 0, 10, 'reports', 1, 1), ('b', 'u_c', 'b', 'G', 'live', 1, 0, NULL, NULL, 1, 1)");
  await hideOwnerGamesStmt(DB, 'u_c', 'owner_suspended', 100, ['reports', 'admin']).run();
  await reviewReports(env, 'u_admin', { id: 'a', live_version: 1 }, 'dismiss', 200);
  await reviewReports(env, 'u_admin', { id: 'b', live_version: 1 }, 'hide', 200);
  await unhideOwnerGamesStmt(DB, 'u_c', 'owner_suspended').run();
  const r = Object.fromEntries(DB.sql.prepare('SELECT id, hidden_reason FROM projects').all().map((x) => [x.id, x.hidden_reason]));
  assert.deepEqual(r, { a: null, b: 'admin' });
  // both places that suspend an account use the helpers
  for (const f of ['../src/routes/admin.ts', '../src/risk-admin.ts']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /hidden_reason = 'owner_suspended' WHERE/, f);
    assert.match(src, /hideOwnerGamesStmt\(/, f);
  }
});

// ---- F6: a game the platform hid tells no one about its posts --------------------------------------------------------
test('F6: a devlog of a hidden live game notifies no follower; shown again, it does', async () => {
  const { postDevlog } = await import('../src/devlogs.js');
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  for (const u of ['u_c', 'u_f1', 'u_f2']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", u, u + '@x', u);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, hidden_at, hidden_reason, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 5, 'reports', 1, 1)");
  for (const f of ['u_f1', 'u_f2']) q("INSERT INTO follows (follower_id, creator_id, created_at) VALUES (?, 'u_c', 1)", f);
  const game = () => DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const r = await postDevlog(DB, game(), 'u_c', { title: 'Big update', body: 'New levels.' });
  assert.equal(r.notified, 0); assert.deepEqual(r.live, []);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'devlog'").get().n, 0);
  q("UPDATE projects SET hidden_at = NULL, hidden_reason = NULL WHERE id = 'g1'");
  const r2 = await postDevlog(DB, game(), 'u_c', { title: 'Another update', body: 'More levels.' });
  assert.equal(r2.notified, 2);
});

// ---- F7: watching a friend's room no longer fails on a missing column ------------------------------------------------
test('F7: a friend lets a viewer watch only the room the friend shares now, also past 25 friends; a seat in the match counts', async () => {
  const { authorizeAndMintWatchTicket } = await import('../src/services/orders.ts');
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a), t = Date.now();
  const sharing = {};   // the friend's presence: which game and room they share now (SocialHub watchInfo)
  const SOCIAL = { idFromName: (n) => n, get: (id) => ({ watchInfo: async () => sharing[id] || null }) };
  const env = { DB, SOCIAL };
  for (const u of ['u_c', 'u_v', 'u_fr']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", u, u + '@x', u);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 1)");
  q("INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES ('g1', 'live', 'rA', 2, ?), ('g1', 'live', 'rB', 2, ?)", t, t);
  // 30 other friends first, so the friend who plays is past the first 25
  for (let i = 0; i < 30; i++) q("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_v', ?, 1)", 'u_o' + String(i).padStart(2, '0'));
  q("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_v', 'u_fr', 2)");
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('ps_fr', 'g1', 1, 'live', 'u_fr', 'player', ?, ?)", t - 60_000, t - 60_000);
  sharing.u_fr = { game: { id: 'g1', slug: 'g1', title: 'G' }, room: 'rA' };
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), viewer = { id: 'u_v', role: 'user' };
  const r = await authorizeAndMintWatchTicket(env, viewer, p, { room: 'rA' });
  assert.equal(r.room, 'rA');
  await assert.rejects(authorizeAndMintWatchTicket(env, viewer, p, { room: 'rB' }), 'another room of the same game is not the friend\'s to share');
  // the friend stops showing what they play: nothing
  sharing.u_fr = null;
  await assert.rejects(authorizeAndMintWatchTicket(env, viewer, p, { room: 'rA' }));
  // a session that ended does not count even if presence lags
  sharing.u_fr = { game: { id: 'g1', slug: 'g1', title: 'G' }, room: 'rA' };
  q("UPDATE plays SET closed = 1 WHERE id = 'ps_fr'");
  await assert.rejects(authorizeAndMintWatchTicket(env, viewer, p, { room: 'rA' }));
  // a friend seated in that very match: its room
  q("INSERT INTO match_seats (match_id, project_id, env, user_id, created_at) VALUES ('rB', 'g1', 'live', 'u_fr', ?)", t);
  assert.equal((await authorizeAndMintWatchTicket(env, viewer, p, { room: 'rB' })).room, 'rB');
});

test('F7 (re-review 2026-12-21): with 26 and 60 friends playing the game at once, the one sharing the room is still found', async () => {
  const { authorizeAndMintWatchTicket } = await import('../src/services/orders.ts');
  for (const n of [26, 60]) {
    const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a), t = Date.now();
    const sharing = {}, asked = [];
    const SOCIAL = { idFromName: (id) => id, get: (id) => ({ watchInfo: async () => { asked.push(id); return sharing[id] || null; } }) };
    const env = { DB, SOCIAL };
    q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_c', 'c@x', 'c', '', 'active', 1), ('u_v', 'v@x', 'v', '', 'active', 1)");
    q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 1)");
    q("INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES ('g1', 'live', 'rA', 2, ?), ('g1', 'live', 'rB', 2, ?)", t, t);
    // n friends all playing this game now; the only one sharing rA sorts last, so it is past any first page
    const ids = Array.from({ length: n }, (_, i) => 'u_f' + String(i).padStart(3, '0'));
    for (const id of ids) {
      q("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_v', ?, 1)", id);
      q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, 'g1', 1, 'live', ?, 'player', ?, ?)", 'ps_' + id, id, t - 60_000, t - 60_000);
      sharing[id] = { game: { id: 'g1', slug: 'g1', title: 'G' }, room: 'rB' };
    }
    const sharer = ids[n - 1];
    sharing[sharer] = { game: { id: 'g1', slug: 'g1', title: 'G' }, room: 'rA' };
    const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), viewer = { id: 'u_v', role: 'user' };
    assert.equal((await authorizeAndMintWatchTicket(env, viewer, p, { room: 'rA' })).room, 'rA', `${n} friends: the sharer of rA is found`);
    assert.ok(asked.includes(sharer));
    // nobody shares rC: every friend is asked once, then refused
    q("INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES ('g1', 'live', 'rC', 2, ?)", t);
    asked.length = 0;
    await assert.rejects(authorizeAndMintWatchTicket(env, viewer, p, { room: 'rC' }), (e) => e.status === 403);
    assert.equal(asked.length, n, 'each friend asked exactly once');
    // the sharer moves to rB: rA is refused now
    sharing[sharer] = { game: { id: 'g1', slug: 'g1', title: 'G' }, room: 'rB' };
    await assert.rejects(authorizeAndMintWatchTicket(env, viewer, p, { room: 'rA' }), (e) => e.status === 403);
  }
});

// ---- F8: a team member's preview of a paid game renews ---------------------------------------------------------------
test('F8: a member with dev access renews a paid game\'s preview token; a stranger does not', async () => {
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, q = (s, ...a) => DB.sql.prepare(s).run(...a), t = Date.now();
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, price_cents, created_at, updated_at) VALUES ('game01', 'u_maker', 'g', 'G', 'live', 1, 2, 500, 0, 0)");
  for (const [u, login] of [['u_mem', 'login_m'], ['u_str', 'login_s']]) {
    q("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", login, u, t, t + 86400000);
    q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES (?, 'game01', 2, 'preview', ?, 'player', ?, ?, ?)", 'ps_' + u, u, t, t, login);
  }
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('game01', 'u_mem', 'member', '{\"dev\":1}', 'u_maker', 1, 1)");
  const key = await playKey(env, 'game01', 'preview');
  const renew = async (u) => {
    const tok = await signPlayToken({ g: 'game01', e: 'preview', u, n: u, k: 'player', s: 'ps_' + u, x: Math.floor(t / 1000) + 60 }, key);
    const r = await app.request('/renew', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ t: tok }) }, env);
    return { status: r.status, body: await r.json() };
  };
  const m = await renew('u_mem');
  assert.equal(m.status, 200); assert.equal(typeof m.body.token, 'string');
  const s = await renew('u_str');
  assert.equal(s.status, 402); assert.equal(s.body.code, 'not_owned');
});

// ---- F9: a vote keeps the network as sign-ins do, so the freeze audit can compare them -------------------------------
test('F9: the vote route hashes the network with the platform key and the browser as sign-ins do; no raw-IP hash is stored', async () => {
  const src = readFileSync(new URL('../src/routes/api/social.ts', import.meta.url), 'utf8');
  assert.match(src, /ip_hash = await ipHash\(c\.env, c\.req\.raw\), ua_hash = await uaHashOf\(/);
  assert.doesNotMatch(src, /vote\([^)]*\{ ip, ua/);
  const { uaHashOf } = await import('../src/risk.ts');
  assert.match(await uaHashOf('Browser/2.0'), /^[0-9a-f]{16}$/);
  const jsrc = readFileSync(new URL('../src/jams.js', import.meta.url), 'utf8');
  assert.doesNotMatch(jsrc, /sha256Hex\(meta\?\.ip\)/, 'a raw address is never hashed and stored');
});


// ---- F10: a sign-in handoff code works only from the network it was made on ------------------------------------------
test('F10: a handoff code redeemed from another network signs no one in; from the same network it does', async () => {
  const { issueHandoff, redeemHandoff } = await import('../src/handoff.ts');
  const { ipHash } = await import('../src/auth.ts');
  const DB = d1(), t = Date.now();
  const env = { DB, SESSION_SECRET: 's', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_att', 'a@x', 'A', '', 'user', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, method) VALUES ('login_att', 'u_att', ?, ?, 'email')").run(t, t + 86400_000);
  const req = (ip) => new Request('https://creator.hearthcade.com/api/auth/handoff/redeem', { method: 'POST', headers: { 'user-agent': 'X', 'cf-connecting-ip': ip } });
  const net = await ipHash(env, req('203.0.113.5'));
  // the maker's code, sent in a link to someone on another network
  assert.equal((await redeemHandoff(env, req('198.51.100.9'), 'creator', await issueHandoff(env, 'u_att', 'login_att', 'creator', net))).ok, false);
  // the maker's own app and browser, on one network
  assert.equal((await redeemHandoff(env, req('203.0.113.5'), 'creator', await issueHandoff(env, 'u_att', 'login_att', 'creator', net))).ok, true);
  const src = readFileSync(new URL('../src/routes/api/auth.ts', import.meta.url), 'utf8');
  assert.match(src, /issueHandoff\(c\.env, u\.id, loginId, to, await ipHash\(c\.env, c\.req\.raw\)\)/);
});

test('F10: the page learns which account a code is for (masked email) without using it, and a "not me" uses it up', async () => {
  const { issueHandoff, peekHandoff, redeemHandoff, dropHandoff, maskEmail } = await import('../src/handoff.ts');
  const DB = d1(), t = Date.now();
  const env = { DB, SESSION_SECRET: 's', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_att', 'mallory@example.com', 'Mallory', '', 'user', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, method) VALUES ('login_att', 'u_att', ?, ?, 'email')").run(t, t + 86400_000);
  const req = new Request('https://creator.hearthcade.com/api/auth/handoff/peek', { method: 'POST' });
  const code = await issueHandoff(env, 'u_att', 'login_att', 'creator');
  assert.deepEqual(await peekHandoff(env, req, 'creator', code), { name: 'Mallory', email: 'ma•••@example.com' });
  assert.equal(await peekHandoff(env, req, 'play', code), null, 'only on the site it was made for');
  assert.equal((await redeemHandoff(env, req, 'creator', code)).ok, true, 'peeking did not use it up');
  const code2 = await issueHandoff(env, 'u_att', 'login_att', 'creator');
  await dropHandoff(env, code2);
  assert.equal(await peekHandoff(env, req, 'creator', code2), null);
  assert.equal(maskEmail('a@b.co'), 'a•••@b.co');
  const api = readFileSync(new URL('../src/routes/api/auth.ts', import.meta.url), 'utf8');
  assert.match(api, /api\.post\('\/auth\/handoff\/peek'/);
  assert.match(api, /if \(c\.get\('user'\) \|\| b\.decline === true\) \{ if \(code\) await dropHandoff/);
  // the page no longer signs in on arrival: it asks first
  const main = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');
  assert.match(main, /<HandoffPrompt account=\{handoff\}/);
  assert.doesNotMatch(main, /redeemArrivedHandoff/);
});

// ---- F11: revoking an agent ends only the caller's own links ---------------------------------------------------------
test('F11: dropping a grant\'s links for one account leaves another account\'s links with that grant id', async () => {
  const { dropGrantLinks } = await import('../src/grant-links.ts');
  const DB = d1(), env = { DB }, cols = (tbl) => DB.sql.prepare(`PRAGMA table_info(${tbl})`).all();
  // one link each for two accounts under the same grant id (the most a guess of a random id could reach)
  for (const tbl of ['uploads', 'downloads']) {
    for (const u of ['u_me', 'u_other']) {
      const row = {};
      for (const c of cols(tbl)) if (c.notnull && c.dflt_value == null) row[c.name] = c.type.toUpperCase().includes('INT') ? 1 : 'x';
      Object.assign(row, { user_id: u, grant_id: 'gr_1' });
      const pk = cols(tbl).find((c) => c.pk); if (pk) row[pk.name] = tbl + '_' + u;
      const k = Object.keys(row);
      DB.sql.prepare(`INSERT INTO ${tbl} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row));
    }
  }
  await dropGrantLinks(env, 'gr_1', 'u_me');
  for (const tbl of ['uploads', 'downloads']) assert.deepEqual(DB.sql.prepare(`SELECT user_id FROM ${tbl}`).all().map((r) => r.user_id), ['u_other'], tbl);
  const src = readFileSync(new URL('../src/routes/api/games.ts', import.meta.url), 'utf8');
  assert.match(src, /dropGrantLinks\(c\.env, c\.req\.param\('id'\), u\.id\)/);
});

// ---- F12: another player's profile does not name hidden achievements --------------------------------------------------
test('F12: a hidden achievement is left out of someone else\'s profile and shown on one\'s own', async () => {
  const { profileOf } = await import('../src/profiles.js');
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_p', 'p@x', 'P', '', 'active', 1)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 1)");
  const defs = [{ id: 'open', name: 'First steps' }, { id: 'twist', name: 'The king was the traitor', hidden: true }];
  q("INSERT INTO versions (project_id, n, status, created_at, manifest) VALUES ('g1', 1, 'verified', 1, ?)", JSON.stringify({ achievements: defs }));
  q("INSERT INTO achievement_unlocks (project_id, user_id, ach_id, unlocked_at) VALUES ('g1', 'u_p', 'open', 1), ('g1', 'u_p', 'twist', 2)");
  const other = await profileOf(DB, 'u_p', { self: false });
  assert.deepEqual(other.achievements.map((a) => a.id), ['open']);
  const mine = await profileOf(DB, 'u_p', { self: true });
  assert.deepEqual(mine.achievements.map((a) => a.id).sort(), ['open', 'twist']);
});

// ---- F13: the third report hides a post even when two arrive together ------------------------------------------------
test('F13: the hide decision uses the count after this report, so a report racing another still hides at three', async () => {
  const { reportPost } = await import('../src/community.js');
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a);
  for (const u of ['u_c', 'u_a', 'u_r1', 'u_r2', 'u_r3']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", u, u + '@x', u);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G', 'live', 1, 0, 1, 1)");
  for (const u of ['u_r1', 'u_r2', 'u_r3']) q("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, counted) VALUES (?, 'g1', 1, 'live', ?, 1, 1, 1)", 'ps_' + u, u);
  const cols = DB.sql.prepare('PRAGMA table_info(board_posts)').all(), row = {};
  for (const c of cols) if (c.notnull && c.dflt_value == null) row[c.name] = c.type.toUpperCase().includes('INT') ? 1 : 'x';
  Object.assign(row, { id: 'bp1', project_id: 'g1', user_id: 'u_a' });
  q(`INSERT INTO board_posts (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, ...Object.values(row));
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await reportPost(DB, p, { id: 'u_r1', role: 'user' }, 'bp1', 'spam');
  // two reports at once: both read the post with 1 report, before either counted
  await Promise.all([reportPost(DB, p, { id: 'u_r2', role: 'user' }, 'bp1', 'spam'), reportPost(DB, p, { id: 'u_r3', role: 'user' }, 'bp1', 'spam')]);
  const r = DB.sql.prepare("SELECT reports, hidden_at, hidden_by FROM board_posts WHERE id = 'bp1'").get();
  assert.equal(r.reports, 3); assert.ok(r.hidden_at, 'hidden at the third report'); assert.equal(r.hidden_by, 'reports');
});

test('F3: every setting name starts with a lowercase letter, so getSettings reads them through the key index only', async () => {
  const { SETTING_DEFS } = await import('../src/settings.ts');
  assert.deepEqual(Object.keys(SETTING_DEFS).filter((k) => !/^[a-z]/.test(k)), []);
  const DB = d1();
  const plan = DB.sql.prepare("EXPLAIN QUERY PLAN SELECT key, value FROM settings WHERE key >= 'a' AND key < '{'").all().map((r) => r.detail).join(' ');
  assert.match(plan, /SEARCH settings USING INDEX/);
  assert.match(readFileSync(new URL('../src/settings.ts', import.meta.url), 'utf8'), /WHERE key >= 'a' AND key < '\{'/);
});
