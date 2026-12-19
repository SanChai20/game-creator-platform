// Security review of main @ 525e519 (2026-12-15, findings Z1..Z13). Each test reproduces one reported finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite; Stripe and mail are stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { zipSync, strToU8 } from 'fflate';
import { readApiSources } from './helpers/read-api-sources.mjs';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

export function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
globalThis.fetch = async () => Response.json({});

// ---- Z1: zip entries with exactly the same raw name ----
/** A zip whose second entry's name is rewritten to the first one's, in both its local header and the directory. */
function dupeZip(big) {
  const z = zipSync({ 'aaaa.js': strToU8('x'.repeat(big)), 'bbbb.js': strToU8('y') }, { level: 9 });
  const b = Buffer.from(z);
  for (let i = b.indexOf('bbbb.js'); i >= 0; i = b.indexOf('bbbb.js', i + 1)) b.write('aaaa.js', i);
  return new Uint8Array(b);
}

test('Z1: a zip that lists one raw name twice is refused before anything is unpacked', async () => {
  const T = await import('../src/mcp/tools.ts');
  const env = { DB: d1() };
  let listed = false;
  const zip = dupeZip(200000);
  // the directory really has two entries with one name (the trick: the first is large, the last one small)
  const { unzipSync } = await import('fflate');
  const names = []; unzipSync(zip, { filter: (f) => { names.push([f.name, f.originalSize]); return false; } });
  assert.deepEqual(names, [['aaaa.js', 200000], ['aaaa.js', 1]]);
  await assert.rejects(T.importZip(env, { id: 'g1', slug: 'g' }, zip, false), (e) => { listed = true; return /more than once/.test(e.message); });
  assert.ok(listed);
});

test('Z1: each planned entry is unpacked once and at the size the storage check counted', () => {
  const T = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8');
  const body = T.slice(T.indexOf('export async function importZip'), T.indexOf('const removed: string[] = []', T.indexOf('export async function importZip')));
  assert.match(body, /taken\.has\(f\.name\) \|\| f\.originalSize !== sizes\[f\.name\]/);
  assert.ok(body.indexOf('dupes.size') < body.indexOf('listFiles('), 'refused before the workspace is read');
});

// ---- Z2/Z3: payout deadlines ----
const P = await import('../src/payouts.ts');
const { mockWise } = await import('../src/wise.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const PS = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } };
async function readyToWithdraw() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' }, wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, PS, 'u_maker', GB, wise);
  DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 30; i++) {
    DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run('u_b' + i, `b${i}@gmail.com`);
    await recordPurchase(env, PS, { userId: 'u_b' + i, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + i, paymentIntent: 'pi_' + i });
  }
  DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const q = await P.requestPayout(env, PS, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  return { env, wise, q };
}
const row = (env, id) => env.DB.sql.prepare('SELECT status, hold_reason, funded_at, action_due_at FROM payouts WHERE id = ?').get(id);
const expireTax = (env) => env.DB.sql.exec("UPDATE payout_profiles SET tax_form = 'W-8BEN', tax_expires_at = 1 WHERE user_id = 'u_maker'");
const renewTax = (env) => env.DB.sql.exec(`UPDATE payout_profiles SET tax_expires_at = ${Date.now() + 365 * 86400000} WHERE user_id = 'u_maker'`);
const passDeadline = (env, id) => env.DB.sql.exec(`UPDATE payouts SET action_due_at = ${Date.now() - 1} WHERE id = '${id}' AND action_due_at IS NOT NULL`);
const mails = () => devOutbox.filter((m) => m.to === 'm@studio.test').length;

test('Z2: a payout whose step was done and that waits only for cash keeps no deadline after its claim', async () => {
  const { env, wise, q } = await readyToWithdraw();
  expireTax(env);
  await P.runPayouts(env, PS, wise);
  assert.equal(row(env, q.id).hold_reason, 'tax_form_expired');
  assert.ok(row(env, q.id).action_due_at, 'a creator step: a deadline');
  // the creator renews the form; Wise answers the funding with "not enough in the balance"
  renewTax(env);
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
  await P.runPayouts(env, PS, wise);
  const r = row(env, q.id);
  assert.deepEqual([r.status, r.hold_reason, r.action_due_at], ['funding', 'insufficient_cash', null], 'a cash wait: no deadline, stored as insufficient_cash');
  // much later, the old deadline would have passed: still waiting, then funded when cash is there
  passDeadline(env, q.id);
  await P.runPayouts(env, PS, wise);
  assert.equal(row(env, q.id).status, 'funding');
  wise.fundAnswer = null;
  await P.runPayouts(env, PS, wise);
  assert.ok(row(env, q.id).funded_at, 'funded once cash is there');
});

test('Z2: a transfer waiting on a check the creator has since completed is funded, not cancelled under the old deadline', async () => {
  const { env, wise, q } = await readyToWithdraw();
  wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(env, PS, wise);
  expireTax(env);
  await P.runPayouts(env, PS, wise);
  assert.equal(row(env, q.id).hold_reason, 'prefund:tax_form_expired');
  renewTax(env); wise.fundAnswer = null;
  passDeadline(env, q.id);
  await P.runPayouts(env, PS, wise);
  assert.notEqual(row(env, q.id).status, 'canceled');
  assert.ok(row(env, q.id).funded_at);
  // the control: a reason that still applies after its deadline still cancels
  const c = await readyToWithdraw();
  c.wise.fundAnswer = { status: 'REJECTED', errorCode: 'security.step_required' };
  await P.runPayouts(c.env, PS, c.wise);
  expireTax(c.env);
  await P.runPayouts(c.env, PS, c.wise);
  passDeadline(c.env, c.q.id);
  await P.runPayouts(c.env, PS, c.wise);
  assert.equal(row(c.env, c.q.id).status, 'canceled');
});

test('Z3: a hold that moves to another reason the creator must act on gets a new deadline and a new email', async () => {
  const { env, wise, q } = await readyToWithdraw();
  expireTax(env);
  const m0 = mails();
  await P.runPayouts(env, PS, wise);
  assert.equal(mails(), m0 + 1, 'told once for the tax form');
  // the old deadline is close; the creator renews the form, but their payout account no longer matches
  const soon = Date.now() + 3600000;
  env.DB.sql.exec(`UPDATE payouts SET action_due_at = ${soon} WHERE id = '${q.id}'`);
  renewTax(env);
  env.DB.sql.exec("UPDATE payout_profiles SET wise_recipient_id = 'other' WHERE user_id = 'u_maker'");
  await P.runPayouts(env, PS, wise);
  const r = row(env, q.id);
  assert.equal(r.hold_reason, 'recipient_changed');
  assert.ok(r.action_due_at > soon + 86400000, 'a new action period for the new reason');
  assert.equal(mails(), m0 + 2, 'and a new email');
  // the same reason on the next run: the deadline and the email are not repeated
  await P.runPayouts(env, PS, wise);
  assert.equal(row(env, q.id).action_due_at, r.action_due_at);
  assert.equal(mails(), m0 + 2);
  // still the same reason after its deadline: cancelled and the amount returned
  passDeadline(env, q.id);
  await P.runPayouts(env, PS, wise);
  assert.equal(row(env, q.id).status, 'canceled');
});

test('Z2/Z3: nextDue keeps a deadline only for the reason it was given for', () => {
  const t = Date.now() + 1000;
  assert.deepEqual(P.nextDue({ action_due_at: t, hold_reason: 'identity_check' }, 'insufficient_cash', 7), { due: null, fresh: false });
  assert.deepEqual(P.nextDue({ action_due_at: t, hold_reason: 'prefund:identity_check' }, 'identity_check', 7), { due: t, fresh: false });
  const n = P.nextDue({ action_due_at: t, hold_reason: 'identity_check' }, 'tax_form_expired', 7);
  assert.ok(n.fresh && n.due > t + 6 * 86400000);
  assert.equal(P.reasonKey('fund_refused:1765000000000'), 'fund_refused');
});

// ---- Z4: creator refunds and the balance ----
const H = await import('../src/purchase-help.ts');
async function shop() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_alt', 'alt@x.test', 'Alt', '', 'user', 'active', 0), ('u_alt2', 'alt2@x.test', 'Alt2', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0), ('g2', 'u_maker', 'g2', 'G2', 'live', 1000, 0, 0)");
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' };
  const buy = async (user, game, n) => {
    await recordPurchase(env, DEFAULTS, { userId: user, projectId: game, ownerId: 'u_maker', title: game, priceCents: 1000, provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n });
    const p = DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get('pi_' + n);
    DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(Date.now() - 10 * 86400000, p.id);
    DB.sql.exec(`UPDATE creator_ledger SET available_at = 0, created_at = ${n} WHERE ref = '${p.id}'`);
    return p;
  };
  const share = (id) => DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ? AND user_id = 'u_maker'").get(id).n;
  const payout = (id, amount, funded) => {
    DB.sql.prepare(`INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, funded_at) VALUES (?, 'u_maker', ?, 0, ?, ?, 'r1', 'GBP', 1, 1, ?)`).run(id, amount, amount, funded ? 'sent' : 'authorized', funded ? 100 : null);
    DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', ?, ?, 'paid out', 0, 50, 'gbp', 'payout:' || ?)").run(-amount, id, id);
  };
  const pay = { calls: [], async refund(pi, purchaseId) { this.calls.push(purchaseId); return { id: 're_' + purchaseId, status: 'succeeded' }; } };
  return { env, buy, share, payout, pay };
}
const bal = async (env) => (await P.balanceOf(env, 'u_maker')).total;

test('Z4: a "cushion" sale from a second account cannot pay for refunding a sale that was already paid out', async () => {
  const { env, buy, share, payout, pay } = await shop();
  const a = await buy('u_alt', 'g1', 1);
  payout('po_1', share(a.id), true);           // sale A's share was withdrawn
  const b = await buy('u_alt2', 'g2', 2);         // the cushion: the creator's other account buys their other game
  assert.equal(await bal(env), share(b.id));
  const c = await H.buyerWrite(env, 'u_alt', a.id, { body: 'Refund please', topic: 'refund' });
  const r = await H.creatorRefund(env, DEFAULTS, 'u_maker', c.id, '', pay);
  assert.equal(r.status, 'escalated', 'the platform checks it first');
  assert.deepEqual(pay.calls, [], 'nothing was sent');
  assert.equal(await bal(env), share(b.id), 'the balance is untouched');
  // the control: refunding a sale whose own share is unpaid goes straight through
  const c2 = await H.buyerWrite(env, 'u_alt2', b.id, { body: 'Refund please', topic: 'refund' });
  assert.equal((await H.creatorRefund(env, DEFAULTS, 'u_maker', c2.id, '', pay)).resolution, 'refunded');
  assert.deepEqual(pay.calls, [b.id]);
});

test('Z4: two refunds sent at once cannot both pass a balance that covers only one', async () => {
  const { env, buy, share, payout, pay } = await shop();
  const a = await buy('u_alt', 'g1', 1), b = await buy('u_alt2', 'g2', 2);
  payout('po_1', share(a.id), false);          // a withdrawal waiting to be funded reserves one share
  const ca = await H.buyerWrite(env, 'u_alt', a.id, { body: 'Refund please', topic: 'refund' });
  const cb = await H.buyerWrite(env, 'u_alt2', b.id, { body: 'Refund please', topic: 'refund' });
  const out = await Promise.allSettled([H.creatorRefund(env, DEFAULTS, 'u_maker', ca.id, '', pay), H.creatorRefund(env, DEFAULTS, 'u_maker', cb.id, '', pay)]);
  assert.ok(pay.calls.length <= 1, `at most one refund sent at once (sent ${pay.calls.length})`);
  assert.ok(await bal(env) >= 0, 'the balance never goes below zero');
  assert.ok(out.some((o) => o.status === 'fulfilled'));
});

// ---- Z6: a refund landing after a partial chargeback was lost ----
const E = await import('../src/earnings.ts');
async function lostPartly() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock' };
  await E.recordPurchase(env, { ...DEFAULTS, platform_fee_percent: 15, refund_window_hours: 0 }, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  const wd = [{ id: 'txn_w', amount: -200, fee: 0, currency: 'gbp' }];
  const d = (status) => ({ id: 'dp_1', status, amount: 200, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: wd });
  await E.applyDispute(env, d('needs_response'));
  assert.equal(await E.applyDispute(env, d('lost')), 'lost');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true, 'a partial loss keeps the game as a no-charge copy');
  return env;
}
async function alerts(fn) {
  const seen = [], warn = console.warn;
  console.warn = (...a) => { if (a[0] === 'money alert') seen.push(a.slice(1).join(' ')); };
  try { await fn(); } finally { console.warn = warn; }
  return seen;
}
const keptCopy = (env) => env.DB.sql.prepare("SELECT status FROM purchases WHERE provider = 'chargeback_kept'").get()?.status;

test('Z6: a refund that gives the buyer the rest of the price after a partial loss takes the kept copy back and tells the admins', async () => {
  const env = await lostPartly();
  const seen = await alerts(() => E.partialRefund(env, 'pi_1', 800));
  assert.equal(keptCopy(env), 'refunded');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'the buyer has the whole price back, so the game goes');
  assert.ok(seen.some((s) => /refund landed after a partial chargeback/.test(s)));
});

test('Z6: a smaller late refund keeps the copy but asks the admins to decide again', async () => {
  const env = await lostPartly();
  const seen = await alerts(() => E.partialRefund(env, 'pi_1', 300));
  assert.equal(keptCopy(env), 'paid');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true);
  assert.ok(seen.some((s) => /refund landed after a partial chargeback/.test(s) && /Decide again/.test(s)));
});

/** The Worker stops right after the batch that books a late refund (review 2026-12-19): nothing after it runs. */
async function stopsAfterBooking(env, fn) {
  const real = env.DB;
  let armed = false, dead = false;
  env.DB = {
    sql: real.sql,
    prepare: (q) => { if (dead) throw new Error('worker stopped'); if (q.includes('INSERT OR IGNORE INTO rate_limits (k, n, reset_at) SELECT')) armed = true; return real.prepare(q); },
    batch: async (list) => { const r = await real.batch(list); if (armed) dead = true; return r; },
  };
  try { await assert.rejects(fn(), /worker stopped/); } finally { env.DB = real; }
}

test('2026-12-19: a Worker that stops after a late refund is booked: the replay takes the copy back and tells the admins, once', async () => {
  const env = await lostPartly();
  const first = await alerts(() => stopsAfterBooking(env, () => E.partialRefund(env, 'pi_1', 800)));
  assert.equal(first.length, 0, 'stopped before anyone was told');
  assert.equal(keptCopy(env), 'refunded', 'the take-back is part of the booking');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  const replay = await alerts(() => E.partialRefund(env, 'pi_1', 800));
  assert.equal(replay.filter((s) => /refund landed after a partial chargeback/.test(s) && /taken back/.test(s)).length, 1, 'the replay tells the admins');
  assert.deepEqual(await alerts(() => E.partialRefund(env, 'pi_1', 800)), [], 'and only once');
});

test('2026-12-19: a smaller late refund whose follow-up was cut off asks the admins to decide again on the replay, once', async () => {
  const env = await lostPartly();
  await alerts(() => stopsAfterBooking(env, () => E.partialRefund(env, 'pi_1', 300)));
  assert.equal(keptCopy(env), 'paid');
  const replay = await alerts(() => E.partialRefund(env, 'pi_1', 300));
  assert.equal(replay.filter((s) => /Decide again/.test(s)).length, 1);
  assert.deepEqual(await alerts(() => E.partialRefund(env, 'pi_1', 300)), []);
});

// ---- Z7: a takedown's hold is released once its refunds are done ----
const R = await import('../src/refunds.ts');
const TD = await import('../src/takedown.ts');
const RA = await import('../src/risk-admin.ts');
test('Z7: after a takedown\'s in-window refunds, the frozen earnings outside the window go back to the creator; the refunds came from them first', async () => {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 1, 0, 0), ('g2', 'u_maker', 'g2', 'G2', 'live', 1000, 1, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock' }, S = { ...DEFAULTS, platform_fee_percent: 15, refund_window_hours: 0 };
  const DAY = 86400000, t0 = Date.now();
  const buy = async (user, game, pi, at) => {
    DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(user, user + '@buyer.test');
    await E.recordPurchase(env, S, { userId: user, projectId: game, ownerId: 'u_maker', title: game, priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi });
    DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE payment_intent = ?').run(at, pi);
  };
  await buy('u_old', 'g1', 'pi_old', t0 - 90 * DAY);      // outside the 60-day refund window
  await buy('u_new', 'g1', 'pi_new', t0 - 10 * DAY);      // inside it: refunded
  await buy('u_b2', 'g2', 'pi_b2', t0 - 10 * DAY);        // another game
  DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const share = DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = (SELECT id FROM purchases WHERE payment_intent = 'pi_old')").get().n;
  const avail = async () => (await P.balanceOf(env, 'u_maker')).available;
  assert.equal(await avail(), 3 * share);
  const g = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await TD.takedownGame(env, g, 'broken', 'core feature broken', 'admin', (o, id, why) => RA.holdGameEarnings(env, o, id, why), t0 - DAY);
  assert.equal(await avail(), share, 'the game\'s earnings are frozen; the other game\'s stay available');
  const pay = { refund: async (pi) => ({ id: 're_' + pi, status: 'succeeded', amount: 1000, currency: 'gbp' }) };
  await R.removalRefunds(env, pay, 40);
  const st = (pi) => DB.sql.prepare('SELECT status, risk_hold FROM purchases WHERE payment_intent = ?').get(pi);
  assert.equal(st('pi_new').status, 'refunded');
  assert.equal(st('pi_old').status, 'paid');
  assert.match(st('pi_old').risk_hold, /^resolved:/, 'released once the refunds are done');
  assert.equal(await avail(), 2 * share, 'the frozen sale outside the window is available again');
  // released only once and never again held by a later run
  await R.removalRefunds(env, pay, 40);
  assert.equal(await avail(), 2 * share);
});

test('Z7: a takedown over an earlier risk hold gives that hold back when it is released', async () => {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_old', 'o@b.test', 'B', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 1, 0, 0)");
  const env = { DB, WISE_API_BASE: 'mock' }, t0 = Date.now();
  await E.recordPurchase(env, { ...DEFAULTS, platform_fee_percent: 15 }, { userId: 'u_old', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_o', paymentIntent: 'pi_o' });
  DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE payment_intent = ?').run(t0 - 90 * 86400000, 'pi_o');
  const id = DB.sql.prepare('SELECT id FROM purchases').get().id;
  await E.holdSale(env, 'game', id, 'same card as the creator');
  const g = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await TD.takedownGame(env, g, 'broken', 'x', 'admin', (o, gid, why) => RA.holdGameEarnings(env, o, gid, why), t0 - 86400000);
  assert.match(DB.sql.prepare('SELECT risk_hold FROM purchases').get().risk_hold, /^takedown:.*same card as the creator$/);
  await R.removalRefunds(env, { refund: async () => ({ id: 're', status: 'succeeded' }) }, 40);
  assert.equal(DB.sql.prepare('SELECT risk_hold FROM purchases').get().risk_hold, 'same card as the creator', 'the earlier reason is back, not lost');
});

// ---- Z10: admin reads need the second factor and are logged ----
test('Z10: an admin signed in with only an emailed code cannot read admin data; reads with the factor are logged', async () => {
  const { admin } = await import('../src/routes/admin.ts');
  const { Hono } = await import('hono');
  const { createHash } = await import('node:crypto');
  const DB = d1(), env = { DB, SESSION_SECRET: 'test-secret' }, t = Date.now();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_a', 'a@x', 'Admin', '', 'admin', 'active', 1, 1), ('u_b', 'secret@user.test', 'B', '', 'user', 'active', 1, NULL)");
  const sess = (tok, mfa) => DB.sql.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)').run(createHash('sha256').update(tok).digest('hex'), 'u_a', t, t + 86400000, mfa, t, 'admin');
  sess('emailonly', null); sess('withfactor', t);
  const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: 'u_a', name: 'Admin', role: 'admin', totp_enabled_at: 1 }); c.set('sites', SITES); c.set('site', 'admin'); c.set('origin', SITES.admin); c.set('reqOrigin', new URL(c.req.url).origin); await next(); });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const get = async (tok, path) => { const r = await app.request('https://admin.hearthcade.com/api/admin' + path, { headers: { cookie: '__Host-gcp_admin=' + tok } }, env); return { status: r.status, text: await r.text() }; };
  for (const path of ['/users?q=secret', '/payouts', '/risk/cases']) {
    const r = await get('emailonly', path);
    assert.equal(r.status, 403, path);
    assert.match(r.text, /mfa_required/);
    assert.doesNotMatch(r.text, /secret@user\.test/);
  }
  const ok = await get('withfactor', '/users?q=secret');
  assert.equal(ok.status, 200);
  const log = DB.sql.prepare("SELECT admin_id, method, path, body FROM admin_log WHERE method = 'GET'").all();
  assert.deepEqual(log.map((r) => [r.admin_id, r.path, r.body]), [['u_a', '/users', '?q=secret']], 'the read is on record');
});

// ---- Z5: a "last" check-in sent first, then silence ----
test('Z5: a session whose first check-in says it ended, then goes silent, sends the refund to a person', async () => {
  const { checkIn } = await import('../src/play-clock.ts');
  const { refundStates, CLOSED_SINCE } = await import('../src/refunds.ts');
  const MIN = 60000, T = Math.max(Date.now(), CLOSED_SINCE) + MIN;
  const state = async (final) => {
    const DB = d1();
    DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'M', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'B', '', 'user', 'active', 0)");
    DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 1, 0, 0)");
    const env = { DB };
    await E.recordPurchase(env, DEFAULTS, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
    DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, closed, seconds) VALUES ('pl1', 'g1', 1, 'live', 'u_buyer', 'player', ?, ?, NULL, 0, 0)").run(T, T);
    await final(env);
    const p = DB.sql.prepare('SELECT * FROM purchases').get();
    return (await refundStates(env, DEFAULTS, 'u_buyer', [p], T + 61 * MIN)).get(p.id);
  };
  // the crafted client: its very first check-in says the game ended, and nothing more is ever sent
  const crafted = await state((env) => checkIn(env, { play_min_seconds: 60 }, 'pl1', 'u_buyer', 5000, T + 5000, true));
  assert.equal(crafted.unconfirmed, true, 'a person decides');
  // the page as it is: a first check-in at once, then the last one when the player leaves a minute later
  const normal = await state(async (env) => {
    await checkIn(env, { play_min_seconds: 60 }, 'pl1', 'u_buyer', 0, T + 1000, false);
    await checkIn(env, { play_min_seconds: 60 }, 'pl1', 'u_buyer', 60000, T + MIN, true);
  });
  assert.equal(normal.unconfirmed, false, 'a real early exit stays automatic');
});

// ---- Z8: only the buyer's own refunds count towards "refunds often" ----
test('Z8: creator refunds, platform refunds and Stripe Dashboard refunds do not count towards a buyer\'s frequent refunds', async () => {
  const { refundStates } = await import('../src/refunds.ts');
  const S = { ...DEFAULTS, refund_limit_count: 2, refund_limit_days: 30 };
  const run = async (origins) => {
    const DB = d1();
    DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'M', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'B', '', 'user', 'active', 0)");
    const t = Date.now();
    origins.forEach((o, i) => {
      DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, 'u_maker', ?, 'G', 'live', 1000, 0, 0)").run('r' + i, 'r' + i);
      DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, refunded_at, created_at) VALUES (?, 'u_buyer', ?, 'u_maker', 1000, 150, 850, 'refunded', 'stripe', ?, ?, ?)").run('p' + i, 'r' + i, 'cs' + i, t - 1000, t - 86400000);
      if (o) DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, origin) VALUES (?, ?, 'u_buyer', ?, 'u_maker', 1000, 'refunded', 0, 0, ?, ?)").run('q' + i, 'p' + i, 'r' + i, t - 1000, o);
    });
    DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g1', 'G', 'live', 1000, 0, 0)");
    DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, created_at) VALUES ('now', 'u_buyer', 'g1', 'u_maker', 1000, 150, 850, 'paid', 'stripe', 'csn', ?)").run(t);
    const p = DB.sql.prepare("SELECT * FROM purchases WHERE id = 'now'").get();
    return (await refundStates({ DB }, S, 'u_buyer', [p])).get('now').review_reason;
  };
  assert.equal(await run(['creator', 'admin', null]), null, 'a creator refund, a platform refund and a Dashboard refund (no request) are not the buyer\'s');
  assert.equal(await run(['buyer', 'buyer']), 'frequent', 'the buyer\'s own refunds still count');
});

// ---- Z9: a member who wrote to a branch cannot approve it, and a merge switch alone cannot skip review ----
test('Z9: pushing to someone else\'s branch makes you one of its authors; your approval does not count, and fewer approvals need the owner', async () => {
  const CL = await import('../src/collab.ts');
  const { normPerms } = await import('../src/collab-core.ts');
  const DB = d1(), env = { DB };
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_o', 'o@x.test', 'Owner', '', 'user', 'active', 0), ('u_x', 'x@x.test', 'X', '', 'user', 'active', 0), ('u_m', 'm@x.test', 'M', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('g1', 'u_o', 'g', 'G', 'live', 0, 0)");
  DB.sql.exec(`INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', 'u_x', 'member', '{"dev":2}', 'u_o', 0, 0), ('g1', 'u_m', 'member', '{"dev":2,"merge":true}', 'u_o', 0, 0)`);
  DB.sql.exec("INSERT INTO versions (project_id, n, manifest, status, created_at, branch) VALUES ('g1', 1, '{}', 'verified', 0, 'br1')");
  DB.sql.exec("INSERT INTO branches (id, project_id, name, created_by, base_version, head_version, ws_base, status, created_at, updated_at) VALUES ('br1', 'g1', 'feat', 'u_x', NULL, 1, NULL, 'open', 0, 0)");
  DB.sql.exec("INSERT INTO change_requests (id, project_id, number, branch_id, title, body, author_id, actor, status, created_at, updated_at) VALUES ('cr1', 'g1', 1, 'br1', 'Feat', '', 'u_x', 'console', 'open', 0, 0)");
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const M = { kind: 'member', perms: normPerms({ dev: 2, merge: true }) }, userM = { id: 'u_m', name: 'M' };
  // M writes X's branch, then tries to approve X's change request
  await CL.target(env, p, M, 'feat', 'write', 'u_m');
  assert.deepEqual(JSON.parse(DB.sql.prepare("SELECT pushers FROM branches WHERE id = 'br1'").get().pushers), ['u_m']);
  await assert.rejects(CL.review(env, userM, M, p, 1, 'approve', ''), (e) => e.status === 403 && /wrote to this branch/.test(e.message));
  // an approval already on record from M (made before this rule) counts for nothing
  DB.sql.exec("INSERT INTO change_reviews (id, change_id, project_id, user_id, actor, verdict, body, version, created_at) VALUES ('rv1', 'cr1', 'g1', 'u_m', 'console', 'approve', '', 1, 1)");
  const st = await CL.mergeStateOf(env, p, DB.sql.prepare("SELECT * FROM change_requests WHERE id = 'cr1'").get());
  assert.deepEqual(st.m.approvals, [], 'a branch writer\'s approval does not count');
  assert.equal(st.prot0.required_approvals, 1);
  // only the owner could review now: M cannot merge on their own
  await assert.rejects(CL.mergeChange(env, userM, M, p, 1, { origin: 'https://creator.hearthcade.test', enqueue: async () => 0 }), (e) => e.status === 409 && /not_mergeable/.test(e.code) && /approval/.test(e.message));
  assert.equal(DB.sql.prepare("SELECT status FROM change_requests WHERE id = 'cr1'").get().status, 'open', 'the claim is given back');
  // the owner's approval counts
  await CL.review(env, { id: 'u_o', name: 'Owner' }, { kind: 'owner', perms: normPerms({ dev: 2, merge: true }) }, p, 1, 'approve', '');
  const st2 = await CL.mergeStateOf(env, p, DB.sql.prepare("SELECT * FROM change_requests WHERE id = 'cr1'").get());
  assert.deepEqual(st2.m.approvals, ['u_o']);
});

test('Z11: one account takes at most its share of a day\'s AI review pool; the others keep theirs', async () => {
  const O = await import('../src/originality-check.ts');
  const DB = d1(), env = { DB, AI: {}, DEPLOY_DRIVER: 'cloudflare' }, day = new Date().toISOString().slice(0, 10);
  const { getSettings } = await import('../src/settings.ts');
  const s = await getSettings(env, true), cap = O.aiOwnerCap(s.content_ai_daily);
  assert.ok(cap < s.content_ai_daily);
  const got = await Promise.all(Array.from({ length: cap + 30 }, () => O.aiBudget(env, 'content_review', 'u_flood')));
  assert.equal(got.filter(Boolean).length, cap, 'one account stops at its share');
  assert.equal(await O.aiBudget(env, 'content_cover', 'u_flood'), false, 'every content kind shares the account\'s share');
  assert.equal(await O.aiBudget(env, 'content_review', 'u_other'), true, 'another creator still gets the AI review');
  assert.equal(await O.aiBudget(env, 'dup_judge', 'u_flood'), true, 'the copy check has its own share');
  // when the pool itself is spent, the account's call is given back
  DB.sql.prepare("INSERT INTO ai_usage (day, purpose, calls) VALUES (?, 'content_bulk', ?)").run(day, s.content_ai_daily);
  assert.equal(await O.aiBudget(env, 'content_review', 'u_other'), false);
  assert.equal(DB.sql.prepare("SELECT calls FROM ai_usage WHERE day = ? AND purpose = 'acct:content:u_other'").get(day).calls, 1);
});

test('Z12: codes checked while signed in share the sign-in limits (10 wrong per 15 minutes, 30 a day); good codes give their try back', async () => {
  const tf = await import('../src/two-factor.ts');
  const DB = d1(), env = { DB, SESSION_SECRET: 'x'.repeat(40) }, at = Date.now();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'a@x.test', 'A', '', 'user', 'active', 0)");
  const s = await tf.beginSetup(env, { id: 'u1', email: 'a@x.test' }, 'HC');
  const secret = tf.unbase32(s.secret);
  assert.ok(await tf.confirmSetup(env, 'u1', await tf.totpAt(secret, tf.stepOf(at)), at));
  // good codes, many of them (each a new 30-second step), never use the limit up
  for (let i = 1; i <= 12; i++) assert.equal(await tf.checkFactorCode(env, 'u1', await tf.totpAt(secret, tf.stepOf(at) + i * 2), at + i * 60000), true);
  // wrong ones: 10, then refused, whichever page the guesses come from, and the sign-in's second step is refused too
  for (let i = 0; i < tf.TWO_FACTOR_CODES_PER_15_MIN; i++) assert.equal(await tf.checkFactorCode(env, 'u1', '000000'), false);
  await assert.rejects(tf.checkFactorCode(env, 'u1', '000000'), (e) => e.code === 'rate_limited');
  await assert.rejects(tf.countCodeTry(env, 'u1'), (e) => e.code === 'rate_limited');
  // the daily count: past 30 wrong codes a new 15 minutes does not help
  DB.sql.exec("UPDATE rate_limits SET n = 0 WHERE k = '2falogin:u1'");
  DB.sql.exec("UPDATE rate_limits SET n = 30 WHERE k = '2falogind:u1'");
  await assert.rejects(tf.checkFactorCode(env, 'u1', '000000'), (e) => e.code === 'rate_limited');
  // the pages use it: no separate, looser counter is left
  const api = readFileSync(new URL('../src/routes/api.ts', import.meta.url), 'utf8'), idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(api + idx, /'confirmtotp:'|'2facheck:'/);
  assert.doesNotMatch(api + idx, /\buseCode\(/);
});

test('Z13: a cover video sent through update_project counts against the same hourly limit as the web upload', () => {
  const tools = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8'), api = readApiSources();
  const at = tools.indexOf("await rateLimit(c.env, 'cover-video:' + c.user.id, 12, 3600)"), store = tools.indexOf('await storeCoverVideo(');
  assert.ok(at > 0 && at < store, 'limited before the video is probed and reviewed');
  assert.match(api, /rateLimit\(c\.env, 'cover-video:' \+ u\.id, 12, 3600\)/);
});
