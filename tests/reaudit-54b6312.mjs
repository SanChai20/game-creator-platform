// External re-review at 54b6312 (/mnt/project-files/reaudit-54b6312), R19 and R04: the shared AI budget is taken in one
// statement; a released game's new cover waits when the review cannot run; a changed report drops its old AI rating and a
// late rating of the old words is not written; a phishing or malware report reaches the admins at once; a report review
// never lifts a stronger hiding; a payee the review turned down cannot sell. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const O = await import('../src/originality-check.ts');
const Q = await import('../src/store-quality.ts');
const { requireSeller } = await import('../src/earnings.ts');
const { devOutbox } = await import('../src/mail.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));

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
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const x of list) out.push(await x.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_adm', 'adm@x.test', 'Admin', '', 'admin', 'active', 0)");
  for (let i = 0; i < 4; i++) DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'P', '', 'user', 'active', 0)").run('p' + i, `p${i}@x.test`);
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game G', 'live', 1, 1, 500, 0, 0)");
  return { DB, AI: {}, DEPLOY_DRIVER: 'cloudflare', DEV_MAIL: '1', PUBLIC_ORIGIN: 'https://hearthcade.test' };
}
const project = (env) => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();

test('R19: the shared AI pool gives its last call to one check, whatever runs at once', async () => {
  const env = world(), day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily - 1);
  const got = await Promise.all(Array.from({ length: 100 }, (_, i) => O.aiBudget(env, i % 2 ? 'content_cover' : 'content_review')));
  assert.equal(got.filter(Boolean).length, 1, 'one call left, one check gets it');
  assert.equal(env.DB.sql.prepare("SELECT SUM(calls) AS n FROM ai_usage WHERE day = ? AND purpose LIKE 'content%'").get(day).n, S.content_ai_daily, 'never past the cap');
});

test('R19: a released game\'s new cover is not saved when the review is meant to run and its budget is used up', async () => {
  const env = world(), day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily);
  await assert.rejects(O.guardCover(env, project(env), new Uint8Array([1, 2, 3])), (e) => e.code === 'cover_review_unavailable');
  // where no model is set up (local), the cover is saved and logged as before
  await O.guardCover({ ...env, AI: undefined }, project(env), new Uint8Array([1, 2, 3]));
});

test('R19: a changed report drops its old AI rating, and a late rating of the old words is not written onto the new ones', async () => {
  const env = world(), p = project(env);
  await Q.fileReport(env, S, p, 'p0', 'broken', 'it crashes', 1000);
  env.DB.sql.exec("UPDATE game_reports SET ai_risk = 0.88, ai_severity = 'high' WHERE user_id = 'p0'");
  await Q.fileReport(env, S, p, 'p0', 'other', 'actually it is fine now', 2000);
  const r = env.DB.sql.prepare("SELECT reason, ai_risk, ai_severity FROM game_reports WHERE user_id = 'p0'").get();
  assert.equal(r.reason, 'other'); assert.equal(r.ai_risk, null); assert.equal(r.ai_severity, null);
  const src = readFileSync(new URL('../src/ai-tasks.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function triageGameReport'), src.indexOf('export async function triageGameReport') + 1500);
  assert.match(fn, /WHERE project_id = \? AND user_id = \? AND created_at = \?/, 'the rating is written onto the revision it read');
});

test('R19: the first phishing or malware report on a version reaches the admins at once; later ones and other reasons do not', async () => {
  const env = { ...world(), DEPLOY_DRIVER: 'local' }, p = project(env);
  const urgent = () => devOutbox.filter((m) => m.to === 'adm@x.test' && /Urgent report/.test(m.subject)).length;
  const before = urgent();
  await Q.fileReport(env, S, p, 'p0', 'broken', '', 1000);
  assert.equal(urgent(), before);
  await Q.fileReport(env, S, p, 'p1', 'phishing', 'asks for my bank password', 1001);
  assert.equal(urgent(), before + 1, 'one report is enough');
  await Q.fileReport(env, S, p, 'p2', 'malicious', '', 1002);
  assert.equal(urgent(), before + 1, 'once per version');
});

test('R04: dismissing reports never lifts a hiding for a confirmed finding or a suspended owner; "show it again" lifts only what it may', async () => {
  const env = world(), p = project(env);
  const hidden = () => env.DB.sql.prepare("SELECT hidden_at, hidden_reason FROM projects WHERE id = 'g1'").get();
  env.DB.sql.exec("UPDATE projects SET hidden_at = 5, hidden_reason = 'risk_offplatform' WHERE id = 'g1'");
  await Q.fileReport(env, S, p, 'p0', 'broken', '', 1000);
  await Q.reviewReports(env, 'u_adm', p, 'dismiss', 2000);
  assert.equal(hidden().hidden_reason, 'risk_offplatform', 'dismissed reports leave the finding');
  await Q.reviewReports(env, 'u_adm', p, 'hide', 2001);
  assert.equal(hidden().hidden_reason, 'risk_offplatform', 'upheld reports never weaken it to an admin hiding');
  env.DB.sql.exec("UPDATE projects SET hidden_reason = 'risk_sanctions' WHERE id = 'g1'");
  await Q.reviewReports(env, 'u_adm', p, 'unhide', 2002);
  assert.equal(hidden().hidden_reason, 'risk_sanctions', 'a sanctions hold is never lifted from the report queue');
  env.DB.sql.exec("UPDATE projects SET hidden_reason = 'reports' WHERE id = 'g1'");
  await Q.reviewReports(env, 'u_adm', p, 'dismiss', 2003);
  assert.equal(hidden().hidden_at, null, 'a hiding by reports is lifted as before');
  // a finding confirmed on a game already hidden by reports takes the stronger reason
  const src = readFileSync(new URL('../src/risk-admin.ts', import.meta.url), 'utf8');
  assert.match(src, /hidden_reason = 'risk_offplatform' WHERE id = \? AND \(hidden_at IS NULL OR hidden_reason IN \('reports', 'admin'\)\)/);
  assert.match(src, /hidden_reason = 'risk_sanctions' WHERE owner_id = \? AND \(hidden_at IS NULL OR hidden_reason IN/);
});

test('R04/E07: a payee the review turned down cannot set a price or sell; a review still pending is the owner\'s launch decision', async () => {
  const env = world();
  await assert.rejects(requireSeller(env, 'u_maker'), (e) => e.code === 'seller_setup_required');
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, tax_form_ref, currency, eligibility, submitted_at, updated_at) VALUES ('u_maker', 'Maker', 'individual', 'GB', 'W-8BEN', 'tf_1', 'GBP', 'pending', 1, 1)");
  await requireSeller(env, 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET eligibility = 'rejected'");
  await assert.rejects(requireSeller(env, 'u_maker'), (e) => e.code === 'seller_ineligible');
  const api = readFileSync(new URL('../src/routes/api.ts', import.meta.url), 'utf8');
  assert.match(api, /payout_profiles pp WHERE pp\.user_id = u\.id AND COALESCE\(pp\.eligibility, ''\) != 'rejected'(?: AND COALESCE\(pp\.sanctions_status, ''\) != 'blocked')?\) AS payout_ready/);
});

// ---- daily payment check (baseline 63dac673), low items --------------------------------------------------------------

const E = await import('../src/earnings.ts');
const RA = await import('../src/risk-admin.ts');
const apiSrc = readFileSync(new URL('../src/routes/api.ts', import.meta.url), 'utf8');

test('daily check: a fraud refund Stripe refuses takes the fraud mark off again', async () => {
  const env = { ...world(), STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.invalid' };
  await E.recordPurchase(env, S, { userId: 'p0', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_f', paymentIntent: 'pi_f' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_f'").get().id;
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'charge_already_refunded' } }), { status: 400, headers: { 'stripe-should-retry': 'false' } });
  try { await assert.rejects(RA.refundAsFraud(env, { item: 'game', id }, 'u_adm')); }
  finally { globalThis.fetch = real; }
  const p = env.DB.sql.prepare('SELECT fraud_refund, status FROM purchases WHERE id = ?').get(id);
  assert.equal(p.fraud_refund, 0, 'nothing was refunded, so the sale is not marked as a fraud refund');
  assert.equal(p.status, 'paid');
});

test('daily check: a sale whose risk check failed is checked again on schedule, not held for good', async () => {
  const env = world();
  await E.recordPurchase(env, S, { userId: 'p0', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_r', paymentIntent: 'pi_r' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_r'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET risk_hold = ?, created_at = ? WHERE id = ?').run(E.RISK_PENDING, Date.now() - 3600_000, id);
  assert.equal(await E.retrySaleRisk(env), 1);
  assert.notEqual(env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(id).risk_hold, E.RISK_PENDING, 'the check ran and its outcome replaced the pending hold');
  assert.equal(await E.retrySaleRisk(env), 0, 'nothing left to retry');
});

test('daily check: the blocked-country refund reads the whole and what was refunded in the charge\'s own currency', () => {
  const fn = apiSrc.slice(apiSrc.indexOf('async function blockedRefund'), apiSrc.indexOf('async function blockedRefund') + 4000);
  assert.match(fn, /presentment_currency/, 'the presentment currency is used when it differs');
  assert.match(fn, /presentment_amount/);
  assert.match(fn, /FROM stripe_refunds WHERE payment_intent = \?1 AND COALESCE\(lower\(currency\), \?2\) = \?2/, 'refunds of another currency are not summed in');
});

test('daily check: the Wise webhook ignores test notifications and events of another profile', () => {
  const fn = apiSrc.slice(apiSrc.indexOf("api.post('/wise/webhook'"), apiSrc.indexOf("api.post('/wise/webhook'") + 3000);
  assert.match(fn, /x-test-notification/);
  assert.match(fn, /WISE_PROFILE_ID && profile != null && String\(profile\) !== String\(c\.env\.WISE_PROFILE_ID\)/);
  assert.ok(fn.indexOf('x-test-notification') < fn.indexOf("'balances#update'"), 'checked before any event is acted on');
});

test('daily check: the sale risk retry runs on the schedule', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idx, /job\('sale risk retry', \(\) => retrySaleRisk\(env\)\)/);
});

test('daily check: a sale credited in USD before the switch is taken back in USD, never as pence', async () => {
  const env = world();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('pur_usd', 'p0', 'g1', 'u_maker', 500, 0, 425, 'stripe', 'cs_usd', 'pi_usd', 'paid', 0, 'usd')");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'sale', 425, 'pur_usd', 'Sale', 0, 0, 'usd', 'sale:pur_usd')");
  assert.equal(await E.refundPurchase(env, { paymentIntent: 'pi_usd' }), true);
  const rows = env.DB.sql.prepare("SELECT kind, amount_cents, currency FROM creator_ledger WHERE ref = 'pur_usd' ORDER BY id").all().map((r) => [r.kind, r.amount_cents, r.currency]);
  assert.deepEqual(rows, [['sale', 425, 'usd'], ['refund', -425, 'usd']]);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE currency = 'gbp'").get().n, 0, 'nothing booked in GBP');
});

test('daily check: a Checkout opened before the GBP switch and paid after it alerts the admins that the share is owed', async () => {
  const env = { ...world(), DEPLOY_DRIVER: 'local' };
  const before = devOutbox.length;
  await E.recordPurchase(env, S, { userId: 'p1', projectId: 'g1', ownerId: 'u_maker', title: 'Game G', priceCents: 600, currency: 'usd', provider: 'stripe', providerRef: 'cs_old', paymentIntent: 'pi_old' });
  const mail = devOutbox.slice(before).find((m) => /another currency than GBP/.test(m.subject));
  assert.ok(mail, 'the admins are told');
  assert.equal(mail.to, 'adm@x.test');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = (SELECT id FROM purchases WHERE provider_ref = 'cs_old')").get().n, 0, 'no share is relabelled as pence');
});

test('daily check: a creator license price is free or at least the smallest card payment', async () => {
  const { putSettings } = await import('../src/settings.ts');
  const env = world();
  await assert.rejects(putSettings(env, { license_term_cents: 10 }), /smallest card payment/);
  await assert.rejects(putSettings(env, { license_lifetime_cents: 29 }), /smallest card payment/);
  assert.equal((await putSettings(env, { license_term_cents: 0 })).license_term_cents, 0);
  assert.equal((await putSettings(env, { license_lifetime_cents: 30 })).license_lifetime_cents, 30);
});
