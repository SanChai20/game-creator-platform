// External payment review, 2026-12-13 (progress notes before the final report). Each test reproduces one finding against
// main as it was and holds the fix. Real migrations, in-memory SQLite; Stripe is stubbed. Races are
// reproduced by letting another caller run between a read and the write that depends on it (hook below).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const { settleStripeRefunds } = await import('../src/refunds.ts');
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
  // D1 runs one batch at a time, as one transaction: concurrent batches queue here the same way
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, refund_window_hours: 0 };

async function sale() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 1000, 0, 0)");
  const env = { DB };
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, currency: 'usd', provider: 'stripe', stripeAccount: 'acct_maker', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  return env;
}
const row = (env) => env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
/** What the creator still has of the sale after what was given back (src/earnings.ts refundParts). */
const share = (env) => { const p = row(env); return p.status === 'paid' ? p.net_cents - E.refundParts(p, p.refunded_cents || 0).creator : 0; };
const sales = (env) => env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales;
const dispute = (status, o = {}) => ({ id: 'dp_1', status, amount: 1000, currency: 'usd', payment_intent: 'pi_1', balance_transactions: [], ...o });
const withdrawn = [{ amount: -1000 }];

// ---- S1: refunds while a dispute or inquiry is open ---------------------------------------------------------------
const R = await import('../src/refunds.ts');
const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

/** The first read (first/all) whose SQL matches `re` returns what it read, after `fn` has run: another caller commits
 *  between this caller's read and its write. */
function between(env, re, fn) {
  const prep = env.DB.prepare; let done = false;
  env.DB.prepare = (q) => {
    const s = prep(q);
    if (done || !re.test(q)) return s;
    const wrap = (st) => ({ ...st, bind: (...a) => wrap(st.bind(...a)),
      first: async () => { const v = await st.first(); if (!done) { done = true; await fn(); } return v; },
      all: async () => { const v = await st.all(); if (!done) { done = true; await fn(); } return v; } });
    return wrap(s);
  };
}
const SUMS = /SUM\(amount\), 0\) AS n FROM stripe_refunds/;
const succeeded = (env, id, amount) => R.recordStripeRefund(env, { id, status: 'succeeded', amount, currency: 'usd', payment_intent: 'pi_1' });

// ---- Stripe refunds and disputes ------------------------------------------------------------------------------------

test('two partial refunds ($2, $3) settled at once: the sale ends at $5 and the creator gives back the share of $5', async () => {
  const env = await sale();
  await succeeded(env, 're_a', 200);
  // the first settle reads $2; the second refund succeeds and settles before the first one writes
  between(env, SUMS, async () => { await succeeded(env, 're_b', 300); await settleStripeRefunds(env, 'pi_1'); });
  await settleStripeRefunds(env, 'pi_1');
  assert.equal(row(env).refunded_cents, 500, 'before the fix the stale $2 was written back last');
  assert.equal(share(env), 900 - 450);
});

test('a full refund racing a $4 partial refund gives the whole sale back once', async () => {
  const env = await sale();
  between(env, /SELECT \* FROM purchases WHERE id = \? AND status = 'paid'$/, async () => { assert.equal(await E.partialRefund(env, 'pi_1', 400), true); });
  assert.equal(await E.refundPurchase(env, { id: row(env).id }), true);
  assert.deepEqual([row(env).status, row(env).refunded_cents, share(env), sales(env)], ['refunded', 1000, 0, 0]);
});

test('an inquiry opened while a $10 refund of a $25 sale is being recorded: the creator ends with $13.50, not $4.50', async () => {
  const env = await sale();
  env.DB.sql.exec('UPDATE purchases SET price_cents = 2500, fee_cents = 250, net_cents = 2250');
  between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status IN \('paid', 'dispute_lost'\)/, async () => { assert.equal(await E.applyDispute(env, dispute('warning_needs_response', { amount: 2500 })), 'opened'); });
  assert.equal(await E.partialRefund(env, 'pi_1', 1000), true);
  assert.ok(row(env).dispute_open_at, 'the inquiry stays open');
  assert.equal(await E.applyDispute(env, dispute('warning_closed', { amount: 2500 })), 'won');
  assert.equal(row(env).refunded_cents, 1000);
  assert.equal(share(env), 1350);
});

test('a dispute that read the sale before a partial refund committed keeps that refund, and a loss takes only the rest', async () => {
  const env = await sale();
  between(env, /SELECT \* FROM purchases WHERE payment_intent = \? AND status = 'paid' AND dispute_open_at IS NULL/, async () => { assert.equal(await E.partialRefund(env, 'pi_1', 400), true); });
  assert.equal(await E.applyDispute(env, dispute('needs_response')), 'opened');
  assert.equal(row(env).refunded_cents, 400);
  let lost = null;
  assert.equal(await E.applyDispute(env, dispute('lost'), async (x) => { lost = x; }), 'lost');
  assert.deepEqual([row(env).status, row(env).refunded_cents], ['dispute_lost', 400]);
  assert.equal(lost.share, 1, 'the bank took all of the $6 that was left on the charge');
});

test('refund.failed handled before the refund request was written: the request goes back to an admin, not stuck refunding', async () => {
  const env = await sale();
  const p = row(env);
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rq1', ?, 'u_buyer', 'g1', 'u_maker', 1000, 'pending', 0, 0, 0)").run(p.id);
  const pay = { refund: async () => ({ id: 're_x', status: 'pending', amount: 1000, currency: 'usd' }) };
  between(env, /SELECT status FROM stripe_refunds WHERE id = \?/, () => R.syncRefund(env, { id: 're_x', object: 'refund', status: 'failed', failure_reason: 'expired_or_canceled_card', amount: 1000, currency: 'usd', payment_intent: 'pi_1', metadata: { purchase: p.id } }));
  await assert.rejects(R.settleRefund(env, S, p, 'rq1', 'buyer', pay), /failed/);
  const q = env.DB.sql.prepare("SELECT status, review_reason, stripe_refund_status FROM refund_requests WHERE id = 'rq1'").get();
  assert.equal(q.status, 'pending');
  assert.equal(q.review_reason, 'refund_failed');
  assert.equal(q.stripe_refund_status, 'failed');
  assert.equal(row(env).status, 'paid', 'the buyer keeps the game');
});

test('a duplicate payment given back is refunded only when Stripe says so; a pending refund is recorded and shown pending', async () => {
  const env = await sale();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at, duplicate, currency) VALUES ('pur_dup', 'u_buyer', 'g1', 'u_maker', 1000, 0, 0, 'stripe', 'cs_2', 'pi_2', 'refunded', 0, NULL, 1, 'usd')");
  await R.recordStripeRefund(env, { id: 're_dup', status: 'pending', amount: 1000, currency: 'usd', payment_intent: 'pi_2' });
  await settleStripeRefunds(env, 'pi_2');
  assert.equal(env.DB.sql.prepare("SELECT refunded_at FROM purchases WHERE id = 'pur_dup'").get().refunded_at, null);
  await R.syncRefund(env, { id: 're_dup', object: 'refund', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: 'pi_2' });
  assert.ok(env.DB.sql.prepare("SELECT refunded_at FROM purchases WHERE id = 'pur_dup'").get().refunded_at > 0);
  const api = readApiSources();
  assert.match(api, /const doneAt = pi \? await giveBackDuplicate\(env, pi, session, m\.user_id, account\) : null;/, 'every duplicate records its refund');
  assert.doesNotMatch(api, /await refundDuplicate\(env, pi, session\.id, account\);\n/, 'no duplicate is marked refunded without its refund recorded');
});

test('two checkouts for the same item at once: the second waits for the first instead of opening a second session', () => {
  const api = readApiSources();
  const body = api.slice(api.indexOf('async function checkout('), api.indexOf('export async function blockedRefund('));
  assert.match(body, /await acquire\(c\.env, `checkout:\$\{u\.id\}:\$\{saleKind\}:/);
  assert.ok(body.indexOf('await acquire(') < body.indexOf('const prev ='), 'the lease is taken before the open session is looked up');
  assert.match(body, /finally\s*\{\s*await release\(c\.env, slot\)/);
});

test('a seller barred by a finding: nothing more is sold, and a payment that arrives late is refunded, not fulfilled', () => {
  const api = readApiSources();
  assert.match(api, /const ready =\s*!!o && isAccountId\(o\.stripe_account\) && !saleStopped\(o\.hidden_reason, o\.finding_level\) && !\(await sellerBlock\(env, o\.owner_id\)\);/, 'checkout refuses the seller');
  const b = api.slice(api.indexOf('export async function blockedRefund('), api.indexOf('export async function applySession('));
  assert.match(b, /await sellerBarred\(env, order\.owner_id\)/);
  const rs = api.slice(api.indexOf('async function recordSession('));
  assert.ok(rs.indexOf('await blockedRefund(') < rs.indexOf('recordPurchase('), 'checked before anything is granted or credited');
});

// ---- settings ---------------------------------------------------------------------------------------------------------

test('a commission change from 8% to 12% is refused when the past-sales look-up times out, not applied', async () => {
  const env = await sale();
  const ST = await import('../src/settings.ts');
  await ST.putSettings(env, { platform_fee_percent: 8 });
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, currency, list_cents, amount_cents, commission_bps, fee_policy, platform_cents, creator_cents, status, created_at) VALUES ('o1', 'u_buyer', 'game', 'usd', 1000, 1000, 800, 'connect-1', 80, 920, 'paid', 0)");
  await assert.rejects(ST.putSettings(env, { platform_fee_percent: 12 }), /notice/, 'refused when the look-up answers');
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => /FROM orders WHERE status != 'open'/.test(q) ? { first: async () => { throw new Error('D1_ERROR: timeout'); } } : prep(q);
  await assert.rejects(ST.putSettings(env, { platform_fee_percent: 12 }), (e) => e.code === 'commission_check_failed');
  env.DB.prepare = prep;
  assert.equal((await ST.getSettings(env, true)).platform_fee_percent, 8);
});

// ---- queries and recovery --------------------------------------------------------------------------------------------

test('a buyer with 101 games: the refund state query binds at most 100 parameters (D1\'s limit)', async () => {
  const env = await sale();
  const list = [];
  for (let i = 0; i < 101; i++) {
    env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, 'u_maker', ?, 'G', 'live', 1000, 0, 0)").run('gx' + i, 'gx' + i);
    list.push({ id: 'px' + i, user_id: 'u_buyer', project_id: 'gx' + i, owner_id: 'u_maker', price_cents: 1000, fee_cents: 150, net_cents: 850, provider: 'stripe', payment_intent: 'pi_x' + i, status: 'paid', created_at: Date.now() });
  }
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => { const s = prep(q), wrap = (st) => ({ ...st, bind: (...a) => { if (a.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${a.length})`); return wrap(st.bind(...a)); } }); return wrap(s); };
  const states = await R.refundStates(env, { refund_window_hours: 24, refund_max_play_minutes: 10 }, 'u_buyer', list);
  assert.equal(states.size, 101);
});

test('a Worker stopped right after a refund was booked: the buyer\'s open session is already ended', async () => {
  const env = await sale();
  const t = Date.now();
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, user_id, env, kind, started_at, last_beat_at) VALUES ('pl1', 'g1', 1, 'u_buyer', 'live', 'player', ?, ?)").run(t - 60000, t);
  // the stop: everything after the refund's own write fails
  const prep = env.DB.prepare;
  env.DB.prepare = (q) => /^SELECT 1 FROM purchases WHERE user_id = \? AND project_id = \? AND status = 'paid'$/.test(q) ? { bind: () => ({ first: async () => { throw new Error('worker stopped'); } }) } : prep(q);
  await assert.rejects(E.refundPurchase(env, { id: row(env).id }), /worker stopped/);
  env.DB.prepare = prep;
  assert.equal(row(env).status, 'refunded');
  assert.equal(env.DB.sql.prepare("SELECT login_id FROM plays WHERE id = 'pl1'").get().login_id, 'revoked');
});

// ---- who can sell a paid game: an open selling account; only hard account and risk stops ------------------------------
test('selling needs an open selling account; a suspended account, an L4 finding and a review pause stop sales', async () => {
  const env = await sale();
  const refused = (code) => assert.rejects(E.requireSeller(env, 'u_maker'), (e) => e.code === code, code);
  await refused('seller_setup_required');
  // opened, but Stripe still waits for something: not yet
  env.DB.sql.exec("UPDATE users SET stripe_account = 'acct_maker', stripe_country = 'GB' WHERE id = 'u_maker'");
  await refused('seller_setup_required');
  env.DB.sql.exec("UPDATE users SET stripe_charges_enabled = 1 WHERE id = 'u_maker'");
  await E.requireSeller(env, 'u_maker');
  // an L4 risk finding stops sales for good; L3 pauses new ones while the platform reviews
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level_since, finding_level, updated_at) VALUES ('u_maker', 1, 4, 1)");
  await refused('seller_barred');
  env.DB.sql.exec("UPDATE risk_cases SET finding_level = 3 WHERE creator_id = 'u_maker'");
  await refused('selling_paused');
  env.DB.sql.exec("UPDATE risk_cases SET finding_level = 2 WHERE creator_id = 'u_maker'");
  await E.requireSeller(env, 'u_maker');
  // suspended account stops sales
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'");
  await refused('account_suspended');
});

test('a paid game release gate, checkout and store check the seller; a late payment is given back only for an L4 finding', async () => {
  const gate = src('release-gate.ts');
  assert.match(gate, /id: 'seller'.*modes: \['publish', 'rollback', 'restore'\], waivable: false/);
  assert.match(gate, /p\.price_cents > 0 \? await sellerBlock\(env, p\.owner_id\) : null/);
  const api = readApiSources();
  // a suspended creator: no new checkout opens (sellerOf), but a late payment of one already open is fulfilled; only an L4
  // finding gives it back
  assert.match(api, /async function sellerBarred[\s\S]{0,200}finding_level >= 4/);
  assert.doesNotMatch(api.slice(api.indexOf('async function sellerBarred'), api.indexOf('async function applySession')), /status != 'active'|suspended/);
});

// ---- owner decisions, 2026-12-13: unlisting and takedowns -----------------------------------------------------------
test('a creator may take a bought game offline: it stops being sold, and its buyers keep playing it', async () => {
  const TD = await import('../src/takedown.ts');
  const env = await sale();
  const game = () => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  env.DB.sql.exec("UPDATE projects SET live_version = 1");
  await TD.takeOffline(env, game(), 'console');
  assert.deepEqual([game().status, game().owners_only], ['offline', 1], 'bought: buyers keep it');
  const api = readApiSources();
  assert.match(api, /async function ownersOnly[\s\S]{0,200}p\.status === 'offline' && !!p\.owners_only && !!p\.live_version && !p\.copyright_hold && !!u && \(u\.id === p\.owner_id \|\| u\.role === 'admin' \|\| await owns\(env, u\.id, p\.id\)\)/);
  assert.match(api, /if \(!p\.live_version \|\| \(p\.status !== 'live' && !\(await ownersOnly\(c\.env, p, c\.get\('user'\)\)\)\)\)[\s\S]{0,20}throw new AppError\(409, 'This game is offline\.'/);
  assert.match(api, /api\.post\('\/games\/:slug\/buy'[\s\S]{0,250}if \(p\.status !== 'live'\) throw new AppError\(409, 'This game is offline\.'/, 'buying stays closed');
  assert.match(src('deploy.ts'), /\(p\.status = 'live' OR \(p\.status = 'offline' AND p\.owners_only = 1\)\)/);
  assert.match(src('copyright.ts'), /owners_only = 0[\s\S]{0,300}p\.status === 'offline' && p\.owners_only\)\) await undeployGame/);
  // nobody bought it: taken down
  env.DB.sql.exec("UPDATE purchases SET status = 'refunded'"); env.DB.sql.exec("UPDATE projects SET status = 'live'");
  await TD.takeOffline(env, game(), 'console');
  assert.deepEqual([game().status, game().owners_only], ['offline', 0]);
});

test('violation categories (owner decision 2026-12-13): serious removes, buyer harm takes offline, both refund 60 days; minor refunds nothing', async () => {
  const TD = await import('../src/takedown.ts');
  assert.deepEqual(Object.entries(TD.VIOLATIONS).map(([k, v]) => [k, v.severity]), [['illegal', 'serious'], ['infringing', 'serious'], ['fraud', 'serious'], ['malware', 'serious'], ['hate', 'serious'],
    ['undeclared_mature', 'buyer_harm'], ['misleading', 'buyer_harm'], ['broken', 'buyer_harm'], ['offplatform_money', 'buyer_harm'], ['minor', 'minor']]);
  const run = async (cat) => {
    const env = await sale();
    env.DB.sql.exec("UPDATE projects SET live_version = 2");
    const p = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
    await TD.takedownGame(env, p, cat, 'checked', 'admin', 1_000_000_000_000);
    return env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  };
  let g = await run('fraud');
  assert.deepEqual([g.status, g.removal_refunds, g.removal_refund_since], ['removed', 1, 1_000_000_000_000 - 60 * 86400000]);
  g = await run('misleading');
  assert.deepEqual([g.status, g.owners_only, g.violation_version, g.removal_refunds], ['offline', 1, 2, 1], 'offline until a newer version; recent buyers refunded; older ones keep playing');
  g = await run('minor');
  assert.deepEqual([g.status, g.violation_version, g.removal_refunds], ['offline', 2, 0]);
  // a content finding needs a category; sexualised minors is always illegal content
  const ra = src('risk-admin.ts');
  assert.match(ra, /f === 'minors' \? 'illegal' : isCategory\(category\) \? category : null/);
});

test('a takedown never refunds a suspended buyer', async () => {
  assert.match(src('refunds.ts'), /g3\.takedown_category IS NOT NULL\) AND EXISTS \(SELECT 1 FROM users bu WHERE bu\.id = COALESCE\(p\.gifted_by, p\.user_id\) AND bu\.status = 'suspended'\)/);
});
