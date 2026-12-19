// Regression tests for the 2026-12-19 review of payouts, balances, identity and tax review (zone A).
// Real migrations, in-memory SQLite, the in-memory Wise (src/wise.ts mockWise). No network: fetch throws.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
globalThis.fetch = async (u) => { throw new Error(`no network in tests: ${u}`); };
const { recordPurchase } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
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
/** Settings with cash prizes on (jam-prizes.ts and the payout gates also read the stored switches). */
const SP = { ...S, jam_cash_prizes_enabled: true, wise_prize_purpose: 'verification.transfers.purpose.other' };

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x' };
}
let n = 0;
const sell = (env, s = S) => { ++n; env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@buyer.test'); return recordPurchase(env, s, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n }); };
const clear = (env) => env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
const payout = (env, id) => env.DB.sql.prepare('SELECT * FROM payouts WHERE id = ?').get(id);
/** A creator ready to withdraw: the sandbox fixture, a GBP sort-code account, `sales` sales of £10 cleared. */
async function ready(env, wise, sales = 12, s = S) {
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, s, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
  for (let i = 0; i < sales; i++) await sell(env, s);
  clear(env);
}
const code = (c) => (e) => e.code === c;

// ---- A6 (= F1): real surnames are not company names --------------------------------------------------------------

test('A6: personal names that are also company words pass; abbreviated legal forms are still refused', () => {
  const base = { country: 'GB', tax_form: 'W-8BEN', currency: 'GBP' };
  for (const n of ['Michael Holding', 'Thomas Holding', 'Mary Holdings', 'Ronald Corp', 'Corp Nguyen', 'Anna Company', 'Li Studio', 'John Studios',
    'Sam Foundation', 'Anna Limited', 'Pty Singh', 'Grace Enterprise', 'Jane Smith']) {
    assert.equal(P.looksLikeCompany(n), false, n);
    assert.equal(P.checkProfile({ ...base, legal_name: n }, S).legal_name, n);
  }
  for (const n of ['Holding Ventures Ltd', 'Acme Ltd.', 'Foo, Inc.', 'Bar LLC', 'Baz L.L.C.', 'Qux LLP', 'Nova PLC', 'Baz GmbH', 'Pixel S.r.l.', 'Jean-Luc S.A.R.L', 'Qux Pty Ltd']) {
    assert.throws(() => P.checkProfile({ ...base, legal_name: n }, S), code('company_legal_name'), n);
  }
});
