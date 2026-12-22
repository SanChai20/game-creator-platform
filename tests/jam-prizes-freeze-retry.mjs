// Review #678(b): a cash award left by a freeze that failed part way can neither be claimed nor switched, and the
// retry clears it (checking and held included), so a prize rescored to another entry is never paid twice.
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

const q = (db, s, ...a) => db.sql.prepare(s).all(...a).map((r) => ({ ...r }));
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
const AT = T0 + 3 * DAY;
const OK_OPTS = { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: AT };
async function rejects(fn, code) {
  await assert.rejects(fn, (e) => {
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    return true;
  });
}

/** An unfrozen official jury jam with a £250 first-place cash prize; g_new scores higher than g_old. */
async function unfrozenCashJam(env) {
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);
  seedUser(db, 'admin', { role: 'admin' });
  for (const u of ['judge_a', 'judge_b', 'w_old', 'w_new']) seedUser(db, u);
  seedProject(db, 'g_old', 'w_old');
  seedProject(db, 'g_new', 'w_new');
  seedJam(db, 'j_cash', 'admin', { judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  entry(db, 'j_cash', 'g_old', 'w_old', T0 - 4 * DAY);
  entry(db, 'j_cash', 'g_new', 'w_new', T0 - 4 * DAY);
  judge(db, 'j_cash', 'judge_a', 1);
  judge(db, 'j_cash', 'judge_b', 0);
  for (const j of ['judge_a', 'judge_b']) {
    score(db, 'j_cash', 'g_new', j, undefined, 5);
    score(db, 'j_cash', 'g_old', j, undefined, 2);
  }
  await JP.createJamPrize(env, 'j_cash', { slot_key: 'cash_1', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Cash' }, amount_pence: 25000 }, T0 - 5 * DAY);
  const prize = q1(db, "SELECT id FROM jam_prizes WHERE jam_id = 'j_cash'").id;
  profile(db, 'w_old');
  profile(db, 'w_new');
  return prize;
}

/** A leftover award a failed freeze attempt wrote for g_old (the jam stays unfrozen). */
function leftover(db, prize, id, st) {
  x(
    db,
    `INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, hold_free_pence, config_json, status, claim_due_at, created_at, updated_at)
     VALUES (?, 'j_cash', ?, 'g_old', 'w_old', 'creator', 1, 'cash_gbp', 25000, 0, '{}', ?, ?, ?, ?)`,
    id, prize, st, T0 + DAY + 60 * DAY, T0 + DAY, T0 + DAY,
  );
}

test('#678b: an award of unfrozen results cannot be claimed or switched to a package', async () => {
  const env = makeEnv(), db = env.DB;
  const prize = await unfrozenCashJam(env);
  leftover(db, prize, 'jaw_left', 'awaiting_claim');
  await rejects(() => JP.claimCashAward(env, 'w_old', 'jaw_left', OK_OPTS), 'results_not_frozen');
  assert.equal(q1(db, "SELECT status FROM jam_awards WHERE id = 'jaw_left'").status, 'awaiting_claim', 'not moved to checking');
  await rejects(() => JP.switchAwardToFallback(env, 'w_old', 'jaw_left', OK_OPTS), 'results_not_frozen');
  x(db, "UPDATE jam_awards SET status = 'checking' WHERE id = 'jaw_left'");
  await rejects(() => JP.claimCashAward(env, 'w_old', 'jaw_left', OK_OPTS), 'results_not_frozen');
  assert.equal(q(db, "SELECT 1 FROM creator_ledger WHERE user_id = 'w_old'").length, 0);
});

test('#678b: the freeze retry clears checking and held leftovers, so the rescored prize is awarded once', async () => {
  const env = makeEnv(), db = env.DB;
  const prize = await unfrozenCashJam(env);
  leftover(db, prize, 'jaw_checking', 'checking');
  await JP.freezeJamResults(env, 'j_cash', { actorId: 'admin', now: T0 + 2 * DAY });
  const awards = q(db, "SELECT project_id, status FROM jam_awards WHERE jam_id = 'j_cash' AND kind = 'cash_gbp'");
  assert.deepEqual(awards, [{ project_id: 'g_new', status: 'awaiting_claim' }], 'only the rescored winner holds the prize');
  const fresh = q1(db, "SELECT id FROM jam_awards WHERE project_id = 'g_new'").id;
  const r = await JP.claimCashAward(env, 'w_new', fresh, OK_OPTS);
  assert.equal(r.status, 'checking', 'claimed, waiting for an admin to pay it');
  assert.equal(q(db, "SELECT 1 FROM creator_ledger WHERE user_id = 'w_old'").length, 0, 'the leftover was never paid');

  const env2 = makeEnv(), db2 = env2.DB;
  const prize2 = await unfrozenCashJam(env2);
  leftover(db2, prize2, 'jaw_held', 'held');
  await JP.freezeJamResults(env2, 'j_cash', { actorId: 'admin', now: T0 + 2 * DAY });
  assert.deepEqual(q(db2, "SELECT project_id FROM jam_awards WHERE jam_id = 'j_cash'"), [{ project_id: 'g_new' }]);
});

test('#678b: the retry never deletes an award that already gave something', async () => {
  const env = makeEnv(), db = env.DB;
  const prize = await unfrozenCashJam(env);
  leftover(db, prize, 'jaw_paid', 'checking');
  x(db, "UPDATE jam_awards SET fulfilled_at = ?, ledger_event_key = 'jam_prize:jaw_paid' WHERE id = 'jaw_paid'", T0 + DAY);
  await JP.freezeJamResults(env, 'j_cash', { actorId: 'admin', now: T0 + 2 * DAY });
  assert.ok(q1(db, "SELECT 1 FROM jam_awards WHERE id = 'jaw_paid'"), 'kept for an admin to resolve');
});
