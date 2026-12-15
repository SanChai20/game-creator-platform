// Security review of main @ 525e519 (2026-12-15, findings Z1..Z13). Each test reproduces one reported finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite; Stripe and mail are stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { zipSync, strToU8 } from 'fflate';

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
