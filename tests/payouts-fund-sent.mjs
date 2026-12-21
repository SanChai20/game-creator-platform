// Review #678 item 3: a withdrawal whose funding was already sent (Wise answered CREATED, or the answer was lost) is
// never cancelled and quoted again when its quote expires: requote forgets the transfer, so a payment in progress
// could be paid twice. It waits and an admin is told once.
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

const alerts = [];
const warn = console.warn;
console.warn = (...a) => { if (a[0] === 'money alert') alerts.push(String(a[1])); else warn(...a); };

/** A EUR withdrawal whose first funding found no cash, then whose quote went past its rate guarantee. */
async function staleEur(env, wise) {
  await ready(env, wise);
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR'");
  await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise, S);
  const stale = new Set();
  wise.getQuote = async (id) => ({ ...wise.quotes.get(id), status: 'ACCEPTED', rateType: 'FIXED', rateExpiresAt: stale.has(id) ? Date.now() - 60000 : Date.now() + 3600000 });
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, S, wise);
  const first = payout(env, q.id);
  assert.equal(first.status, 'funding');
  stale.add(first.quote_id);
  return first;
}

for (const [name, sent] of [
  ['answered CREATED more than a day ago', (id) => `UPDATE payouts SET status = 'funding', hold_reason = 'fund_created:${Date.now() - 2 * 86400000}' WHERE id = '${id}'`],
  ['whose answer was lost', (id) => `UPDATE payouts SET status = 'unknown', hold_reason = 'fund_unknown' WHERE id = '${id}'`],
]) {
  test(`#678.3: a funding ${name} is not cancelled and quoted again when its quote expires; an admin is told once`, async () => {
    const env = world(), wise = mockWise(true);
    const first = await staleEur(env, wise);
    env.DB.sql.exec(sent(first.id));
    const hold = payout(env, first.id).hold_reason;
    alerts.length = 0;
    for (let i = 0; i < 3; i++) await P.runPayouts(env, S, wise);
    const p = payout(env, first.id);
    assert.equal(p.wise_transfer_id, first.wise_transfer_id, 'the transfer is kept');
    assert.equal(p.customer_transaction_id, first.customer_transaction_id);
    assert.equal(p.hold_reason, hold, 'the funding marker stays');
    assert.notEqual(wise.transfers.get(String(first.wise_transfer_id)).status, 'cancelled', 'not cancelled at Wise');
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payouts WHERE user_id = 'u_maker'").get().n, 1);
    assert.deepEqual(alerts, ['a withdrawal whose funding was sent has an expired quote'], 'one admin alert, not one per run');
    assert.equal(p.alerted_reason, 'fund_sent_quote_expired');
  });
}

test('#678.3: an expired quote on a transfer never funded is still cancelled and quoted again (A2 unchanged)', async () => {
  const env = world(), wise = mockWise(true);
  const first = await staleEur(env, wise);
  wise.cash = 0;
  await P.runPayouts(env, S, wise);
  const p = payout(env, first.id);
  assert.equal(p.wise_transfer_id, null);
  assert.equal(wise.transfers.get(String(first.wise_transfer_id)).status, 'cancelled');
});
