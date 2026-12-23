// Takedown holds, 2026-12-21: GitHub #678(a) (a later takedown released a sale the first one was due to refund), the
// lost-chargeback release gap, and the risk penalty (owner decisions, sanchai 2026-12-21: earnings held by a takedown after
// a confirmed risk finding are released to the creator less the penalty part, up to 20% (admin setting, fixed per
// takedown), which stays held for a 30-day appeal window; booked with no appeal or an upheld one, paid in full if the
// appeal is overturned or the finding withdrawn; src/risk-penalty.ts).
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
const RP = await load('src/risk-penalty.ts');
const { admin } = await load('src/routes/admin.ts');
const { Hono } = await import('hono');
const SET = await load('src/settings.ts');
const { SETTING_DEFS, putSettings } = SET;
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
const finding = (env, category = 'misleading', st = S) => RA.riskAction(env, st, 'u_admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category, note: 'listing does not match the game' });
const parts = (sql) => sql.prepare('SELECT purchase_id, held_pence, base_pence, pct, status, booked_pence, due_at, held_at FROM risk_penalty_holds ORDER BY purchase_id').all();
const ref = (sql) => sql.prepare("SELECT id FROM risk_findings WHERE creator_id = 'u_maker' ORDER BY at DESC, rowid DESC LIMIT 1").get().id;
const LATER = Date.now() + 31 * DAY;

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

// ---- the risk penalty and its appeal window -------------------------------------------------------------------------

test('risk penalty: a confirmed finding\'s takedown releases 80% at once and holds 20%, booked once after 30 days with no appeal, balanced', async () => {
  const { env, sql } = await world();
  const old = await buy(env, 'pi_old', { user: 'u_friend', ageDays: 90 }), recent = await buy(env, 'pi_new', { ageDays: 30 });
  await finding(env);
  assert.equal(game(sql).takedown_finding, 'content_first');
  assert.equal(game(sql).takedown_penalty_pct, 20);
  assert.equal(sale(sql, old.id).hold_penalty, 1);
  assert.equal(sale(sql, old.id).hold_finding_ref, ref(sql));
  await drain(env);
  assert.equal(sale(sql, recent.id).status, 'refunded');
  assert.equal(sale(sql, old.id).risk_hold, 'resolved: takedown refunds done');
  // 80% of £8.50 is the creator's at once; the 20% part is held, not booked
  const [h] = parts(sql);
  assert.deepEqual([h.purchase_id, h.held_pence, h.base_pence, h.pct, h.status], [old.id, 170, 850, 20, 'held']);
  assert.equal(h.due_at - h.held_at, 30 * DAY);
  assert.deepEqual(penalties(sql), [], 'nothing booked during the appeal window');
  let b = await balance(env);
  assert.deepEqual([b.total, b.available, b.held], [850, 680, 170]);
  assert.equal(await RP.bookDuePenalties(env), 0, 'not before day 30');
  // day 31, no appeal: booked once, even when the job runs twice
  assert.equal(await RP.bookDuePenalties(env, LATER), 1);
  assert.equal(await RP.bookDuePenalties(env, LATER), 0);
  assert.deepEqual(penalties(sql).map((r) => ({ ...r })), [{ ref: old.id, amount_cents: -170, event_key: `risk_penalty:${old.id}` }]);
  assert.equal(parts(sql)[0].status, 'booked');
  const j = sql.prepare("SELECT account, amount FROM finance_journal WHERE ref = ? AND kind = 'risk_penalty' ORDER BY account").all(old.id);
  assert.deepEqual(j.map((r) => [r.account, r.amount]), [['creator_payable', 170], ['platform_penalty', -170]]);
  assert.deepEqual(unbalanced(sql), []);
  b = await balance(env, LATER);
  assert.deepEqual([b.total, b.available, b.held], [680, 680, 0], 'the 80% and the 20% add up to the released share');
  // run again, by every path: nothing more is charged
  await E.releaseTakedownHold(env, 'g1'); await drain(env); await E.liftTakedown(env, 'g1'); await RP.bookDuePenalties(env, LATER + DAY);
  assert.equal(penalties(sql).length, 1);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM finance_journal WHERE kind = 'risk_penalty'").get().n, 2);
  assert.equal((await balance(env, LATER)).available, 680);
});

test('risk penalty: restoring the game releases the held sales at 80%, rounding the penalty down; a sale going back to an earlier hold holds no part', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 }), b = await buy(env, 'pi_b', { user: 'u_friend', ageDays: 95 });
  const c = await buy(env, 'pi_c', { user: 'u_other', ageDays: 100 });
  sql.prepare('UPDATE creator_ledger SET amount_cents = 849 WHERE ref = ? AND kind = ?').run(b.id, 'sale');   // 20% = 169.8
  sql.prepare("UPDATE purchases SET risk_hold = 'early fraud warning issfr_1' WHERE id = ?").run(c.id);
  await finding(env, 'infringing');
  for (const x of [a, b, c]) assert.equal(sale(sql, x.id).hold_penalty, 1);
  sql.prepare("UPDATE projects SET status = 'offline', removal_refunds = 0 WHERE id = 'g1'").run();
  assert.equal(await E.liftTakedown(env, 'g1'), 3);
  assert.deepEqual(parts(sql).map((r) => [r.purchase_id, r.held_pence]).sort(), [[a.id, 170], [b.id, 169]].sort());
  assert.equal(sale(sql, c.id).risk_hold, 'early fraud warning issfr_1');
  assert.equal(sale(sql, c.id).hold_penalty, 0);
  assert.equal((await balance(env)).available, 680 + 680);
  assert.equal(await RP.bookDuePenalties(env, LATER), 2);
  assert.deepEqual(penalties(sql).map((r) => [r.ref, r.amount_cents]).sort(), [[a.id, -170], [b.id, -169]].sort());
  assert.equal((await balance(env, LATER)).available, 680 + 680);
  assert.deepEqual(unbalanced(sql), []);
});

test('risk penalty: a partly withdrawn sale holds a part of the held share only; a refund after the release is not charged', async () => {
  const { env, sql } = await world();
  const s = await buy(env, 'pi_big', { ageDays: 90 });
  sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, final, requested_at, updated_at, funded_at, sent_at) VALUES ('po_1', 'u_maker', 500, 0, 500, 'sent', 'r1', 'GBP', 0, ?1, ?1, ?1, ?1)").run(T - 50 * DAY);
  sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -500, 'po_1', 'Withdrawal', ?1, ?1, 'gbp', 'payout:po_1')").run(T - 50 * DAY);
  await finding(env);
  assert.equal(sale(sql, s.id).hold_free_pence, 500);
  await drain(env);
  assert.deepEqual(parts(sql).map((r) => r.held_pence), [70], '20% of the £3.50 still held, not of the £5 withdrawn');
  // the buyer is refunded half of the sale during the window: the penalty is taken from what is left only
  sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'partial_refund', -150, ?1, 'Partly refunded sale', ?2, ?2, 'gbp', 'pr:' || ?1)").run(s.id, T);
  assert.equal(await RP.bookDuePenalties(env, LATER), 1);
  assert.deepEqual(penalties(sql).map((r) => r.amount_cents), [-40], '20% of the £2 left of the released £3.50');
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
  assert.deepEqual(parts(sql), []);
  await RP.bookDuePenalties(env, LATER);
  assert.deepEqual(penalties(sql), []);
});

test('risk penalty: a finding\'s hold finished later by the scheduled job keeps its mark and rate', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await TD.takedownGame(env, game(sql), 'misleading', 'risk finding: content_first', 'admin', async () => { throw new Error('the Worker stopped'); }, T, { name: 'content_first', ref: 'fnd_x', pct: 15 }).catch(() => 0);
  assert.equal(game(sql).takedown_held_at, null);
  assert.equal(await RA.finishTakedownHolds(env), 1);
  assert.match(sale(sql, a.id).risk_hold, /^takedown: misleading \(risk finding: content_first\)/);
  assert.deepEqual([sale(sql, a.id).hold_penalty, sale(sql, a.id).hold_finding_ref, sale(sql, a.id).hold_penalty_pct], [1, 'fnd_x', 15]);
  await drain(env);
  assert.deepEqual(parts(sql).map((r) => [r.held_pence, r.pct]), [[127, 15]], 'floor(15% of £8.50)');
});

test('risk penalty: an appeal keeps the part held past day 30; upheld, it is booked', async () => {
  const { env, sql } = await world();
  await buy(env, 'pi_old', { ageDays: 90 });
  await finding(env); await drain(env);
  const f = ref(sql);
  await assert.rejects(RP.fileFindingAppeal(env, S, 'u_maker', f, 'short'), (e) => e.code === 'bad_request');
  const ap = await RP.fileFindingAppeal(env, S, 'u_maker', f, 'The listing matched the game; here is why.');
  await assert.rejects(RP.fileFindingAppeal(env, S, 'u_maker', f, 'Another appeal about the same finding.'), (e) => e.code === 'conflict');
  assert.equal(sql.prepare('SELECT finding_ref FROM risk_appeals WHERE id = ?').get(ap.id).finding_ref, f);
  assert.equal(await RP.bookDuePenalties(env, LATER), 0, 'an open appeal keeps it waiting past day 30');
  assert.equal(parts(sql)[0].status, 'held');
  const r = await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'answer_appeal', appeal: ap.id, outcome: 'upheld', note: 'the listing did not match' });
  assert.equal(r.booked, 1);
  assert.deepEqual(penalties(sql).map((x) => x.amount_cents), [-170]);
  assert.equal(await RP.bookDuePenalties(env, LATER), 0);
  assert.deepEqual(unbalanced(sql), []);
});

test('risk penalty: an overturned appeal releases the held part in full, books nothing, withdraws the finding and does not count it as prior', async () => {
  const { env, sql } = await world();
  const old = await buy(env, 'pi_old', { ageDays: 90 });
  await finding(env); await drain(env);
  const f = ref(sql);
  const ap = await RP.fileFindingAppeal(env, S, 'u_maker', f, 'The listing matched the game; here is why.');
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'answer_appeal', appeal: ap.id, outcome: 'overturned', note: 'the finding was wrong' });
  assert.equal(parts(sql)[0].status, 'released');
  assert.ok(sql.prepare('SELECT withdrawn_at FROM risk_findings WHERE id = ?').get(f).withdrawn_at);
  await RP.bookDuePenalties(env, LATER);
  assert.deepEqual(penalties(sql), []);
  const b = await balance(env, LATER);
  assert.deepEqual([b.total, b.available, b.held], [850, 850, 0]);
  assert.equal(sale(sql, old.id).risk_hold, 'resolved: takedown refunds done');
  // a later content finding is a first one: the withdrawn finding is not a prior one
  sql.exec("UPDATE projects SET status = 'live', owners_only = 0 WHERE id = 'g1'");
  const again = await finding(env);
  assert.equal(again.second, false);
  assert.equal(again.set_level, null);
  assert.deepEqual(unbalanced(sql), []);
});

test('risk penalty: an admin withdrawing the finding releases a held part and gives back a booked one, balanced', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await finding(env); await drain(env);
  await RP.bookDuePenalties(env, LATER);
  assert.deepEqual(penalties(sql).map((x) => x.amount_cents), [-170]);
  const f = ref(sql);
  await assert.rejects(RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'withdraw_finding', finding: f, note: '' }), /Write a note/);
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'withdraw_finding', finding: f, note: 'the finding was wrong' });
  assert.equal(parts(sql)[0].status, 'reversed');
  const back = sql.prepare("SELECT amount_cents, event_key FROM creator_ledger WHERE kind = 'risk_penalty_reversed'").all().map((r) => ({ ...r }));
  assert.deepEqual(back, [{ amount_cents: 170, event_key: `risk_penalty_reversed:${a.id}` }]);
  // sent again: nothing more
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'withdraw_finding', finding: f, note: 'the finding was wrong' });
  await RP.bookDuePenalties(env, LATER);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind IN ('risk_penalty', 'risk_penalty_reversed')").get().n, 2, 'corrections are new lines');
  assert.equal((await balance(env, LATER)).available, 850);
  assert.deepEqual(unbalanced(sql), []);
  await assert.rejects(RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'withdraw_finding', finding: 'fnd_nope', note: 'wrong id' }), (e) => e.code === 'not_found');
});

test('risk penalty: a withdrawn finding\'s sales still held are later released in full', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await finding(env);
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'withdraw_finding', finding: ref(sql), note: 'the finding was wrong' });
  assert.equal(sale(sql, a.id).hold_penalty, 0);
  await drain(env);
  assert.deepEqual(parts(sql), []);
  assert.equal((await balance(env)).available, 850);
});

async function adminApp(env) {
  env.DB.sql.exec("UPDATE users SET totp_enabled_at = 1 WHERE id = 'u_admin'");
  const { createHash } = await import('node:crypto');
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_admin', ?, ?, ?, ?, 'admin')").run(createHash('sha256').update('tok').digest('hex'), Date.now(), Date.now() + DAY, Date.now(), Date.now());
  const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: 'u_admin', name: 'Admin', role: 'admin', totp_enabled_at: 1 }); c.set('sites', SITES); c.set('site', 'admin'); c.set('origin', SITES.admin); c.set('reqOrigin', SITES.admin); await next(); });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (path, body) => { const r = await app.request('https://admin.hearthcade.com/api' + path, { method: 'PATCH', body: JSON.stringify(body), headers: { cookie: '__Host-gcp_admin=tok', 'content-type': 'application/json' } }, env); return { status: r.status, body: await r.json().catch(() => null) }; };
}

test('risk penalty: restoring a game because the risk finding was wrong releases everything with no penalty; a normal restore holds the part', async () => {
  for (const wrong of [true, false]) {
    const { env, sql } = await world();
    const a = await buy(env, 'pi_a', { ageDays: 90 });
    await finding(env, 'infringing');
    assert.equal(game(sql).status, 'removed');
    const patch = await adminApp(env);
    if (wrong) {
      const r = await patch('/admin/games/g1', { action: 'restore', finding_wrong: true, reason: '' });
      assert.equal(r.status, 400, 'a note is needed');
      assert.equal(game(sql).status, 'removed');
    }
    const r = await patch('/admin/games/g1', { action: 'restore', finding_wrong: wrong, reason: wrong ? 'the game was original after all' : 'fixed' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(sale(sql, a.id).risk_hold, 'resolved: takedown withdrawn, game restored');
    await RP.bookDuePenalties(env, LATER);
    if (wrong) {
      assert.deepEqual(parts(sql), []);
      assert.deepEqual(penalties(sql), []);
      assert.ok(sql.prepare('SELECT withdrawn_at FROM risk_findings').get().withdrawn_at);
      assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM risk_events WHERE type = 'withdraw_finding'").get().n, 1);
      assert.equal((await balance(env, LATER)).available, 850);
    } else {
      assert.deepEqual(penalties(sql).map((x) => x.amount_cents), [-170]);
      assert.equal((await balance(env, LATER)).available, 680);
    }
    assert.deepEqual(unbalanced(sql), []);
  }
  // a game taken down with no risk finding cannot be restored "as wrong"
  const { env, sql } = await world();
  await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin', hold(env));
  const r = await (await adminApp(env))('/admin/games/g1', { action: 'restore', finding_wrong: true, reason: 'no finding here' });
  assert.equal(r.status, 400);
});

test('risk penalty: the rate is the setting when the takedown was decided; 0 holds nothing; above 20 is refused', async () => {
  const { env, sql } = await world();
  await assert.rejects(SET.putSettings(env, { risk_penalty_percent: 21 }), /from 0 to 20/);
  await SET.putSettings(env, { risk_penalty_percent: 10 });
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await finding(env, 'misleading', { ...S, risk_penalty_percent: 10 });
  // the setting changes after the takedown: the case keeps 10%
  await SET.putSettings(env, { risk_penalty_percent: 20 });
  await drain(env);
  assert.deepEqual(parts(sql).map((r) => [r.purchase_id, r.pct, r.held_pence]), [[a.id, 10, 85]]);
  assert.equal((await balance(env)).available, 765);
  // at 0 nothing is held at all
  const w = await world();
  const b = await buy(w.env, 'pi_b', { ageDays: 90 });
  await finding(w.env, 'misleading', { ...S, risk_penalty_percent: 0 });
  assert.equal(sale(w.sql, b.id).hold_penalty, 0);
  await drain(w.env);
  assert.deepEqual(parts(w.sql), []);
  assert.equal((await balance(w.env)).available, 850);
});

test('risk penalty: an appeal after the 30-day window is refused, and then the part is booked', async () => {
  const { env, sql } = await world();
  await buy(env, 'pi_a', { ageDays: 90 });
  await finding(env); await drain(env);
  await assert.rejects(RP.fileFindingAppeal(env, S, 'u_maker', ref(sql), 'The listing matched the game; here is why.', LATER), (e) => e.code === 'appeal_window_closed');
  await assert.rejects(RP.fileFindingAppeal(env, S, 'u_other', ref(sql), 'Not my finding at all, but let me try.'), (e) => e.code === 'appeal_not_needed');
  // the console shows the held part until the end of the window, and that an appeal can be filed now
  const [v] = await RP.creatorPenaltyView(env, 'u_maker');
  assert.deepEqual([v.held, v.pct, v.can_appeal, v.until === parts(sql)[0].due_at], [170, 20, true, true]);
  await RP.bookDuePenalties(env, LATER);
  const [after] = await RP.creatorPenaltyView(env, 'u_maker', LATER);
  assert.deepEqual([after.held, after.booked, after.can_appeal], [0, 170, false]);
});

test('risk penalty: project figures and the settlement allocation hold the part as the balance does', async () => {
  const { env, sql } = await world();
  const a = await buy(env, 'pi_a', { ageDays: 90 });
  await finding(env); await drain(env);
  const PL = await load('src/project-ledger.ts'), SETL = await load('src/settlement.ts');
  const f = await PL.projectFigures(env, 'u_maker', 'g1', T + 30 * DAY);
  assert.deepEqual([f.earned, f.cleared, f.held], [850, 680, 170]);
  const al = await SETL.allocation(env, S, 'u_maker', null, T + 30 * DAY, true);
  const x = al.sales.find((s) => s.ref === a.id);
  // (this creator has no payout details, so everything payable waits too; the part is never offered as payable)
  assert.ok(x.held >= 170);
  assert.equal(x.now + x.reserve + x.clearing + x.held, 850);
  assert.ok(al.payable_now <= 680);
});

test('risk penalty: the console shows the held part, the penalty and its release, without vendors, in every language', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../web/src/pages/Earnings.tsx', import.meta.url), 'utf8');
  const keys = ['Risk penalty after a confirmed risk finding', 'Risk penalty given back', '{amount} held pending the appeal window, until {date}', 'Appeal this decision'];
  for (const k of keys) assert.ok(src.includes(`'${k}'`), k);
  assert.ok(!/\b(Stripe|Wise|Radar)\b/.test(src.match(/function PenaltyNotice[\s\S]*?\n}\n/)?.[0] || 'x'), 'no vendor names');
  for (const l of ['zh-TW', 'ja', 'ko', 'es']) {
    const d = JSON.parse(fs.readFileSync(new URL(`../web/src/i18n/${l}.json`, import.meta.url), 'utf8'));
    for (const k of keys) assert.ok(d[k], `${l}: ${k}`);
  }
});

test('#668: holdSale(force) preserves RISK_PENDING, and overturned appeal clears two-weak-facts wrapped by a takedown', async () => {
  const { env, sql } = await world();
  const p1 = (await buy(env, 'pi_rp')).id;
  sql.prepare('UPDATE purchases SET risk_hold = ? WHERE id = ?').run(E.RISK_PENDING, p1);
  await E.holdSale(env, 'game', p1, 'takedown: illegal', 0, true);
  assert.equal(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p1).risk_hold, `takedown: illegal ${E.TAKEDOWN_WAS}${E.RISK_PENDING}`);

  // Overturned appeal clears "risk model: two weak facts on one sale" even behind "takedown:... || was: ..."
  const p2 = (await buy(env, 'pi_tw', { user: 'u_friend' })).id;
  sql.prepare('UPDATE purchases SET risk_hold = ? WHERE id = ?').run(`takedown: minor ${E.TAKEDOWN_WAS}risk model: two weak facts on one sale`, p2);
  sql.prepare("INSERT INTO risk_appeals (id, creator_id, status, statement, created_at) VALUES ('ap_tw', 'u_maker', 'open', 'These sales were genuine.', ?)").run(T);
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'answer_appeal', appeal: 'ap_tw', outcome: 'overturned', note: 'verified genuine buyers' });
  assert.equal(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p2).risk_hold, 'takedown: minor');
});
