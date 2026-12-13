// Each project's own ledger (src/project-ledger.ts, owner's decision 2026-12-13): one balance and payout account per
// owner, each sale's lines belong to its game, withdrawals and adjustments to the account. The games' figures plus the
// account's lines add up to the owner's balance exactly, and a project's figures never include another game's.
// Real migrations, in-memory SQLite, the in-memory Wise, the real sale/refund/hold/payout flows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, setProcessingFee, refundPurchase, holdSale } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const L = await import('../src/project-ledger.ts');
const { mockWise } = await import('../src/wise.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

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
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_other', 'o@x.test', 'Other', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g1', 'Ember', 'live', 1000, 0, 0), ('g2', 'u_maker', 'g2', 'Garden', 'live', 2000, 0, 0), ('gx', 'u_other', 'gx', 'Theirs', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x' };
}
let n = 0;
const sell = async (env, projectId, priceCents, ownerId = 'u_maker') => {
  ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test');
  await recordPurchase(env, S, { userId: 'u_b' + n, projectId, ownerId, title: projectId, priceCents, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n });
  return env.DB.sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get('pi_' + n).id;
};
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');

/** The games plus the account add up to balanceOf, to the penny. */
async function reconciles(env, owner = 'u_maker') {
  const [led, bal] = await Promise.all([L.ownerLedger(env, owner), P.balanceOf(env, owner)]);
  assert.equal(led.total, bal.total, 'projects + account = the owner\'s total');
  for (const p of led.projects) assert.deepEqual(p, { id: p.id, title: p.title, slug: p.slug, ...(await L.projectFigures(env, owner, p.id)) }, 'one project alone reads the same');
  return { led, bal };
}

test('sales, fees and refunds land on their own game; the figures add up to the balance', async () => {
  const env = world();
  for (let i = 0; i < 3; i++) await sell(env, 'g1', 1000);
  const big = await sell(env, 'g2', 2000);
  await sell(env, 'gx', 1000, 'u_other');
  await setProcessingFee(env, 'game', big, 60);
  const { led, bal } = await reconciles(env);
  const g1 = led.projects.find((p) => p.id === 'g1'), g2 = led.projects.find((p) => p.id === 'g2');
  assert.equal(led.projects.length, 2, 'only the owner\'s games');
  assert.equal(g1.sales, 3 * 850); assert.equal(g1.earned, 3 * 850);
  assert.equal(g2.sales, 1700); assert.equal(g2.title, 'Garden');
  assert.equal(g1.cleared, 0, 'still in its review period'); assert.equal(g1.waiting, g1.earned);
  assert.equal(led.account.total, 0);
  assert.equal(bal.available, 0);
  clear(env);
  const after = await reconciles(env);
  const sumCleared = after.led.projects.reduce((s, p) => s + p.cleared, 0);
  assert.equal(sumCleared + after.led.account.total, after.bal.available, 'cleared games = available balance');
  // the other owner's game is never in this owner's figures
  assert.equal((await L.projectFigures(env, 'u_maker', 'gx')).earned, 0);
  assert.equal((await L.ownerLedger(env, 'u_other')).projects[0].id, 'gx');
});

test('a refund comes off its own game only; a held sale waits on its game', async () => {
  const env = world();
  const a = await sell(env, 'g1', 1000), b = await sell(env, 'g1', 1000);
  await sell(env, 'g2', 2000);
  clear(env);
  assert.ok(await refundPurchase(env, { id: a }));
  await holdSale(env, 'game', b, 'test hold');
  const { led } = await reconciles(env);
  const g1 = led.projects.find((p) => p.id === 'g1'), g2 = led.projects.find((p) => p.id === 'g2');
  assert.equal(g1.refunds < 0, true);
  assert.equal(g1.earned, 850, 'two sales less one refund');
  assert.equal(g1.held, 850, 'the held sale'); assert.equal(g1.cleared, 0);
  assert.equal(g2.earned, 1700); assert.equal(g2.cleared, 1700); assert.equal(g2.refunds, 0, 'the refund is not on the other game');
  const lines = await L.projectEntries(env, 'u_maker', 'g2', 10, 0);
  assert.equal(lines.total, 1); assert.equal(lines.entries[0].kind, 'sale');
});

test('withdrawals and adjustments belong to the account, not to a game', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < 10; i++) await sell(env, 'g1', 1000);
  for (let i = 0; i < 3; i++) await sell(env, 'g2', 2000);
  clear(env);
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  await P.adjustEarnings(env, 'u_admin', 'u_maker', -250, 'Correction', 'adj-1');
  const { led, bal } = await reconciles(env);
  assert.equal(led.account.withdrawn, -10000); assert.equal(led.account.adjustments, -250);
  assert.equal(led.projects.find((p) => p.id === 'g1').earned, 8500, 'the withdrawal does not come off a game');
  assert.equal(led.total, 8500 + 5100 - 10000 - 250);
  assert.equal(bal.total, led.total);
});
