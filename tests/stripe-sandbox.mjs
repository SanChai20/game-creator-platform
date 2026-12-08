// Going live with Stripe (src/stripe-sandbox.ts).
// Proves: the key's prefix gives the mode and a webhook event from the other mode is refused; nothing is touched while
// the key is not live; clearing takes out orders paid with test cards (cs_test_), licenses bought with them, payout
// accounts Stripe does not know under the live key and their withdrawals, with every ledger row that belongs to them, so
// balances come out as if the sandbox never happened; live rows stay; every row taken out is archived; a second run
// finds nothing. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { keyMode, eventMatchesKey, sandboxSummary, clearSandbox } = await import('../src/stripe-sandbox.ts');
const { balanceOf } = await import('../src/earnings.ts');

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

const LIVE = 'rk_live_x', TEST = 'rk_test_x';
const SANDBOX_ACCTS = new Set(['acct_sandbox']);
const lookup = async (id) => SANDBOX_ACCTS.has(id);

function seed() {
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a), past = Date.now() - 30 * 86400000;
  q("INSERT INTO users (id, email, name, pw_hash, created_at, stripe_account, payout_country, stripe_payouts_enabled) VALUES ('c1', 'c1@x.y', 'Creator sandbox', '', 0, 'acct_sandbox', 'US', 1)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at, stripe_account, payout_country, stripe_payouts_enabled) VALUES ('c2', 'c2@x.y', 'Creator live', '', 0, 'acct_live', 'US', 1)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b1', 'b1@x.y', 'Buyer', '', 0)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b2', 'b2@x.y', 'Buyer two', '', 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g1', 'c1', 'g1', 'Game one', 'live', 0, 0, 2)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g2', 'c2', 'g2', 'Game two', 'live', 0, 0, 1)");
  // c1: a test sale (credited 800), a live sale (credited 500), and a sandbox withdrawal of 800 that was paid
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_test', 'b1', 'g1', 'c1', 1000, 200, 800, 'stripe', 'cs_test_a1', 'pi_t', 'paid', ?)", past);
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_live', 'b2', 'g1', 'c1', 625, 125, 500, 'stripe', 'cs_live_a1', 'pi_l', 'paid', ?)", past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c1', 'sale', 800, 'p_test', '', ?, ?)", past, past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c1', 'sale', 500, 'p_live', '', ?, ?)", past, past);
  q("INSERT INTO withdrawals (id, user_id, amount_cents, method, status, provider_ref, created_at) VALUES ('wd_s', 'c1', 800, 'stripe', 'paid', 'tr_1', ?)", past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c1', 'withdrawal', -800, 'wd_s', '', ?, ?)", past, past);
  // c2: a live account with a live withdrawal, and a test-card sale with a refund request open
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_test2', 'b1', 'g2', 'c2', 500, 100, 400, 'stripe', 'cs_test_b2', 'pi_t2', 'paid', ?)", past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c2', 'sale', 400, 'p_test2', '', ?, ?)", past, past);
  q("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rr1', 'p_test2', 'b1', 'g2', 'c2', 500, 'pending', 0, ?, ?)", past, past);
  q("INSERT INTO withdrawals (id, user_id, amount_cents, method, status, provider_ref, created_at) VALUES ('wd_l', 'c2', 100, 'stripe', 'paid', 'tr_2', ?)", past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c2', 'withdrawal', -100, 'wd_l', '', ?, ?)", past, past);
  q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES ('c2', 'adjustment', 300, 'admin:x', '', ?, ?)", past, past);
  // licenses: b1 bought one with a test card; c2 holds one granted by an admin
  q("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at) VALUES ('pay_t', 'b1', 'creator_fee', 5000, 'stripe', 'cs_test_lic', 'paid', 'lifetime', ?)", past);
  q("UPDATE users SET creator = 1, creator_plan = 'lifetime' WHERE id = 'b1'");
  q("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at) VALUES ('pay_a', 'c2', 'creator_fee', 0, 'admin', 'admin:c2', 'paid', 'lifetime', ?)", past);
  q("UPDATE users SET creator = 1, creator_plan = 'lifetime' WHERE id = 'c2'");
  return DB;
}

test('the key prefix gives the mode; an event from the other mode does not match', () => {
  assert.equal(keyMode({ STRIPE_SECRET_KEY: 'rk_live_abc' }), 'live');
  assert.equal(keyMode({ STRIPE_SECRET_KEY: 'sk_live_abc' }), 'live');
  assert.equal(keyMode({ STRIPE_SECRET_KEY: 'rk_test_abc' }), 'test');
  assert.equal(keyMode({ STRIPE_SECRET_KEY: 'sk_test_local' }), 'test');
  assert.equal(keyMode({ STRIPE_SECRET_KEY: 'whatever' }), null);
  assert.equal(keyMode({}), null);
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: LIVE }, { livemode: true }), true);
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: LIVE }, { livemode: false }), false);
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: TEST }, { livemode: true }), false);
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: TEST }, { livemode: false }), true);
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: LIVE }, {}), true);          // no livemode: passes
  assert.equal(eventMatchesKey({ STRIPE_SECRET_KEY: 'x' }, { livemode: false }), true);   // unknown key: passes
});

test('nothing is found or cleared while the key is not live', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: TEST };
  const s = await sandboxSummary(env, lookup);
  assert.equal(s.ready, false);
  await assert.rejects(clearSandbox(env, { licenses: true }, lookup), (e) => e.code === 'stripe_not_live');
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 3);
});

test('preview counts what clearing would take out', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  const s = await sandboxSummary(env, lookup);
  assert.deepEqual({ ...s }, { mode: 'live', ready: true, games: 2, skills: 0, licenses: 1, license_users: 1, accounts: 1, withdrawals: 1, ledger_rows: 3, balance_change_cents: -400 });
});

test('clearing leaves balances as if the sandbox never happened, keeps live rows, archives the rest', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE }, one = (s, ...a) => DB.sql.prepare(s).get(...a);
  assert.equal((await balanceOf(env, 'c1')).total, 500);   // 800 + 500 - 800
  assert.equal((await balanceOf(env, 'c2')).total, 600);   // 400 - 100 + 300
  await clearSandbox(env, { licenses: true }, lookup);
  // c1: the test sale and the sandbox withdrawal are gone; the live sale stays
  assert.equal((await balanceOf(env, 'c1')).total, 500);
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_test'").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM withdrawals WHERE id = 'wd_s'").n, 0);
  assert.deepEqual({ ...one("SELECT stripe_account, payout_country, stripe_payouts_enabled FROM users WHERE id = 'c1'") }, { stripe_account: null, payout_country: null, stripe_payouts_enabled: 0 });
  assert.equal(one("SELECT sales FROM projects WHERE id = 'g1'").sales, 1);
  // c2: the live account, its withdrawal and the admin adjustment stay; the test sale and its open refund request go
  assert.equal((await balanceOf(env, 'c2')).total, 200);
  assert.equal(one("SELECT stripe_account FROM users WHERE id = 'c2'").stripe_account, 'acct_live');
  assert.equal(one("SELECT COUNT(*) AS n FROM withdrawals WHERE id = 'wd_l'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM refund_requests").n, 0);
  assert.equal(one("SELECT sales FROM projects WHERE id = 'g2'").sales, 0);
  // licenses: the test-card one is gone and b1 is no longer a creator; the admin grant stays
  assert.equal(one("SELECT creator FROM users WHERE id = 'b1'").creator, 0);
  assert.equal(one("SELECT creator FROM users WHERE id = 'c2'").creator, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_a'").n, 1);
  // every row taken out is in the archive, whole
  const arch = DB.sql.prepare('SELECT source, row_id, row FROM stripe_sandbox_archive ORDER BY id').all();
  const by = (src) => arch.filter((a) => a.source === src).map((a) => a.row_id).sort();
  assert.deepEqual(by('purchases'), ['p_test', 'p_test2']);
  assert.deepEqual(by('withdrawals'), ['wd_s']);
  assert.deepEqual(by('payments'), ['pay_t']);
  assert.deepEqual(by('refund_requests'), ['rr1']);
  assert.equal(by('ledger').length, 3);
  assert.deepEqual(by('users.stripe_account'), ['c1']);
  assert.equal(JSON.parse(arch.find((a) => a.row_id === 'p_test').row).provider_ref, 'cs_test_a1');
  // a second run finds nothing
  const again = await sandboxSummary(env, lookup);
  assert.equal(again.games + again.skills + again.licenses + again.accounts + again.withdrawals + again.ledger_rows, 0);
});

test('licenses bought with test cards can be kept', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  await clearSandbox(env, { licenses: false }, lookup);
  assert.equal(DB.sql.prepare("SELECT creator FROM users WHERE id = 'b1'").get().creator, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_t'").get().n, 1);
});

test('a lookup that fails stops the run before anything changes', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  await assert.rejects(clearSandbox(env, { licenses: true }, async () => { throw new Error('Stripe down'); }), /Stripe down/);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 3);
});
