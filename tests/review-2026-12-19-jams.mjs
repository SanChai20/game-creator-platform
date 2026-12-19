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
