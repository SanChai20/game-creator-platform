// Going live with Stripe (src/stripe-sandbox.ts).
// Proves: the key's prefix gives the mode and a webhook event from the other mode is refused; nothing is touched while
// the key is not live; clearing takes out sales paid with test cards (cs_test_) with their orders, refunds and Checkout
// rows, licenses bought with them and selling accounts from the sandbox; live rows and live accounts stay; every row
// taken out is archived; a second run finds nothing. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { keyMode, eventMatchesKey, sandboxSummary, clearSandbox, stripeAccountMissing } = await import('../src/stripe-sandbox.ts');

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
  q("INSERT INTO users (id, email, name, pw_hash, created_at, stripe_account, stripe_country, stripe_charges_enabled) VALUES ('c1', 'c1@x.y', 'Creator sandbox', '', 0, 'acct_sandbox', 'US', 1)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at, stripe_account, stripe_country, stripe_charges_enabled) VALUES ('c2', 'c2@x.y', 'Creator live', '', 0, 'acct_live', 'US', 1)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b1', 'b1@x.y', 'Buyer', '', 0)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b2', 'b2@x.y', 'Buyer two', '', 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g1', 'c1', 'g1', 'Game one', 'live', 0, 0, 2)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g2', 'c2', 'g2', 'Game two', 'live', 0, 0, 1)");
  // c1: a test sale and a live sale
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_test', 'b1', 'g1', 'c1', 1000, 200, 800, 'stripe', 'cs_test_a1', 'pi_t', 'paid', ?)", past);
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_live', 'b2', 'g1', 'c1', 625, 125, 500, 'stripe', 'cs_live_a1', 'pi_l', 'paid', ?)", past);
  // c2: a live account, and a test-card sale with a refund request open
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_test2', 'b1', 'g2', 'c2', 500, 100, 400, 'stripe', 'cs_test_b2', 'pi_t2', 'paid', ?)", past);
  q("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rr1', 'p_test2', 'b1', 'g2', 'c2', 500, 'pending', 0, ?, ?)", past, past);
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
  assert.deepEqual({ ...s }, { mode: 'live', ready: true, games: 2, skills: 0, licenses: 1, license_users: 1, accounts: 1 });
});

test('clearing takes out the sandbox rows, keeps live rows, archives the rest', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE }, one = (s, ...a) => DB.sql.prepare(s).get(...a);
  await clearSandbox(env, { licenses: true }, lookup);
  // c1: the test sale and the sandbox account are gone; the live sale stays
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_test'").n, 0);
  assert.deepEqual({ ...one("SELECT stripe_account, stripe_country, stripe_charges_enabled FROM users WHERE id = 'c1'") }, { stripe_account: null, stripe_country: null, stripe_charges_enabled: 0 });
  assert.equal(one("SELECT sales FROM projects WHERE id = 'g1'").sales, 1);
  // c2: the live account stays; the test sale and its open refund request go
  assert.equal(one("SELECT stripe_account FROM users WHERE id = 'c2'").stripe_account, 'acct_live');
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
  assert.deepEqual(by('payments'), ['pay_t']);
  assert.deepEqual(by('refund_requests'), ['rr1']);
  assert.deepEqual(by('users.stripe_account'), ['c1']);
  assert.equal(JSON.parse(arch.find((a) => a.row_id === 'p_test').row).provider_ref, 'cs_test_a1');
  // a second run finds nothing
  const again = await sandboxSummary(env, lookup);
  assert.equal(again.games + again.skills + again.licenses + again.accounts, 0);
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

test('a selling account counts as a sandbox one only when Stripe says so to a key that works', async () => {
  const real = globalThis.fetch, env = { STRIPE_SECRET_KEY: LIVE, STRIPE_API_BASE: 'https://stripe.test' };
  let listStatus = 200;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v2/core/accounts?')) return Response.json({ data: [] }, { status: listStatus });
    if (u.endsWith('/acct_live')) return Response.json({ id: 'acct_live' });
    if (u.endsWith('/acct_gone')) return Response.json({ error: { message: 'No such account' } }, { status: 404 });
    return Response.json({ error: { message: 'You do not have permission to access account acct_sandbox' } }, { status: 403 });
  };
  try {
    const missing = stripeAccountMissing(env);
    assert.equal(await missing('acct_live'), false);
    assert.equal(await missing('acct_gone'), true);
    assert.equal(await missing('acct_sandbox'), true, 'the key reads its own accounts, so this one is not of its mode');
    listStatus = 403;   // a key without Connect access gets the same answer for every account
    await assert.rejects(stripeAccountMissing(env)('acct_sandbox'), (e) => e.code === 'stripe_unknown');
  } finally { globalThis.fetch = real; }
});

// ---- the orders, refunds and Checkout rows behind the sales go with them ------------------------------------------------

function seedFullSandbox() {
  const DB = seed(), q = (s, ...a) => DB.sql.prepare(s).run(...a), past = Date.now() - 30 * 86400000;
  // link orders & payment_intent for test and live sales + test license, plus a live license and a test skill sale
  q("UPDATE purchases SET order_id = 'ord_t1', stripe_account = 'acct_sandbox' WHERE id = 'p_test'");
  q("UPDATE purchases SET order_id = 'ord_l1', stripe_account = 'acct_live1' WHERE id = 'p_live'");
  q("UPDATE purchases SET order_id = 'ord_t2', stripe_account = 'acct_live' WHERE id = 'p_test2'");
  q("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, order_id, status, created_at) VALUES ('sp_test', 'b1', 'g2', 'c2', 1000, 50, 950, 'stripe', 'cs_test_sp1', 'pi_sp1', 'ord_sp1', 'paid', ?)", past);
  q("UPDATE projects SET skill_sales = 1 WHERE id = 'g2'");
  q("UPDATE payments SET order_id = 'ord_lic_t', payment_intent = 'pi_lic_t' WHERE id = 'pay_t'");
  q("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, payment_intent, order_id, status, plan, created_at) VALUES ('pay_live', 'c1', 'creator_fee', 5000, 'stripe', 'cs_live_lic', 'pi_lic_l', 'ord_lic_l', 'paid', 'lifetime', ?)", past);

  const addOrder = (id, kind, pid, uid, oid, sid, amt, fee, net) => q(
    `INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, list_cents, amount_cents, tax_cents, commission_bps, fee_policy, platform_cents, creator_cents, session_id, status, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1000, 'connect-1', ?, ?, ?, 'paid', ?, ?)`,
    id, uid, kind, pid, uid, oid, amt, amt, fee, net, sid, past, past);
  addOrder('ord_t1', 'game', 'g1', 'b1', 'c1', 'cs_test_a1', 1000, 200, 800);
  addOrder('ord_l1', 'game', 'g1', 'b2', 'c1', 'cs_live_a1', 625, 125, 500);
  addOrder('ord_t2', 'game', 'g2', 'b1', 'c2', 'cs_test_b2', 500, 100, 400);
  addOrder('ord_sp1', 'skill', 'g2', 'b1', 'c2', 'cs_test_sp1', 1000, 50, 950);
  addOrder('ord_lic_t', 'license', null, 'b1', null, 'cs_test_lic', 5000, 5000, 0);
  addOrder('ord_lic_l', 'license', null, 'c1', null, 'cs_live_lic', 5000, 5000, 0);

  for (const [sid, uid, kind] of [
    ['cs_test_a1', 'b1', 'game'], ['cs_live_a1', 'b2', 'game'], ['cs_test_b2', 'b1', 'game'],
    ['cs_test_sp1', 'b1', 'skill'], ['cs_test_lic', 'b1', 'creator_fee'], ['cs_live_lic', 'c1', 'creator_fee'],
  ]) q("INSERT INTO checkout_sessions (id, user_id, kind, order_id, currency, created_at) VALUES (?, ?, ?, NULL, 'usd', ?)", sid, uid, kind, past);

  // stripe_refunds for test and live
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_test1', 'pi_t', 'p_test', 1000, 'succeeded', ?, ?, 'usd')", past, past);
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_lic_t', 'pi_lic_t', NULL, 5000, 'succeeded', ?, ?, 'usd')", past, past);
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_live1', 'pi_l', 'p_live', 100, 'succeeded', ?, ?, 'usd')", past, past);
  return DB;
}

test('clearSandbox deletes and archives the orders, refunds and Checkout rows of test sales, and keeps those of live ones', async () => {
  const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  const one = (s, ...a) => DB.sql.prepare(s).get(...a);
  await clearSandbox(env, { licenses: true }, lookup);

  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id IN ('p_test', 'p_test2')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM skill_purchases WHERE id = 'sp_test'").n, 0);
  assert.equal(one("SELECT skill_sales FROM projects WHERE id = 'g2'").skill_sales, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM orders WHERE id IN ('ord_t1', 'ord_t2', 'ord_sp1', 'ord_lic_t')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM stripe_refunds WHERE id IN ('re_test1', 're_lic_t')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id LIKE 'cs_test_%'").n, 0);

  // Live rows remain untouched
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM orders WHERE id IN ('ord_l1', 'ord_lic_l')").n, 2);
  assert.equal(one("SELECT COUNT(*) AS n FROM stripe_refunds WHERE id = 're_live1'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id LIKE 'cs_live_%'").n, 2);

  // Every cleared row is archived in stripe_sandbox_archive
  const arch = DB.sql.prepare('SELECT source, row_id FROM stripe_sandbox_archive').all();
  for (const [src, ids] of [['orders', ['ord_lic_t', 'ord_sp1', 'ord_t1', 'ord_t2']], ['stripe_refunds', ['re_lic_t', 're_test1']], ['checkout_sessions', ['cs_test_a1', 'cs_test_b2', 'cs_test_lic', 'cs_test_sp1']], ['skill_purchases', ['sp_test']]])
    assert.deepEqual(arch.filter((r) => r.source === src).map((r) => r.row_id).sort(), ids, `${src} archived`);
});

test('clearSandbox with licenses: false keeps the order and Checkout row of a license bought with a test card', async () => {
  const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  await clearSandbox(env, { licenses: false }, lookup);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_t'").get().n, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM orders WHERE id = 'ord_lic_t'").get().n, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id = 'cs_test_lic'").get().n, 1);
});
