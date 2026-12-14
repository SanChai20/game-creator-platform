// Account basics (security review, finding 8): deleting an account removes what is about the person and keeps the
// records the platform must keep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { deleteAccount, deleteBlocker, isDeletedAbuseEmail, deletedAbuseMatch } = await import('../src/account.ts');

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
  return { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); }, sql };
}
const T = Date.now();
function env() {
  const DB = d1(), revoked = [];
  const grants = [{ id: 'g1' }, { id: 'g2' }];
  const OAUTH_PROVIDER = { listUserGrants: async () => ({ items: grants }), revokeGrant: async (id, uid) => revoked.push(id + ':' + uid) };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'pbkdf2$1$a$b', 0), ('u2', 'b@x.io', 'Bo', 'h', 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, rating_sum, rating_count, created_at, updated_at) VALUES ('gamea1', 'u2', 'a', 'A', 'live', 9, 2, 0, 0), ('gameb1', 'u2', 'b', 'B', 'live', 2, 0, 0, 0)");
  q("INSERT INTO reviews (project_id, user_id, rating, created_at, updated_at) VALUES ('gamea1', 'u1', 4, 0, 0), ('gamea1', 'u2', 5, 0, 0)");
  q("INSERT INTO reviews (project_id, user_id, rating, hidden, created_at, updated_at) VALUES ('gameb1', 'u1', 2, 1, 0, 0)");
  q("INSERT INTO saves (project_id, user_id, k, v, updated_at) VALUES ('gamea1', 'u1', 'slot', '{}', 0), ('gamea1', 'u2', 'slot', '{}', 0)");
  q("INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES ('gamea1', 'main', 'u1', 'Ann', 10, 0)");
  q("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('s1', 'u1', 0, ?), ('s2', 'u1', 0, ?), ('s3', 'u2', 0, ?)", T + 1e9, T + 1e9, T + 1e9);
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, created_at) VALUES ('p1', 'u1', 'gamea1', 'u2', 500, 50, 450, 'paid', 'stripe', 'r1', 0)");
  q("INSERT INTO passkeys (id, user_id, public_key, alg, name, created_at) VALUES ('pk1', 'u1', '{}', -7, 'Phone', 0), ('pk2', 'u2', '{}', -7, 'Mac', 0)");
  return { DB, OAUTH_PROVIDER, revoked };
}

test('deleting an account removes the person and keeps purchases and ratings consistent', async () => {
  const e = env();
  assert.equal(await deleteBlocker(e, { id: 'u1', role: 'user' }), null);
  await deleteAccount(e, 'u1');
  const u = e.DB.sql.prepare("SELECT * FROM users WHERE id = 'u1'").get();
  assert.equal(u.status, 'deleted'); assert.notEqual(u.email, 'a@x.io'); assert.equal(u.name, 'Deleted account'); assert.equal(u.pw_hash, '!');
  const count = (t, w = "user_id = 'u1'") => e.DB.sql.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${w}`).get().n;
  for (const t of ['reviews', 'saves', 'scores', 'sessions', 'passkeys']) assert.equal(count(t), 0, t);
  assert.equal(count('passkeys', "user_id = 'u2'"), 1);
  assert.equal(count('saves', "user_id = 'u2'"), 1); assert.equal(count('sessions', "user_id = 'u2'"), 1);
  assert.equal(count('purchases'), 1, 'the purchase record stays');
  // the visible review leaves the rating; the hidden one was never counted
  assert.deepEqual({ ...e.DB.sql.prepare("SELECT rating_sum, rating_count FROM projects WHERE id = 'gamea1'").get() }, { rating_sum: 5, rating_count: 1 });
  assert.deepEqual({ ...e.DB.sql.prepare("SELECT rating_sum, rating_count FROM projects WHERE id = 'gameb1'").get() }, { rating_sum: 2, rating_count: 0 });
  assert.deepEqual(e.revoked, ['g1:u1', 'g2:u1']);
  // the address can be used for a new account
  e.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u3', 'a@x.io', 'Ann', 'h', 0)").run();
});

test('an account with games, earnings still owed or an admin role cannot be deleted yet', async () => {
  const e = env();
  assert.match(await deleteBlocker(e, { id: 'u2', role: 'user' }), /2 games on the platform/);
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'admin' }), /admin/);
  assert.equal(await deleteBlocker(e, { id: 'u1', role: 'user' }), null);
  e.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u1', 'sale', 850, 'pur_x', '', 0, 0, 'gbp', 'sale:pur_x')").run();
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'user' }), /final settlement/);
});

test('PR-1B: deleteBlocker fails closed on DB error and blocks disputes, pending refunds, open settlements, and 30d payouts', async () => {
  const e = env();
  const realPrepare = e.DB.prepare;
  e.DB.prepare = (q) => {
    if (q.includes('creator_ledger')) return { bind: () => ({ first: async () => { throw new Error('db down'); } }) };
    return realPrepare(q);
  };
  await assert.rejects(deleteBlocker(e, { id: 'u1', role: 'user' }), /db down/);
  e.DB.prepare = realPrepare;

  // open dispute
  e.DB.sql.prepare("UPDATE purchases SET dispute_open_at = ? WHERE id = 'p1'").run(T);
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'user' }), /dispute/);
  e.DB.sql.prepare("UPDATE purchases SET dispute_open_at = NULL WHERE id = 'p1'").run();

  // pending refund request
  e.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rr1', 'p1', 'u1', 'gamea1', 'u2', 500, 'pending', 0, 0, ?)").run(T);
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'user' }), /refund/);
  e.DB.sql.prepare("DELETE FROM refund_requests WHERE id = 'rr1'").run();

  // open final settlement
  e.DB.sql.prepare("INSERT INTO final_settlements (id, user_id, status, reason, recipient_id, email, created_by, created_at) VALUES ('fs1', 'u1', 'open', 'closed', 'rec1', 'a@x.io', 'admin', ?)").run(T);
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'user' }), /final settlement/);
  e.DB.sql.prepare("DELETE FROM final_settlements WHERE id = 'fs1'").run();

  // paid payout within 30 days
  e.DB.sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, net_pence, status, recipient_id, target_currency, requested_at, delivered_at, updated_at) VALUES ('po1', 'u1', 1000, 1000, 'delivered', 'rec1', 'GBP', ?, ?, ?)").run(T - 5 * 86400000, T - 5 * 86400000, T - 5 * 86400000);
  assert.match(await deleteBlocker(e, { id: 'u1', role: 'user' }), /30 days/);
});

test('PR-1B: deleteAccount purges PlayClock, cleans safety/blocks/trials/reports, and writes deleted_abuse_hashes', async () => {
  const e = env();
  e.SESSION_SECRET = 'test_secret_123';
  let clockPurged = false;
  e.PLAY_CLOCK = { idFromName: (id) => id, get: () => ({ purge: async () => { clockPurged = true; } }) };
  e.DB.sql.exec(`CREATE TABLE IF NOT EXISTS deleted_abuse_hashes (kind TEXT NOT NULL, hash TEXT NOT NULL, deleted_at INTEGER NOT NULL, refunds_30d INTEGER NOT NULL DEFAULT 0, ban_flag INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, hash))`);
  e.DB.sql.prepare("INSERT INTO account_security (user_id, at, kind) VALUES ('u1', ?, 'two_factor_on')").run(T);
  e.DB.sql.prepare("INSERT INTO safety_checks (id, user_id, created_at, status) VALUES ('sc_del', 'u1', ?, 'pending')").run(T);
  e.DB.sql.prepare("INSERT INTO trial_launches (project_id, user_id, launch_key, play_id, version, remaining_seconds, started_at, trial_until) VALUES ('gamea1', 'u1', 'lk1', 'pl1', 1, 60, ?, ?)").run(T, T + 60000);
  e.DB.sql.prepare("INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ('u2', 'u1', ?)").run(T);
  e.DB.sql.prepare("INSERT INTO game_reports (project_id, user_id, reason, detail, status, created_at) VALUES ('gamea1', 'u1', 'broken', 'my report', 'open', ?)").run(T);
  e.DB.sql.prepare("INSERT INTO account_cards (user_id, card_fp, source, first_seen) VALUES ('u1', 'fp_card_1', 'purchase', ?)").run(T);

  await deleteAccount(e, 'u1');
  assert.equal(clockPurged, true);
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM account_security WHERE user_id = 'u1'").get().n, 0);
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM safety_checks WHERE user_id = 'u1'").get().n, 0);
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM trial_launches WHERE user_id = 'u1'").get().n, 0);
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM blocks WHERE user_id = 'u1' OR blocked_id = 'u1'").get().n, 0);
  assert.equal(e.DB.sql.prepare("SELECT status FROM game_reports WHERE user_id = 'u1'").get().status, 'withdrawn');

  const otherHit = await isDeletedAbuseEmail(e, 'other@x.io');
  assert.equal(otherHit, null);
  const tagHit = await isDeletedAbuseEmail(e, 'a+tag@x.io');
  assert.ok(tagHit?.matched);
  const exactHit = await isDeletedAbuseEmail(e, 'a@x.io');
  assert.ok(exactHit?.matched);
  const cardHit = await deletedAbuseMatch(e, { cards: ['fp_card_1'] });
  assert.ok(cardHit?.matched);
});

