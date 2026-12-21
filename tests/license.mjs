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

import { createHash } from 'node:crypto';
register('./ts-hook.mjs', import.meta.url);
const { licenseOf, withLicense, licenseFromGrants, grantLicense, grantPrizeLicense, revokePrizeLicense, hasEarningsAccess, bookLicenseChange, bookLicenseRefunds, followLicenseRefunds, revokeLicense, syncLicense, currentLicense, licenseView, offers, offersText } = await import('../src/license.ts');
const { releaseGate, activeJamPass, bindJamPass, jamUploadLock, REQUIRED_CHECKS, PLAYABILITY_CHECKS } = await import('../src/release-gate.ts');
const { createProject, updateProjectMeta } = await import('../src/projects.ts');
const { writeSkill, setSkillPrice } = await import('../src/skills.ts');
const { servedVersion, lockedJamVersion, hostedGame, forgetGame } = await import('../src/game-host.ts');
const { assistantBoostFor, assistantDailyLimit } = await import('../src/assistant.ts');
const { pickLists, choosePicks, ensurePicks } = await import('../src/rankings.ts');
const { fillPaymentFees } = await import('../src/payouts.ts');
const { SETTING_DEFS, getSettings } = await import('../src/settings.ts');
import { GOOD } from './fixtures/build-skill.mjs';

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

test('a term grant runs for the configured days; another term is refused while active, but upgrading to lifetime succeeds', async () => {
  const e = env(), t0 = Date.now();
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_a', 1000), 'granted');
  const r = row(e);
  assert.equal(r.creator, 1); assert.equal(r.creator_plan, 'term');
  assert.ok(Math.abs(r.creator_until - (t0 + 365 * DAY)) < 5000);
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_a', 1000), 'exists');              // confirm, then the webhook
  assert.equal(await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_c', 1000), 'already_licensed');     // another term: refused
  assert.equal(row(e).creator_plan, 'term');
  // Upgrading an active term license to lifetime (£50) succeeds, and a second lifetime is refused
  assert.equal(await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_b', 5000), 'granted');
  assert.deepEqual({ ...row(e) }, { creator: 1, creator_plan: 'lifetime', creator_until: null });
  assert.equal(await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_d', 5000), 'already_licensed');
});

test('after a term ends, the account can get either kind again', async () => {
  const e = env();
  await grantLicense(e, { ...S, license_term_days: 30 }, 'u1', 'term', 'stripe', 'cs_a', 1000);
  e.DB.sql.prepare("UPDATE payments SET created_at = ?, expires_at = 1").run(Date.now() - 31 * DAY);
  await syncLicense(e, 'u1');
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

// ---- Jam prizes: chronological interval folding, prize licenses, passes, locks, pricing gates, perks & spotlight ----

test('interval folding: stacking paid + prize term licenses, refunding paid steals zero days, revoking prize preserves paid', async () => {
  const e = env();
  const T0 = Date.UTC(2026, 0, 1);
  // Seed a paid 365-day term license at T0
  e.DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency) VALUES ('p_paid', 'u1', 'creator_fee', 1000, 'stripe', 'cs_paid', 'paid', 'term', ?, 365, ?, 'gbp')")
    .run(T0 + 365 * DAY, T0);
  await syncLicense(e, 'u1', T0);
  assert.equal(row(e).creator_until, T0 + 365 * DAY);

  // Day 10: user wins a 365-day jam prize -> folded end = T0 + 730d
  const g1 = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 365, awardId: 'aw_1', now: T0 + 10 * DAY });
  assert.deepEqual(g1, { status: 'granted', creatorUntil: T0 + 730 * DAY, plan: 'term' });
  assert.equal(row(e).creator_until, T0 + 730 * DAY);

  // Replay of same awardId is idempotent ('duplicate') and adds nothing
  const dup = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 365, awardId: 'aw_1', now: T0 + 11 * DAY });
  assert.deepEqual(dup, { status: 'duplicate', creatorUntil: T0 + 730 * DAY, plan: 'term' });

  // Day 20: user wins a second 180-day jam prize -> folded end = T0 + 910d
  const g2 = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 180, awardId: 'aw_2', now: T0 + 20 * DAY });
  assert.deepEqual(g2, { status: 'granted', creatorUntil: T0 + 910 * DAY, plan: 'term' });

  // Revoke only aw_1 -> paid (T0..T0+365d) + aw_2 (180d) = T0 + 545d; paid license untouched!
  const rev1 = await revokePrizeLicense(e, { userId: 'u1', awardId: 'aw_1', now: T0 + 25 * DAY });
  assert.equal(rev1.revoked, true);
  assert.equal(rev1.license.active, true);
  assert.equal(rev1.license.until, T0 + 545 * DAY);
  assert.equal(rev1.accessRevoked, false);
  assert.equal(row(e).creator_until, T0 + 545 * DAY);

  // Now refund the paid Stripe license -> only aw_2 remains (created T0 + 20d, duration 180d -> T0 + 200d; zero stolen days!)
  e.DB.sql.prepare("UPDATE payments SET status = 'refunded' WHERE id = 'p_paid'").run();
  await syncLicense(e, 'u1', T0 + 30 * DAY);
  assert.equal(row(e).creator_until, T0 + 200 * DAY);
  // Stored expires_at on remaining duration_days row is also updated to the folded end
  assert.equal(e.DB.sql.prepare("SELECT expires_at FROM payments WHERE provider_ref = 'jam_award:aw_2'").get().expires_at, T0 + 200 * DAY);

  // Seed an active workbench bridge, then revoke aw_2 -> user loses license, while Workbench stays open (owner decision 2026-12-17)
  e.DB.sql.prepare("INSERT INTO acp_bridges (id, link_id, user_id, agent, created_at) VALUES ('br_1', 'lnk_1', 'u1', 'Agent', 1)").run();
  const rev2 = await revokePrizeLicense(e, { userId: 'u1', awardId: 'aw_2', now: T0 + 35 * DAY });
  assert.equal(rev2.revoked, true);
  assert.equal(rev2.lostLicense, true);
  assert.equal(rev2.license.active, false);
  assert.equal(rev2.accessRevoked, true);
  assert.equal(row(e).creator, 0);
  assert.equal(e.DB.sql.prepare("SELECT stopped_at FROM acp_bridges WHERE id = 'br_1'").get().stopped_at, null, 'workbench stays open when license ends');
});

test('interval folding handles legacy term rows where duration_days IS NULL (default 365 when expires_at IS NULL)', async () => {
  const e = env();
  const T0 = Date.UTC(2026, 2, 1);
  // Legacy row with duration_days = NULL and expires_at = NULL -> defaults to 365 days
  e.DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency) VALUES ('p_leg', 'u1', 'creator_fee', 1000, 'stripe', 'cs_leg', 'paid', 'term', NULL, NULL, ?, 'gbp')")
    .run(T0);
  await syncLicense(e, 'u1', T0);
  assert.equal(row(e).creator_until, T0 + 365 * DAY);
  // Stacking a 90-day prize adds onto the legacy 365-day term
  const g = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 90, awardId: 'aw_leg', now: T0 + 5 * DAY });
  assert.equal(g.creatorUntil, T0 + (365 + 90) * DAY);
  // Revoking the prize restores exactly the legacy 365-day end
  await revokePrizeLicense(e, { userId: 'u1', awardId: 'aw_leg', now: T0 + 6 * DAY });
  assert.equal(row(e).creator_until, T0 + 365 * DAY);
});

test('grantPrizeLicense: returns already_lifetime for BOTH term and lifetime prizes without inserting a payment row', async () => {
  const e = env();
  await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_life', 5000);
  const beforeCount = e.DB.sql.prepare('SELECT COUNT(*) AS n FROM payments').get().n;
  const beforeJournal = e.DB.sql.prepare('SELECT COUNT(*) AS n FROM finance_journal').get().n;

  const rTerm = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 365, awardId: 'aw_t1' });
  assert.deepEqual(rTerm, { status: 'already_lifetime', creatorUntil: null, plan: 'lifetime' });

  const rLife = await grantPrizeLicense(e, { userId: 'u1', plan: 'lifetime', awardId: 'aw_l1' });
  assert.deepEqual(rLife, { status: 'already_lifetime', creatorUntil: null, plan: 'lifetime' });

  assert.equal(e.DB.sql.prepare('SELECT COUNT(*) AS n FROM payments').get().n, beforeCount, 'zero payment rows inserted for already_lifetime');
  assert.equal(e.DB.sql.prepare('SELECT COUNT(*) AS n FROM finance_journal').get().n, beforeJournal, 'no finance journal pollution from prize grants');
});

test('grantLicense: post-expiry renewal succeeds even if an old row had a stale future expires_at, and licenseView offers lifetime upgrade to term holders', async () => {
  const e = env();
  const nowMs = Date.now();
  // Simulate a paid 30-day term created 60 days ago whose stored expires_at was left stale in the future (e.g. from an earlier stacked prize later revoked)
  e.DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency) VALUES ('p_old', 'u1', 'creator_fee', 1000, 'stripe', 'cs_old_stale', 'paid', 'term', ?, 30, ?, 'gbp')")
    .run(nowMs + 200 * DAY, nowMs - 60 * DAY);
  // Stale users row too: grantLicense must re-fold first and allow renewal instead of falsely returning 'already_licensed'!
  e.DB.sql.prepare("UPDATE users SET creator = 1, creator_plan = 'term', creator_until = ? WHERE id = 'u1'").run(nowMs + 200 * DAY);

  const renewed = await grantLicense(e, S, 'u1', 'term', 'stripe', 'cs_renew', 1000, false, { currency: 'gbp' });
  assert.equal(renewed, 'granted', 'expired-then-renewed paid purchase is granted, never auto-refunded');
  const uAfter = e.DB.sql.prepare("SELECT * FROM users WHERE id = 'u1'").get();
  assert.equal(uAfter.creator, 1);
  assert.equal(uAfter.creator_plan, 'term');
  assert.ok(Math.abs(uAfter.creator_until - (nowMs + 365 * DAY)) < 5000);

  // licenseView offers lifetime upgrade to active term holders, both offers to unlicensed, none to lifetime
  const termView = licenseView(uAfter, S, true);
  assert.deepEqual(termView.offers.map((o) => o.plan), ['lifetime']);
  // Upgrading active term -> lifetime works and drops offers to []
  assert.equal(await grantLicense(e, S, 'u1', 'lifetime', 'stripe', 'cs_upg', 5000, false, { currency: 'gbp' }), 'granted');
  const lifeView = licenseView(e.DB.sql.prepare("SELECT * FROM users WHERE id = 'u1'").get(), S, true);
  assert.deepEqual(lifeView.offers, []);
  const noneView = licenseView({ id: 'u2', creator: 0, creator_plan: null, creator_until: null, creator_since: null }, S, true);
  assert.deepEqual(noneView.offers.map((o) => o.plan), ['term', 'lifetime']);
});

test('followLicenseRefunds ignores jam_prize rows directly and never lets a jam_prize block restoring a failed Stripe refund', async () => {
  const e = env();
  const pay = await paidLicense(e, 'cs_main', 'pi_main');
  // Full refund succeeds -> paid license ends
  setRefund(e, 're_m', 5000, 'succeeded', 'pi_main');
  assert.equal(await followLicenseRefunds(e, pay, 'pi_main'), 'revoked');
  // Meanwhile user wins a £0 jam_prize term license
  const prize = await grantPrizeLicense(e, { userId: 'u1', plan: 'term', durationDays: 365, awardId: 'aw_ref' });
  assert.equal(prize.status, 'granted');
  const prizeRow = e.DB.sql.prepare("SELECT id, user_id, status, amount_cents, currency, provider FROM payments WHERE provider = 'jam_prize'").get();
  // Calling followLicenseRefunds on a jam_prize row directly is always a no-op
  assert.equal(await followLicenseRefunds(e, prizeRow, 'pi_main'), 'none');
  assert.equal(payNow(e, prizeRow.id), 'paid');
  // Now the Stripe refund fails -> jam_prize does NOT trigger duplicate-paid-license alert; Stripe lifetime is restored!
  setRefund(e, 're_m', 5000, 'failed', 'pi_main');
  const alerts = [];
  assert.equal(await followLicenseRefunds(e, { ...pay, status: 'refunded' }, 'pi_main', undefined, async (l) => alerts.push(l)), 'restored');
  assert.equal(alerts.length, 0, 'no false alert from £0 jam_prize row');
  assert.equal(payNow(e, pay.id), 'paid');
  assert.equal(row(e).creator_plan, 'lifetime');
});

// ---- Release gate: jam publish passes (atomic CAS), voting/auditing/jury_review upload lock ----

function gateWorld() {
  const DB = d1();
  const files = new Map();
  const FILES = {
    put(key, data, uploaded = 1000) {
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
      files.set(key, { bytes, size: bytes.byteLength, uploaded: new Date(uploaded) });
    },
    async get(key) {
      const o = files.get(key);
      return o ? { text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.slice().buffer, body: o.bytes } : null;
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...files.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.size, uploaded: o.uploaded })), truncated: false };
    },
  };
  const defaults = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
  const settings = { ...defaults, metadata_required: false };
  const okCheck = (id) => ({ id, ok: true, label: id, detail: '' });
  const report = { ok: true, browser: 'cloudflare-browser-rendering', devices: [{ id: 'iphone', ok: true }, { id: 'ipad', ok: true }], checks: [...REQUIRED_CHECKS, ...PLAYABILITY_CHECKS, 'renders', 'input', 'responds', 'original', 'is_game', 'content'].map(okCheck), originality: {} };
  const sha32 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 32);
  const manifest = { compat: { requirements: { input: ['keyboard', 'mouse', 'touch'], devices: ['desktop', 'tablet', 'mobile'], orientation: 'landscape' } }, controls: { mode: 'auto' } };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_plan, status, created_at) VALUES ('u_free', 'f@x', 'Free', '', 0, NULL, 'active', 0), ('u_lic', 'l@x', 'Lic', '', 1, 'lifetime', 'active', 0), ('u_adm', 'a@x', 'Adm', '', 1, 'lifetime', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, currency, submitted_at, updated_at) VALUES ('u_free', 'Free Person', 'GB', 'W-8BEN', 'tf_f', 'GBP', 0, 0), ('u_lic', 'Lic Person', 'GB', 'W-8BEN', 'tf_l', 'GBP', 0, 0)").run();
  const addGame = (id, owner, price = 0, status = 'draft', liveVer = null) => {
    DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, open_implementation, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '[\"puzzle\",\"cozy\"]', 0, 0)")
      .run(id, owner, id, 'Game ' + id, status, liveVer, price);
    const body = '<p>x<';
    DB.sql.prepare("INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, human_ok, created_at, published_at) VALUES (?, 1, ?, ?, 1, 5, 'verified', ?, 0, 2000, ?)")
      .run(id, JSON.stringify(manifest), JSON.stringify([{ path: 'index.html', size: 5, sha: sha32(body) }]), JSON.stringify(report), liveVer ? 2000 : null);
    FILES.put(`v/${id}/1/index.html`, body);
    return {
      p: () => DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id),
      v: () => DB.sql.prepare('SELECT * FROM versions WHERE project_id = ? AND n = 1').get(id),
    };
  };
  return { env: { DB, FILES }, DB, FILES, settings, addGame };
}

test('free publish needs no license; paid games require license even with jam pass; bindJamPass CAS, jamUploadLock, and cash_gbp hasEarningsAccess', async () => {
  const w = gateWorld();
  const T = Date.UTC(2026, 6, 10, 12);
  // Create official free-entry jam (entries open until T + 7d, voting until T + 14d)
  w.DB.sql.prepare("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at) VALUES ('j1', 'summer-jam', 'u_adm', 'jam', 'Summer Official Jam', 'Sun', '[\"Fun\"]', ?, ?, ?, 1, 'active', 1, 'open', 0)")
    .run(T - DAY, T + 7 * DAY, T + 14 * DAY);
  // Also create a community jam (featured = 0) with allow_free_entry = 1 -> activeJamPass ignores it
  w.DB.sql.prepare("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at) VALUES ('j_comm', 'comm-jam', 'u_lic', 'jam', 'Comm Jam', 'Moon', '[\"Fun\"]', ?, ?, ?, 0, 'active', 1, 'open', 0)")
    .run(T - DAY, T + 7 * DAY, T + 14 * DAY);

  const gPaid = w.addGame('g_paid', 'u_free', 499);
  const g1 = w.addGame('g_free1', 'u_free', 0);
  const g2 = w.addGame('g_free2', 'u_free', 0);

  // Free games publish without a creator license or jam pass (owner decision 2026-12-17)
  let res = await releaseGate(w.env, g1.p(), g1.v(), { mode: 'publish', at: T, deps: { settings: w.settings, originality: async () => null } });
  assert.equal(res.ok, true);
  assert.equal(res.rules.find((r) => r.id === 'license')?.status, 'pass');

  // Pass on community jam (featured = 0) is ignored by activeJamPass
  w.DB.sql.prepare("INSERT INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES ('pass_c', 'j_comm', 'u_free', NULL, 'issued', ?, ?)")
    .run(T, T + 7 * DAY);
  assert.equal(await activeJamPass(w.env, 'u_free', 'g_free1', T), null);

  // Issue official jam pass for u_free
  w.DB.sql.prepare("INSERT INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES ('pass_1', 'j1', 'u_free', NULL, 'issued', ?, ?)")
    .run(T, T + 7 * DAY);
  assert.equal((await activeJamPass(w.env, 'u_free', 'g_free1', T))?.id, 'pass_1');

  // Paid game NEVER passes on a jam pass!
  res = await releaseGate(w.env, gPaid.p(), gPaid.v(), { mode: 'publish', at: T, deps: { settings: w.settings, originality: async () => null } });
  assert.equal(res.ok, false);
  assert.equal(res.failures.find((f) => f.id === 'license')?.code, 'license_required');
  assert.equal(w.DB.sql.prepare("SELECT status FROM jam_publish_passes WHERE id = 'pass_1'").get().status, 'issued', 'pass not consumed by failed paid publish');

  // Concurrent bindJamPass CAS across g_free1 & g_free2 with 1 pass -> EXACTLY ONE binds!
  const [b1, b2] = await Promise.all([
    bindJamPass(w.env, 'pass_1', 'u_free', 'g_free1', T),
    bindJamPass(w.env, 'pass_1', 'u_free', 'g_free2', T),
  ]);
  assert.deepEqual([b1, b2].sort(), [false, true], 'single pass binds atomically to exactly one project');
  const passRow = w.DB.sql.prepare("SELECT status, project_id FROM jam_publish_passes WHERE id = 'pass_1'").get();
  assert.equal(passRow.status, 'bound');
  const winner = passRow.project_id === 'g_free1' ? g1 : g2;
  const loser = passRow.project_id === 'g_free1' ? g2 : g1;

  // Re-binding the SAME project succeeds; binding the OTHER fails (while free publish itself stays open for both)
  assert.equal(await bindJamPass(w.env, 'pass_1', 'u_free', winner.p().id, T + 1000), true);
  assert.equal(await bindJamPass(w.env, 'pass_1', 'u_free', loser.p().id, T + 1000), false);
  assert.equal((await releaseGate(w.env, loser.p(), loser.v(), { mode: 'publish', at: T + 1000, deps: { settings: w.settings, originality: async () => null } })).ok, true);

  // hasEarningsAccess returns true for an unlicensed cash_gbp jam award winner
  assert.equal(await hasEarningsAccess(w.env, { id: 'u_free', creator: 0, creator_plan: null, creator_until: null, creator_since: null }, T), false);
  w.DB.sql.prepare("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, created_at) VALUES ('p_cash1', 'j1', 'first', 'overall', 'creator', 1, 1, 'cash_gbp', '{\"en\":\"1st\"}', 25000, ?)").run(T);
  w.DB.sql.prepare("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, created_at, updated_at) VALUES ('aw_cash1', 'j1', 'p_cash1', ?, 'u_free', 'creator', 1, 'cash_gbp', 25000, 'awaiting_claim', ?, ?)").run(winner.p().id, T, T);
  assert.equal(await hasEarningsAccess(w.env, { id: 'u_free', creator: 0, creator_plan: null, creator_until: null, creator_since: null }, T), true);
  // ...but only while the award can still be paid in cash: revoked, expired, held or taken as the non-cash package gives
  // no earnings access of its own (regression)
  for (const st of ['revoked', 'expired', 'held', 'fallback_fulfilled']) {
    w.DB.sql.prepare("UPDATE jam_awards SET status = ? WHERE id = 'aw_cash1'").run(st);
    assert.equal(await hasEarningsAccess(w.env, { id: 'u_free', creator: 0, creator_plan: null, creator_until: null, creator_since: null }, T), false, st);
  }
  for (const st of ['checking', 'fulfilled', 'awaiting_claim']) {
    w.DB.sql.prepare("UPDATE jam_awards SET status = ? WHERE id = 'aw_cash1'").run(st);
    assert.equal(await hasEarningsAccess(w.env, { id: 'u_free', creator: 0, creator_plan: null, creator_until: null, creator_since: null }, T), true, st);
  }

  // Upload lock during voting / auditing / jury_review
  w.DB.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, submitted_at) VALUES ('j1', ?, 'u_free', 1, 1, ?)")
    .run(winner.p().id, T);
  // Before ends_at: NOT locked
  assert.equal(await jamUploadLock(w.env, winner.p().id, T + DAY), null);
  // After ends_at while in voting (results_status = 'open'): LOCKED!
  const lockVote = await releaseGate(w.env, winner.p(), winner.v(), { mode: 'publish', at: T + 8 * DAY, deps: { settings: w.settings, originality: async () => null } });
  assert.equal(lockVote.ok, false);
  assert.equal(lockVote.failures.find((f) => f.id === 'jam_lock')?.code, 'jam_upload_locked');
  // Auditing & jury_review: LOCKED!
  for (const st of ['auditing', 'jury_review']) {
    w.DB.sql.prepare("UPDATE jams SET results_status = ? WHERE id = 'j1'").run(st);
    assert.ok(await jamUploadLock(w.env, winner.p().id, T + 15 * DAY), st);
  }
  // Once frozen: UNLOCKED!
  w.DB.sql.prepare("UPDATE jams SET results_status = 'frozen' WHERE id = 'j1'").run();
  assert.equal(await jamUploadLock(w.env, winner.p().id, T + 15 * DAY), null);
  // Disqualified entry during voting: UNLOCKED!
  w.DB.sql.prepare("UPDATE jams SET results_status = 'auditing' WHERE id = 'j1'").run();
  w.DB.sql.prepare("UPDATE jam_entries SET disqualified_at = ? WHERE jam_id = 'j1' AND project_id = ?").run(T + 9 * DAY, winner.p().id);
  assert.equal(await jamUploadLock(w.env, winner.p().id, T + 10 * DAY), null);
});

test('pricing gates (updateProjectMeta & setSkillPrice) and pass-aware createProject', async () => {
  const w = gateWorld();
  const T = Date.now();
  const s = { ...w.settings, paid_games_enabled: true, paid_skills_enabled: true, creator_fee_required: true, creator_fee_for_projects: true };
  w.DB.sql.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('creator_fee_for_projects', 'true', 0)").run();
  await getSettings(w.env, true);

  // Unlicensed user without pass cannot createProject when creator_fee_for_projects = true
  await assert.rejects(createProject(w.env, { id: 'u_free', creator: 0 }, { title: 'No Pass Game' }), /valid creator license/);

  // Issue official jam pass -> unlicensed user CAN createProject
  w.DB.sql.prepare("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at) VALUES ('j_off', 'off-jam', 'u_adm', 'jam', 'Official Jam', 'Light', '[\"Fun\"]', ?, ?, ?, 1, 'active', 1, 'open', 0)")
    .run(T - DAY, T + 7 * DAY, T + 14 * DAY);
  w.DB.sql.prepare("INSERT INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES ('p_create', 'j_off', 'u_free', NULL, 'issued', ?, ?)")
    .run(T, T + 7 * DAY);
  const created = await createProject(w.env, { id: 'u_free', creator: 0 }, { title: 'Jam Entry Game' });
  assert.equal(created.owner_id, 'u_free');

  // Pass holder (unlicensed) CANNOT set price_cents > 0 or skill_price_cents > 0
  await assert.rejects(updateProjectMeta(w.env, created, { price_cents: 499 }), (err) => err.code === 'license_required');
  w.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, created_at) VALUES (?, 1, '', '{}', 1, 1, '[]', 'verified', '', 0)").run(created.id);
  w.DB.sql.prepare("UPDATE projects SET preview_version = 1 WHERE id = ?").run(created.id);
  await writeSkill(w.env, w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(created.id), { content: GOOD, version: 1 }, 'agent');
  await assert.rejects(setSkillPrice(w.env, s, w.DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(created.id), 499, 'console'), (err) => err.code === 'license_required');

  // Expired creator CANNOT set price_cents > 0 or skill_price_cents > 0
  w.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, creator, creator_plan, creator_until, status, created_at) VALUES ('u_exp', 'e@x', 'Exp', '', 1, 'term', 1, 'active', 0)").run();
  w.DB.sql.prepare("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, currency, submitted_at, updated_at) VALUES ('u_exp', 'Exp Person', 'GB', 'W-8BEN', 'tf_e', 'GBP', 0, 0)").run();
  const gExp = w.addGame('g_exp', 'u_exp', 0, 'live', 1);
  await assert.rejects(updateProjectMeta(w.env, gExp.p(), { price_cents: 499 }), (err) => err.code === 'license_required');

  // Licensed creator CANNOT set price_cents > 0 or skill_price_cents > 0 while project is an active entry in an unfrozen official jam
  const gLic = w.addGame('g_lic', 'u_lic', 0, 'live', 1);
  await writeSkill(w.env, gLic.p(), { content: GOOD, version: 1 }, 'agent');
  w.DB.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, submitted_at) VALUES ('j_off', 'g_lic', 'u_lic', 1, 1, ?)").run(T);
  await assert.rejects(updateProjectMeta(w.env, gLic.p(), { price_cents: 499 }), (err) => err.code === 'jam_free_entry');
  await assert.rejects(setSkillPrice(w.env, s, gLic.p(), 499, 'console'), (err) => err.code === 'jam_free_entry');
  // Setting price to 0 stays allowed
  await updateProjectMeta(w.env, gLic.p(), { price_cents: 0 });
  // Once official jam results are frozen, licensed creator CAN price both game and skill!
  w.DB.sql.prepare("UPDATE jams SET results_status = 'frozen' WHERE id = 'j_off'").run();
  await updateProjectMeta(w.env, gLic.p(), { price_cents: 499 });
  assert.equal(gLic.p().price_cents, 499);
  await setSkillPrice(w.env, s, gLic.p(), 499, 'console');
  assert.equal(gLic.p().skill_price_cents, 499);
});

test('game-host respects locked_version during official jam voting/auditing/jury_review and explicit jam context', async () => {
  const w = gateWorld();
  const T = Date.UTC(2026, 7, 1, 12);
  w.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, price_cents, created_at, updated_at) VALUES ('g_lock', 'u_lic', 'g-lock', 'Locked Game', 'live', 3, 4, 0, 0, 0)").run();
  for (const n of [1, 2, 3, 4]) {
    w.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, created_at, published_at) VALUES ('g_lock', ?, '', '{}', 1, 5, '[]', 'verified', '', ?, ?)")
      .run(n, n * 1000, n <= 3 ? n * 1000 : null);
  }
  w.DB.sql.prepare("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, results_status, created_at) VALUES ('j_v', 'jam-vote', 'u_adm', 'jam', 'Jam Vote', 'Time', '[\"Fun\"]', ?, ?, ?, 1, 'active', 1, 'open', 0)")
    .run(T - 10 * DAY, T - 1 * DAY, T + 5 * DAY);
  w.DB.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, submitted_at) VALUES ('j_v', 'g_lock', 'u_lic', 2, 2, ?)").run(T - 2 * DAY);

  // Pure servedVersion override
  assert.equal(servedVersion({ status: 'live', live_version: 3, preview_version: 4 }, 'live', 2), 2);
  assert.equal(servedVersion({ status: 'live', live_version: 3, preview_version: 4 }, 'preview', 2), 4, 'preview is never locked');

  // During voting (ends_at <= T, results_status = 'open'): lockedJamVersion returns 2
  assert.equal(await lockedJamVersion(w.env, 'g_lock', null, T), 2);
  const route = { pid: 'g_lock', env: 'live', script: 'gcp-glock-live', base: '/' };
  const envWithSecret = { ...w.env, SESSION_SECRET: 'test-secret-0123456789abcdef' };
  forgetGame(route.script);
  const hgVoting = await hostedGame(envWithSecret, 'https://h.test', route, T);
  assert.equal(hgVoting.v.n, 2, 'voters & judges play frozen build v2');

  // During auditing and jury_review: still locked to v2
  for (const st of ['auditing', 'jury_review']) {
    w.DB.sql.prepare("UPDATE jams SET results_status = ? WHERE id = 'j_v'").run(st);
    assert.equal(await lockedJamVersion(w.env, 'g_lock', null, T + 10 * DAY), 2, st);
  }

  // Once frozen: default live route serves live_version (3), while explicit jam context serves locked_version (2)!
  w.DB.sql.prepare("UPDATE jams SET results_status = 'frozen' WHERE id = 'j_v'").run();
  assert.equal(await lockedJamVersion(w.env, 'g_lock', null, T + 10 * DAY), null);
  assert.equal(await lockedJamVersion(w.env, 'g_lock', 'jam-vote', T + 10 * DAY), 2);
  forgetGame(route.script);
  assert.equal((await hostedGame(envWithSecret, 'https://h.test', route, T + 10 * DAY)).v.n, 3);
  assert.equal((await hostedGame(envWithSecret, 'https://h.test', route, T + 10 * DAY, 'jam-vote')).v.n, 2);
});

test('assistant daily quota adds SUM(value_int) of active assistant_boost user_perks for creator only', async () => {
  const e = env();
  const T = Date.UTC(2026, 8, 1, 12);
  const s = { assistant_daily_messages: 60, player_assistant_daily_messages: 20 };
  assert.equal(await assistantDailyLimit(e, 'u1', 'creator', s, T), 60);

  // Active perk (+120), second active stacked perk (+30), revoked perk (+50), future perk (+40), expired perk (+80)
  e.DB.sql.prepare(`INSERT INTO user_perks (id, user_id, kind, value_int, starts_at, ends_at, revoked_at) VALUES
    ('pk_1', 'u1', 'assistant_boost', 120, ?, ?, NULL),
    ('pk_2', 'u1', 'assistant_boost', 30, ?, ?, NULL),
    ('pk_rev', 'u1', 'assistant_boost', 50, ?, ?, ?),
    ('pk_fut', 'u1', 'assistant_boost', 40, ?, ?, NULL),
    ('pk_exp', 'u1', 'assistant_boost', 80, ?, ?, NULL)`)
    .run(
      T - DAY, T + 90 * DAY,
      T, T + 30 * DAY,
      T - DAY, T + 90 * DAY, T - 1000,
      T + DAY, T + 90 * DAY,
      T - 90 * DAY, T,
    );

  assert.equal(await assistantBoostFor(e, 'u1', T), 150);
  assert.equal(await assistantDailyLimit(e, 'u1', 'creator', s, T), 210);
  assert.equal(await assistantDailyLimit(e, 'u1', 'player', s, T), 20, 'player assistant never gets creator perk boost');
});

test('rankings spotlight rotation: 10 active main-shelf spotlight winners rotate fairly across days without starving ranks 3-10 or clobbering manual featured', async () => {
  const db = d1();
  const T = Date.UTC(2026, 9, 1, 12);
  db.sql.exec("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x', 'Ann', 'x', 0)");
  const addProj = (id, { featured = 0, shelf = 'main', recent = 10 } = {}) => {
    db.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, featured, recent, plays, rating_sum, rating_count, mature, created_at, updated_at, published_at, shelf) VALUES (?, 'u1', ?, ?, 'live', 0, ?, ?, 50, 0, 0, '', 0, 0, ?, ?)")
      .run(id, id, id.toUpperCase(), featured, recent, T - 30 * DAY, shelf);
  };
  // 10 spotlight winners on main shelf (varying recent scores) + 1 on new shelf (must be excluded) + 1 expired + 1 revoked
  for (let i = 0; i < 10; i++) {
    const id = `spot_${String(i).padStart(2, '0')}`;
    addProj(id, { featured: 1, shelf: 'main', recent: 1000 - i * 50 });
    db.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured, revoked_at) VALUES (?, ?, 'spotlight', 'active', 1, ?, ?, 0, NULL)")
      .run('pr_' + id, id, T - DAY, T + 30 * DAY);
  }
  addProj('spot_new_shelf', { featured: 0, shelf: 'new', recent: 9999 });
  db.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured, revoked_at) VALUES ('pr_new', 'spot_new_shelf', 'spotlight', 'active', 1, ?, ?, 0, NULL)")
    .run(T - DAY, T + 30 * DAY);
  addProj('spot_expired', { featured: 0, shelf: 'main', recent: 9999 });
  db.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured, revoked_at) VALUES ('pr_exp', 'spot_expired', 'spotlight', 'active', 1, ?, ?, 0, NULL)")
    .run(T - 10 * DAY, T - 1000);
  addProj('spot_revoked', { featured: 0, shelf: 'main', recent: 9999 });
  db.sql.prepare("INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured, revoked_at) VALUES ('pr_rev', 'spot_revoked', 'spotlight', 'active', 1, ?, ?, 0, ?)")
    .run(T - DAY, T + 30 * DAY, T - 1000);

  // Over 5 consecutive days (2 slots/day = 10 slots), ALL 10 spotlight winners appear exactly once!
  const lists = await pickLists(db, T);
  assert.equal(lists.featured.length, 10, 'only the 10 active main-shelf spotlight winners are eligible');
  const seen = new Map();
  for (let d = 0; d < 5; d++) {
    const dayStr = new Date(T + d * DAY).toISOString().slice(0, 10);
    const picks = choosePicks(lists, new Set(), dayStr);
    const feat = picks.filter((p) => p.reason === 'featured');
    assert.equal(feat.length, 2, '2-slot featured cap honored');
    for (const f of feat) seen.set(f.id, (seen.get(f.id) || 0) + 1);
  }
  assert.equal(seen.size, 10, 'ranks 3-10 are never starved: every one of the 10 winners gets featured');
  for (const [id, count] of seen) assert.equal(count, 1, `${id} featured evenly`);

  // Add a manually featured game -> it keeps slot 0 every day (never clobbered), while slot 1 rotates across all 10 spotlights over 10 days!
  addProj('manual_1', { featured: 1, shelf: 'main', recent: 5 });
  const listsWithManual = await pickLists(db, T);
  const rotated = new Set();
  for (let d = 0; d < 10; d++) {
    const dayStr = new Date(T + d * DAY).toISOString().slice(0, 10);
    const feat = choosePicks(listsWithManual, new Set(), dayStr).filter((p) => p.reason === 'featured');
    assert.equal(feat.length, 2);
    assert.equal(feat[0].id, 'manual_1', 'manually featured game is never clobbered');
    rotated.add(feat[1].id);
  }
  assert.equal(rotated.size, 10, 'all 10 spotlights still rotate cleanly through the remaining featured slot');

  // Verify ensurePicks persists cleanly across days with DB
  assert.equal(await ensurePicks({ DB: db }, T), 6);
});

