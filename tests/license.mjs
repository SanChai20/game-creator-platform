// Creator licenses (src/license.ts): two one-time kinds, time-limited and lifetime.
// Proves: a term license counts only until it ends and then is no license at all; lifetime never ends; licenses granted
// before there were two kinds are lifetime; an account with a valid license cannot get another (a paid grant is refused
// so the caller refunds it), while an expired term can be followed by either kind; a refund of one grant leaves the
// others; an admin removal takes every grant back. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const { licenseOf, withLicense, licenseFromGrants, grantLicense, bookLicenseChange, bookLicenseRefunds, followLicenseRefunds, revokeLicense, syncLicense, currentLicense, offers, offersText } = await import('../src/license.ts');
const { fillPaymentFees } = await import('../src/payouts.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

function d1(upTo) {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) { if (upTo && f > upTo) break; sql.exec(readFileSync(new URL(f, dir), 'utf8')); }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const x of list) out.push(await x.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql, run: (f) => sql.exec(readFileSync(new URL(f, dir), 'utf8')) };
}
const S = { license_term_cents: 1000, license_term_days: 365, license_lifetime_cents: 5000 };
const DAY = 86400000;
function env() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.y', 'A', '', 0)").run();
  return { DB };
}
const row = (e) => e.DB.sql.prepare("SELECT creator, creator_plan, creator_until FROM users WHERE id = 'u1'").get();

test('defaults: £10 for 365 days, £50 lifetime, both one-time, in GBP pence', () => {
  assert.equal(SETTING_DEFS.license_term_cents.v, 1000);
  assert.equal(SETTING_DEFS.license_term_days.v, 365);
  assert.equal(SETTING_DEFS.license_lifetime_cents.v, 5000);
  assert.deepEqual(offers(S), [{ plan: 'term', cents: 1000, days: 365 }, { plan: 'lifetime', cents: 5000, days: null }]);
  assert.match(offersText(S), /£10\.00, valid 365 days.*£50\.00, never expires.*not subscriptions/);
});

test('a term license counts until it ends, then it is no license; lifetime never ends', () => {
  const at = 1_000_000;
  assert.deepEqual(licenseOf({ creator: 1, creator_plan: 'term', creator_until: at + 1 }, at), { active: true, plan: 'term', until: at + 1, since: null, expired: false });
  assert.equal(licenseOf({ creator: 1, creator_plan: 'term', creator_until: at }, at).active, false);
  assert.equal(licenseOf({ creator: 1, creator_plan: 'term', creator_until: at }, at).expired, true);
  assert.equal(licenseOf({ creator: 1, creator_plan: 'lifetime', creator_until: null }, 9e15).active, true);
  assert.equal(licenseOf({ creator: 1, creator_plan: null }).plan, 'lifetime');   // granted before there were two kinds
  assert.equal(licenseOf({ creator: 0 }).active, false);
  // the rest of the platform reads `creator`: 1 only while valid, the stored flag kept beside it
  const u = withLicense({ id: 'x', creator: 1, creator_plan: 'term', creator_until: at - 1 }, at);
  assert.equal(u.creator, 0); assert.equal(u.creator_licensed, 1);
});

test('grants add up: lifetime wins, otherwise the term that ends last', () => {
  assert.deepEqual(licenseFromGrants([]), { creator: 0, plan: null, until: null });
  assert.deepEqual(licenseFromGrants([{ plan: 'term', expires_at: 5 }, { plan: 'term', expires_at: 9 }]), { creator: 1, plan: 'term', until: 9 });
  assert.deepEqual(licenseFromGrants([{ plan: 'term', expires_at: 5 }, { plan: 'lifetime', expires_at: null }]), { creator: 1, plan: 'lifetime', until: null });
});

test('a license an admin removed before 0026 stays removed: buying a one-year license afterwards gives one year', async () => {
  const DB = d1('0025_library.sql');
  const ins = (id, creator) => DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_since, created_at) VALUES (?, ?, ?, '', ?, 5, 0)").run(id, id + '@x.y', id, creator);
  ins('removed', 0); ins('claimed', 1);
  // the old Remove set users.creator = 0 and left the admin grant paid; the old claim set creator = 1 with no grant at all
  DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, created_at) VALUES ('p1', 'removed', 'creator_fee', 0, 'admin', 'grant:removed', 'paid', 5)").run();
  // the rest of the migrations, so the grant is written as the current code writes it
  for (const f of readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql') && f > '0025_library.sql').sort()) DB.run(f);
  const e = { DB };
  assert.equal(await grantLicense(e, S, 'removed', 'term', 'stripe', 'cs_x', 1000), 'granted');
  assert.equal((await currentLicense(e, 'removed')).plan, 'term');
  await syncLicense(e, 'claimed');   // anything that recomputes the license keeps the first admin's
  assert.equal((await currentLicense(e, 'claimed')).plan, 'lifetime');
});

test('the migration turns every existing license into lifetime', () => {
  const DB = d1('0025_library.sql');
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_since, created_at) VALUES ('old', 'o@x.y', 'O', '', 1, 5, 0)").run();
  DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, created_at) VALUES ('p', 'old', 'creator_fee', 3000, 'stripe', 'cs_old', 'paid', 5)").run();
  DB.run('0026_creator_licenses.sql');
  assert.deepEqual({ ...DB.sql.prepare("SELECT creator, creator_plan, creator_until FROM users").get() }, { creator: 1, creator_plan: 'lifetime', creator_until: null });
  assert.equal(DB.sql.prepare("SELECT plan FROM payments").get().plan, 'lifetime');
});

test('a term grant runs for the configured days; while it is valid no other license can be had', async () => {
  const e = env(), t0 = Date.now();
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_a', 1000), 'granted');
  const r = row(e);
  assert.equal(r.creator, 1); assert.equal(r.creator_plan, 'term');
  assert.ok(Math.abs(r.creator_until - (t0 + 365 * DAY)) < 5000);
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_a', 1000), 'exists');              // confirm, then the webhook
  assert.equal(await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_b', 5000), 'already_licensed'); // the other kind: refused
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_c', 1000), 'already_licensed');     // the same kind again: refused
  assert.equal(row(e).creator_plan, 'term');
});

test('after a term ends, the account can get either kind again', async () => {
  const e = env();
  await grantLicense(e, { ...S, license_term_days: 30 }, 'u1', 'term', 'stripe', 'cs_a', 1000);
  e.DB.sql.prepare("UPDATE payments SET expires_at = 1").run(); await syncLicense(e, 'u1');
  assert.equal((await currentLicense(e, 'u1')).expired, true);
  assert.equal(await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_b', 5000), 'granted');
  assert.deepEqual({ ...row(e) }, { creator: 1, creator_plan: 'lifetime', creator_until: null });
});

test('a refunded grant is taken back; an admin removal takes back every grant', async () => {
  const e = env();
  await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_a', 5000);
  e.DB.sql.prepare("UPDATE payments SET status = 'refunded' WHERE provider_ref = 'cs_a'").run(); await syncLicense(e, 'u1');
  assert.equal(row(e).creator, 0);
  await grantLicense(e, S, 'u1', 'term', 'admin', 'grant:1', 0, true);
  await grantLicense(e, S, 'u1', 'lifetime', 'admin', 'grant:2', 0, true);
  assert.equal(row(e).creator_plan, 'lifetime');
  await revokeLicense(e, 'u1');
  assert.equal(row(e).creator, 0);
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'revoked'").get().n, 2);
});

test('re-verification F16: a paid license is booked once, balanced; a refund reverses it once; admin grants book nothing', async () => {
  const e = env();
  const lines = () => e.DB.sql.prepare('SELECT kind, account, amount FROM finance_journal ORDER BY id').all().map((r) => `${r.kind}/${r.account}:${r.amount}`);
  const [a, b] = await Promise.all([grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_l1', 5000, false, { currency: 'gbp', taxCents: 833 }),
    grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_l1', 5000, false, { currency: 'gbp', taxCents: 833 })]);
  assert.deepEqual([a, b].sort(), ['exists', 'granted']);
  assert.deepEqual(lines(), ['license_sale/stripe_clearing:5000', 'license_sale/tax_payable:-833', 'license_sale/platform_license:-4167']);
  const id = e.DB.sql.prepare("SELECT id FROM payments WHERE provider_ref = 'cs_l1'").get().id;
  const clearing = () => e.DB.sql.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM finance_journal WHERE account = 'stripe_clearing'").get().s;
  const refund = (rid, amount, status) => e.DB.sql.exec(`INSERT OR REPLACE INTO stripe_refunds (id, payment_intent, amount, status, created_at, updated_at, currency) VALUES ('${rid}', 'pi_l1', ${amount}, '${status}', 1, 1, 'gbp')`);
  // a partial refund of 1000p: booked once, the license kept (10 LC5q)
  refund('re_1', 1000, 'succeeded');
  assert.equal(await bookLicenseRefunds(e, id, 'pi_l1'), 3);
  assert.equal(await bookLicenseRefunds(e, id, 'pi_l1'), 0, 'once per refund');
  assert.equal(clearing(), 4000);
  assert.equal(e.DB.sql.prepare("SELECT amount FROM finance_journal WHERE kind = 'license_refund:re_1' AND account = 'tax_payable'").get().amount, 167, 'tax in proportion');
  // a refund that failed afterwards is put back
  refund('re_1', 1000, 'failed');
  await bookLicenseRefunds(e, id, 'pi_l1');
  assert.equal(clearing(), 5000);
  // the rest refunded: nothing left at Stripe, nothing left booked
  refund('re_2', 5000, 'succeeded');
  await bookLicenseRefunds(e, id, 'pi_l1');
  assert.equal(clearing(), 0);
  assert.equal(e.DB.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0, 'balanced');
  // a lost dispute after everything was refunded takes nothing more, and runs no empty batch (F18: D1 refuses one)
  const batch = e.DB.batch;
  e.DB.batch = (list) => { if (!list.length) throw new Error('D1_ERROR: No SQL statements detected'); return batch(list); };
  await bookLicenseChange(e, id, 'license_dispute');
  await bookLicenseChange(e, id, 'license_dispute_won');
  e.DB.batch = batch;
  assert.equal(clearing(), 0);
  e.DB.sql.exec('DELETE FROM finance_journal');
  await grantLicense(e, S, 'u1', 'lifetime', 'admin', 'grant:u1', 0, true);
  assert.equal(lines().length, 0);
});

// ---- audit R03 re-review (54b6312): a license follows every refund event, to the penny --------------------------------

async function paidLicense(e, ref = 'cs_r', pi = 'pi_r') {
  await grantLicense(e, S, 'u1', 'lifetime', 'stripe', ref, 5000, false, { currency: 'gbp', taxCents: 833 });
  return e.DB.sql.prepare('SELECT id, user_id, status, amount_cents, currency FROM payments WHERE provider_ref = ?').get(ref);
}
const setRefund = (e, rid, amount, status, pi = 'pi_r', at = 1) => e.DB.sql.exec(`INSERT INTO stripe_refunds (id, payment_intent, amount, status, created_at, updated_at, currency) VALUES ('${rid}', '${pi}', ${amount}, '${status}', ${at}, ${at}, 'gbp') ON CONFLICT (id) DO UPDATE SET status = excluded.status, amount = excluded.amount`);
const acct = (e, a) => e.DB.sql.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM finance_journal WHERE account = ?').get(a).s;
const payNow = (e, id) => e.DB.sql.prepare('SELECT status FROM payments WHERE id = ?').get(id).status;

test('R03: two refunds of 2,500p each clear tax and licence revenue to the penny (tax follows the running total)', async () => {
  const e = env(), pay = await paidLicense(e);
  setRefund(e, 're_a', 2500, 'succeeded', 'pi_r', 1); setRefund(e, 're_b', 2500, 'succeeded', 'pi_r', 2);
  await bookLicenseRefunds(e, pay.id, 'pi_r');
  assert.equal(acct(e, 'stripe_clearing'), 0);
  assert.equal(acct(e, 'tax_payable'), 0, 'no penny left on tax');
  assert.equal(acct(e, 'platform_license'), 0, 'no penny left on licence revenue');
  // a third refund beyond the sale books nothing more
  setRefund(e, 're_c', 100, 'succeeded', 'pi_r', 3);
  assert.equal(await bookLicenseRefunds(e, pay.id, 'pi_r'), 0);
});

test('R03: a refund pending at charge.refunded that later succeeds in full ends the license; a failure after that gives it back', async () => {
  const e = env(), pay = await paidLicense(e);
  setRefund(e, 're_p', 5000, 'pending');
  assert.equal(await followLicenseRefunds(e, pay, 'pi_r'), 'none', 'pending changes nothing');
  assert.equal(row(e).creator, 1); assert.equal(acct(e, 'stripe_clearing'), 5000);
  setRefund(e, 're_p', 5000, 'succeeded');                       // refund.updated: succeeded
  assert.equal(await followLicenseRefunds(e, { ...pay }, 'pi_r'), 'revoked');
  assert.equal(payNow(e, pay.id), 'refunded'); assert.equal(row(e).creator, 0); assert.equal(acct(e, 'stripe_clearing'), 0);
  setRefund(e, 're_p', 5000, 'failed');                          // refund.failed: the money stayed
  assert.equal(await followLicenseRefunds(e, { ...pay, status: 'refunded' }, 'pi_r'), 'restored');
  assert.equal(payNow(e, pay.id), 'paid'); assert.equal(row(e).creator, 1); assert.equal(acct(e, 'stripe_clearing'), 5000);
  assert.equal(e.DB.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0, 'balanced');
});

test('R03: a partial refund that fails after it succeeded is put back from the refund event alone', async () => {
  const e = env(), pay = await paidLicense(e);
  setRefund(e, 're_1', 1000, 'succeeded');
  await followLicenseRefunds(e, pay, 'pi_r');
  assert.equal(acct(e, 'stripe_clearing'), 4000); assert.equal(payNow(e, pay.id), 'paid', 'a partial refund keeps the license');
  setRefund(e, 're_1', 1000, 'failed');
  await followLicenseRefunds(e, pay, 'pi_r');
  assert.equal(acct(e, 'stripe_clearing'), 5000); assert.equal(acct(e, 'tax_payable'), -833); assert.equal(acct(e, 'platform_license'), -4167);
});

test('R03: a duplicate license payment stays refunding until its refund succeeds; a failed refund never grants it', async () => {
  const e = env(); await paidLicense(e, 'cs_first', 'pi_first');
  e.DB.sql.exec("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency) VALUES ('pay_dup', 'u1', 'creator_fee', 5000, 'stripe', 'cs_dup', 'refunding', 'lifetime', 1, 'gbp')");
  const dup = { id: 'pay_dup', user_id: 'u1', status: 'refunding', amount_cents: 5000, currency: 'gbp' };
  setRefund(e, 're_d', 5000, 'pending', 'pi_dup');
  assert.equal(await followLicenseRefunds(e, dup, 'pi_dup'), 'none');
  assert.equal(payNow(e, 'pay_dup'), 'refunding', 'not refunded while Stripe has not refunded it');
  setRefund(e, 're_d', 5000, 'failed', 'pi_dup');
  await followLicenseRefunds(e, dup, 'pi_dup');
  assert.equal(payNow(e, 'pay_dup'), 'refunding', 'a failed refund leaves it open for an admin, never a second paid grant');
  setRefund(e, 're_d2', 5000, 'succeeded', 'pi_dup', 2);
  assert.equal(await followLicenseRefunds(e, dup, 'pi_dup'), 'refunded');
  assert.equal(payNow(e, 'pay_dup'), 'refunded');
});

test('R03: a full refund that fails while another license is valid is left to an admin, not granted twice', async () => {
  const e = env(), pay = await paidLicense(e);
  setRefund(e, 're_x', 5000, 'succeeded');
  await followLicenseRefunds(e, pay, 'pi_r');
  await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_new', 1000, false, { currency: 'gbp' });
  setRefund(e, 're_x', 5000, 'failed');
  const told = [];
  assert.equal(await followLicenseRefunds(e, { ...pay, status: 'refunded' }, 'pi_r', undefined, async (l) => told.push(l)), 'none');
  assert.equal(payNow(e, pay.id), 'refund_failed'); assert.equal(told.length, 1);
  assert.equal(row(e).creator_plan, 'term', 'only the new grant counts');
});

test('R03: a grant refunded the old all-at-once way is never given back by a later refund event', async () => {
  const e = env(), pay = await paidLicense(e);
  e.DB.sql.exec(`UPDATE payments SET status = 'refunded' WHERE id = '${pay.id}'`);
  e.DB.sql.exec(`INSERT INTO finance_journal (entry, ref, kind, account, amount, created_at) VALUES ('${pay.id}:license_refund', '${pay.id}', 'license_refund', 'stripe_clearing', -5000, 1)`);
  setRefund(e, 're_old', 5000, 'failed');
  assert.equal(await followLicenseRefunds(e, { ...pay, status: 'refunded' }, 'pi_r'), 'none');
  assert.equal(payNow(e, pay.id), 'refunded');
});

test('R03: every refund event (created, updated, failed) and charge.refunded settle a license; a duplicate is not marked refunded up front', () => {
  const api = readApiSources();
  const branch = api.slice(api.indexOf("event.type === 'refund.created'"), api.indexOf('charge\\.dispute'));
  assert.match(branch, /syncRefund\(env, o\)[\s\S]*settleLicenseRefunds\(env, pi\)/);
  const charge = api.slice(api.indexOf("event.type === 'charge.refunded'"), api.indexOf("event.type === 'refund.created'"));
  assert.match(charge, /settleLicenseRefunds\(\s*env,\s*pi/);
  const dup = api.slice(api.indexOf("if (r === 'already_licensed')"), api.indexOf("return 'duplicate_refunded'"));
  assert.doesNotMatch(dup, /'refunded', \?/, 'the duplicate record is not written as refunded');
  assert.doesNotMatch(dup, /'license_refund', lines/, 'its refund is booked from Stripe, not up front');
});

test('PR-0A: bookLicenseChange for license_dispute after fillPaymentFees leaves stripe_fee (provider_expense) intact', async () => {
  const e = env();
  Object.assign(e, { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test' });
  await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_fee_disp', 5000, false, { currency: 'gbp', taxCents: 833, paymentIntent: 'pi_lic_fee' });
  const pay = e.DB.sql.prepare("SELECT id FROM payments WHERE provider_ref = 'cs_fee_disp'").get();
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: 'pi_lic_fee', latest_charge: { balance_transaction: { id: 'txn_lic_fee', amount: 5000, fee: 120, net: 4880, currency: 'gbp', available_on: 0 } } });
  try {
    assert.equal(await fillPaymentFees(e), 1);
  } finally { globalThis.fetch = real; }
  assert.equal(acct(e, 'provider_expense'), 120);
  assert.equal(acct(e, 'stripe_clearing'), 5000 - 120);

  await bookLicenseChange(e, pay.id, 'license_dispute', 'dp_lic1');
  assert.equal(acct(e, 'provider_expense'), 120, 'non-refundable stripe_fee stays on provider_expense');
  assert.equal(acct(e, 'tax_payable'), 0, 'tax reversed');
  assert.equal(acct(e, 'platform_license'), 0, 'licence revenue reversed');
  assert.equal(acct(e, 'stripe_clearing'), -120, 'only the fee remains out of clearing');
  assert.equal(e.DB.sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE ref = ? AND kind LIKE 'license_dispute%' AND account = 'provider_expense'").get(pay.id).n, 0);
  assert.equal(e.DB.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0, 'balanced');

  // Winning the dispute later puts the sale back without touching provider_expense
  await bookLicenseChange(e, pay.id, 'license_dispute_won', 'dp_lic1');
  assert.equal(acct(e, 'provider_expense'), 120);
  assert.equal(acct(e, 'stripe_clearing'), 5000 - 120);
  assert.equal(acct(e, 'tax_payable'), -833);
  assert.equal(acct(e, 'platform_license'), -4167);
  assert.equal(e.DB.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0, 'balanced');
});
