// Regression tests for the acceptance review of 2026-12-20 (main 54123f83). Each test names the finding it covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { switchLive, FENCE_REFUSED } = await import('../src/go-live.ts');
const { versionEligible, confirmedFindings } = await import('../src/projects.ts');
const { bindingProblem } = await import('../src/session-binding.js');
const { bumpDisposition } = await import('../src/disposition.ts');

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
const T = 1_800_000_000_000;

// ---- H1: a review never lets through what verification found wrong --------------------------------------------------
const version = (checks, extra = {}) => ({ n: 4, status: 'failed', human_ok: 1, review: 'approved', review_note: null, report: JSON.stringify({ ok: false, checks }), ...extra });

test('H1: an approved review cannot qualify a version whose content review refused it', () => {
  const v = version([{ id: 'boots', ok: true }, { id: 'content', ok: false, label: 'Safe for players', detail: 'scam' }]);
  const el = versionEligible(v, true);
  assert.equal(el.ok, false);
  assert.equal(el.review, undefined, 'no review state: only a new version can fix it');
  assert.match(el.reason, /cannot override/);
  assert.deepEqual(confirmedFindings(JSON.parse(v.report)).map((f) => f.id), ['content']);
});

test('H1: a failed conduct check or a copy stands too; a review the browser could not run still works', () => {
  assert.equal(versionEligible(version([{ id: 'conduct', ok: false, label: 'Leaves the player\'s browser alone' }]), true).ok, false);
  assert.equal(versionEligible(version([{ id: 'original', ok: false, label: 'Original work', detail: 'copy' }]), true).ok, false);
  // what the browser could not check is for a person: the content review being unavailable, the originality judge holding it, WebGPU
  assert.equal(versionEligible(version([{ id: 'content', ok: false, label: 'Content review', detail: 'AI unavailable' }]), true).ok, true);
  assert.equal(versionEligible(version([{ id: 'original', ok: false, label: 'Original work review' }]), true).ok, true);
  assert.equal(versionEligible(version([{ id: 'boots', ok: false, label: 'The game boots' }]), true).ok, true);
  // and a version still being verified is reported as such, not as a finding
  assert.match(versionEligible(version([{ id: 'content', ok: false, label: 'Safe for players' }], { status: 'verifying' }), true).reason, /still verifying/);
});

// ---- H2: a release in flight never overwrites a takedown ----------------------------------------------------------------
function setup({ violation = null } = {}) {
  const DB = d1();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, next_version, cover_key, created_at, updated_at, published_at, violation_version) VALUES ('g1', 'u1', 'g', 'G', 'live', 30, 30, 31, 'c30', 0, 0, 111, ?)").run(violation);
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, published_at, screenshot_key) VALUES ('g1', 30, 'verified', 0, 111, 's30')").run();
  const env = { DB };
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const v = DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 30").get();
  const row = () => DB.sql.prepare("SELECT status, live_version, disposition_gen FROM projects WHERE id = 'g1'").get();
  return { env, p, v, row, DB };
}

test('H2: a "core feature broken" takedown made while the release ran keeps the game offline (shared host and own Worker)', async () => {
  for (const shared of [true, false]) {
    const s = setup(), fence = s.p.disposition_gen;
    // the gate passed; then an admin takes it down (the same version is what is being republished)
    await bumpDisposition(s.env, 'g1');
    s.DB.sql.prepare("UPDATE projects SET status = 'offline', violation_version = 30 WHERE id = 'g1'").run();
    const h = await switchLive(s.env, s.p, s.v, 'u', shared, async () => ({ ok: true, detail: 'healthy' }), async () => {}, { attemptId: 'a1', fence });
    assert.equal(h.ok, false); assert.equal(h.refused, true); assert.equal(h.detail, FENCE_REFUSED);
    assert.equal(s.row().status, 'offline', `still offline (${shared ? 'shared' : 'own Worker'})`);
  }
});

test('H2: any platform decision since the gate stops the switch, even for a newer version; without one the release goes live', async () => {
  const s = setup(), fence = s.p.disposition_gen;
  s.DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, screenshot_key) VALUES ('g1', 31, 'verified', 0, 's31')").run();
  const v31 = s.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 31").get();
  await bumpDisposition(s.env, 'g1');   // e.g. an admin took it offline
  assert.equal((await switchLive(s.env, s.p, v31, 'u', true, async () => ({ ok: true, detail: 'healthy' }), async () => {}, { attemptId: 'a2', fence })).ok, false);
  assert.equal(s.row().live_version, 30);
  assert.equal(s.DB.sql.prepare("SELECT published_at FROM versions WHERE project_id = 'g1' AND n = 31").get().published_at, null, 'not marked published');
  // a release whose gate saw the current state goes live
  const ok = await switchLive(s.env, s.p, v31, 'u', true, async (_e, _u, n) => ({ ok: s.row().live_version === n, detail: 'x' }), async () => {}, { attemptId: 'a3', fence: s.row().disposition_gen });
  assert.equal(ok.ok, true); assert.equal(s.row().live_version, 31);
});

test('H2: every takedown path bumps the decision counter', () => {
  const src = readFileSync(new URL('../src/takedown.ts', import.meta.url), 'utf8');
  for (const fn of ['takeOffline', 'takedownGame', 'markRemoved']) {
    const body = src.slice(src.indexOf(`export async function ${fn}`), src.indexOf('\n}\n', src.indexOf(`export async function ${fn}`)));
    assert.match(body, /bumpDisposition\(/, fn);
  }
  assert.match(readFileSync(new URL('../src/copyright.ts', import.meta.url), 'utf8'), /bumpDispositionStmt\(env, p\.id\)/);
  assert.match(readFileSync(new URL('../src/pipeline.ts', import.meta.url), 'utf8'), /fence = Number\(p\.disposition_gen/);
});

// ---- H3: a removal ends the sessions already open ------------------------------------------------------------------------
test('H3: once a game is removed or held by a copyright notice, its open sessions are refused on their next call', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('g1', 'u_o', 'g', 'G', 'live', 0, 0)");
  q("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('l1', 'u_a', 1, ?)", T * 2);
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps1', 'g1', 1, 'live', 'u_a', 'player', 1, 1, 'l1')");
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('pg1', 'g1', 1, 'live', 'guest_abc', 'player', 1, 1)");
  const buyer = { s: 'ps1', g: 'g1', e: 'live', u: 'u_a', k: 'player' }, guest = { s: 'pg1', g: 'g1', e: 'live', u: 'guest_abc', k: 'player' };
  assert.equal(await bindingProblem(db, buyer, T), null);
  assert.equal(await bindingProblem(db, guest, T), null);
  q("UPDATE projects SET status = 'removed' WHERE id = 'g1'");
  for (const tok of [buyer, guest]) {
    const p = await bindingProblem(db, tok, T);
    assert.equal(p.code, 'session_ended'); assert.equal(p.reason, 'unavailable');
  }
  q("UPDATE projects SET status = 'offline', copyright_hold = 'n1' WHERE id = 'g1'");
  assert.equal((await bindingProblem(db, buyer, T)).reason, 'unavailable');
  // a fixable takedown (offline for its buyers) keeps buyers playing
  q("UPDATE projects SET status = 'offline', owners_only = 1, copyright_hold = NULL WHERE id = 'g1'");
  assert.equal(await bindingProblem(db, buyer, T), null);
});

test('H3: the SDK closes the game on the refusal, and the game page explains it', () => {
  const sdk = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url), 'utf8');
  assert.match(sdk, /j\.code === 'session_ended'\) sessionEnded\(j\)/);
  assert.match(readFileSync(new URL('../web/src/pages/Game.tsx', import.meta.url), 'utf8'), /ended === 'unavailable'/);
});

// ---- the rest of the review --------------------------------------------------------------------------------------------
const { JAM_FREE_LOCK, canCreateProject } = await import('../src/projects.ts');
const { submit } = await import('../src/jams.js');
const { livePatrol } = await import('../src/live-patrol.ts');

function jamDb() {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, status, role, created_at) VALUES ('u1', 'a@x.io', 'A', '', 'active', 'user', 1)");
  q(`INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, created_at, updated_at) VALUES ('g1', 'u1', 'g1', 'G', 'live', 1, ?, 0, ?, ?)`, T, T, T);
  q(`INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at)
     VALUES ('j1', 'j1', 'u1', 'jam', 'Jam', 'Light', 'x', '["Fun"]', 0, ?, ?, ?, 0, 'active', 0, 'open', ?)`, T - 1000, T + 86400000, T + 5 * 86400000, T - 2000);
  return { db, q };
}

test('Jam race: an entry is written only while the game is still free (a price set meanwhile wins nothing)', async () => {
  const { db, q } = jamDb();
  const p = db.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  // the entry read the game as free; a price change landed before its write
  q("UPDATE projects SET price_cents = 499 WHERE id = 'g1'");
  await assert.rejects(submit(db, db.sql.prepare("SELECT * FROM jams WHERE id = 'j1'").get(), 'u1', p, T), (e) => e.code === 'paid');
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM jam_entries').get().n, 0);
  q("UPDATE projects SET price_cents = 0 WHERE id = 'g1'");
  assert.deepEqual(await submit(db, db.sql.prepare("SELECT * FROM jams WHERE id = 'j1'").get(), 'u1', p, T), { entered: true });
});

test('Jam race: a price write is refused while an entry keeps the game free (the other order)', () => {
  const { db, q } = jamDb();
  q("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j1', 'g1', 'u1', 1, ?)", T);
  const guard = ` AND NOT ${JAM_FREE_LOCK.replace(/\?1/g, String(T))}`;
  assert.equal(Number(db.sql.prepare(`UPDATE projects SET price_cents = 499 WHERE id = 'g1'${guard}`).run().changes), 0);
  // after voting ends a community jam lets go
  const later = ` AND NOT ${JAM_FREE_LOCK.replace(/\?1/g, String(T + 6 * 86400000))}`;
  assert.equal(Number(db.sql.prepare(`UPDATE projects SET price_cents = 499 WHERE id = 'g1'${later}`).run().changes), 1);
  // and the write path uses the guard
  assert.match(readFileSync(new URL('../src/projects.ts', import.meta.url), 'utf8'), /AND NOT \$\{JAM_FREE_LOCK/);
});

test('get_started and create_project read the same rule for creating projects', async () => {
  const db = d1();
  const env = { DB: db };
  const off = { creator_fee_for_projects: false }, on = { creator_fee_for_projects: true };
  assert.equal(await canCreateProject(env, { id: 'u1', creator: 0 }, off), true);
  assert.equal(await canCreateProject(env, { id: 'u1', creator: 0 }, on), false);
  assert.equal(await canCreateProject(env, { id: 'u1', creator: 1 }, on), true);
  const tools = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8');
  assert.match(tools, /canCreate = !scoped && await canCreateProject\(c\.env, u, s\)/);
  assert.match(readFileSync(new URL('../src/projects.ts', import.meta.url), 'utf8'), /if \(!\(await canCreateProject\(env, user, s\)\)\) throw forbidden/);
});

test('a guest who calls GCP.room to watch is offered the sign-in once; background reconnects stay quiet', () => {
  const sdk = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url), 'utf8');
  assert.match(sdk, /if \(isGuest\) \{\s*if \(!tries\) askSignIn\('watch'\);/);
  assert.match(readFileSync(new URL('../web/src/player.tsx', import.meta.url), 'utf8'), /SIGN_IN_KINDS = \['friends', 'levels', 'watch', 'game'\]/);
});

test('rollback and restore give a version that never had a content review that review first', () => {
  const src = readFileSync(new URL('../src/originality-check.ts', import.meta.url), 'utf8');
  assert.match(src, /const unreviewed = s\.content_check && !\(/);
  assert.match(src, /if \(\(!report\.originality \|\| unreviewed\)/);
});

test('the daily patrol reports what should not be live, and changes nothing', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  q("INSERT INTO settings (key, value, updated_at) VALUES ('content_check', 'true', 0)");
  q(`INSERT INTO projects (id, owner_id, slug, title, status, live_version, violation_version, price_cents, created_at, updated_at) VALUES ('g1', 'u1', 'bad', 'Bad', 'live', 3, 3, 499, 0, 0)`);
  q(`INSERT INTO versions (project_id, n, status, created_at, report) VALUES ('g1', 3, 'failed', 0, ?)`, JSON.stringify({ ok: false, checks: [{ id: 'content', ok: false, label: 'Safe for players', detail: 'scam' }], originality: { game: 'not_game' } }));
  q(`INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at)
     VALUES ('j1', 'j1', 'u1', 'jam', 'Jam', 'Light', 'x', '["Fun"]', 0, ?, ?, ?, 0, 'active', 0, 'open', ?)`, T - 1000, T + 86400000, T + 5 * 86400000, T - 2000);
  q("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j1', 'g1', 'u1', 3, ?)", T);
  q("INSERT INTO events (project_id, kind, detail, version, actor, created_at) VALUES ('g1', 'release_waived', 'Went live with waived rules: metadata', 3, 'admin:x', ?)", T - 1000);
  const r = await livePatrol({ DB: db }, T, { filesPage: 0, notify: false });
  const kinds = new Set(r.findings.map((f) => f.kind));
  for (const k of ['finding_live', 'violation_live', 'not_a_game', 'waived_release', 'paid_jam_entry']) assert.ok(kinds.has(k), k);
  assert.equal(db.sql.prepare("SELECT status FROM projects WHERE id = 'g1'").get().status, 'live', 'it only reports');
  assert.match(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), /job\('live patrol', \(\) => livePatrol\(env, t\)\)/);
});
