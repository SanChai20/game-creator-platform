// Takedown holds, 2026-12-21: GitHub #678(a) (a later takedown released a sale the first one was due to refund), the
// lost-chargeback release gap, and the risk penalty (owner decision, sanchai 2026-12-21: earnings held by a takedown after
// a confirmed risk finding are released 80% to the creator, 20% kept by the platform).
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
const { SETTING_DEFS, putSettings } = await load('src/settings.ts');
const S = { ...Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v])), gbp_prices_confirmed: true, min_paid_price_cents: 100, paid_games_enabled: true };
const DAY = 86400000, T = Date.now();

async function world() {
  const DB = d1();
  DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
    ('u_maker','m@x.test','Maker','','user','active',0),('u_buyer','b@x.test','Buyer','','user','active',0),
    ('u_friend','f@x.test','Friend','','user','active',0),('u_other','o@x.test','Other','','user','active',0),('u_admin','a@x.test','Admin','','admin','active',0);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1','u_maker','g1','Game One','live',1000,0,0);`);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test', SESSION_SECRET: 'sec_review_td_123456', DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' };
  await putSettings(env, S);
  return { env, sql: DB.sql };
}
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
const balance = (env, at = T + 30 * DAY) => P.balanceOf(env, 'u_maker', at);
const penalties = (sql) => sql.prepare("SELECT ref, amount_cents, event_key FROM creator_ledger WHERE kind = 'risk_penalty' ORDER BY ref").all();
const unbalanced = (sql) => sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry HAVING SUM(amount) != 0').all();
async function drain(env) { for (let i = 0; i < 4; i++) await R.removalRefunds(env, pay); }
const finding = (env, category = 'misleading') => RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category, note: 'listing does not match the game' });

// ---- #678(a): a later takedown does not release a sale the first one was due to refund -----------------------------

test('#678a: a sale set aside inside the first takedown\'s window stays held after a second takedown\'s refunds are done', async () => {
  const { env, sql } = await world();
  const before = await buy(env, 'pi_before', { user: 'u_friend', ageDays: 200 });   // older than either window
  const aside = await buy(env, 'pi_aside', { ageDays: 120 });                        // inside the first window
  await TD.takedownGame(env, game(sql), 'broken', 'a sold feature did not work', 'admin', hold(env), T - 100 * DAY);
  assert.equal(sale(sql, aside.id).hold_in_window, 1);
  assert.equal(sale(sql, before.id).hold_in_window, 0);
  // its refund kept failing and was set aside for an admin (REFUND_JOB_TRIES)
  sql.prepare('UPDATE purchases SET refund_job_attempts = ? WHERE id = ?').run(R.REFUND_JOB_TRIES, aside.id);
  await drain(env);
  assert.equal(game(sql).removal_refunds, 0);
  assert.equal(sale(sql, before.id).risk_hold, 'resolved: takedown refunds done', 'outside the window: released');
  assert.equal(sale(sql, aside.id).status, 'paid');
  assert.match(sale(sql, aside.id).risk_hold, /^takedown: broken/);
  // a fixed version went live; months later a second takedown, whose window starts after the first one's
  sql.exec("UPDATE projects SET status = 'live', owners_only = 0 WHERE id = 'g1'");
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env), T);
  assert.ok(game(sql).removal_refund_since > aside.created_at, 'the second window does not reach the set-aside sale');
  await drain(env);
  assert.equal(game(sql).removal_refunds, 0);
  assert.equal(await E.releaseTakedownHold(env, 'g1'), 0);
  assert.match(sale(sql, aside.id).risk_hold, /^takedown: broken/, 'still held: it was never refunded');
  const b = await balance(env);
  assert.equal(b.total, 1700); assert.equal(b.available, 850, 'only the sale released by the first takedown');
  // the scheduled sweep does not pick it either
  await R.removalRefunds(env, pay);
  assert.match(sale(sql, aside.id).risk_hold, /^takedown: broken/);
  // restoring the game withdraws the takedowns: then it is released
  assert.equal(await E.liftTakedown(env, 'g1'), 1);
  assert.equal((await balance(env)).available, 1700);
});

test('#678a: a sale outside every window is still released by the second takedown', async () => {
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'broken', 'x', 'admin', hold(env), T - 100 * DAY);
  await drain(env);
  sql.exec("UPDATE projects SET status = 'live', owners_only = 0 WHERE id = 'g1'");
  const after = await buy(env, 'pi_after', { ageDays: 80 });   // after the first takedown, before the second window
  await TD.takedownGame(env, game(sql), 'fraud', 'y', 'admin', hold(env), T);
  assert.equal(sale(sql, after.id).hold_in_window, 0);
  await drain(env);
  assert.equal(sale(sql, after.id).risk_hold, 'resolved: takedown refunds done');
  assert.equal((await balance(env)).available, 850);
});

// ---- a lost chargeback inside the window is released once the refunds are done --------------------------------------

test('dispute_lost: an in-window sale whose partial chargeback was lost is released with its undisputed share; a full loss does not block', async () => {
  const { env, sql } = await world();
  const part = await buy(env, 'pi_part', { ageDays: 20 }), whole = await buy(env, 'pi_whole', { user: 'u_friend', ageDays: 25 });
  const ok = await buy(env, 'pi_ok', { user: 'u_other', ageDays: 10 });
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env));
  // the buyers dispute the charges after the takedown held the sales, before the job refunds them
  assert.equal(await E.disputePurchase(env, 'pi_part', 'dp_part'), true);
  assert.equal(await E.disputePurchase(env, 'pi_whole', 'dp_whole'), true);
  await drain(env);
  assert.equal(sale(sql, ok.id).status, 'refunded');
  assert.equal(game(sql).removal_refunds, 1, 'the open disputes keep the refunds running');
  // the disputes are lost: half of one, all of the other
  assert.equal(await E.disputeLost(env, 'pi_part', 'dp_part', 500, 'gbp', 500), true);
  assert.equal(await E.disputeLost(env, 'pi_whole', 'dp_whole', 1000, 'gbp', 1000), true);
  assert.match(sale(sql, part.id).risk_hold, /^takedown: fraud/);
  await drain(env);
  assert.equal(game(sql).removal_refunds, 0);
  for (const x of [part, whole]) {
    assert.equal(sale(sql, x.id).status, 'dispute_lost');
    assert.equal(sale(sql, x.id).risk_hold, 'resolved: takedown refunds done', `${x.payment_intent} released`);
  }
  const kept = sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE ref = ?").get(part.id).n;
  assert.ok(kept > 0, 'the creator keeps the undisputed share');
  const b = await balance(env);
  assert.equal(b.held, 0); assert.equal(b.available, kept);
  assert.deepEqual(penalties(sql), [], 'a direct takedown charges no penalty');
  assert.deepEqual(unbalanced(sql), []);
});

// ---- the risk penalty -----------------------------------------------------------------------------------------------

test('risk penalty: a confirmed finding\'s takedown releases 80% of the held share, books 20% once, balanced', async () => {
  const { env, sql } = await world();
  const old = await buy(env, 'pi_old', { user: 'u_friend', ageDays: 90 }), recent = await buy(env, 'pi_new', { ageDays: 30 });
  await finding(env);
  assert.equal(game(sql).takedown_finding, 'content_first');
  assert.equal(sale(sql, old.id).hold_penalty, 1);
  await drain(env);
  assert.equal(sale(sql, recent.id).status, 'refunded');
  assert.deepEqual(penalties(sql).map((r) => ({ ...r })), [{ ref: old.id, amount_cents: -170, event_key: `risk_penalty:${old.id}` }], '20% of £8.50, only on the released sale');
  const j = sql.prepare("SELECT account, amount FROM finance_journal WHERE ref = ? AND kind = 'risk_penalty' ORDER BY account").all(old.id);
  assert.deepEqual(j.map((r) => [r.account, r.amount]), [['creator_payable', 170], ['platform_penalty', -170]]);
  assert.deepEqual(unbalanced(sql), []);
  assert.equal((await balance(env)).available, 680);
  // run again, by every path: nothing more is charged
  await E.releaseTakedownHold(env, 'g1'); await drain(env); await E.liftTakedown(env, 'g1');
  assert.equal(penalties(sql).length, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE kind = 'risk_penalty'").get().n, 2);
  assert.equal((await balance(env)).available, 680);
});

test('risk penalty: restoring the game releases the held sales at 80%, rounding the penalty down; a sale going back to an earlier hold is not charged yet', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 }), b = await buy(env, 'pi_b', { user: 'u_friend', ageDays: 95 });
  const c = await buy(env, 'pi_c', { user: 'u_other', ageDays: 100 });
  sql.prepare('UPDATE creator_ledger SET amount_cents = 849 WHERE ref = ? AND kind = ?').run(b.id, 'sale');   // 20% = 169.8
  sql.prepare("UPDATE purchases SET risk_hold = 'early fraud warning issfr_1' WHERE id = ?").run(c.id);
  await finding(env, 'infringing');
  for (const x of [a, b, c]) assert.equal(sale(sql, x.id).hold_penalty, 1);
  sql.prepare("UPDATE projects SET status = 'offline', removal_refunds = 0 WHERE id = 'g1'").run();
  assert.equal(await E.liftTakedown(env, 'g1'), 3);
  assert.deepEqual(penalties(sql).map((r) => [r.ref, r.amount_cents]).sort(), [[a.id, -170], [b.id, -169]].sort());
  assert.equal(sale(sql, c.id).risk_hold, 'early fraud warning issfr_1');
  assert.equal(sale(sql, c.id).hold_penalty, 0);
  assert.equal((await balance(env)).available, 680 + 680);
  assert.deepEqual(unbalanced(sql), []);
});

test('risk penalty: a partly withdrawn sale is charged on the held part only', async () => {
  const { env, sql } = await world();
  const s = await buy(env, 'pi_big', { ageDays: 90 });
  sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 500, 0, 500, 'sent', 'r1', 'GBP', 0, ?1, ?1, ?1, ?1)").run(T - 50 * DAY);
  sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -500, 'po_1', 'Withdrawal', ?1, ?1, 'gbp', 'payout:po_1')").run(T - 50 * DAY);
  await finding(env);
  assert.equal(sale(sql, s.id).hold_free_pence, 500);
  await drain(env);
  assert.deepEqual(penalties(sql).map((r) => r.amount_cents), [-70], '20% of the £3.50 still held, not of the £5 withdrawn');
  assert.deepEqual(unbalanced(sql), []);
});

test('risk penalty: never on a direct admin takedown or on a cleared anomaly hold', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 }), b = await buy(env, 'pi_b', { user: 'u_friend', ageDays: 3 });
  await E.holdSale(env, 'game', b.id, 'anomaly: sales spike');
  assert.equal(await P.releaseRiskHold(env, 'game', b.id, 'false positive'), true);
  await TD.takedownGame(env, game(sql), 'misleading', 'listing does not match', 'admin', hold(env));
  assert.equal(game(sql).takedown_finding, null);
  assert.equal(sale(sql, a.id).hold_penalty, 0);
  sql.prepare("UPDATE projects SET removal_refunds = 0 WHERE id = 'g1'").run();
  await E.liftTakedown(env, 'g1');
  assert.deepEqual(penalties(sql), []);
});

test('risk penalty: a finding\'s hold finished later by the scheduled job keeps its mark', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await TD.takedownGame(env, game(sql), 'misleading', 'risk finding: content_first', 'admin', async () => { throw new Error('the Worker stopped'); }, T, 'content_first').catch(() => 0);
  assert.equal(game(sql).takedown_held_at, null);
  assert.equal(await RA.finishTakedownHolds(env), 1);
  assert.match(sale(sql, a.id).risk_hold, /^takedown: misleading \(risk finding: content_first\)/);
  assert.equal(sale(sql, a.id).hold_penalty, 1);
  await drain(env);
  assert.deepEqual(penalties(sql).map((r) => r.amount_cents), [-170]);
});

test('risk penalty: the console names it without vendors, in every language', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../web/src/pages/Earnings.tsx', import.meta.url), 'utf8');
  assert.equal(src.match(/risk_penalty: t\('Risk penalty \(20% of held earnings\)'/g)?.length, 2);
  for (const l of ['zh-TW', 'ja', 'ko', 'es']) assert.ok(JSON.parse(fs.readFileSync(new URL(`../web/src/i18n/${l}.json`, import.meta.url), 'utf8'))['Risk penalty (20% of held earnings)'], l);
});
