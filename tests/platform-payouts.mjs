// The platform's own payout (src/platform-payouts.ts) and creator transfers refused for want of platform balance
// (src/payouts.ts). Proves: what creators are owed is every positive creator balance plus Stripe withdrawals still in
// flight, and a creator who owes money does not count; only the rest of the available balance beyond that and the
// reserve is paid out, under a key per day, and nothing under $1; the setting turns it off; a transfer refused with
// balance_insufficient returns the money to the creator without turning their automatic payouts off, while any other
// refusal still does. Real migrations, in-memory SQLite, Stripe faked at fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { owedToCreators, planPayout, platformPayout } = await import('../src/platform-payouts.ts');
const { sendTransfer } = await import('../src/payouts.ts');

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

function seed() {
  const DB = d1(), q = (s, ...a) => DB.sql.prepare(s).run(...a), t = Date.now() - 86400000;
  for (const id of ['c1', 'c2', 'c3']) q(`INSERT INTO users (id, email, name, pw_hash, created_at, stripe_account, stripe_payouts_enabled) VALUES (?, ?, ?, '', 0, ?, 1)`, id, id + '@x.y', 'Creator ' + id, 'acct_' + id);
  const led = (u, kind, amt, ref) => q("INSERT INTO ledger (user_id, kind, amount_cents, ref, note, available_at, created_at) VALUES (?, ?, ?, ?, '', ?, ?)", u, kind, amt, ref, t, t);
  led('c1', 'sale', 900, 'p1'); led('c1', 'sale', 450, 'p2');            // c1 is owed 13.50
  led('c2', 'sale', 1000, 'p3'); led('c2', 'withdrawal', -1000, 'wd_1');  // c2 withdrew it all, transfer still pending
  q("INSERT INTO withdrawals (id, user_id, amount_cents, method, details, status, created_at) VALUES ('wd_1', 'c2', 1000, 'stripe', '', 'pending', ?)", t);
  led('c3', 'sale', 500, 'p4'); led('c3', 'refund', -800, 'p4r');        // c3 owes 3.00: not counted
  return DB;
}

function fakeStripe(available, answers = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url), call = { method: init.method, path: u.pathname, body: String(init.body || ''), key: init.headers['idempotency-key'] };
    calls.push(call);
    if (u.pathname === '/v1/balance') return Response.json({ available: [{ amount: available, currency: 'usd' }] });
    const a = answers[u.pathname];
    if (a) return Response.json(a.body, { status: a.status });
    return Response.json({ id: 'po_1' });
  };
  return calls;
}

const env = (DB) => ({ DB, STRIPE_SECRET_KEY: 'rk_live_x', STRIPE_API_BASE: 'https://stripe.test' });

test('owed: positive creator balances plus Stripe withdrawals still in flight', async () => {
  assert.equal(await owedToCreators(env(seed())), 1350 + 1000);
});

test('plan: only what is beyond the owed money and the reserve', () => {
  assert.deepEqual(planPayout(10000, 2350, 5000), { available: 10000, owed: 2350, reserve: 5000, amount: 2650 });
  assert.equal(planPayout(3000, 2350, 5000).amount, 0);
});

test('pays out the platform share once a day, nothing under $1, off when the setting is off', async () => {
  const DB = seed();
  let calls = fakeStripe(10000);
  const r = await platformPayout(env(DB), '2026-12-08');
  assert.equal(r.amount, 2650); assert.equal(r.payout, 'po_1');
  const po = calls.find((c) => c.path === '/v1/payouts');
  assert.match(po.body, /amount=2650/); assert.equal(po.key, 'platform-payout:2026-12-08');

  calls = fakeStripe(7400);  // 7400 - 2350 - 5000 = 50 cents: waits
  assert.equal((await platformPayout(env(DB), '2026-12-09')).amount, 50);
  assert.equal(calls.some((c) => c.path === '/v1/payouts'), false);

  DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('platform_payouts', 'false', 0)").run();
  const { getSettings } = await import('../src/settings.ts'); await getSettings(env(DB), true);
  calls = fakeStripe(100000);
  await platformPayout(env(DB), '2026-12-10');
  assert.equal(calls.length, 0);
});

test('a transfer refused for want of platform balance goes back without turning the creator\'s payouts off', async () => {
  const DB = seed();
  fakeStripe(0, { '/v1/transfers': { status: 400, body: { error: { code: 'balance_insufficient', message: 'You have insufficient available funds in your Stripe account.' } } } });
  assert.equal(await sendTransfer(env(DB), { id: 'wd_1', user_id: 'c2', amount_cents: 1000, stripe_account: 'acct_c2' }), 'failed');
  assert.equal(DB.sql.prepare("SELECT status FROM withdrawals WHERE id = 'wd_1'").get().status, 'failed');
  assert.equal(DB.sql.prepare("SELECT SUM(amount_cents) s FROM ledger WHERE user_id = 'c2'").get().s, 1000);
  assert.equal(DB.sql.prepare("SELECT stripe_payouts_enabled e FROM users WHERE id = 'c2'").get().e, 1);

  const DB2 = seed();
  fakeStripe(0, { '/v1/transfers': { status: 400, body: { error: { code: 'account_invalid', message: 'No such destination.' } } } });
  await sendTransfer(env(DB2), { id: 'wd_1', user_id: 'c2', amount_cents: 1000, stripe_account: 'acct_c2' });
  assert.equal(DB2.sql.prepare("SELECT stripe_payouts_enabled e FROM users WHERE id = 'c2'").get().e, 0);
});
