// Going live with Stripe (src/stripe-sandbox.ts).
// Proves: the key's prefix gives the mode and a webhook event from the other mode is refused; nothing is touched while
// the key is not live; clearing takes out orders paid with test cards (cs_test_) and licenses bought with them; live rows
// stay; every row taken out is archived; a second run finds nothing. There are no connected accounts to look up. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { keyMode, eventMatchesKey, sandboxSummary, clearSandbox } = await import('../src/stripe-sandbox.ts');
const { balanceOf } = await import('../src/payouts.ts');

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

function seed() {
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a), past = Date.now() - 30 * 86400000;
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('c1', 'c1@x.y', 'Creator one', '', 0)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('c2', 'c2@x.y', 'Creator two', '', 0)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b1', 'b1@x.y', 'Buyer', '', 0)");
  q("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('b2', 'b2@x.y', 'Buyer two', '', 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g1', 'c1', 'g1', 'Game one', 'live', 0, 0, 2)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at, sales) VALUES ('g2', 'c2', 'g2', 'Game two', 'live', 0, 0, 1)");
  // c1: a test sale and a live sale
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_test', 'b1', 'g1', 'c1', 1000, 200, 800, 'stripe', 'cs_test_a1', 'pi_t', 'paid', ?)", past);
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('p_live', 'b2', 'g1', 'c1', 625, 125, 500, 'stripe', 'cs_live_a1', 'pi_l', 'paid', ?)", past);
  // c2: a test-card sale with a refund request open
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
  const s = await sandboxSummary(env);
  assert.equal(s.ready, false);
  await assert.rejects(clearSandbox(env, { licenses: true }), (e) => e.code === 'stripe_not_live');
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 3);
});

test('preview counts what clearing would take out', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  const s = await sandboxSummary(env);
  assert.deepEqual({ ...s }, { mode: 'live', ready: true, games: 2, skills: 0, licenses: 1, license_users: 1 });
});

test('clearing takes out the sandbox rows, keeps live rows, archives the rest', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE }, one = (s, ...a) => DB.sql.prepare(s).get(...a);
  await clearSandbox(env, { licenses: true });
  // c1: the test sale is gone; the live sale stays
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_test'").n, 0);
  assert.equal(one("SELECT sales FROM projects WHERE id = 'g1'").sales, 1);
  // c2: the test sale and its open refund request go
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
  assert.equal(JSON.parse(arch.find((a) => a.row_id === 'p_test').row).provider_ref, 'cs_test_a1');
  // a second run finds nothing
  const again = await sandboxSummary(env);
  assert.equal(again.games + again.skills + again.licenses, 0);
});

test('licenses bought with test cards can be kept', async () => {
  const DB = seed(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  await clearSandbox(env, { licenses: false });
  assert.equal(DB.sql.prepare("SELECT creator FROM users WHERE id = 'b1'").get().creator, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_t'").get().n, 1);
});

// ---- PR-0A [LEDGER-P0-1]: clearSandbox deletes & archives ledger, journal, orders, refunds, sessions; guards live payouts ----

function seedFullSandbox() {
  const DB = seed(), q = (s, ...a) => DB.sql.prepare(s).run(...a), past = Date.now() - 30 * 86400000;
  // link orders & payment_intent for test and live sales + test license, plus a live license and a test skill sale
  q("UPDATE purchases SET order_id = 'ord_t1', currency = 'gbp' WHERE id = 'p_test'");
  q("UPDATE purchases SET order_id = 'ord_l1', currency = 'gbp' WHERE id = 'p_live'");
  q("UPDATE purchases SET order_id = 'ord_t2', currency = 'gbp' WHERE id = 'p_test2'");
  q("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, order_id, currency, status, created_at) VALUES ('sp_test', 'b1', 'g2', 'c2', 1000, 150, 850, 'stripe', 'cs_test_sp1', 'pi_sp1', 'ord_sp1', 'gbp', 'paid', ?)", past);
  q("UPDATE projects SET skill_sales = 1 WHERE id = 'g2'");
  q("UPDATE payments SET order_id = 'ord_lic_t', payment_intent = 'pi_lic_t', currency = 'gbp' WHERE id = 'pay_t'");
  q("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, payment_intent, order_id, currency, status, plan, created_at) VALUES ('pay_live', 'c1', 'creator_fee', 5000, 'stripe', 'cs_live_lic', 'pi_lic_l', 'ord_lic_l', 'gbp', 'paid', 'lifetime', ?)", past);

  const addOrder = (id, kind, pid, uid, oid, sid, amt, fee, net) => q(
    `INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, tax_pence, commission_bps, fee_policy, platform_pence, creator_pence, session_id, status, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, 'gbp', ?, ?, 0, 1500, 'v7.3', ?, ?, ?, 'paid', ?, ?)`,
    id, uid, kind, pid, uid, oid, amt, amt, fee, net, sid, past, past);
  addOrder('ord_t1', 'game', 'g1', 'b1', 'c1', 'cs_test_a1', 1000, 200, 800);
  addOrder('ord_l1', 'game', 'g1', 'b2', 'c1', 'cs_live_a1', 625, 125, 500);
  addOrder('ord_t2', 'game', 'g2', 'b1', 'c2', 'cs_test_b2', 500, 100, 400);
  addOrder('ord_sp1', 'skill', 'g2', 'b1', 'c2', 'cs_test_sp1', 1000, 150, 850);
  addOrder('ord_lic_t', 'license', null, 'b1', null, 'cs_test_lic', 5000, 5000, 0);
  addOrder('ord_lic_l', 'license', null, 'c1', null, 'cs_live_lic', 5000, 5000, 0);

  for (const [sid, uid, kind] of [
    ['cs_test_a1', 'b1', 'game'], ['cs_live_a1', 'b2', 'game'], ['cs_test_b2', 'b1', 'game'],
    ['cs_test_sp1', 'b1', 'skill'], ['cs_test_lic', 'b1', 'creator_fee'], ['cs_live_lic', 'c1', 'creator_fee'],
  ]) q("INSERT INTO checkout_sessions (id, user_id, kind, order_id, currency, created_at) VALUES (?, ?, ?, NULL, 'gbp', ?)", sid, uid, kind, past);

  // creator_ledger: sales + takedown_fee:* + back:takedown_fee:* on test sale; live sale kept
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c1', 'sale', 800, 'p_test', 'Sale', ?, ?, 'gbp', 'sale:p_test')", past, past);
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c1', 'adjustment', -35, 'takedown_fee:p_test', 'Takedown fee', ?, ?, 'gbp', 'takedown_fee:p_test')", past, past);
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c1', 'adjustment', 35, 'takedown_fee:p_test', 'Return fee', ?, ?, 'gbp', 'back:takedown_fee:p_test')", past, past);
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c1', 'sale', 500, 'p_live', 'Live sale', ?, ?, 'gbp', 'sale:p_live')", past, past);
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c2', 'sale', 400, 'p_test2', 'Sale 2', ?, ?, 'gbp', 'sale:p_test2')", past, past);
  q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c2', 'skill_sale', 850, 'sp_test', 'Skill', ?, ?, 'gbp', 'skill_sale:sp_test')", past, past);

  // finance_journal rows for test, back, takedown_fee, back:takedown_fee, skill, license, and live rows
  const j = (entry, ref, kind, acct, amt) => q("INSERT INTO finance_journal (entry, ref, kind, account, amount, currency, created_at) VALUES (?, ?, ?, ?, ?, 'gbp', ?)", entry, ref, kind, acct, amt, past);
  j('p_test:sale', 'p_test', 'sale', 'stripe_clearing', 1000);
  j('p_test:sale', 'p_test', 'sale', 'creator_payable', -800);
  j('p_test:sale', 'p_test', 'sale', 'platform_commission', -200);
  j('back:p_test:adj', 'back:p_test', 'adjustment', 'creator_payable', 10);
  j('takedown_fee:p_test:adj', 'takedown_fee:p_test', 'adjustment', 'creator_payable', 35);
  j('back:takedown_fee:p_test:adj', 'back:takedown_fee:p_test', 'adjustment', 'creator_payable', -35);
  j('p_test2:sale', 'p_test2', 'sale', 'stripe_clearing', 500);
  j('sp_test:sale', 'sp_test', 'skill_sale', 'stripe_clearing', 1000);
  j('pay_t:license_sale', 'pay_t', 'license_sale', 'stripe_clearing', 5000);
  j('p_live:sale', 'p_live', 'sale', 'stripe_clearing', 625);
  j('pay_live:license_sale', 'pay_live', 'license_sale', 'stripe_clearing', 5000);

  // stripe_refunds for test and live
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_test1', 'pi_t', 'p_test', 1000, 'succeeded', ?, ?, 'gbp')", past, past);
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_lic_t', 'pi_lic_t', NULL, 5000, 'succeeded', ?, ?, 'gbp')", past, past);
  q("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, status, created_at, updated_at, currency) VALUES ('re_live1', 'pi_l', 'p_live', 100, 'succeeded', ?, ?, 'gbp')", past, past);
  return DB;
}

test('PR-0A: clearSandbox deletes & archives ledger (incl. takedown_fee:*), journal, orders, refunds, and sessions, resetting balanceOf to 0 while keeping cs_live_*', async () => {
  const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  const one = (s, ...a) => DB.sql.prepare(s).get(...a);

  await clearSandbox(env, { licenses: true });

  // c2 had only test sales: balanceOf resets to 0 across all fields
  const b2 = await balanceOf(env, 'c2');
  assert.deepEqual([b2.total, b2.available, b2.pending, b2.held], [0, 0, 0, 0]);
  // c1 had 800p test + 500p live: only the 500p live sale remains
  const b1 = await balanceOf(env, 'c1');
  assert.equal(b1.total, 500);
  assert.equal(b1.available, 500);

  // Test rows are deleted from all five tables + takedown_fee:*
  assert.equal(one("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref IN ('p_test', 'p_test2', 'sp_test', 'takedown_fee:p_test')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM finance_journal WHERE ref IN ('p_test', 'back:p_test', 'takedown_fee:p_test', 'back:takedown_fee:p_test', 'p_test2', 'sp_test', 'pay_t')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM orders WHERE id IN ('ord_t1', 'ord_t2', 'ord_sp1', 'ord_lic_t')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM stripe_refunds WHERE id IN ('re_test1', 're_lic_t')").n, 0);
  assert.equal(one("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id LIKE 'cs_test_%'").n, 0);

  // Live rows remain untouched
  assert.equal(one("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = 'p_live'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM finance_journal WHERE ref IN ('p_live', 'pay_live')").n, 2);
  assert.equal(one("SELECT COUNT(*) AS n FROM orders WHERE id IN ('ord_l1', 'ord_lic_l')").n, 2);
  assert.equal(one("SELECT COUNT(*) AS n FROM stripe_refunds WHERE id = 're_live1'").n, 1);
  assert.equal(one("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id LIKE 'cs_live_%'").n, 2);

  // Every cleared row is archived in stripe_sandbox_archive
  const arch = DB.sql.prepare('SELECT source FROM stripe_sandbox_archive').all().map((r) => r.source);
  for (const src of ['creator_ledger', 'finance_journal', 'orders', 'stripe_refunds', 'checkout_sessions']) {
    assert.ok(arch.includes(src), `${src} archived`);
  }
  assert.ok(DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_sandbox_archive WHERE source = 'creator_ledger' AND row LIKE '%takedown_fee:p_test%'").get().n >= 2);
});

test('PR-0A: clearSandbox with licenses: false preserves license orders, checkout_sessions, and finance_journal', async () => {
  const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  await clearSandbox(env, { licenses: false });
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE id = 'pay_t'").get().n, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM orders WHERE id = 'ord_lic_t'").get().n, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM checkout_sessions WHERE id = 'cs_test_lic'").get().n, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE ref = 'pay_t'").get().n, 1);
});

test('PR-0A: clearSandbox throws 409 sandbox_payout_conflict when an affected creator has an open/paid payout or payout ledger row', async () => {
  for (const kind of ['open_payout', 'sent_payout', 'ledger_payout']) {
    const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
    if (kind === 'open_payout') {
      DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at) VALUES ('po_open', 'c2', 400, 0, 400, 'authorized', 'r1', 'GBP', 0, 0)");
    } else if (kind === 'sent_payout') {
      DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at) VALUES ('po_sent', 'c1', 400, 0, 400, 'sent', 'r1', 'GBP', 0, 0)");
    } else {
      DB.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at) VALUES ('po_can', 'c2', 400, 0, 400, 'canceled', 'r1', 'GBP', 0, 0)");
      DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c2', 'payout', -400, 'po_can', 'Withdrawal', 0, 0, 'gbp', 'payout:po_can')");
    }
    await assert.rejects(
      clearSandbox(env, { licenses: true }),
      (e) => e.status === 409 && e.code === 'sandbox_payout_conflict',
      `${kind}: must block with 409`,
    );
    // Nothing was deleted before the guard fired
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_test'").get().n, 1, `${kind}: pre-flight leaves data untouched`);
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM stripe_sandbox_archive").get().n, 0, `${kind}: nothing archived`);
  }

  // A canceled/failed/returned payout with NO creator_ledger payout row (or a payout on an unaffected creator) does not block
  const DB2 = seedFullSandbox(), env2 = { DB: DB2, STRIPE_SECRET_KEY: LIVE };
  DB2.sql.exec("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('c_other', 'co@x.y', 'Other', '', 0)");
  DB2.sql.exec("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at) VALUES ('po_c', 'c2', 400, 0, 400, 'canceled', 'r1', 'GBP', 0, 0), ('po_o', 'c_other', 400, 0, 400, 'sent', 'r2', 'GBP', 0, 0)");
  await clearSandbox(env2, { licenses: true });
  assert.equal(DB2.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE id = 'p_test'").get().n, 0);
});

test('PR-0A Gate 2 regression: clearSandbox clears and archives :tok-suffixed takedown_fee:<id>:<tok> and back:takedown_fee:<id>:<tok> rows', async () => {
  const DB = seedFullSandbox(), env = { DB, STRIPE_SECRET_KEY: LIVE };
  DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c1', 'adjustment', -35, 'takedown_fee:p_test:tk1', 'Legacy takedown fee', 0, 0, 'gbp', 'takedown_fee:p_test:tk1')");
  DB.sql.exec("INSERT INTO finance_journal (entry, ref, kind, account, amount, currency, created_at) VALUES ('takedown_fee:p_test:tk1:adj', 'takedown_fee:p_test:tk1', 'adjustment', 'creator_payable', 35, 'gbp', 0), ('back:takedown_fee:p_test:tk1:adj', 'back:takedown_fee:p_test:tk1', 'adjustment', 'creator_payable', -35, 'gbp', 0)");

  await clearSandbox(env, { licenses: true });

  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref LIKE 'takedown_fee:p_test%'").get().n, 0, 'all takedown_fee:p_test* ledger rows cleared');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE ref LIKE '%takedown_fee:p_test%'").get().n, 0, 'all takedown_fee:p_test* journal rows cleared');
  assert.equal((await balanceOf(env, 'c1')).total, 500, 'c1 balance retains only the live 500p sale');
});
