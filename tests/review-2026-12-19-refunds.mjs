// Review of 2026-12-19, area B (checkout, refunds, takedown holds, ledger) and the removed-game cleanup (D4/E7).
// Over the real modules and every migration (tests/audit-harness.mjs); no network: fetch throws, Stripe is a local stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, d1 } from './audit-harness.mjs';

globalThis.fetch = async (u) => { throw new Error('no network in tests: ' + String(u?.url || u).slice(0, 80)); };
console.warn = () => {};
const quiet = console.log; console.log = (...a) => { if (!/^\[dev mail\]|^money alert/.test(String(a[0]))) quiet(...a); };
console.error = () => {};

const E = await load('src/earnings.ts');
const R = await load('src/refunds.ts');
const P = await load('src/payouts.ts');
const RA = await load('src/risk-admin.ts');
const TD = await load('src/takedown.ts');
const C = await load('src/cleanup.ts');
const { SETTING_DEFS, putSettings } = await load('src/settings.ts');
const S = { ...Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v])), gbp_prices_confirmed: true, min_paid_price_cents: 100, paid_games_enabled: true };
const DAY = 86400000, T = Date.now();

async function world() {
  const DB = d1();
  DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
    ('u_maker','m@x.test','Maker','','user','active',0),('u_buyer','b@x.test','Buyer','','user','active',0),
    ('u_friend','f@x.test','Friend','','user','active',0),('u_other','o@x.test','Other','','user','active',0),('u_admin','a@x.test','Admin','','admin','active',0);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1','u_maker','g1','Game One','live',1000,0,0);`);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test', SESSION_SECRET: 'sec_review_b_123456', DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' };
  await putSettings(env, S);
  return { env, sql: DB.sql };
}
/** a paid sale through recordPurchase, its risk check finished as the job would, `ageDays` old */
async function buy(env, pi, o = {}) {
  await E.recordPurchase(env, S, { userId: o.user || 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi, giftedBy: o.giftedBy });
  const sql = env.DB.sql, p = sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
  sql.prepare("UPDATE purchases SET risk_hold = NULL WHERE id = ? AND risk_hold IN ('risk check pending','charge risk check pending')").run(p.id);
  sql.prepare('UPDATE creator_ledger SET evidence_hold = 0 WHERE ref = ?').run(p.id);
  if (o.ageDays) {
    const t = T - o.ageDays * DAY;
    sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(t, p.id);
    sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ? WHERE ref = ?').run(t, t + 14 * DAY, p.id);
  }
  return sql.prepare('SELECT * FROM purchases WHERE id = ?').get(p.id);
}
const pay = { async refund(pi, pid) { return { id: 're_' + pid, status: 'succeeded', amount: 1000, currency: 'gbp' }; } };
const game = (sql) => sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
const sale = (sql, id) => sql.prepare('SELECT * FROM purchases WHERE id = ?').get(id);
const hold = (env) => (o, g, why) => RA.holdGameEarnings(env, o, g, why);
const balance = (env, at) => P.balanceOf(env, 'u_maker', at);
function bucket(keys) {
  const objs = new Set(keys);
  return { objs, list: async ({ prefix }) => ({ objects: [...objs].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }), delete: async (ks) => { for (const k of [].concat(ks)) objs.delete(k); } };
}

// ---- D4 / E7: the daily cleanup of removed games -------------------------------------------------------------------

test('D4/E7: the removed-game cleanup keeps every refund request, so an open one still holds its earnings', async () => {
  const { env, sql } = await world();
  const s1 = await buy(env, 'pi_open', { ageDays: 50 }), s2 = await buy(env, 'pi_gift', { user: 'u_friend', giftedBy: 'u_other', ageDays: 50 });
  sql.prepare("UPDATE projects SET status = 'removed', updated_at = ? WHERE id = 'g1'").run(T - 31 * DAY);
  sql.prepare("UPDATE purchases SET status = 'refunded', refunded_cents = 1000, refunded_at = ? WHERE id = ?").run(T - 40 * DAY, s2.id);
  sql.prepare('DELETE FROM creator_ledger WHERE ref = ?').run(s2.id);   // (its refund took the share back)
  for (const [id, p, st] of [['rr_open', s1, 'pending'], ['rr_gift', s2, 'refunded']])
    sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, origin) VALUES (?, ?, ?, 'g1', 'u_maker', 1000, ?, 0, ?, ?, 'removal')").run(id, p.id, p.user_id, st, p.created_at, T - 31 * DAY);
  const before = await balance(env);
  env.FILES = bucket(['v/g1/1/index.html']);
  assert.deepEqual(await C.purgeRemovedGameData(env), ['g1']);
  assert.deepEqual(sql.prepare('SELECT id, status FROM refund_requests ORDER BY id').all().map((r) => `${r.id} ${r.status}`), ['rr_gift refunded', 'rr_open pending']);
  const after = await balance(env);
  assert.equal(after.available, before.available, 'the open refund still holds its sale');
  assert.equal(after.available, 0);
});

test('D4/E7: a game removed for a violation keeps its files for a year; any other removed game loses them after 30 days', async () => {
  const { env, sql } = await world();
  sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2','u_maker','g2','Two','removed',0,0,0)");
  sql.prepare("UPDATE projects SET status = 'removed', takedown_category = 'infringing', takedown_at = ?, updated_at = ? WHERE id = 'g1'").run(T - 31 * DAY, T - 31 * DAY);
  sql.prepare("UPDATE projects SET updated_at = ? WHERE id = 'g2'").run(T - 31 * DAY);
  env.FILES = bucket(['v/g1/1/index.html', 'covers/g1-a.png', 'v/g2/1/index.html', 'covers/g2-a.png']);
  assert.deepEqual((await C.purgeRemovedGameData(env)).sort(), ['g1', 'g2']);
  assert.deepEqual([...env.FILES.objs].sort(), ['covers/g1-a.png', 'v/g1/1/index.html'], 'the violation\'s files stay');
  assert.deepEqual(await C.purgeRemovedGameData(env), [], 'nothing more to do this year');
  // a year on
  sql.prepare("UPDATE projects SET updated_at = ?, data_purged_at = ? WHERE id = 'g1'").run(T - 366 * DAY, T - 335 * DAY);
  assert.deepEqual(await C.purgeRemovedGameData(env), ['g1']);
  assert.deepEqual([...env.FILES.objs], []);
  assert.ok(game(sql).files_purged_at > 0);
  assert.deepEqual(await C.purgeRemovedGameData(env), [], 'done once');
});

// ---- B1: restoring a game removed for a violation lifts its takedown -----------------------------------------------

test('B1: an admin restore of a game taken down by mistake gives the creator their earnings back', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { user: 'u_friend', ageDays: 90 }), b = await buy(env, 'pi_b', { ageDays: 30 });
  sql.prepare("UPDATE purchases SET risk_hold = 'early fraud warning issfr_1' WHERE id = ?").run(b.id);
  await TD.takedownGame(env, game(sql), 'infringing', 'a copyright notice', 'admin', hold(env));
  assert.equal((await balance(env)).available, 0);
  // the notice was not valid: the admin restores the game (src/routes/admin.ts, action 'restore')
  sql.prepare("UPDATE projects SET status = ?, removed_reason = NULL, deleted_at = NULL, removal_refunds = 0, removal_refund_since = NULL, owners_only = 0 WHERE id = ?").run('offline', 'g1');
  assert.equal(await E.liftTakedown(env, 'g1'), 2);
  const g = game(sql);
  assert.equal(g.takedown_category, null); assert.equal(g.takedown_at, null); assert.equal(g.takedown_held_at, null);
  assert.equal(sale(sql, a.id).risk_hold, 'resolved: takedown withdrawn, game restored');
  assert.equal(sale(sql, b.id).risk_hold, 'early fraud warning issfr_1', 'the hold it was placed over comes back');
  const bal = await balance(env);
  assert.equal(bal.available, 850, 'the sale held only by the takedown is free again');
  assert.equal(await P.releaseRiskHold(env, 'game', b.id, 'reviewed'), true, 'the earlier hold can be released by an admin again');
  assert.equal((await balance(env)).available, 1700);
  assert.equal(await R.removalRefunds(env, pay), 0, 'nobody is refunded');
});

test('B1: the admin restore route lifts the takedown', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/routes/admin.ts', import.meta.url), 'utf8');
  const restore = src.slice(src.indexOf("b.action === 'restore'"), src.indexOf("b.action === 'restore'") + 800);
  assert.match(restore, /liftTakedown\(c\.env, p\.id\)/);
});

// ---- B2: removing a game that was taken down before ----------------------------------------------------------------

test('B2: a game taken down once, sold again and then removed refunds its new buyers too', async () => {
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'broken', 'a sold feature did not work', 'admin', hold(env), T - 100 * DAY);
  await R.removalRefunds(env, pay);
  sql.exec("UPDATE projects SET status = 'live', owners_only = 0 WHERE id = 'g1'");   // the fixed version went live
  const a = await buy(env, 'pi_a', { ageDays: 10 }), b = await buy(env, 'pi_b', { user: 'u_friend', ageDays: 40 });
  await TD.markRemoved(env, 'g1', 'Removed by the platform', 1);
  let n = 0; for (let i = 0; i < 3; i++) n += await R.removalRefunds(env, pay);
  assert.equal(n, 2);
  assert.equal(sale(sql, a.id).status, 'refunded'); assert.equal(sale(sql, b.id).status, 'refunded');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false);
  assert.equal(game(sql).removal_refunds, 0);
  assert.equal(game(sql).takedown_category, 'broken', 'the takedown stays on record');
});

test('B2: removing without refunds, or removing a game already removed, leaves the takedown window as it was', async () => {
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env), T - 10 * DAY);
  const before = game(sql);
  await TD.markRemoved(env, 'g1', 'again', 1);
  assert.equal(game(sql).removal_refund_since, before.removal_refund_since);
  assert.equal(game(sql).takedown_at, before.takedown_at);
  sql.exec("UPDATE projects SET status = 'offline' WHERE id = 'g1'");
  await TD.markRemoved(env, 'g1', 'creator asked', 0);
  assert.equal(game(sql).removal_refund_since, before.removal_refund_since);
  assert.equal(game(sql).removal_refunds, 0);
});

// ---- B3: a second takedown refunds its own last 60 days ------------------------------------------------------------

test('B3: a second takedown, months after the first one finished, refunds only the last 60 days', async () => {
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'broken', 'a sold feature did not work', 'admin', hold(env), T - 200 * DAY);
  await R.removalRefunds(env, pay);
  sql.exec("UPDATE projects SET status = 'live', owners_only = 0 WHERE id = 'g1'");
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_150','1@x.test','B150','','user','active',0),('u_90','2@x.test','B90','','user','active',0),('u_10','3@x.test','B10','','user','active',0)");
  const s150 = await buy(env, 'pi_150', { user: 'u_150', ageDays: 150 }), s90 = await buy(env, 'pi_90', { user: 'u_90', ageDays: 90 }), s10 = await buy(env, 'pi_10', { user: 'u_10', ageDays: 10 });
  const out = await TD.takedownGame(env, game(sql), 'misleading', 'listing does not match', 'admin', hold(env), T);
  assert.equal(Math.round((T - out.refunded_from) / DAY), 60);
  assert.equal(await R.removalRefunds(env, pay), 1);
  await R.removalRefunds(env, pay);
  assert.deepEqual([s150, s90, s10].map((x) => sale(sql, x.id).status), ['paid', 'paid', 'refunded']);
  const b = await balance(env, T + 30 * DAY);
  assert.equal(b.total, 1700); assert.equal(b.available, 1700, 'the sales outside the window are released');
});

test('B3: a takedown while an earlier one is still refunding keeps the earlier start', async () => {
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'broken', 'x', 'admin', hold(env), T - 10 * DAY);
  const first = game(sql).removal_refund_since;
  const out = await TD.takedownGame(env, game(sql), 'fraud', 'y', 'admin', hold(env), T);
  assert.equal(out.refunded_from, first);
});

// ---- B4: a takedown from Admin > Risk releases what is outside its window -----------------------------------------

test('B4: a takedown from a confirmed content finding releases the sales outside its window once refunds are done', async () => {
  const { env, sql } = await world();
  const old = await buy(env, 'pi_old', { user: 'u_friend', ageDays: 90 }), recent = await buy(env, 'pi_new', { ageDays: 30 });
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'misleading', note: 'listing does not match the game' });
  assert.match(sale(sql, old.id).risk_hold, /^takedown: misleading \(risk finding: content_first\)/);
  await R.removalRefunds(env, pay); await R.removalRefunds(env, pay);
  assert.equal(sale(sql, recent.id).status, 'refunded');
  assert.equal(sale(sql, old.id).risk_hold, 'resolved: takedown refunds done');
  const b = await balance(env);
  assert.equal(b.total, 850); assert.equal(b.available, 850); assert.equal(b.held, 0);
});

// ---- B5: a sale a takedown never refunds (suspended buyer) goes to the creator once the refunds are done -------------

test('B5: a takedown sale bought by a suspended account is released to the creator when the refunds are done', async () => {
  const { env, sql } = await world();
  const w = await buy(env, 'pi_w', { user: 'u_friend', ageDays: 20 }), ok = await buy(env, 'pi_ok', { ageDays: 10 });
  const gift = await buy(env, 'pi_gift', { user: 'u_other', giftedBy: 'u_friend', ageDays: 5 });
  sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_friend'");
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env));
  assert.equal(sale(sql, w.id).risk_hold, 'takedown: fraud');
  assert.equal(await E.releaseTakedownHold(env, 'g1'), 0, 'not while the refunds are running');
  await R.removalRefunds(env, pay); await R.removalRefunds(env, pay);
  assert.equal(game(sql).removal_refunds, 0);
  assert.equal(sale(sql, ok.id).status, 'refunded');
  for (const x of [w, gift]) {
    assert.equal(sale(sql, x.id).status, 'paid', 'a suspended buyer is not refunded');
    assert.equal(sale(sql, x.id).risk_hold, 'resolved: takedown refunds done');
  }
  const b = await balance(env, T + 30 * DAY);
  assert.equal(b.total, 1700); assert.equal(b.available, 1700); assert.equal(b.held, 0);
});

test('B5: the scheduled sweep releases such a sale when the release did not run as the refunds finished', async () => {
  const { env, sql } = await world();
  const w = await buy(env, 'pi_w', { user: 'u_friend', ageDays: 20 });
  sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_friend'");
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env));
  sql.exec("UPDATE projects SET removal_refunds = 0 WHERE id = 'g1'");   // the job stopped right after finishing the game
  await R.removalRefunds(env, pay);
  assert.equal(sale(sql, w.id).risk_hold, 'resolved: takedown refunds done');
});

// ---- B6: a slow payment that already failed or succeeded does not hold a code again --------------------------------

test('B6: a late completed(unpaid) event after the payment failed or succeeded does not hold the code for 14 days', async () => {
  const { processStripeEvent } = await load('src/routes/api.ts');
  const CP = await load('src/coupons.js');
  for (const end of ['failed', 'succeeded']) {
    const { env, sql } = await world();
    const p = { id: 'g1', status: 'live', price_cents: 1000 };
    const cp = await CP.createDiscount(env.DB, p, { code: 'ONEUSE', percent_off: 50, max_uses: 1 });
    await CP.checkDiscount(env.DB, 'ONEUSE', p, 'u_buyer', T, true);
    await CP.holdFor(env.DB, cp.id, 'u_buyer', 'cs_b').run();
    sql.exec("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, session_id, status, created_at) VALUES ('ord_b', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 'gbp', 1000, 500, 1500, 'v7.3', 75, 425, 'cs_b', 'open', 0)");
    const sess = { id: 'cs_b', object: 'checkout.session', status: 'complete', payment_intent: 'pi_b', client_reference_id: 'u_buyer', amount_total: 500, amount_subtotal: 500, currency: 'gbp', customer_details: { address: { country: 'GB' } }, metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', coupon_id: cp.id, order_id: 'ord_b' } };
    const saved = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ data: [] });
    try {
      if (end === 'failed') await processStripeEvent(env, { id: 'evt_end', type: 'checkout.session.async_payment_failed', created: 2, data: { object: { ...sess, payment_status: 'unpaid' } } });
      else await processStripeEvent(env, { id: 'evt_end', type: 'checkout.session.async_payment_succeeded', created: 2, data: { object: { ...sess, payment_status: 'paid' } } });
      assert.notEqual(sql.prepare("SELECT status FROM orders WHERE id = 'ord_b'").get().status, 'open', end);
      await processStripeEvent(env, { id: 'evt_done', type: 'checkout.session.completed', created: 1, data: { object: { ...sess, payment_status: 'unpaid' } } });
    } finally { globalThis.fetch = saved; }
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM coupon_holds').get().n, 0, `no hold after the payment ${end}`);
  }
});

test('B6: a completed(unpaid) event on an open order still holds the code while the payment is on its way', async () => {
  const { processStripeEvent } = await load('src/routes/api.ts');
  const CP = await load('src/coupons.js');
  const { env, sql } = await world();
  const p = { id: 'g1', status: 'live', price_cents: 1000 };
  const cp = await CP.createDiscount(env.DB, p, { code: 'ONEUSE', percent_off: 50, max_uses: 1 });
  sql.exec("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, session_id, status, created_at) VALUES ('ord_b', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 'gbp', 1000, 500, 1500, 'v7.3', 75, 425, 'cs_b', 'open', 0)");
  const sess = { id: 'cs_b', object: 'checkout.session', status: 'complete', payment_status: 'unpaid', payment_intent: 'pi_b', client_reference_id: 'u_buyer', amount_total: 500, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', coupon_id: cp.id, order_id: 'ord_b' } };
  const saved = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ data: [] });
  try { await processStripeEvent(env, { id: 'evt_done', type: 'checkout.session.completed', created: 1, data: { object: sess } }); }
  finally { globalThis.fetch = saved; }
  const h = sql.prepare('SELECT * FROM coupon_holds').all();
  assert.equal(h.length, 1); assert.ok(h[0].expires_at > T + 13 * DAY);
  // and the success page goes through the same check
  const src = (await import('node:fs')).readFileSync(new URL('../src/services/orders.ts', import.meta.url), 'utf8');
  assert.equal(src.match(/holdForSlowSession\(env, /g).length, 2);
});

// ---- B8: the undisputed rest of a partial chargeback lost inside a takedown's window --------------------------------

async function partialLossInTakedown(payParts) {
  const { env, sql } = await world();
  const old = await buy(env, 'pi_old', { user: 'u_friend', ageDays: 90 }), d = await buy(env, 'pi_d', { ageDays: 20 });
  const dp = { id: 'dp_1', status: 'needs_response', amount: 400, currency: 'gbp', reason: 'general', payment_intent: 'pi_d', balance_transactions: [{ id: 'txn_w', amount: -400, currency: 'gbp' }] };
  await E.applyDispute(env, dp);
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env));
  const calls = [];
  const p = { ...pay, ...(payParts ? { async refundPart(pi, pid, amount, attempt) { calls.push({ pi, pid, amount, attempt }); return payParts(pi, pid, amount, attempt); } } : {}) };
  await R.removalRefunds(env, p);
  await E.applyDispute(env, { ...dp, status: 'lost' });
  assert.equal(sale(sql, d.id).status, 'dispute_lost');
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), true, 'the buyer kept a no-charge copy');
  for (let i = 0; i < 3; i++) { await R.removalRefunds(env, p); sql.exec('UPDATE purchases SET refund_job_retry_at = NULL'); }
  return { env, sql, old, d, calls };
}

test('B8: the takedown refunds the undisputed rest of a partial chargeback lost, takes the copy back, and finishes', async () => {
  const { env, sql, old, d, calls } = await partialLossInTakedown(async (pi, pid, amount) => ({ id: 're_rest_' + pid, status: 'succeeded', amount, currency: 'gbp', payment_intent: pi }));
  assert.deepEqual(calls.map((c) => [c.pi, c.amount, c.attempt]), [['pi_d', 600, 1]], 'once, for the £6 not taken back by the chargeback');
  assert.equal(sale(sql, d.id).refunded_cents, 600);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'the no-charge copy is taken back');
  assert.equal(sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?").get(d.id).n, 0, 'the creator keeps nothing of it');
  assert.equal(game(sql).removal_refunds, 0, 'the job finishes');
  assert.equal(sale(sql, old.id).risk_hold, 'resolved: takedown refunds done');
});

test('B8: a rest refund Stripe refuses is set aside for an admin and the job still finishes', async () => {
  const { sql, d, calls } = await partialLossInTakedown(async () => { const e = new Error('refused'); e.code = 'stripe_error'; throw e; });
  assert.equal(calls.length, 1, 'not sent again');
  assert.equal(sale(sql, d.id).refund_job_attempts, R.REFUND_JOB_TRIES);
  assert.equal(game(sql).removal_refunds, 0);
});

// ---- B7: rare refund and dispute orders after a partial chargeback was lost ----------------------------------------

async function walk(steps, alerts) {
  const { env, sql } = await world();
  env.ADMIN_EMAILS = 'boss@x.test';
  const p = await buy(env, 'pi_w'), refunds = new Map(); let d = null;
  const sync = async () => {
    for (const r of refunds.values()) await R.recordStripeRefund(env, { ...r, payment_intent: 'pi_w' }, 'stripe');
    await R.settleStripeRefunds(env, 'pi_w');
    if (d) await E.applyDispute(env, { ...d, payment_intent: 'pi_w', balance_transactions: [...d.bts] });
    await R.settleStripeRefunds(env, 'pi_w');
  };
  for (const [what, a, b] of steps) {
    if (what === 'dispute') d = { id: 'dp_w', status: 'needs_response', amount: a, currency: 'gbp', reason: 'general', bts: [{ id: 'txn_w', amount: -a, currency: 'gbp' }] };
    else if (what === 'lost') d.status = 'lost';
    else if (what === 'won') { d.status = 'won'; d.bts.push({ id: 'txn_r', amount: d.amount, currency: 'gbp' }); }
    else if (what === 'refund') refunds.set(a, { id: `re_${a}`, amount: b, currency: 'gbp', status: 'succeeded' });
    else if (what === 'fail') refunds.get(a).status = 'failed';
    await sync();
  }
  return { env, sql, p };
}

test('B7: a refund that took the no-charge copy back and then failed gives the copy back', async () => {
  const { env } = await walk([['dispute', 400], ['lost'], ['refund', 'a', 600]]);
  assert.equal(await E.owns(env, 'u_buyer', 'g1'), false, 'the whole price back: the copy was taken back');
  const { env: env2, sql: sql2, p: p2 } = await walk([['dispute', 400], ['lost'], ['refund', 'a', 600], ['fail', 'a']]);
  assert.equal(sale(sql2, p2.id).refunded_cents, 0);
  assert.equal(await E.owns(env2, 'u_buyer', 'g1'), true, 'the buyer paid £6 net: they keep the copy, as the partial loss decided');
  assert.equal(sql2.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?").get(p2.id).n, 510);
});

test('B7: a lost chargeback reversed on a sale with refunds alerts the admins to check the share', async () => {
  const alerts = [], warn = console.warn;
  console.warn = (...a) => { if (a[0] === 'money alert') alerts.push(String(a[1])); };
  try {
    await walk([['dispute', 484], ['refund', 'a', 31], ['lost'], ['refund', 'b', 485], ['won']]);
    assert.ok(alerts.includes('a lost chargeback was reversed on a sale with refunds'), alerts.join('; '));
    alerts.length = 0;
    await walk([['dispute', 400], ['lost'], ['won']]);
    assert.ok(!alerts.includes('a lost chargeback was reversed on a sale with refunds'), 'no refunds: nothing to check');
  } finally { console.warn = warn; }
});
