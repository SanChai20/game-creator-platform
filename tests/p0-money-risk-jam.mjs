// Regression tests for Batch 1 P0/P1 Money, Payouts, Risk, Compliance & Game Jam fixes:
// R1-P0-1 (OPEN-2), R1-P0-2 (OPEN-1 / #678) & OPEN-3, PAY-1, PAY-2, R1-P0-3 (A047 H6 / ADM-3),
// R1-P0-4 (#717) & R1-P0-7 (A084 F5), RFD-1 Case 5, RSK-1 & ENG-4, KYC-1, JAM-1/JAM-2/JAM-15, DEC-1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { load, REPO } from './audit-harness.mjs';
import { MAX_QUERIES_PER_INVOCATION, beginInvocation, endInvocation, getQueryCount, resetQueryCount, withQueryBudget } from './d1-limits.mjs';

const P = await load('src/payouts.ts');
const W = await load('src/wise.ts');
const PR = await load('src/prize-payments.ts');
const E = await load('src/earnings.ts');
const R = await load('src/refunds.ts');
const RK = await load('src/risk.ts');
const RA = await load('src/risk-admin.ts');
const RP = await load('src/risk-penalty.ts');
const TD = await load('src/takedown.ts');
const SC = await load('src/sanctions-core.ts');
const JP = await load('src/jam-prizes.ts');
const JJ = await load('src/jam-jury.ts');
const { admin } = await load('src/routes/admin.ts');
const { earningsRoutes } = await load('src/routes/api/earnings.ts');
const { SETTING_DEFS, putSettings } = await load('src/settings.ts');
const { devOutbox } = await load('src/mail.ts');
const { Hono } = await import('hono');

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = {
  ...DEFAULTS,
  payouts_enabled: true,
  payout_reserve_floor_set: true,
  payout_reserve_floor_cents: 5000,
  payout_first_review: false,
  new_creator_reserve_set: true,
  gbp_prices_confirmed: true,
  paid_games_enabled: true,
  min_paid_price_cents: 100,
  jam_cash_prizes_enabled: true,
};
const DAY = 86400_000;

function makeDb() {
  const sql = new DatabaseSync(':memory:');
  const dir = `${REPO}/migrations/`;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(dir + f, 'utf8'));
  }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  let chain = Promise.resolve();
  const one = async (list) => {
    sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sql.exec('COMMIT');
      return out;
    } catch (e) {
      sql.exec('ROLLBACK');
      throw e;
    }
  };
  const batch = (list) => {
    const r = chain.then(() => one(list));
    chain = r.catch(() => 0);
    return r;
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

async function makeWorld() {
  const DB = makeDb();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at, totp_enabled_at) VALUES
      ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0, 1, NULL),
      ('u_buyer', 'b@studio.test', 'Buyer', '', 'user', 'active', 0, 1, NULL),
      ('u_buyer2', 'b2@studio.test', 'Buyer2', '', 'user', 'active', 0, 1, NULL),
      ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0, 1, 1);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, next_version, created_at, updated_at)
      VALUES ('g1', 'u_maker', 'g1', 'Game One', 'live', 2000, 1, 2, 0, 0),
             ('g2', 'u_maker', 'g2', 'Game Two', 'live', 1000, 1, 2, 0, 0);
  `);
  const env = {
    DB,
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_p0',
    STRIPE_API_BASE: 'https://stripe.test',
    SESSION_SECRET: 'sec_p0_money_risk_jam_0123456789',
    DEV_MAIL: '1',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
  };
  await putSettings(env, S);
  return { env, sql: DB.sql };
}

function makeAdminApp(env) {
  const t = Date.now();
  env.DB.sql.prepare(
    "INSERT OR IGNORE INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_admin', ?, ?, ?, ?, 'admin')",
  ).run(createHash('sha256').update('adm_tok').digest('hex'), t, t + DAY, t, t);
  const origin = 'https://admin.hearthcade.test';
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: 'u_admin', name: 'Admin', role: 'admin', totp_enabled_at: 1 });
    c.set('sites', { admin: origin, play: origin, creator: origin, split: true });
    c.set('site', 'admin');
    c.set('origin', origin);
    c.set('reqOrigin', origin);
    await next();
  });
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return {
    request: (path, method, body) =>
      app.request(
        origin + path,
        {
          method,
          body: body ? JSON.stringify(body) : undefined,
          headers: { cookie: '__Host-gcp_admin=adm_tok', 'content-type': 'application/json' },
        },
        env,
      ),
  };
}

// =========================================================================================================
// 1. R1-P0-1 (OPEN-2): reserveFloor Adaptive Pricing FX refunds, historical stripe_refunds, prize withholding
// =========================================================================================================

test('R1-P0-1a: reserveFloor includes pending non-GBP Adaptive Pricing refunds of GBP purchases without counting orphan non-GBP refunds', async () => {
  const { env, sql } = await makeWorld();
  const base = await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 });
  assert.equal(base, 5000);

  // GBP purchase with Adaptive Pricing USD presentment -> full USD refund pending (gbp_debit NULL)
  sql.exec(`
    INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, currency, status, provider, provider_ref, payment_intent, presentment_currency, presentment_amount, created_at)
    VALUES ('p_fx1', 'u_buyer', 'g1', 'u_maker', 2000, 300, 1700, 'gbp', 'paid', 'stripe', 'cs_fx1', 'pi_fx1', 'usd', 2600, 1000);
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, gbp_debit, created_at, updated_at)
    VALUES ('re_fx1', 'pi_fx1', 'p_fx1', 2600, 'usd', 'pending', NULL, 1000, 1000);
  `);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 2000);

  // Partial USD refund (half of presentment) -> proportional GBP ceiling (1000p)
  sql.exec("UPDATE stripe_refunds SET amount = 1300 WHERE id = 're_fx1'");
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1000);

  // Once gbp_debit arrives, exact gbp_debit is used
  sql.exec("UPDATE stripe_refunds SET gbp_debit = 1042 WHERE id = 're_fx1'");
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1042);

  // GBP purchase WITHOUT presentment_amount -> conservatively reserves full remaining GBP price_cents
  sql.exec(`
    INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, currency, status, provider, provider_ref, payment_intent, presentment_currency, presentment_amount, created_at)
    VALUES ('p_fx2', 'u_buyer2', 'g1', 'u_maker', 2000, 300, 1700, 'gbp', 'paid', 'stripe', 'cs_fx2', 'pi_fx2', NULL, NULL, 1000);
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, gbp_debit, created_at, updated_at)
    VALUES ('re_fx2', 'pi_fx2', 'p_fx2', 2600, 'usd', 'pending', NULL, 1000, 1000);
  `);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1042 + 2000);

  // Orphan USD refund with no matching GBP purchase/payment stays 0p
  sql.exec(`
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, gbp_debit, created_at, updated_at)
    VALUES ('re_orphan_usd', 'pi_orphan', 'pur_orphan', 900, 'usd', 'pending', NULL, 1000, 1000);
  `);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1042 + 2000);

  // Pending FX refund on a GBP skill purchase and a GBP license payment
  sql.exec(`
    INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, currency, status, provider, provider_ref, payment_intent, presentment_currency, presentment_amount, created_at)
    VALUES ('sp_fx1', 'u_buyer', 'g1', 'u_maker', 1200, 180, 1020, 'gbp', 'paid', 'stripe', 'cs_sfx1', 'pi_sfx1', 'eur', 1400, 1000);
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, gbp_debit, created_at, updated_at)
    VALUES ('re_sfx1', 'pi_sfx1', 'sp_fx1', 700, 'eur', 'pending', NULL, 1000, 1000);
    INSERT INTO payments (id, user_id, kind, amount_cents, currency, status, provider, provider_ref, payment_intent, presentment_currency, presentment_amount, created_at)
    VALUES ('pay_fx1', 'u_buyer', 'creator_fee', 1500, 'gbp', 'paid', 'stripe', 'cs_lfx1', 'pi_lfx1', 'usd', 2000, 1000);
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, gbp_debit, created_at, updated_at)
    VALUES ('re_lfx1', 'pi_lfx1', NULL, 2000, 'usd', 'requires_action', NULL, 1000, 1000);
  `);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1042 + 2000 + 600 + 1500);
});

test('R1-P0-1b: historical failed/partial stripe_refunds never hide an active refunding request, and active pending refunds are not double-counted', async () => {
  const { env, sql } = await makeWorld();
  sql.exec(`
    INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, currency, status, provider, provider_ref, payment_intent, refunded_cents, created_at) VALUES
      ('p_fail', 'u_buyer', 'g1', 'u_maker', 1500, 225, 1275, 'gbp', 'paid', 'stripe', 'cs_f', 'pi_f', 0, 1000),
      ('p_part', 'u_buyer2', 'g1', 'u_maker', 1500, 225, 1275, 'gbp', 'paid', 'stripe', 'cs_p', 'pi_p', 500, 1000),
      ('p_act', 'u_buyer', 'g2', 'u_maker', 1000, 150, 850, 'gbp', 'paid', 'stripe', 'cs_a', 'pi_a', 0, 1000);
    INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES
      ('re_f1', 'pi_f', 'p_fail', 1500, 'gbp', 'failed', 1000, 1000),
      ('re_p1', 'pi_p', 'p_part', 500, 'gbp', 'succeeded', 1000, 1000),
      ('re_a1', 'pi_a', 'p_act', 1000, 'gbp', 'pending', 1000, 1000);
    INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, note, played_seconds, bought_at, created_at) VALUES
      ('rr_fail', 'p_fail', 'u_buyer', 'g1', 'u_maker', 1500, 'refunding', 'broken', 0, 1000, 1000),
      ('rr_part', 'p_part', 'u_buyer2', 'g1', 'u_maker', 1500, 'refunding', 'broken', 0, 1000, 1000),
      ('rr_act', 'p_act', 'u_buyer', 'g2', 'u_maker', 1000, 'refunding', 'broken', 0, 1000, 1000);
  `);
  // p_fail: 1500 (failed stripe_refunds must not hide rr_fail)
  // p_part: 1000 remaining (1500 - 500 already refunded)
  // p_act: 1000 ONCE (counted via pending stripe_refunds, NOT double-counted via rr_act)
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 1500 + 1000 + 1000);
});

test('R1-P0-1c: off-balance manual Jam prize withholding never inflates Wise GBP reserveFloor while payout_balance withholding stays reserved', async () => {
  const { env, sql } = await makeWorld();
  const t = Date.now();
  await putSettings(env, { ...S, jam_prize_withholding: 'us_source' });
  sql.exec(`
    INSERT INTO jams (id, slug, title, theme, starts_at, ends_at, voting_ends_at, host_id, featured, judging_mode, results_status, created_at)
    VALUES ('j1', 'j1', 'Official Jam', '', 1, 2, 3, 'u_admin', 1, 'jury', 'frozen', 1);
    INSERT INTO jam_prizes (id, jam_id, slot_key, track, rank_from, rank_to, kind, amount_pence, label_i18n, created_at)
    VALUES ('jp1', 'j1', 'first', 'overall', 1, 1, 'cash_gbp', 20000, '{"en":"1st"}', 1),
           ('jp2', 'j1', 'second', 'overall', 2, 2, 'cash_gbp', 10000, '{"en":"2nd"}', 1);
    INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, rank, kind, amount_pence, status, created_at, updated_at)
    VALUES ('aw1', 'j1', 'jp1', 'g1', 'u_maker', 1, 'cash_gbp', 20000, 'checking', 1, 1),
           ('aw2', 'j1', 'jp2', 'g2', 'u_maker', 2, 'cash_gbp', 10000, 'checking', 1, 1);
    INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, tax_signed_at, tax_expires_at, currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, wise_recipient_id, recipient_currency, recipient_verified_at, recipient_usable_at, verification_status, submitted_at, updated_at)
    VALUES ('u_maker', 'Jane Maker', 'GB', 'W-8BEN', 'W8-1', ${t}, ${t + 365 * DAY}, 'GBP', '${P.AGREEMENT_VERSION}', ${t}, 'approved', 'review', 'approved', 'approved', 'approved', 'clear', 'r_1', 'GBP', ${t}, 0, 'passed', ${t}, ${t});
  `);

  // 1) Off-balance manual payment from company_cash ('other_account') -> books to 'prize_withholding', NOT 'withholding'
  const pay1 = await PR.startPrizePayment(env, 'u_admin', 'aw1', { method: 'bank', note: 'manual company wire' }, t);
  assert.equal(pay1.withheld_amount, 6000);
  await PR.markPrizePaid(env, 'u_admin', pay1.id, { external_ref: 'WIRE-001', funded_from: 'other_account' }, t + 1000);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000, 'other_account withholding must not inflate Wise reserveFloor');
  const pwBal = sql.prepare("SELECT SUM(amount) AS n FROM finance_journal WHERE account = 'prize_withholding'").get().n;
  assert.equal(pwBal, -6000);
  assert.deepEqual(sql.prepare('SELECT entry FROM finance_journal GROUP BY entry HAVING SUM(amount) != 0').all(), []);

  // Returning the off-balance payment reverses 'prize_withholding' cleanly (balanced)
  await PR.returnPrizePayment(env, 'u_admin', pay1.id, { reason: 'bank bounce' }, t + 2000);
  assert.equal(sql.prepare("SELECT SUM(amount) AS n FROM finance_journal WHERE account = 'prize_withholding'").get().n, 0);
  assert.deepEqual(sql.prepare('SELECT entry FROM finance_journal GROUP BY entry HAVING SUM(amount) != 0').all(), []);

  // 2) Direct manual journal entry pairing company_cash + withholding is also excluded from Wise reserveFloor
  await env.DB.batch(E.journal(env, 'jpp_manual', 'jam_prize_paid', [['jam_prize_expense', 20000], ['withholding', -6000], ['company_cash', -14000]]));
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000);

  // 3) Prize paid from Wise payout_balance STILL reserves its withholding (3000p) in reserveFloor
  const pay2 = await PR.startPrizePayment(env, 'u_admin', 'aw2', { method: 'wise' }, t + 3000);
  assert.equal(pay2.withheld_amount, 3000);
  await PR.markPrizePaid(env, 'u_admin', pay2.id, { external_ref: 'WISE-002', funded_from: 'payout_balance' }, t + 4000);
  assert.equal(await P.reserveFloor(env, { payout_reserve_floor_cents: 5000, dispute_fee_cents: 1500 }), 5000 + 3000);
});

// =========================================================================================================
// 2. R1-P0-2 (OPEN-1 / #678) & OPEN-3: SQL funding-marker guard & alertOnce on step_error
// =========================================================================================================

test('R1-P0-2 & OPEN-3: SQL WHERE guard protects funding markers against stale rows, and step_error dispatches alertOnce', async () => {
  const { env, sql } = await makeWorld();
  const wise = W.mockWise(true);
  await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }, wise);
  sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 6; i++) {
    const uid = 'u_r2_' + i;
    sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(uid, uid + '@x.test');
    await E.recordPurchase(env, S, {
      userId: uid, projectId: 'g1', ownerId: 'u_maker', title: 'G',
      priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_r2_' + i, paymentIntent: 'pi_r2_' + i,
    });
  }
  sql.exec("UPDATE purchases SET risk_hold = NULL; UPDATE creator_ledger SET available_at = 0, evidence_hold = 0;");

  // Part A: stale row race where DB has fund_created:* / fund_unknown / cancel_fund_unknown while quote read fails
  for (const marker of ['fund_created:1700000000000', 'fund_unknown', 'cancel_fund_unknown']) {
    const pid = 'po_mark_' + marker.slice(0, 6);
    const recId = sql.prepare("SELECT wise_recipient_id AS r FROM payout_profiles WHERE user_id = 'u_maker'").get().r;
    const t = Date.now();
    // Create a transfer in mockWise that is still incoming_payment_waiting
    const q = await wise.quote({ target: 'GBP', targetMinor: 10000, recipientId: recId });
    const tr = await wise.createTransfer({ recipientId: recId, quoteId: q.id, customerTransactionId: crypto.randomUUID(), reference: 'HC' });
    sql.prepare(`
      INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, quote_id, quote_expires_at, target_estimate, min_receipt, wise_transfer_id, wise_status, hold_reason, requested_at, authorized_at, updated_at)
      VALUES (?, 'u_maker', 10000, 0, 10000, 'funding', ?, 'GBP', ?, ?, 10000, 10000, ?, 'incoming_payment_waiting', NULL, ?, ?, ?)
    `).run(pid, recId, q.id, t + 600_000, tr.id, t, t, t);

    // Simulate concurrent funding call writing the marker AFTER runPayouts selected the row with hold_reason = NULL
    const racingApi = {
      ...wise,
      async getQuote() {
        sql.prepare('UPDATE payouts SET hold_reason = ? WHERE id = ?').run(marker, pid);
        throw Object.assign(new Error('HTTP 502'), { status: 502, code: 'wise_error' });
      },
    };
    const res = await P.runPayouts(env, S, racingApi);
    assert.equal(res.quote_unreadable, 1);
    const after = sql.prepare('SELECT hold_reason, alerted_reason FROM payouts WHERE id = ?').get(pid);
    assert.equal(after.hold_reason, marker, `SQL guard must preserve ${marker} even when in-memory row had NULL`);
    assert.equal(after.alerted_reason, 'quote_unreadable');
    sql.prepare('DELETE FROM payouts WHERE id = ?').run(pid);
  }

  // Part A2 (08 PF1..PF5 compatibility): a row already in status='unknown', hold_reason='fund_unknown' whose Wise
  // transfer is confirmed 'incoming_payment_waiting' transitions cleanly to 'funding' / 'prefund:payouts_paused' when
  // blocked before funding, while still protecting a concurrent fund_created:* write in SQL.
  {
    const recId = sql.prepare("SELECT wise_recipient_id AS r FROM payout_profiles WHERE user_id = 'u_maker'").get().r;
    const t = Date.now();
    const q1 = await wise.quote({ target: 'GBP', targetMinor: 10000, recipientId: recId });
    const tr1 = await wise.createTransfer({ recipientId: recId, quoteId: q1.id, customerTransactionId: crypto.randomUUID(), reference: 'HC' });
    sql.prepare(`
      INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, quote_id, quote_expires_at, target_estimate, min_receipt, wise_transfer_id, wise_status, hold_reason, requested_at, authorized_at, updated_at)
      VALUES ('po_pf_unk', 'u_maker', 10000, 0, 10000, 'unknown', ?, 'GBP', ?, ?, 10000, 10000, ?, 'incoming_payment_waiting', 'fund_unknown', ?, ?, ?)
    `).run(recId, q1.id, t + 600_000, tr1.id, t, t, t);
    const resPf = await P.runPayouts(env, { ...S, payouts_enabled: false }, wise);
    assert.equal(resPf.prefund_hold, 1);
    const afterPf = sql.prepare("SELECT status, hold_reason FROM payouts WHERE id = 'po_pf_unk'").get();
    assert.deepEqual([afterPf.status, afterPf.hold_reason], ['funding', 'prefund:payouts_paused']);
    sql.prepare("DELETE FROM payouts WHERE id = 'po_pf_unk'").run();
  }

  // Part B (OPEN-3): unfunded authorized payout hitting unexpected non-WiseUnknown step error moves to held/step_error + alerts once
  const q = await P.requestPayout(env, S, 'u_maker', 10000, wise);
  await P.authorizePayout(env, 'u_maker', q.id, wise);
  sql.prepare('UPDATE payouts SET quote_expires_at = 1 WHERE id = ?').run(q.id);
  const beforeMail = devOutbox.length;
  const brokenApi = {
    ...wise,
    async quote() { throw new Error('boom unexpected parser crash'); },
  };
  const r = await P.runPayouts(env, S, brokenApi);
  assert.equal(r.error, 1);
  const row = sql.prepare('SELECT status, hold_reason, alerted_reason FROM payouts WHERE id = ?').get(q.id);
  assert.deepEqual([row.status, row.hold_reason, row.alerted_reason], ['held', 'step_error', 'step_error']);
  assert.ok(devOutbox.length > beforeMail, 'admin alert email must be sent on step_error');
});

// =========================================================================================================
// 3. PAY-1: Wise HTTP 2xx empty/unparseable JSON throws WiseUnknown (never "undefined" / false REJECTED)
// =========================================================================================================

test('PAY-1: Wise live client throws WiseUnknown on 2xx empty/malformed/incomplete JSON in createTransfer and fund', async () => {
  const realFetch = globalThis.fetch;
  try {
    const liveEnv = { WISE_API_BASE: 'https://api.sandbox.transferwise.tech', WISE_API_TOKEN: 'tok', WISE_PROFILE_ID: '123' };
    const api = W.wise(liveEnv);

    for (const [label, body] of [['empty', ''], ['truncated', '{"id":'], ['html', '<html>ok</html>'], ['empty_obj', '{}']]) {
      globalThis.fetch = async (url) => {
        if (String(url).includes('/balances')) return new Response(JSON.stringify([{ id: 55, currency: 'GBP', amount: { value: 5000 } }]), { status: 200 });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      };
      await assert.rejects(
        () => api.createTransfer({ recipientId: '10', quoteId: 'q1', customerTransactionId: 'ctx1', reference: 'HC' }),
        (e) => e instanceof W.WiseUnknown,
        `createTransfer must throw WiseUnknown on 200 ${label}`,
      );
      await assert.rejects(
        () => api.fund('777'),
        (e) => e instanceof W.WiseUnknown,
        `fund must throw WiseUnknown on 200 ${label} (never false REJECTED)`,
      );
    }

    // Explicit REJECTED status from Wise is still returned as REJECTED
    globalThis.fetch = async (url) => {
      if (String(url).includes('/balances')) return new Response(JSON.stringify([{ id: 55, currency: 'GBP', amount: { value: 5000 } }]), { status: 200 });
      return Response.json({ status: 'REJECTED', errorCode: 'insufficient_funds' });
    };
    assert.deepEqual(await api.fund('777'), { status: 'REJECTED', errorCode: 'insufficient_funds' });

    // HTTP 204 on DELETE deactivateRecipient still succeeds
    globalThis.fetch = async () => new Response(null, { status: 204 });
    await api.deactivateRecipient('10');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// =========================================================================================================
// 4. PAY-2: payoutView() projects only explicit creator-safe fields
// =========================================================================================================

test('PAY-2: payoutView projects only creator-safe fields and never leaks internal compliance/reviewer metadata', async () => {
  const { env, sql } = await makeWorld();
  const t = Date.now();
  sql.exec(`
    INSERT INTO payout_profiles (
      user_id, legal_name, country, tax_form, tax_form_ref, tax_signed_at, tax_expires_at, tax_treaty, tin_match,
      currency, agreement_version, agreement_accepted_at, eligibility, eligibility_source, identity_status, tax_status,
      tier2_status, tier2_ref, tier2_at, wise_recipient_id, recipient_currency, recipient_type, recipient_summary,
      recipient_verified_at, recipient_usable_at, recipient_country, recipient_holder, recipient_last4, recipient_hash,
      verification_type, verification_outcome, verification_resolved_name, verification_status,
      sanctions_status, transliterated_name, name_check_status, name_check_note, reviewed_by, reviewed_at, submitted_at, updated_at
    ) VALUES (
      'u_maker', 'Jane Maker', 'GB', 'W-8BEN', 'W8-REF-9', ${t}, ${t + 365 * DAY}, 'US-UK', 'matched',
      'GBP', '${P.AGREEMENT_VERSION}', ${t}, 'approved', 'review', 'approved', 'approved',
      'approved', 'didit_secret_ref', ${t}, 'wise_999', 'GBP', 'sort_code', 'sort code ••4321',
      ${t}, ${t}, 'GB', 'Jane Maker', '4321', 'secret_recipient_hash',
      'NAME_MATCHING', 'SUCCESS', 'Jane Maker', 'passed',
      'review', 'Jane Maker', 'review', 'INTERNAL OPS NOTE: do not show creator', 'u_admin', ${t}, ${t}, ${t}
    );
  `);
  const view = await P.payoutView(env, 'u_maker', S);
  assert.ok(view.profile);
  // Sensitive internal columns MUST NOT leak
  for (const forbidden of [
    'sanctions_status', 'sanctions_version', 'sanctions_at', 'name_check_note',
    'reviewed_by', 'reviewed_at', 'first_payout_reviewed_by', 'first_payout_reviewed_at',
    'fallback_doc_reviewed_by', 'fallback_doc_reviewed_at', 'tier2_ref', 'tier2_at',
    'recipient_hash', 'wise_recipient_id', 'tin_match', 'tax_treaty', 'eligibility_source',
    'verification_type', 'verification_outcome', 'verification_attempts',
  ]) {
    assert.equal(forbidden in view.profile, false, `payoutView().profile must not expose ${forbidden}`);
  }
  // Creator-needed fields MUST be preserved
  assert.equal(view.profile.legal_name, 'Jane Maker');
  assert.equal(view.profile.tax_form_ref, 'W8-REF-9');
  assert.equal(view.profile.recipient_verified_at, t);
  assert.equal(view.profile.name_check_status, 'review');
  assert.equal(view.profile.tier2_status, 'approved');
  // Gate computation STILL ran on the full internal profile before projection
  assert.deepEqual(view.gate, { reason: 'sanctions_review' });

  // Also verify HTTP creator write endpoints PUT /api/console/payout-profile & PUT /api/console/payout-recipient
  // project through creatorProfileView() and never leak internal payout_profiles fields
  const origin = 'https://creator.hearthcade.test';
  const sessionId = createHash('sha256').update('creator_tok').digest('hex');
  sql.prepare("UPDATE users SET creator = 1, creator_plan = 'lifetime', totp_enabled_at = 1 WHERE id = 'u_maker'").run();
  sql.prepare(
    "INSERT OR IGNORE INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_maker', ?, ?, ?, ?, 'app')",
  ).run(sessionId, t, t + DAY, t, t);
  const app = new Hono();
  app.use('*', async (c, next) => {
    const u = sql.prepare("SELECT * FROM users WHERE id = 'u_maker'").get();
    c.set('user', { ...u, has_creator: true });
    c.set('sites', { admin: origin, play: origin, creator: origin, split: true });
    c.set('site', 'creator');
    c.set('origin', origin);
    c.set('reqOrigin', origin);
    await next();
  });
  app.route('/api', earningsRoutes);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const headers = { cookie: '__Secure-gcp_session=creator_tok', 'content-type': 'application/json' };

  const putProf = await app.request(
    origin + '/api/console/payout-profile',
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({ legal_name: 'Jane Maker', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true }),
    },
    env,
  );
  assert.equal(putProf.status, 200);
  const profBody = await putProf.json();
  assert.ok(profBody.profile);
  assert.equal(profBody.profile.legal_name, 'Jane Maker');
  for (const forbidden of [
    'sanctions_status', 'name_check_note', 'reviewed_by', 'tier2_ref', 'recipient_hash', 'wise_recipient_id',
    'tin_match', 'tax_treaty', 'eligibility_source', 'verification_type', 'verification_outcome',
  ]) {
    assert.equal(forbidden in profBody.profile, false, `PUT /console/payout-profile must not expose ${forbidden}`);
  }

  // Re-seed internal markers and test PUT /api/console/payout-recipient (using mockWise via env.WISE_API_BASE='mock')
  sql.prepare(
    "UPDATE payout_profiles SET eligibility = 'approved', eligibility_source = 'fixture', identity_status = 'approved', tax_status = 'approved', tier2_status = 'approved', tier2_ref = 'didit_secret_2', reviewed_by = 'u_admin', sanctions_status = 'review', name_check_note = 'SECRET OPS NOTE 2' WHERE user_id = 'u_maker'",
  ).run();
  const putRec = await app.request(
    origin + '/api/console/payout-recipient',
    {
      method: 'PUT',
      headers,
      body: JSON.stringify({ type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }),
    },
    env,
  );
  assert.equal(putRec.status, 200);
  const recBody = await putRec.json();
  assert.ok(recBody.profile);
  assert.equal(recBody.profile.recipient_currency, 'GBP');
  assert.equal(recBody.profile.recipient_last4, '4321');
  for (const forbidden of [
    'sanctions_status', 'name_check_note', 'reviewed_by', 'tier2_ref', 'recipient_hash', 'wise_recipient_id',
    'tin_match', 'tax_treaty', 'eligibility_source', 'verification_type', 'verification_outcome',
  ]) {
    assert.equal(forbidden in recBody.profile, false, `PUT /console/payout-recipient must not expose ${forbidden}`);
  }
});

// =========================================================================================================
// 5. R1-P0-3 (A047 H6 / ADM-3): admin action:'remove' gates refunds on paid purchase history, not current price
// =========================================================================================================

test('R1-P0-3: admin action=remove sets removal_refunds=1 when paid purchases exist even if game was lowered to free', async () => {
  const { env, sql } = await makeWorld();
  const adm = makeAdminApp(env);
  await E.recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One',
    priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_rm1', paymentIntent: 'pi_rm1',
  });
  // Creator drops price to 0 before admin removes the game
  sql.exec("UPDATE projects SET price_cents = 0 WHERE id = 'g1'");
  const r1 = await adm.request('/api/admin/games/g1', 'PATCH', { action: 'remove', reason: 'policy violation' });
  assert.equal(r1.status, 200);
  const g1 = sql.prepare("SELECT status, removal_refunds FROM projects WHERE id = 'g1'").get();
  assert.deepEqual([g1.status, g1.removal_refunds], ['removed', 1]);

  // Free game with NO paid purchase history -> removal_refunds stays 0
  sql.exec("UPDATE projects SET price_cents = 0 WHERE id = 'g2'");
  const r2 = await adm.request('/api/admin/games/g2', 'PATCH', { action: 'remove', reason: 'creator request' });
  assert.equal(r2.status, 200);
  assert.equal(sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g2'").get().removal_refunds, 0);

  // Explicit refund_buyers: false still suppresses refunds even with paid purchases
  sql.exec("UPDATE projects SET status = 'live', removal_refunds = 0 WHERE id = 'g1'");
  const r3 = await adm.request('/api/admin/games/g1', 'PATCH', { action: 'remove', refund_buyers: false, reason: 'sunset' });
  assert.equal(r3.status, 200);
  assert.equal(sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 0);
});

// =========================================================================================================
// 6. R1-P0-4 (#717) & R1-P0-7 (A084 F5): wrapped risk holds & sanctions hiding over owner_suspended
// =========================================================================================================

test('R1-P0-4: clearing a risk signal or overturning an appeal strips wrapped risk-model suffix from takedown holds while preserving non-model holds', async () => {
  const { env, sql } = await makeWorld();
  const t = Date.now();
  await E.recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G1',
    priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_w1', paymentIntent: 'pi_w1',
  });
  await E.recordPurchase(env, S, {
    userId: 'u_buyer2', projectId: 'g1', ownerId: 'u_maker', title: 'G1',
    priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_w2', paymentIntent: 'pi_w2',
  });
  await E.recordPurchase(env, S, {
    userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'G2',
    priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_w3', paymentIntent: 'pi_w3',
  });
  const p1 = sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_w1'").get().id;
  const p2 = sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_w2'").get().id;
  const p3 = sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_w3'").get().id;

  // p1 has risk model: fraud_cluster, p2 has early fraud warning (non-model), p3 has risk model: value_transfer
  sql.prepare("UPDATE purchases SET risk_hold = 'risk model: fraud_cluster' WHERE id = ?").run(p1);
  sql.prepare("UPDATE purchases SET risk_hold = 'early fraud warning issfr_1' WHERE id = ?").run(p2);
  sql.prepare("UPDATE purchases SET risk_hold = 'risk model: value_transfer' WHERE id = ?").run(p3);
  sql.exec(`
    INSERT INTO risk_cases (creator_id, level, level_since, updated_at) VALUES ('u_maker', 3, ${t}, ${t});
    INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen, evidence) VALUES
      ('rs_1', 'u_maker', 'fraud_cluster', 'FRAUD', 'strong', 'active', 0, 0, 1, ${t}, ${t}, '{}'),
      ('rs_2', 'u_maker', 'value_transfer', 'MOVE', 'strong', 'active', 0, 1, 1, ${t}, ${t}, '{}');
    INSERT INTO risk_signal_sales (signal_id, item, sale_id) VALUES ('rs_1', 'game', '${p1}'), ('rs_2', 'game', '${p3}');
    INSERT INTO risk_appeals (id, creator_id, case_ref, statement, status, created_at) VALUES ('ap_1', 'u_maker', 'u_maker', 'Legitimate sales please review', 'open', ${t});
  `);

  // Takedown wraps existing holds on g1 and g2 behind " || was: "
  await TD.takedownGame(env, sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'misleading', 'test', 'admin', (o, g, w) => RA.holdGameEarnings(env, o, g, w), t);
  await TD.takedownGame(env, sql.prepare("SELECT * FROM projects WHERE id = 'g2'").get(), 'misleading', 'test', 'admin', (o, g, w) => RA.holdGameEarnings(env, o, g, w), t);
  assert.match(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p1).risk_hold, /^takedown:.*\|\| was: risk model: fraud_cluster$/);
  assert.match(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p2).risk_hold, /^takedown:.*\|\| was: early fraud warning issfr_1$/);
  assert.match(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p3).risk_hold, /^takedown:.*\|\| was: risk model: value_transfer$/);

  // Action 1: clear signal rs_2 -> strips wrapped risk model suffix from p3 while keeping takedown hold active
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'clear', signal: 'rs_2', note: 'verified innocent' });
  const p3AfterClear = sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p3).risk_hold;
  assert.ok(p3AfterClear.startsWith('takedown:') && !p3AfterClear.includes('|| was:'), `expected stripped takedown hold, got ${p3AfterClear}`);

  // Action 2: overturn appeal -> strips wrapped risk model suffix from p1, leaves p2's EFW wrapped hold intact
  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'answer_appeal', appeal: 'ap_1', outcome: 'overturned', note: 'appeal accepted' });
  const p1AfterAppeal = sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p1).risk_hold;
  const p2AfterAppeal = sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p2).risk_hold;
  assert.ok(p1AfterAppeal.startsWith('takedown:') && !p1AfterAppeal.includes('|| was:'), `expected stripped takedown hold on p1, got ${p1AfterAppeal}`);
  assert.match(p2AfterAppeal, /\|\| was: early fraud warning issfr_1$/, 'non-model EFW hold must be preserved');

  // Lifting the takedowns now releases p1 and p3 cleanly instead of resurrecting cleared model holds, while p2 returns to EFW
  await E.liftTakedown(env, 'g1');
  await E.liftTakedown(env, 'g2');
  assert.match(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p1).risk_hold, /^resolved:/);
  assert.match(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p3).risk_hold, /^resolved:/);
  assert.equal(sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(p2).risk_hold, 'early fraud warning issfr_1');
});

test('R1-P0-7: confirming sanctions finding overrides owner_suspended hiding so unsuspending never unhides sanctioned games', async () => {
  const { env, sql } = await makeWorld();
  const t = Date.now();
  await RK.hideOwnerGamesStmt(env.DB, 'u_maker', 'owner_suspended', t, ['reports', 'admin']).run();
  assert.equal(sql.prepare("SELECT hidden_reason FROM projects WHERE id = 'g1'").get().hidden_reason, 'owner_suspended');

  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'finding', finding: 'sanctions', note: 'OFAC confirmed' });
  const mid = sql.prepare("SELECT hidden_reason, hidden_prev_reason FROM projects WHERE id = 'g1'").get();
  assert.deepEqual([mid.hidden_reason, mid.hidden_prev_reason], ['risk_sanctions', 'owner_suspended']);

  // Unsuspending the account must NOT unhide the sanctioned game
  await RK.unhideOwnerGamesStmt(env.DB, 'u_maker', 'owner_suspended').run();
  const after = sql.prepare("SELECT hidden_at, hidden_reason FROM projects WHERE id = 'g1'").get();
  assert.ok(after.hidden_at != null);
  assert.equal(after.hidden_reason, 'risk_sanctions');
});

// =========================================================================================================
// 7. RFD-1 Case 5: appeal-window risk_penalty_holds releases immediately on full/partial refund and restores on fail
// =========================================================================================================

test('RFD-1 Case 5: refunding a sale during the 30-day appeal window immediately releases/reduces its penalty hold', async () => {
  const { env, sql } = await makeWorld();
  const T = Date.now();
  const buy = async (pi, proj, ageDays) => {
    const uid = 'u_' + pi;
    sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(uid, uid + '@x.test');
    await E.recordPurchase(env, S, {
      userId: uid, projectId: proj, ownerId: 'u_maker', title: proj,
      priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi,
    });
    const id = sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get(pi).id;
    const at = T - ageDays * DAY;
    sql.prepare('UPDATE purchases SET risk_hold = NULL, created_at = ? WHERE id = ?').run(at, id);
    sql.prepare('UPDATE creator_ledger SET evidence_hold = 0, created_at = ?, available_at = ? WHERE ref = ?').run(at, at + 14 * DAY, id);
    return id;
  };
  const p1 = await buy('pi_rfd1', 'g1', 90); // outside 60-day refund window -> released with 20% (170p) appeal-window penalty
  const p2 = await buy('pi_rfd2', 'g1', 95); // second released sale with 20% (170p) appeal-window penalty
  await buy('pi_rfd3', 'g2', 90); // clean sale on g2 (850p available)

  await RA.riskAction(env, S, 'u_admin', 'u_maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'misleading', note: 'bad listing' });
  await R.removalRefunds(env, { async refund() { throw new Error('no in-window refunds expected'); } });

  // Initially: 3 * 850 = 2550 total, 2 * 170 = 340 penalty held -> 2210 available
  assert.equal((await P.balanceOf(env, 'u_maker', T + DAY)).available, 2210);
  assert.equal((await RP.creatorPenaltyView(env, 'u_maker', T + DAY))[0].held, 340);

  // Full refund of p1 DURING the 30-day appeal window -> p1's 170p penalty immediately released (available = 2*850 - 170 = 1530, NOT 1360!)
  await R.recordStripeRefund(env, { id: 're_full_p1', amount: 1000, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_rfd1' }, 'admin');
  await R.settleStripeRefunds(env, 'pi_rfd1');
  assert.equal((await P.balanceOf(env, 'u_maker', T + DAY)).available, 1530, 'full refund must immediately release appeal-window penalty');
  assert.equal(sql.prepare('SELECT held_pence FROM risk_penalty_holds WHERE purchase_id = ?').get(p1).held_pence, 0);
  assert.equal((await RP.creatorPenaltyView(env, 'u_maker', T + DAY))[0].held, 170);
  assert.equal((await RA.riskCase(env, 'u_maker')).findings[0].penalty_held, 170);

  // Partial 50% refund of p2 DURING appeal window -> p2's penalty immediately halves from 170p to 85p
  await R.recordStripeRefund(env, { id: 're_part_p2', amount: 500, currency: 'gbp', status: 'succeeded', payment_intent: 'pi_rfd2' }, 'admin');
  await R.settleStripeRefunds(env, 'pi_rfd2');
  assert.equal(sql.prepare('SELECT held_pence FROM risk_penalty_holds WHERE purchase_id = ?').get(p2).held_pence, 85);
  assert.equal((await P.balanceOf(env, 'u_maker', T + DAY)).available, 850 + 425 - 85);
  assert.equal((await RP.creatorPenaltyView(env, 'u_maker', T + DAY))[0].held, 85);

  // If that partial refund later fails, p2's share restores to 850p and its held penalty restores to 170p
  await R.recordStripeRefund(env, { id: 're_part_p2', amount: 500, currency: 'gbp', status: 'failed', failure_reason: 'expired_or_canceled_card', payment_intent: 'pi_rfd2' }, 'webhook');
  await R.settleStripeRefunds(env, 'pi_rfd2');
  assert.equal(sql.prepare('SELECT held_pence FROM risk_penalty_holds WHERE purchase_id = ?').get(p2).held_pence, 170);
  assert.equal((await P.balanceOf(env, 'u_maker', T + DAY)).available, 850 + 850 - 170);
});

// =========================================================================================================
// 8. RSK-1 & ENG-4: batched evaluateCreator (< 100 queries for 360 sales) & 1000-query D1 limit guard
// =========================================================================================================

test('RSK-1: evaluateCreator stays well under 100 D1 queries for 360 held sales and preserves resolved decisions', async () => {
  const { env, sql } = await makeWorld();
  const T = Date.now();
  // Seed 360 sales in a single bulk SQL script (triggers repeat_cluster / fraud_cluster + double-weak holds)
  sql.exec('BEGIN');
  for (let i = 0; i < 360; i++) {
    const pid = `p_bulk_${i}`;
    const uid = `u_bk_${i}`;
    const resolved = i === 0 ? "'resolved: admin cleared'" : 'NULL';
    sql.exec(`
      INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('${uid}', '${uid}@x.test', 'B', '', 'user', 'active', ${T - 3600_000});
      INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, currency, status, provider, provider_ref, payment_intent, card_fp, radar_level, buyer_account_age_h, risk_hold, efw_ref, created_at)
      VALUES ('${pid}', '${uid}', 'g1', 'u_maker', 1000, 150, 850, 'gbp', 'paid', 'stripe', 'cs_bk_${i}', 'pi_bk_${i}', 'card_f_${i % 5}', 'elevated', 1, ${resolved}, ${i < 60 ? `'efw_${i}'` : 'NULL'}, ${T - 1000});
      INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, evidence_hold)
      VALUES ('u_maker', 'sale', 850, '${pid}', 'sale', ${T}, ${T - 1000}, 'gbp', 'sale:${pid}', 0);
    `);
  }
  sql.exec('COMMIT');

  const st = { ...S, risk_model_enabled: true, risk_mode_fraud_cluster: 'hold', risk_mode_repeat_cluster: 'hold', risk_mode_sale_double_weak: 'hold' };
  const { result, queries } = await withQueryBudget(env.DB, () => RK.evaluateCreator(env, st, 'u_maker', 'bulk_test', T), MAX_QUERIES_PER_INVOCATION);
  assert.ok(queries < 100, `expected < 100 queries for 360 sales, ran ${queries}`);
  assert.ok(result.signals.length >= 1);
  // Pre-resolved sale stays resolved; un-decided sales get held + ledger evidence_hold=1
  assert.equal(sql.prepare("SELECT risk_hold FROM purchases WHERE id = 'p_bulk_0'").get().risk_hold, 'resolved: admin cleared');
  assert.equal(sql.prepare("SELECT evidence_hold FROM creator_ledger WHERE ref = 'p_bulk_0'").get().evidence_hold, 0);
  const heldCount = sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE owner_id = 'u_maker' AND risk_hold LIKE 'risk model:%'").get().n;
  assert.equal(heldCount, 359);
  const ledgerHeld = sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE user_id = 'u_maker' AND evidence_hold = 1").get().n;
  assert.equal(ledgerHeld, 359);
});

test('ENG-4: d1-limits enforces the 1,000-queries-per-invocation D1 limit via withQueryBudget, beginInvocation/resetQueryCount, and D1_MAX_QUERIES', async () => {
  const db = makeDb();

  // 1) withQueryBudget enforces 1,000-query cap inside an invocation scope
  let ran = 0;
  await assert.rejects(
    () => withQueryBudget(db, async () => {
      for (let i = 0; i < MAX_QUERIES_PER_INVOCATION + 50; i++) {
        await db.prepare('SELECT 1').first();
        ran++;
      }
    }),
    /D1_ERROR: too many queries per invocation: 1001 > 1000/,
  );
  assert.equal(ran, MAX_QUERIES_PER_INVOCATION);

  // 2) beginInvocation / resetQueryCount / endInvocation resets cleanly across invocations
  beginInvocation(db);
  for (let i = 0; i < 600; i++) await db.prepare('SELECT 1').first();
  assert.equal(getQueryCount(db), 600);
  resetQueryCount(db);
  assert.equal(getQueryCount(db), 0);
  for (let i = 0; i < 600; i++) await db.prepare('SELECT 1').first();
  assert.equal(endInvocation(db), 600);
  // Outside an invocation scope, multi-step test setup does not falsely fail
  for (let i = 0; i < 500; i++) await db.prepare('SELECT 1').first();
  assert.equal((await db.prepare('SELECT 1 AS ok').first()).ok, 1);

  // 3) D1_MAX_QUERIES=1000 enforces the 1,000-query guard globally on a bare DatabaseSync
  const sub = spawnSync(
    process.execPath,
    ['--import', './tests/d1-limits.mjs', '-e', "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(':memory:'); for (let i = 0; i < 1050; i++) db.prepare('SELECT 1').get();"],
    { cwd: REPO, env: { ...process.env, D1_MAX_QUERIES: '1000' }, encoding: 'utf8' },
  );
  assert.notEqual(sub.status, 0);
  assert.match(sub.stderr, /D1_ERROR: too many queries per invocation: 1001 > 1000/);
});

// =========================================================================================================
// 9. KYC-1: short/particle name tokens + extended Latin folding
// =========================================================================================================

test('KYC-1: preserves 2-char/particle names and folds extended Latin accurately without flooding false positives', () => {
  const score = (a, b) => SC.nameScore(SC.tokens(SC.normalize(a)), SC.tokens(SC.normalize(b)));

  // Extended Latin folding (Azerbaijani, Turkish, Polish, Nordic)
  assert.equal(SC.normalize('Elçin Məmmədov'), 'elcin mammadov');
  assert.equal(SC.hasNonLatin('Elçin Məmmədov'), false);
  assert.equal(score('Elçin Məmmədov', 'Mammadov, Elcin'), 1);
  assert.equal(SC.normalize('Łukasz Żółć'), 'lukasz zolc');
  assert.equal(SC.normalize('Şükrü Ğüler'), 'sukru guler');
  assert.equal(SC.normalize('Øystein Đorđević'), 'oystein dordevic');

  // 2-char and particle-heavy names match accurately in any word order
  assert.equal(score('Le Van An', 'AN, Le Van'), 1);
  assert.equal(score('Yi Du', 'DU, Yi'), 1);
  assert.equal(score('Van De La Co', 'CO, Van De La'), 1);

  // Full screen() index + country match works end-to-end
  const list = [
    { uid: 'SDN:1', list: 'SDN', etype: 'individual', name: 'AN, Le Van', norm: SC.normalize('AN, Le Van'), countries: 'VN', programs: 'SDGT', primary: 'AN, Le Van' },
    { uid: 'SDN:2', list: 'SDN', etype: 'individual', name: 'DU, Yi', norm: SC.normalize('DU, Yi'), countries: 'CN', programs: 'SDGT', primary: 'DU, Yi' },
    { uid: 'SDN:3', list: 'SDN', etype: 'individual', name: 'CO, Van De La', norm: SC.normalize('CO, Van De La'), countries: 'VN', programs: 'SDGT', primary: 'CO, Van De La' },
    { uid: 'SDN:4', list: 'SDN', etype: 'individual', name: 'MAMMADOV, Elcin', norm: SC.normalize('MAMMADOV, Elcin'), countries: 'AZ', programs: 'SDGT', primary: 'MAMMADOV, Elcin' },
  ];
  assert.equal(SC.screen(list, { names: ['Le Van An'], countries: ['VN'], etype: 'individual' })[0]?.level, 'review');
  assert.equal(SC.screen(list, { names: ['Yi Du'], countries: ['CN'], etype: 'individual' })[0]?.level, 'review');
  assert.equal(SC.screen(list, { names: ['Van De La Co'], countries: ['VN'], etype: 'individual' })[0]?.level, 'review');
  assert.equal(SC.screen(list, { names: ['Elçin Məmmədov'], countries: ['AZ'], etype: 'individual' })[0]?.level, 'review');

  // Non-false-positive controls
  assert.equal(score('De La', 'Van De La Co'), 0, 'all-particle partial subset must not match longer name');
  assert.equal(score('Le Van', 'Le Van An'), 0, 'all-particle partial subset must not match Le Van An');
  assert.equal(score('Le Van Binh', 'Le Van An'), 0);
  assert.equal(score('Yi Chen', 'Yi Du'), 0);
  assert.equal(score('Acme Ltd', 'ACME LLC'), 1, 'company legal forms still normalize for entity matching');
});

// =========================================================================================================
// 10. JAM-1, JAM-2, JAM-15: jury criterion cash prizes, telemetry anti-self-play, >100 entry ranking chunking
// =========================================================================================================

test('JAM-1: criterion:* cash prizes strictly use jury rubric scores and refuse rankings-only jams with community votes', async () => {
  const { env, sql } = await makeWorld();
  const T = Date.now();
  sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES
      ('u_c2', 'c2@x.test', 'C2', '', 'user', 'active', 0, 1),
      ('u_j_ind', 'ji@x.test', 'IndJudge', '', 'user', 'active', 0, 1),
      ('u_v1', 'v1@x.test', 'V1', '', 'user', 'active', 0, 1),
      ('u_v2', 'v2@x.test', 'V2', '', 'user', 'active', 0, 1),
      ('u_v3', 'v3@x.test', 'V3', '', 'user', 'active', 0, 1);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at)
      VALUES ('g_comm', 'u_maker', 'gc', 'Community Fav', 'live', 0, 1, 0, 0),
             ('g_jury', 'u_c2', 'gj', 'Jury Fav', 'live', 0, 1, 0, 0);
    INSERT INTO jams (id, slug, title, theme, criteria, starts_at, ends_at, voting_ends_at, host_id, featured, judging_mode, min_play_seconds, created_at)
      VALUES ('j_pl', 'j-pl', 'PL Jam', '', '["Fun","Art"]', ${T - 5 * DAY}, ${T - 3 * DAY}, ${T - DAY}, 'u_admin', 1, 'jury', 0, 0),
             ('j_rb', 'j-rb', 'Rubric Jam', '', '["Fun","Art"]', ${T - 5 * DAY}, ${T - 3 * DAY}, ${T - DAY}, 'u_admin', 1, 'jury', 0, 0);
  `);
  for (const jid of ['j_pl', 'j_rb']) {
    sql.exec(`
      INSERT INTO jam_entries (jam_id, project_id, user_id, submitted_at) VALUES ('${jid}', 'g_comm', 'u_maker', ${T - 4 * DAY}), ('${jid}', 'g_jury', 'u_c2', ${T - 4 * DAY});
      INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('${jid}', 'u_admin', 0, 'u_admin', 0), ('${jid}', 'u_j_ind', 1, 'u_admin', 0);
    `);
    for (const v of ['u_v1', 'u_v2', 'u_v3']) {
      sql.exec(`
        INSERT INTO jam_votes (jam_id, project_id, voter_id, criterion, score, at, play_seconds) VALUES
          ('${jid}', 'g_comm', '${v}', 'Fun', 5, ${T - 2 * DAY}, 120),
          ('${jid}', 'g_comm', '${v}', 'Art', 5, ${T - 2 * DAY}, 120),
          ('${jid}', 'g_jury', '${v}', 'Fun', 1, ${T - 2 * DAY}, 120),
          ('${jid}', 'g_jury', '${v}', 'Art', 1, ${T - 2 * DAY}, 120);
      `);
    }
    await JP.createJamPrize(env, jid, { slot_key: 'best_fun', track: 'criterion:Fun', rank_from: 1, rank_to: 1, kind: 'cash_gbp', amount_pence: 20000, label_i18n: { en: 'Best Fun' } }, T - 5 * DAY);
  }

  // Jam 1: Plackett-Luce rankings only (no jury rubric scores) -> criterion:Fun cash prize MUST reject with cash_requires_jury
  sql.exec(`
    INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES
      ('j_pl', 'r2:final', 'u_admin', 'g_jury', 1, ${T - 2 * DAY}),
      ('j_pl', 'r2:final', 'u_admin', 'g_comm', 2, ${T - 2 * DAY}),
      ('j_pl', 'r2:final', 'u_j_ind', 'g_jury', 1, ${T - 2 * DAY}),
      ('j_pl', 'r2:final', 'u_j_ind', 'g_comm', 2, ${T - 2 * DAY});
  `);
  await assert.rejects(() => JP.freezeJamResults(env, 'j_pl', { actorId: 'u_admin', now: T }), (e) => e.code === 'cash_requires_jury');

  // Jam 2: Jury rubric scores favor g_jury on Fun (5 vs 2) even though community favored g_comm (5 vs 1) -> g_jury MUST win!
  for (const jg of ['u_admin', 'u_j_ind']) {
    sql.exec(`
      INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES
        ('j_rb', 'g_jury', '${jg}', 'Fun', 5, ${T - 2 * DAY}),
        ('j_rb', 'g_jury', '${jg}', 'Art', 4, ${T - 2 * DAY}),
        ('j_rb', 'g_comm', '${jg}', 'Fun', 2, ${T - 2 * DAY}),
        ('j_rb', 'g_comm', '${jg}', 'Art', 5, ${T - 2 * DAY});
    `);
  }
  await JP.freezeJamResults(env, 'j_rb', { actorId: 'u_admin', now: T });
  const winner = sql.prepare("SELECT project_id, user_id FROM jam_awards WHERE jam_id = 'j_rb' AND kind = 'cash_gbp'").get();
  assert.deepEqual({ ...winner }, { project_id: 'g_jury', user_id: 'u_c2' });
});

test('JAM-2: telemetry playtime rankings exclude owner/team self-play, pre-jam/post-close plays, non-player kinds, and suspended users', async () => {
  const { env, sql } = await makeWorld();
  const T = Date.now();
  const start = T - 5 * DAY, end = T - 3 * DAY, close = T - DAY;
  sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
      ('u_c2', 'c2@x.test', 'C2', '', 'user', 'active', 0),
      ('u_mate', 'mate@x.test', 'Mate', '', 'user', 'active', 0),
      ('u_locked', 'lk@x.test', 'Locked', '', 'user', 'active', 0),
      ('u_susp', 'sp@x.test', 'Susp', '', 'user', 'suspended', 0),
      ('u_ext', 'ext@x.test', 'Ext', '', 'user', 'active', 0);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at) VALUES
      ('g_cheat', 'u_maker', 'gch', 'Cheater', 'live', 0, 1, 0, 0),
      ('g_legit', 'u_c2', 'glg', 'Legit', 'live', 0, 1, 0, 0);
    INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g_cheat', 'u_mate', 'member', 'u_maker', 0, 0);
    INSERT INTO jams (id, slug, title, theme, starts_at, ends_at, voting_ends_at, host_id, featured, judging_mode, created_at)
      VALUES ('j_tel', 'j-tel', 'Tel Jam', '', ${start}, ${end}, ${close}, 'u_admin', 1, 'telemetry', 0);
    INSERT INTO jam_entries (jam_id, project_id, user_id, locked_members_json, submitted_at) VALUES
      ('j_tel', 'g_cheat', 'u_maker', '["u_maker","u_locked"]', ${start + DAY}),
      ('j_tel', 'g_legit', 'u_c2', '["u_c2"]', ${start + DAY});
    INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted) VALUES
      ('pl_owner', 'g_cheat', 1, 'live', 'u_maker', 'player', ${start + DAY}, ${start + DAY + 36000_000}, ${start + DAY + 36000_000}, 36000, 0, 1),
      ('pl_mate', 'g_cheat', 1, 'live', 'u_mate', 'player', ${start + DAY}, ${start + DAY + 7200_000}, ${start + DAY + 7200_000}, 7200, 0, 1),
      ('pl_locked', 'g_cheat', 1, 'live', 'u_locked', 'player', ${start + DAY}, ${start + DAY + 7200_000}, ${start + DAY + 7200_000}, 7200, 0, 1),
      ('pl_pre', 'g_cheat', 1, 'live', 'u_ext', 'player', ${start - 10_000}, ${start + 590_000}, ${start + 590_000}, 600, 0, 1),
      ('pl_post', 'g_cheat', 1, 'live', 'u_ext', 'player', ${close + 10_000}, ${close + 610_000}, ${close + 610_000}, 600, 0, 1),
      ('pl_prev', 'g_cheat', 1, 'live', 'u_ext', 'preview', ${start + DAY}, ${start + DAY + 600_000}, ${start + DAY + 600_000}, 600, 0, 1),
      ('pl_susp', 'g_cheat', 1, 'live', 'u_susp', 'player', ${start + DAY}, ${start + DAY + 600_000}, ${start + DAY + 600_000}, 600, 0, 1),
      ('pl_legit', 'g_legit', 1, 'live', 'u_ext', 'player', ${start + 2 * DAY}, ${start + 2 * DAY + 600_000}, ${start + 2 * DAY + 600_000}, 600, 0, 1);
  `);
  const audit = await JP.auditJamCommunityVotes(env, 'j_tel', T);
  const byId = Object.fromEntries(audit.entries.map((e) => [e.project_id, e]));
  assert.equal(byId.g_cheat.telemetry_seconds, 0, 'all invalid/self-play/out-of-window plays must be excluded');
  assert.equal(byId.g_legit.telemetry_seconds, 600);
});

test('JAM-15: saveJuryRanking and admin /jams/:id/jury-rankings handle >100 entries without exceeding D1 100-variable limit', async () => {
  const { env, sql } = await makeWorld();
  const adm = makeAdminApp(env);
  const T = Date.now();
  sql.exec(`
    INSERT INTO jams (id, slug, title, theme, starts_at, ends_at, voting_ends_at, host_id, featured, judging_mode, created_at)
      VALUES ('j_big', 'j-big', 'Big Jam', '', ${T - 5 * DAY}, ${T - DAY}, ${T + DAY}, 'u_admin', 1, 'jury', 0);
    INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_big', 'u_admin', 0, 'u_admin', 0);
  `);
  const order = [];
  sql.exec('BEGIN');
  for (let i = 0; i < 105; i++) {
    const pid = `gb_${i}`;
    order.push(pid);
    sql.exec(`
      INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at)
      VALUES ('${pid}', 'u_maker', '${pid}', 'Game ${i}', 'live', 0, 1, 0, 0);
      INSERT INTO jam_entries (jam_id, project_id, user_id, submitted_at) VALUES ('j_big', '${pid}', 'u_maker', ${T - 4 * DAY});
    `);
  }
  sql.exec('COMMIT');

  // 1) Direct saveJuryRanking (src/jam-jury.ts) with 105 entries
  const res1 = await JJ.saveJuryRanking(env.DB, { id: 'j_big', results_status: 'open' }, 'u_admin', { batch_id: 'b_direct', order }, T);
  assert.deepEqual(res1, { batch_id: 'b_direct', count: 105 });
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM jam_jury_rankings WHERE jam_id = 'j_big' AND batch_id = 'b_direct'").get().n, 105);

  // 2) Admin HTTP route POST /api/admin/jams/:id/jury-rankings (src/routes/admin.ts) with 105 entries
  const res2 = await adm.request('/api/admin/jams/j_big/jury-rankings', 'POST', { batch_id: 'b_admin', order });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.count, 105);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM jam_jury_rankings WHERE jam_id = 'j_big' AND batch_id = 'b_admin'").get().n, 105);

  // 3) Conflict of interest on the 105th entry (in the second chunk!) is still caught by both paths
  sql.exec("UPDATE projects SET owner_id = 'u_admin' WHERE id = 'gb_104'");
  await assert.rejects(() => JJ.saveJuryRanking(env.DB, { id: 'j_big', results_status: 'open' }, 'u_admin', { batch_id: 'b_coi', order }, T), (e) => e.code === 'conflict_of_interest');
  const res3 = await adm.request('/api/admin/jams/j_big/jury-rankings', 'POST', { batch_id: 'b_coi2', order });
  assert.equal(res3.status, 403);
  assert.equal((await res3.json()).code, 'conflict_of_interest');
});

// =========================================================================================================
// 11. DEC-1: currencyAllowed permits CNY when payout_alipay_enabled is true (default launch list fail-closed)
// =========================================================================================================

test('DEC-1: currencyAllowed allows CNY when payout_alipay_enabled=true on the default launch currency list and stays fail-closed when false', async () => {
  const launchOff = { ...S, payout_recipient_currencies: 'GBP, EUR, USD, CAD, AUD, JPY', payout_alipay_enabled: false };
  const launchOn = { ...launchOff, payout_alipay_enabled: true };
  assert.equal(P.currencyAllowed(launchOff, 'CNY'), false, 'fail-closed default');
  assert.equal(P.currencyAllowed(launchOn, 'CNY'), true, 'enabled via payout_alipay_enabled');
  assert.equal(P.currencyAllowed(launchOn, 'cny'), true);
  assert.equal(P.currencyAllowed(launchOn, 'BRL'), false, 'unlisted non-CNY currencies remain closed');

  // End-to-end profile -> requirements -> bind -> quote for CN creator using default launch currency list + payout_alipay_enabled=true
  const { env, sql } = await makeWorld();
  const wise = W.mockWise(true);
  await P.setProfile(env, 'u_maker', { legal_name: 'ZHANG San', country: 'CN', tax_form: 'W-8BEN', currency: 'CNY', confirm: true, accept: true }, launchOn);
  const t = Date.now();
  sql.exec(`UPDATE payout_profiles SET eligibility = 'approved', eligibility_source = 'fixture', identity_status = 'approved', tax_status = 'approved', tax_expires_at = ${t + 365 * DAY} WHERE user_id = 'u_maker'`);
  const reqs = await P.payoutRequirements(env, launchOn, 'u_maker', null, wise);
  assert.deepEqual(reqs.types.map((x) => x.type), ['chinese_alipay']);
  await P.bindRecipient(env, launchOn, 'u_maker', { type: 'chinese_alipay', details: { accountNumber: '13800138000' } }, wise);
  sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
  for (let i = 0; i < 6; i++) {
    const uid = 'u_cny_' + i;
    sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(uid, uid + '@x.test');
    await E.recordPurchase(env, launchOn, {
      userId: uid, projectId: 'g1', ownerId: 'u_maker', title: 'G',
      priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_cny_' + i, paymentIntent: 'pi_cny_' + i,
    });
  }
  sql.exec('UPDATE purchases SET risk_hold = NULL; UPDATE creator_ledger SET available_at = 0, evidence_hold = 0;');
  const q = await P.requestPayout(env, launchOn, 'u_maker', 10000, wise);
  assert.equal(q.receive_currency, 'CNY');
  assert.equal(q.status, 'quoted');
});
