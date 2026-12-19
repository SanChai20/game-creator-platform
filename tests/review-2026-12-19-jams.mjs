// Review 2026-12-19, area C (Game Jams, prizes, creator license): regression tests for C1-C10.
// In-memory SQLite built from every migration (batch = one transaction), real modules, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
globalThis.fetch = async (u) => {
  throw new Error('network disabled in tests: ' + String(u?.url || u).slice(0, 60));
};

const JP = await import('../src/jam-prizes.ts');
const { AGREEMENT_VERSION } = await import('../src/payouts.ts');

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;

function makeDb() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON;');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const hooks = { beforeBatch: null, beforeRun: null };
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      if (hooks.beforeRun) await hooks.beforeRun(q, args);
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  let chain = Promise.resolve();
  const runBatch = async (list) => {
    if (hooks.beforeBatch) await hooks.beforeBatch(list);
    sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sql.exec('COMMIT');
      return out;
    } catch (e) {
      sql.exec('ROLLBACK');
      throw e;
    }
  };
  const batch = (list) => {
    const r = chain.then(() => runBatch(list));
    chain = r.catch(() => 0);
    return r;
  };
  return { prepare: (q) => stmt(q), batch, sql, hooks };
}

function makeEnv() {
  return {
    DB: makeDb(),
    DEPLOY_DRIVER: 'local',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_123',
  };
}

const q = (db, s, ...a) => db.sql.prepare(s).all(...a);
const q1 = (db, s, ...a) => db.sql.prepare(s).get(...a);
const x = (db, s, ...a) => db.sql.prepare(s).run(...a);

function setSetting(db, key, val) {
  x(db, 'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', key, JSON.stringify(val), T0);
}
function seedUser(db, id, o = {}) {
  x(
    db,
    `INSERT INTO users (id, email, name, pw_hash, status, role, creator, creator_plan, creator_until, created_at, email_verified_at) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    id, `${id}@hearthcade.test`, id, o.status || 'active', o.role || 'user', o.creator ? 1 : 0, o.creator_plan ?? null, o.creator_until ?? null, T0 - 40 * DAY, T0 - 40 * DAY,
  );
}
function seedProject(db, id, owner, o = {}) {
  x(
    db,
    `INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, featured, shelf, open_implementation, skill_price_cents, age, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 0, 'new', 0, 0, 0, ?, ?)`,
    id, owner, o.slug || id.replace(/_/g, '-'), o.title || `Game ${id}`, o.status || 'live', T0, o.price_cents ?? 0, T0, T0,
  );
}
function seedJam(db, id, host, o = {}) {
  x(
    db,
    `INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, judging_mode, audit_hours, min_play_seconds, official_rules_url, results_status, created_at)
     VALUES (?, ?, ?, 'jam', ?, 'Light', 'Build a game.', ?, 0, ?, ?, ?, ?, ?, 0, ?, 0, 30, NULL, ?, ?)`,
    id, o.slug || id.replace(/_/g, '-'), host, o.title || `Jam ${id}`, JSON.stringify(o.criteria || ['Fun', 'Originality']),
    o.starts_at ?? T0, o.ends_at ?? T0 + 2 * DAY, o.voting_ends_at ?? T0 + 5 * DAY, o.featured ?? 1, o.status || 'active', o.judging_mode || 'community', o.results_status || 'open', T0 - DAY,
  );
}
const entry = (db, jam, pid, uid, at = T0 + DAY) => x(db, 'INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES (?, ?, ?, 1, ?)', jam, pid, uid, at);
function profile(db, uid, o = {}) {
  x(
    db,
    `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, submitted_at, updated_at)
     VALUES (?, 'Alex Creator', ?, 'W-8BEN', 'GBP', ?, ?, ?, 'review', ?, ?, ?, ?, ?, ?)`,
    uid, o.country || 'GB', AGREEMENT_VERSION, T0, o.approved === false ? 'pending' : 'approved', o.approved === false ? 'pending' : 'approved',
    o.approved === false ? 'none' : 'approved', o.approved === false ? 'pending' : 'approved', o.sanctions || 'clear', T0, T0,
  );
}
const judge = (db, jam, uid, independent = 1) =>
  x(db, 'INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES (?, ?, ?, ?, ?)', jam, uid, independent, 'admin', T0 - 5 * DAY);
const score = (db, jam, pid, uid, criteria = ['Fun', 'Originality'], s = 5) => {
  for (const c of criteria) x(db, 'INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES (?, ?, ?, ?, ?, ?)', jam, pid, uid, c, s, T0 + DAY);
};
const lic = (db, uid) => ({ ...q1(db, 'SELECT creator, creator_plan FROM users WHERE id = ?', uid) });
const status = (db, id) => q1(db, 'SELECT status FROM jam_awards WHERE id = ?', id).status;

/** A frozen official jury jam with a £250 first-place cash award for `w1` (no creator license); returns the award id. */
async function cashJam(env, { jam = 'j_cash', winner = 'w1', project = 'g_w1' } = {}) {
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);
  if (!q1(db, "SELECT 1 FROM users WHERE id = 'admin'")) seedUser(db, 'admin', { role: 'admin' });
  for (const j of ['judge_a', 'judge_b']) if (!q1(db, 'SELECT 1 FROM users WHERE id = ?', j)) seedUser(db, j);
  seedUser(db, winner);
  seedProject(db, project, winner);
  seedJam(db, jam, 'admin', { judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  entry(db, jam, project, winner, T0 - 4 * DAY);
  judge(db, jam, 'judge_a', 1);
  judge(db, jam, 'judge_b', 0);
  score(db, jam, project, 'judge_a');
  score(db, jam, project, 'judge_b');
  await JP.createJamPrize(env, jam, { slot_key: 'cash_1', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Cash' }, amount_pence: 25000 }, T0 - 5 * DAY);
  await JP.freezeJamResults(env, jam, { actorId: 'admin', now: T0 + 2 * DAY });
  return q1(db, "SELECT id FROM jam_awards WHERE jam_id = ? AND kind = 'cash_gbp'", jam).id;
}

const AT = T0 + 3 * DAY;
const OK_OPTS = { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: AT };
async function rejects(fn, code) {
  await assert.rejects(fn, (e) => {
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return true;
  });
}

// ---- C1 ----------------------------------------------------------------------------------------------------------

test('C1: the cash-to-package switch passes the same checks as a cash claim', async (t) => {
  await t.test('cancelled event: revoked, no license', async () => {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    profile(db, 'w1', { country: 'CN' });
    x(db, "UPDATE jams SET status = 'cancelled' WHERE id = 'j_cash'");
    await rejects(() => JP.switchAwardToFallback(env, 'w1', id, OK_OPTS), 'jam_cancelled');
    assert.equal(status(db, id), 'revoked');
    assert.equal(lic(db, 'w1').creator, 0);
  });
  await t.test('entry taken down: revoked', async () => {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    profile(db, 'w1', { country: 'CN' });
    x(db, "UPDATE projects SET status = 'removed' WHERE id = 'g_w1'");
    await rejects(() => JP.switchAwardToFallback(env, 'w1', id, OK_OPTS), 'project_takedown');
    assert.equal(status(db, id), 'revoked');
  });
  await t.test('risk ban, suspension, L3 risk, sanctions review: refused, award kept', async () => {
    for (const [setup, code] of [
      [(db) => x(db, "INSERT INTO risk_bans (kind, value, creator_id, reason, at) VALUES ('identity', 'h', 'w1', 'fraud', ?)", T0), 'account_restricted'],
      [(db) => x(db, "UPDATE users SET status = 'suspended' WHERE id = 'w1'"), 'account_suspended'],
      [(db) => x(db, "INSERT INTO risk_cases (creator_id, level, level_since, updated_at) VALUES ('w1', 3, ?, ?)", T0, T0), 'risk_review'],
      [(db) => x(db, "UPDATE payout_profiles SET sanctions_status = 'review' WHERE user_id = 'w1'"), 'sanctions_review'],
    ]) {
      const env = makeEnv(), db = env.DB;
      const id = await cashJam(env);
      profile(db, 'w1', { country: 'CN' });
      setup(db);
      await rejects(() => JP.switchAwardToFallback(env, 'w1', id, OK_OPTS), code);
      assert.equal(status(db, id), 'awaiting_claim');
      assert.equal(lic(db, 'w1').creator, 0);
    }
  });
  await t.test('country comes from the payout details only; none on file is refused', async () => {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    await rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, country: 'KP' }), 'payout_profile_required');
    profile(db, 'w1', { country: 'GB' });
    await rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, country: 'KP' }), 'payout_country_open');
    assert.equal(status(db, id), 'awaiting_claim');
    assert.equal(lic(db, 'w1').creator, 0);
  });
  await t.test('claim window, cash switch, MFA, rules and 18+ are required', async () => {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    profile(db, 'w1', { country: 'CN' });
    await assert.rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, mfaVerified: undefined }), /two-step/);
    await assert.rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, rulesAccepted: false }), /Official Rules/);
    await assert.rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, age18Confirmed: false }), /18/);
    setSetting(db, 'jam_cash_prizes_enabled', false);
    await assert.rejects(() => JP.switchAwardToFallback(env, 'w1', id, OK_OPTS), /not enabled/);
    setSetting(db, 'jam_cash_prizes_enabled', true);
    await rejects(() => JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, now: T0 + 2 * DAY + 61 * DAY }), 'claim_expired');
    assert.equal(status(db, id), 'expired');
    assert.equal(lic(db, 'w1').creator, 0);
  });
  await t.test('a clean closed-country winner still gets the package, with the rules and age recorded', async () => {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    profile(db, 'w1', { country: 'CN', approved: false });
    const r = await JP.switchAwardToFallback(env, 'w1', id, OK_OPTS);
    assert.equal(r.status, 'fallback_fulfilled');
    assert.deepEqual(lic(db, 'w1'), { creator: 1, creator_plan: 'lifetime' });
    const ev = JSON.parse(q1(db, 'SELECT evidence_json FROM jam_awards WHERE id = ?', id).evidence_json);
    assert.equal(ev.fallback_country, 'CN');
    assert.equal(ev.rules_accepted_at, AT);
    assert.equal(ev.age_18_confirmed, true);
  });
  await t.test('route: needs fresh MFA and ignores a country in the body', () => {
    const src = readFileSync(new URL('../src/routes/api/earnings.ts', import.meta.url), 'utf8');
    const route = src.slice(src.indexOf("'/console/awards/:id/fallback'"), src.indexOf("'/console/earnings/ledger'"));
    assert.match(route, /await requireMfa\(c\)/);
    assert.doesNotMatch(route, /country/);
  });
});

test('C1 (other observation): non-cash awards wait while the winner is suspended or risk-banned', async () => {
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'w1');
  seedProject(db, 'g_w1', 'w1');
  seedJam(db, 'j_c', 'admin', { starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0, judging_mode: 'jury' });
  entry(db, 'j_c', 'g_w1', 'w1', T0 - 4 * DAY);
  seedUser(db, 'judge_a');
  judge(db, 'j_c', 'judge_a', 1);
  score(db, 'j_c', 'g_w1', 'judge_a');
  await JP.createJamPrize(env, 'j_c', { slot_key: 'lic', rank_from: 1, rank_to: 1, kind: 'license_lifetime', label_i18n: { en: 'License' } }, T0 - 5 * DAY);
  await JP.freezeJamResults(env, 'j_c', { actorId: 'admin', now: T0 + 2 * DAY });
  const id = q1(db, "SELECT id FROM jam_awards WHERE kind = 'license_lifetime'").id;
  x(db, "UPDATE users SET status = 'suspended' WHERE id = 'w1'");
  await JP.runJamAwardsTick(env, T0 + 2 * DAY);
  assert.equal(status(db, id), 'pending');
  assert.equal(lic(db, 'w1').creator, 0);
  x(db, "UPDATE users SET status = 'active' WHERE id = 'w1'");
  x(db, "INSERT INTO risk_bans (kind, value, creator_id, reason, at) VALUES ('identity', 'h', 'w1', 'fraud', ?)", T0);
  await JP.runJamAwardsTick(env, T0 + 2 * DAY + 1000);
  assert.equal(status(db, id), 'pending');
  x(db, "DELETE FROM risk_bans WHERE creator_id = 'w1'");
  await JP.runJamAwardsTick(env, T0 + 2 * DAY + 2000);
  assert.equal(status(db, id), 'fulfilled');
  assert.equal(lic(db, 'w1').creator, 1);
});


// ---- C2 ----------------------------------------------------------------------------------------------------------

test('C2: a creator-hosted event cannot promise cash or entry fees in a translation', async () => {
  const J = await import('../src/jams.js');
  const I = await import('../src/jam-i18n.js');
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'host', { creator: 1, creator_plan: 'lifetime' });
  const base = { kind: 'jam', title: 'Cozy Winter Jam', theme: 'Snow', description: 'Make a cozy game. Winners get a shout-out.', starts_at: T0 + DAY, ends_at: T0 + 3 * DAY, non_monetary_pledge: true, lang: 'en' };
  const made = await J.hostJam(db, 'host', base, T0);
  const jam = await J.bySlug(db, made.slug);
  await assert.rejects(
    () => I.saveTranslation(db, jam, 'zh', { title: '暖冬创作节', theme: '雪', description: '第一名现金奖 500 元，报名费 10 元，支付宝转账给主办方。' }, T0),
    (e) => e.code === 'monetary_prize' && e.status === 400,
  );
  await assert.rejects(() => I.saveTranslation(db, jam, 'ja', { description: '優勝者に賞金 5万円。参加費 500円（銀行振込）。' }, T0), (e) => e.code === 'monetary_prize');
  assert.equal(q(db, "SELECT 1 FROM jam_i18n WHERE jam_id = ? AND status = 'ready'", jam.id).length, 0);
  // Plain words still save.
  const ok = await I.saveTranslation(db, jam, 'zh', { title: '暖冬创作节', description: '做一款温暖的游戏。获奖者会被点名表扬。' }, T0);
  assert.ok(ok.ok);
  // The automatic translation is held to the same rule; an official event is not.
  const src = { title: 'Cozy Winter Jam', theme: 'Snow', description: 'Make a cozy game.', criteria: [] };
  const answer = JSON.stringify({ title: '暖冬创作节', theme: '雪', description: '第一名现金奖 500 元。', criteria: [] });
  assert.equal(I.checkTranslation(answer, src, 'zh'), null);
  assert.ok(I.checkTranslation(answer, src, 'zh', { official: true }));
});

// ---- C3 ----------------------------------------------------------------------------------------------------------

test('C3: the awards tick cannot be stalled by one bad award or by 50 waiting ones', async (t) => {
  await t.test('player prizes that need a game, and game keys without a live paid game, are refused', async () => {
    const env = makeEnv(), db = env.DB;
    seedUser(db, 'admin', { role: 'admin' });
    seedJam(db, 'j_p', 'admin');
    for (const kind of ['spotlight', 'main_shelf', 'storage_boost']) {
      await assert.rejects(() => JP.createJamPrize(env, 'j_p', { slot_key: kind, recipient_role: 'player', rank_from: 1, rank_to: 1, kind, label_i18n: { en: 'X' } }, T0), /creators/);
    }
    await assert.rejects(
      () => JP.createJamPrize(env, 'j_p', { slot_key: 'k', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'game_key', label_i18n: { en: 'K' }, config: { key_project_id: 'nope' } }, T0),
      /live paid game/,
    );
  });
  await t.test('a throwing award is skipped and the rest still run', async () => {
    const env = makeEnv(), db = env.DB;
    seedUser(db, 'admin', { role: 'admin' });
    seedUser(db, 'w1');
    seedUser(db, 'p1');
    seedProject(db, 'g_w1', 'w1');
    seedJam(db, 'j_p', 'admin', { results_status: 'frozen' });
    x(db, "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pz_bad', 'j_p', 'bad', 'overall', 'player', 1, 1, 'spotlight', '{}', 0, '{}', ?)", T0);
    x(db, "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pz_ok', 'j_p', 'ok', 'overall', 'creator', 1, 1, 'badge', '{}', 0, '{}', ?)", T0);
    x(db, "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, status, created_at, updated_at) VALUES ('aw_bad', 'j_p', 'pz_bad', NULL, 'p1', 'player', 1, 'spotlight', 'pending', ?, ?)", T0, T0);
    x(db, "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, status, created_at, updated_at) VALUES ('aw_ok', 'j_p', 'pz_ok', 'g_w1', 'w1', 'creator', 1, 'badge', 'pending', ?, ?)", T0, T0 + 1);
    const err = console.error;
    console.error = () => {};
    try {
      await JP.runJamAwardsTick(env, T0 + DAY, 1);
      await JP.runJamAwardsTick(env, T0 + DAY + 1000, 1);
    } finally {
      console.error = err;
    }
    assert.equal(status(db, 'aw_ok'), 'fulfilled');
    assert.equal(status(db, 'aw_bad'), 'pending');
  });
  await t.test('55 waiting cash awards no longer starve a pending badge, and held rows are not worked', async () => {
    const env = makeEnv(), db = env.DB;
    setSetting(db, 'jam_cash_prizes_enabled', true);
    seedUser(db, 'admin', { role: 'admin' });
    seedUser(db, 'w1');
    seedJam(db, 'j_p', 'admin', { results_status: 'frozen' });
    x(db, "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pz_cash', 'j_p', 'c', 'overall', 'creator', 1, 60, 'cash_gbp', '{}', 20000, '{}', ?)", T0);
    x(db, "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pz_b', 'j_p', 'b', 'overall', 'creator', 1, 1, 'badge', '{}', 0, '{}', ?)", T0);
    for (let i = 0; i < 60; i++) {
      seedProject(db, `g${i}`, 'w1');
      x(db, "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, claim_due_at, created_at, updated_at) VALUES (?, 'j_p', 'pz_cash', ?, 'w1', 'creator', ?, 'cash_gbp', 20000, ?, ?, ?, ?)",
        `aw${i}`, `g${i}`, i + 1, i < 5 ? 'held' : 'awaiting_claim', T0 + 90 * DAY, T0, T0 + i);
    }
    seedProject(db, 'g_b', 'w1');
    x(db, "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, status, created_at, updated_at) VALUES ('aw_b', 'j_p', 'pz_b', 'g_b', 'w1', 'creator', 1, 'badge', 'pending', ?, ?)", T0, T0 + 100);
    await JP.runJamAwardsTick(env, T0 + DAY);
    await JP.runJamAwardsTick(env, T0 + DAY + 1000);
    assert.equal(status(db, 'aw_b'), 'fulfilled');
    assert.equal(q1(db, "SELECT updated_at FROM jam_awards WHERE id = 'aw0'").updated_at, T0, 'held rows are not touched');
    const plan = q(db, "EXPLAIN QUERY PLAN SELECT * FROM jam_awards WHERE status IN ('pending', 'awaiting_claim', 'checking', 'held') AND status != 'held' ORDER BY updated_at ASC LIMIT 50")
      .map((r) => r.detail).join(' | ');
    assert.match(plan, /jam_awards_work/);
  });
  await t.test('the judge tick moves past an event whose step throws', async () => {
    const src = readFileSync(new URL('../src/jam-prizes.ts', import.meta.url), 'utf8');
    const tick = src.slice(src.indexOf('export async function runJamJudgeTick'), src.indexOf('export async function runJamAwardsTick'));
    assert.equal((tick.match(/jam_judge_tick_error/g) || []).length, 2);
  });
});

// ---- C4 ----------------------------------------------------------------------------------------------------------

test('C4: a license award revoked and then reinstated gives the license back', async () => {
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'c1');
  seedUser(db, 'p1');
  seedProject(db, 'g1', 'c1');
  seedJam(db, 'j1', 'admin', { judging_mode: 'telemetry', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  entry(db, 'j1', 'g1', 'c1', T0 - 4 * DAY);
  x(db, "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted) VALUES ('pl1', 'g1', 1, 'live', 'p1', 'player', ?, ?, ?, 600, 0, 1)", T0 - 2 * DAY, T0 - 2 * DAY + 600000, T0 - 2 * DAY + 600000);
  await JP.createJamPrize(env, 'j1', { slot_key: 'lic', rank_from: 1, rank_to: 1, kind: 'license_term', label_i18n: { en: '1-year license' }, config: { duration_days: 365 } }, T0 - 5 * DAY);
  await JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY });
  const tick = async (at) => {
    const r = await JP.runJamAwardsTick(env, at);
    x(db, 'DELETE FROM job_locks');
    return r;
  };
  await tick(T0 + DAY);
  const id = q1(db, "SELECT id FROM jam_awards WHERE kind = 'license_term'").id;
  assert.equal(status(db, id), 'fulfilled');
  assert.equal(lic(db, 'c1').creator, 1);
  await JP.revokeSingleJamAward(env, id, 'mistake', T0 + 2 * DAY);
  assert.equal(lic(db, 'c1').creator, 0);
  await JP.reinstateJamAward(env, id, T0 + 3 * DAY);
  await tick(T0 + 3 * DAY + 1000);
  assert.equal(status(db, id), 'fulfilled');
  assert.deepEqual(lic(db, 'c1'), { creator: 1, creator_plan: 'term' });
  // The reinstated term runs in full from the reinstatement.
  assert.equal(q1(db, "SELECT creator_until FROM users WHERE id = 'c1'").creator_until, T0 + 3 * DAY + 1000 + 365 * DAY);
  const ev = JSON.parse(q1(db, 'SELECT evidence_json FROM jam_awards WHERE id = ?', id).evidence_json);
  assert.equal(ev.license_status, 'granted');
  assert.equal(q(db, "SELECT 1 FROM payments WHERE user_id = 'c1' AND provider = 'jam_prize'").length, 1);
  // Revoking again still takes it away.
  await JP.revokeSingleJamAward(env, id, 'again', T0 + 4 * DAY);
  assert.equal(lic(db, 'c1').creator, 0);
});

// ---- C10 ---------------------------------------------------------------------------------------------------------

test('C10: a revoked or expired cash award no longer opens earnings for an unlicensed account', async () => {
  const { hasEarningsAccessById } = await import('../src/license.ts');
  const env = makeEnv(), db = env.DB;
  const id = await cashJam(env);
  assert.equal(await hasEarningsAccessById(env, 'w1', AT), true, 'awaiting_claim');
  for (const st of ['checking', 'held']) {
    x(db, 'UPDATE jam_awards SET status = ? WHERE id = ?', st, id);
    assert.equal(await hasEarningsAccessById(env, 'w1', AT), true, st);
  }
  for (const st of ['revoked', 'expired', 'fallback_fulfilled']) {
    x(db, 'UPDATE jam_awards SET status = ? WHERE id = ?', st, id);
    assert.equal(await hasEarningsAccessById(env, 'w1', AT), false, st);
  }
});

// ---- C5 ----------------------------------------------------------------------------------------------------------

test('C5: a large freeze that fails part way leaves the jam unfrozen, and a retry completes it', async () => {
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'p1');
  seedJam(db, 'j1', 'admin', { judging_mode: 'telemetry', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  const N = 80; // 80 entries + 80 participant badges: well past one 90-statement batch
  for (let i = 0; i < N; i++) {
    seedUser(db, 'c' + i);
    seedProject(db, 'g' + i, 'c' + i);
    entry(db, 'j1', 'g' + i, 'c' + i, T0 - 4 * DAY + i);
    const end = T0 - 2 * DAY + (1000 - i) * 1000;
    x(db, "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted) VALUES (?, ?, 1, 'live', 'p1', 'player', ?, ?, ?, ?, 0, 1)", 'pl' + i, 'g' + i, T0 - 2 * DAY, end, end, 1000 - i);
  }
  await JP.createJamPrize(env, 'j1', { slot_key: 'participant', rank_from: 1, rank_to: N, kind: 'badge', label_i18n: { en: 'Participant' } }, T0 - 5 * DAY);
  const count = () => ({
    results_status: q1(db, "SELECT results_status FROM jams WHERE id = 'j1'").results_status,
    snapshot: q1(db, "SELECT COUNT(*) AS n FROM jam_results_snapshot WHERE jam_id = 'j1'").n,
    awards: q1(db, "SELECT COUNT(*) AS n FROM jam_awards WHERE jam_id = 'j1'").n,
  });
  let n = 0;
  db.hooks.beforeBatch = async () => {
    if (++n === 3) throw new Error('simulated: worker terminated');
  };
  await assert.rejects(() => JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY }), /simulated/);
  db.hooks.beforeBatch = null;
  x(db, 'DELETE FROM job_locks'); // the worker died holding the freeze lease; it expires
  const after = count();
  assert.equal(after.results_status, 'open', 'not frozen after a partial write');
  assert.ok(after.snapshot < N);
  // Partial awards give nothing while the results are not frozen.
  await JP.runJamAwardsTick(env, T0 + DAY + 1);
  x(db, 'DELETE FROM job_locks');
  assert.equal(q1(db, "SELECT COUNT(*) AS n FROM jam_awards WHERE jam_id = 'j1' AND status != 'pending'").n, 0);
  const again = await JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY + 60000 });
  assert.equal(again.already_frozen, false);
  assert.deepEqual(count(), { results_status: 'frozen', snapshot: N, awards: N });
  assert.equal(q1(db, "SELECT COUNT(DISTINCT rank) AS n FROM jam_results_snapshot WHERE jam_id = 'j1'").n, N);
  // A small freeze is still a single batch.
  const env2 = makeEnv(), db2 = env2.DB;
  seedUser(db2, 'admin', { role: 'admin' });
  seedUser(db2, 'c0');
  seedUser(db2, 'p1');
  seedProject(db2, 'g0', 'c0');
  seedJam(db2, 'j2', 'admin', { judging_mode: 'telemetry', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  entry(db2, 'j2', 'g0', 'c0', T0 - 4 * DAY);
  let batches = 0;
  db2.hooks.beforeBatch = async () => {
    batches++;
  };
  await JP.freezeJamResults(env2, 'j2', { actorId: 'admin', now: T0 + DAY });
  db2.hooks.beforeBatch = null;
  assert.equal(q1(db2, "SELECT results_status FROM jams WHERE id = 'j2'").results_status, 'frozen');
  assert.ok(batches <= 2, `expected one write batch, got ${batches}`);
});

// ---- C6 ----------------------------------------------------------------------------------------------------------

test('C6: a package switch that fails part way is finished by a retry or by the awards tick', async () => {
  for (const resume of ['retry', 'tick']) {
    const env = makeEnv(), db = env.DB;
    const id = await cashJam(env);
    profile(db, 'w1', { country: 'CN' });
    let armed = 0;
    db.hooks.beforeBatch = async () => {
      if (++armed === 2) throw new Error('simulated: worker terminated');
    };
    await assert.rejects(() => JP.switchAwardToFallback(env, 'w1', id, OK_OPTS), /simulated/);
    db.hooks.beforeBatch = null;
    x(db, 'DELETE FROM job_locks');
    const ev1 = JSON.parse(q1(db, 'SELECT evidence_json FROM jam_awards WHERE id = ?', id).evidence_json);
    assert.equal(status(db, id), 'fallback_fulfilled');
    assert.equal(ev1.fallback_done, false);
    assert.equal(ev1.fallback_plan.length, 4);
    if (resume === 'retry') {
      const r = await JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, now: AT + 60_000 });
      assert.equal(r.granted.length, 4);
    } else {
      const r = await JP.runJamAwardsTick(env, AT + 60_000);
      assert.equal(r.fallback, 1);
    }
    const ev2 = JSON.parse(q1(db, 'SELECT evidence_json FROM jam_awards WHERE id = ?', id).evidence_json);
    assert.equal(ev2.fallback_done, true, resume);
    assert.deepEqual(lic(db, 'w1'), { creator: 1, creator_plan: 'lifetime' }, resume);
    assert.equal(q1(db, 'SELECT COUNT(*) AS n FROM project_promos WHERE award_id = ?', id).n, 1, resume);
    assert.equal(q1(db, 'SELECT COUNT(*) AS n FROM user_perks WHERE award_id = ?', id).n, 1, resume);
    assert.equal(q1(db, "SELECT COUNT(*) AS n FROM payments WHERE user_id = 'w1' AND provider = 'jam_prize'").n, 1, resume);
    // Running again adds nothing.
    await JP.switchAwardToFallback(env, 'w1', id, { ...OK_OPTS, now: AT + 120_000 });
    x(db, 'DELETE FROM job_locks');
    await JP.runJamAwardsTick(env, AT + 120_000);
    assert.equal(q1(db, 'SELECT COUNT(*) AS n FROM user_perks WHERE award_id = ?', id).n, 1);
    assert.equal(q1(db, 'SELECT COUNT(*) AS n FROM project_promos WHERE award_id = ?', id).n, 1);
  }
});

// ---- C7 ----------------------------------------------------------------------------------------------------------

test('C7: a member who joined after submitting is locked at the close and cannot vote after leaving', async () => {
  const J = await import('../src/jams.js');
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'owner');
  seedUser(db, 'mate');
  seedProject(db, 'g1', 'owner');
  seedJam(db, 'j1', 'admin', { featured: 0, starts_at: T0, ends_at: T0 + 2 * DAY, voting_ends_at: T0 + 5 * DAY });
  const jam = () => q1(db, "SELECT * FROM jams WHERE id = 'j1'");
  await J.submit(db, jam(), 'owner', q1(db, "SELECT * FROM projects WHERE id = 'g1'"), T0 + 7_200_000);
  x(db, "INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g1', 'mate', 'member', 'owner', ?, ?)", T0 + DAY, T0 + DAY);
  const r = await JP.runJamJudgeTick(env, T0 + 2 * DAY + 60_000);
  assert.equal(r.entriesLocked, 1);
  const row = q1(db, "SELECT locked_version, locked_members_json AS m FROM jam_entries WHERE project_id = 'g1'");
  assert.deepEqual(JSON.parse(row.m), ['mate', 'owner']);
  assert.equal(row.locked_version, 1);
  x(db, 'DELETE FROM job_locks');
  // Once locked the event is not picked again.
  assert.equal((await JP.runJamJudgeTick(env, T0 + 2 * DAY + 120_000)).entriesLocked, 0);
  x(db, "DELETE FROM project_members WHERE project_id = 'g1' AND user_id = 'mate'");
  x(db, "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted) VALUES ('pl1', 'g1', 1, 'live', 'mate', 'player', ?, ?, ?, 120, 0, 1)", T0 + 3 * DAY, T0 + 3 * DAY + 120000, T0 + 3 * DAY + 120000);
  await assert.rejects(() => J.vote(db, jam(), 'mate', 'g1', { Fun: 5, Originality: 5 }, T0 + 3 * DAY + 200000));
});

// ---- C8 ----------------------------------------------------------------------------------------------------------

test('C8: a cancelled event cannot be frozen, and a frozen event with standing awards cannot be cancelled', async () => {
  const J = await import('../src/jams.js');
  const env = makeEnv(), db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'c1');
  seedUser(db, 'p1');
  seedProject(db, 'g1', 'c1');
  seedJam(db, 'j1', 'admin', { judging_mode: 'telemetry', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0, status: 'cancelled' });
  entry(db, 'j1', 'g1', 'c1', T0 - 4 * DAY);
  x(db, "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted) VALUES ('pl1', 'g1', 1, 'live', 'p1', 'player', ?, ?, ?, 600, 0, 1)", T0 - 2 * DAY, T0 - 2 * DAY + 600000, T0 - 2 * DAY + 600000);
  await JP.createJamPrize(env, 'j1', { slot_key: 'b', rank_from: 1, rank_to: 1, kind: 'badge', label_i18n: { en: 'Winner' } }, T0 - 5 * DAY);
  await rejects(() => JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY }), 'jam_cancelled');
  assert.equal(q1(db, "SELECT results_status FROM jams WHERE id = 'j1'").results_status, 'open');
  assert.equal(q1(db, "SELECT COUNT(*) AS n FROM jam_awards WHERE jam_id = 'j1'").n, 0);

  x(db, "UPDATE jams SET status = 'active' WHERE id = 'j1'");
  await JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY });
  const admin = { id: 'admin', role: 'admin' };
  await assert.rejects(() => J.cancelJam(db, q1(db, "SELECT * FROM jams WHERE id = 'j1'"), admin, T0 + 2 * DAY), (e) => e.code === 'results_frozen');
  assert.equal(q1(db, "SELECT status FROM jams WHERE id = 'j1'").status, 'active');
  x(db, "UPDATE jam_awards SET status = 'revoked' WHERE jam_id = 'j1'");
  assert.deepEqual(await J.cancelJam(db, q1(db, "SELECT * FROM jams WHERE id = 'j1'"), admin, T0 + 2 * DAY), { ok: true });
  assert.equal(q1(db, "SELECT status FROM jams WHERE id = 'j1'").status, 'cancelled');
});

// ---- C9 ----------------------------------------------------------------------------------------------------------

test('C9: a cash winner needs complete scores from two judges, one of them independent', async () => {
  const setup = async (scorers) => {
    const env = makeEnv(), db = env.DB;
    setSetting(db, 'jam_cash_prizes_enabled', true);
    seedUser(db, 'admin', { role: 'admin' });
    for (const u of ['w1', 'ind', 'staff', 'staff2']) seedUser(db, u);
    seedProject(db, 'g1', 'w1', { title: 'Winner Game' });
    seedJam(db, 'j1', 'admin', { judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
    entry(db, 'j1', 'g1', 'w1', T0 - 4 * DAY);
    judge(db, 'j1', 'ind', 1);
    judge(db, 'j1', 'staff', 0);
    judge(db, 'j1', 'staff2', 0);
    for (const [uid, crits] of scorers) score(db, 'j1', 'g1', uid, crits);
    await JP.createJamPrize(env, 'j1', { slot_key: 'cash', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Cash' }, amount_pence: 50000 }, T0 - 5 * DAY);
    return { env, db };
  };
  const refused = async (scorers) => {
    const { env, db } = await setup(scorers);
    await assert.rejects(
      () => JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY }),
      (e) => e.code === 'cash_jury_incomplete' && /Winner Game/.test(e.message),
    );
    assert.equal(q1(db, "SELECT results_status FROM jams WHERE id = 'j1'").results_status, 'open');
    assert.equal(q1(db, "SELECT COUNT(*) AS n FROM jam_awards").n, 0);
  };
  await refused([['staff', ['Fun']]]); // one non-independent judge, one criterion (the reported case)
  await refused([['ind', ['Fun', 'Originality']]]); // one judge only
  await refused([['staff', ['Fun', 'Originality']], ['staff2', ['Fun', 'Originality']]]); // no independent judge
  await refused([['ind', ['Fun']], ['staff', ['Fun', 'Originality']]]); // the independent judge skipped a criterion
  const { env, db } = await setup([['ind', ['Fun', 'Originality']], ['staff', ['Fun', 'Originality']]]);
  const r = await JP.freezeJamResults(env, 'j1', { actorId: 'admin', now: T0 + DAY });
  assert.equal(r.awards_created, 1);
  assert.equal(q1(db, "SELECT kind FROM jam_awards").kind, 'cash_gbp');
});

test('C9: the admin route records who entered a score and accepts only the event criteria', () => {
  const src = readFileSync(new URL('../src/routes/admin.ts', import.meta.url), 'utf8');
  const route = src.slice(src.indexOf("admin.post('/jams/:id/jury-scores'"), src.indexOf("admin.post('/jams/:id/entries/:projectId/disqualify'"));
  assert.match(route, /entered_by/);
  assert.match(route, /Unknown criterion for this event/);
  assert.match(readFileSync(new URL('../migrations/0151_jam_jury_entered_by.sql', import.meta.url), 'utf8'), /ADD COLUMN entered_by/);
});
