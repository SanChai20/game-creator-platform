// PR-1C acceptance & regression tests — Stripe/Wise/TaxBandits/Ledger/Checkout Closures:
// - src/money.ts & src/payouts.ts: IDR/VND 0-decimal, BHD/JOD/KWD/OMR/TND 3-decimal minorUnits/minorDecimals & storeWiseEvent
// - src/taxbandits.ts & /api/taxbandits/webhook: ±300s timestamp replay guard (unix + ISO, 401 on stale)
// - src/payout-delegation.ts: decideChange skips appliedNow() on 4xx AppError & resets 'applying' to 'pending'/'void'
// - src/project-ledger.ts: projectFigures isolated per project, matches ownerLedger, zero account-wide leak
// - src/payouts.ts: releaseSettlementHold keeps evidence_hold=1 & CHARGE_RISK_PENDING until fillProcessingFees;
//   follow() checks funded() race ('raced' never becomes 'sent'), safety_no cancels unfunded transfer, captureGbpUsdRate
// - src/refunds.ts: 'disputed' reason, playTimes clean closed vs stale unclosed, accountReview deleted_abuse_hashes,
//   syncRefund runs caseRefundOutcome when charge.refunded settled first, removalRefunds sweeps non-takedown pending/refunding,
//   ignores stripe_unknown in retry budget, coalesces saleRefundedMail
// - src/earnings.ts & src/routes/api.ts: giftDeliveryIneligible, blockedRefund (offline, DMCA, broken gift invariant),
//   openCheckout 'unpaid' & 'expired' handling, /stripe/webhook expired/async_payment_failed, /billing/confirm ownership
//   & rate limit, ORDERS_SQL dispute_open_at/dispute_ref, Adaptive Pricing partial foreign refund & dispute currency
// - src/stripe.ts & src/wise.ts: HTTP-Date Retry-After parsing, 429/5xx retries, sanitized error messages (no vendor leak)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { AppError } = await import('../src/env.ts');
const Money = await import('../src/money.ts');
const { recordPurchase, holdSale, setProcessingFee, partialRefund, applyDispute } = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const L = await import('../src/project-ledger.ts');
const D = await import('../src/payout-delegation.ts');
const R = await import('../src/refunds.ts');
const H = await import('../src/purchase-help.ts');
const T = await import('../src/taxbandits.ts');
const StripeMod = await import('../src/stripe.ts');
const WiseMod = await import('../src/wise.ts');
const { abuseHash } = await import('../src/account.ts');
const { takedownGame } = await import('../src/takedown.ts');
const { createDiscount, checkDiscount, holdFor } = await import('../src/coupons.js');
const { devOutbox } = await import('../src/mail.ts');
const { SETTING_DEFS, putSettings } = await import('../src/settings.ts');
const { api, processStripeEvent } = await import('../src/routes/api.ts');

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
  const one = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };

function world(extra = {}) {
  const DB = d1();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
      ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0),
      ('u_fin', 'f@studio.test', 'Fin', '', 'user', 'active', 0),
      ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 0),
      ('u_friend', 'fr@buyer.test', 'Friend', '', 'user', 'active', 0),
      ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES
      ('g1', 'u_maker', 'g1', 'Game One', 'live', 1000, 1, 500, 0, 0),
      ('g2', 'u_maker', 'g2', 'Game Two', 'live', 2000, 0, 0, 0, 0);
  `);
  return {
    DB,
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_API_BASE: 'https://stripe.test',
    SESSION_SECRET: 'sec_pr1c_ledger_123456',
    DEV_MAIL: '1',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    ...extra,
  };
}

function mountApi(env, user) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    c.set('sites', SITES);
    c.set('site', 'play');
    c.set('origin', SITES.play);
    c.set('reqOrigin', SITES.play);
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (method, path, body, headers = {}) => {
    const res = await app.request(SITES.play + '/api' + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    }, env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

test('money.ts minorUnits/minorDecimals & storeWiseEvent IDR/VND/3-decimal scaling', async () => {
  assert.equal(Money.minorDecimals('IDR'), 0);
  assert.equal(Money.minorUnits('VND'), 0);
  for (const c of ['BHD', 'JOD', 'KWD', 'OMR', 'TND']) {
    assert.equal(Money.minorDecimals(c), 3, c);
    assert.equal(Money.minorUnits(c.toLowerCase()), 3, c);
  }
  assert.equal(Money.minorDecimals('GBP'), 2);
  assert.equal(Money.money(15000, 'IDR'), 'IDR 15000');
  assert.equal(Money.money(1500, 'KWD'), 'KWD 1.500');

  const env = world();
  await P.storeWiseEvent(env, 'del_idr', 'tr_1', 'funds_refunded', { refundAmount: 15000, refundCurrency: 'IDR' });
  await P.storeWiseEvent(env, 'del_vnd', 'tr_2', 'funds_refunded', { refundAmount: 25000, refundCurrency: 'VND' });
  await P.storeWiseEvent(env, 'del_kwd', 'tr_3', 'funds_refunded', { refundAmount: 1.25, refundCurrency: 'KWD' });
  await P.storeWiseEvent(env, 'del_usd', 'tr_4', 'funds_refunded', { refundAmount: 12.34, refundCurrency: 'USD' });

  const got = Object.fromEntries(env.DB.sql.prepare('SELECT id, refund_amount, refund_currency FROM wise_events').all().map((r) => [r.id, r]));
  assert.equal(got.del_idr.refund_amount, 15000);
  assert.equal(got.del_vnd.refund_amount, 25000);
  assert.equal(got.del_kwd.refund_amount, 1250);
  assert.equal(got.del_usd.refund_amount, 1234);
});

test('TaxBandits ±300s timestamp replay guard (unit + /api/taxbandits/webhook 401)', async () => {
  const env = world({ TAXBANDITS_CLIENT_ID: 'cid', TAXBANDITS_CLIENT_SECRET: 'sec', TAXBANDITS_USER_TOKEN: 'tok' });
  const at = 1_750_000_000_000;
  const freshSec = String(Math.floor(at / 1000) - 299);
  const stalePast = String(Math.floor(at / 1000) - 301);
  const staleFuture = String(Math.floor(at / 1000) + 301);
  const freshIso = new Date(at + 120_000).toISOString();

  assert.equal(await T.webhookValid(env, await T.webhookSignature(env, freshSec), freshSec, at), true);
  assert.equal(await T.webhookValid(env, await T.webhookSignature(env, freshIso), freshIso, at), true);
  assert.equal(await T.webhookValid(env, await T.webhookSignature(env, stalePast), stalePast, at), false);
  assert.equal(await T.webhookValid(env, await T.webhookSignature(env, staleFuture), staleFuture, at), false);

  // HTTP webhook route rejects stale timestamp (>300s) with 401
  const oldTs = String(Math.floor(Date.now() / 1000) - 400);
  const oldSig = await T.webhookSignature(env, oldTs);
  const call = mountApi(env, null);
  const res = await call('POST', '/taxbandits/webhook', JSON.stringify({ EventType: 'W9_STATUS_CHANGE' }), {
    'content-type': 'application/json',
    timestamp: oldTs,
    signature: oldSig,
  });
  assert.equal(res.status, 401);
});

test('payout-delegation: decideChange skips appliedNow() on 4xx AppError and resets applying status', async () => {
  const env = world(), wise = WiseMod.mockWise(true);
  const FIN = JSON.stringify({ dev: 0, store: 0, buyers: 0, data: 0, pricing: 0, finance: 2, merge: false, publish: false });
  env.DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', 'u_fin', 'member', ?, 'u_maker', 0, 0)").run(FIN);
  await P.seedFixtureCreator(env, 'u_admin', 'u_maker');

  // Owner already has matching profile fields (so appliedNow() would be true if consulted),
  // but owner omits { confirm: true, accept: true } -> 400 AppError MUST reset status to 'pending' instead of confirming.
  const cur = env.DB.sql.prepare("SELECT legal_name, entity, country, tax_form, currency FROM payout_profiles WHERE user_id = 'u_maker'").get();
  const c = await D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', cur, wise);
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, {}, wise), (e) => e instanceof AppError && e.status === 400);
  assert.equal(env.DB.sql.prepare('SELECT status FROM payout_changes WHERE id = ?').get(c.id).status, 'pending', '4xx AppError skips appliedNow() and never stays applying');

  // If payout_details_locked (403), permanent 4xx voids the change instead of leaving it applying
  env.DB.sql.exec("UPDATE payout_profiles SET payout_locked_at = 1 WHERE user_id = 'u_maker'");
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, { confirm: true, accept: true }, wise), (e) => e instanceof AppError && e.code === 'payout_details_locked');
  assert.equal(env.DB.sql.prepare('SELECT status FROM payout_changes WHERE id = ?').get(c.id).status, 'void');
});

test('project-ledger: projectFigures isolated per project, matches ownerLedger, zero account-wide leak', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_pl1', paymentIntent: 'pi_pl1' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 2000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_pl2', paymentIntent: 'pi_pl2' });
  const p1 = env.DB.sql.prepare("SELECT id FROM purchases WHERE project_id = 'g1'").get();
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  // Hold g1 with hold_free_pence and add account-wide withdrawal + adjustment
  env.DB.sql.prepare('UPDATE purchases SET hold_free_pence = 500 WHERE id = ?').run(p1.id);
  await holdSale(env, 'game', p1.id, 'risk hold on g1');
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', -1000, 'po_x', 'payout', 0, 0, 'gbp', 'payout:po_x'), ('u_maker', 'adjustment', -100, NULL, 'adj', 0, 0, 'gbp', 'adj:x')").run();

  const [fig2, led] = await Promise.all([L.projectFigures(env, 'u_maker', 'g2'), L.ownerLedger(env, 'u_maker')]);
  const ledG2 = led.projects.find((p) => p.id === 'g2');
  assert.deepEqual(fig2, {
    earned: 1700, cleared: 1700, waiting: 0, held: 0,
    sales: 1700, fees: 0, refunds: 0, disputes: 0, other: 0,
  });
  assert.deepEqual({ id: 'g2', title: 'Game Two', slug: 'g2', ...fig2 }, ledG2);
  assert.equal('hold_free_pence' in fig2, false);
  assert.equal('account_held_note' in fig2, false);
});

test('payouts: releaseSettlementHold keeps evidence_hold=1 & CHARGE_RISK_PENDING until fillProcessingFees succeeds', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_fee', paymentIntent: 'pi_fee' });
  const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_fee'").get();
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  // Simulate exhausted fee lookup leaving FEE_UNREAD settlement hold
  env.DB.sql.prepare("UPDATE purchases SET fee_attempts = 20, settlement_issue = 'fee unreadable: could not read' WHERE id = ?").run(p.id);
  env.DB.sql.prepare('UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ?').run(p.id);

  assert.equal(await P.balanceOf(env, 'u_maker').then((b) => b.available), 0);
  const released = await P.releaseSettlementHold(env, 'game', p.id, 'retry fee check');
  assert.equal(released, true);

  // After releaseSettlementHold on FEE_UNREAD: settlement_issue cleared, fee_attempts=0, BUT evidence_hold stays 1 and risk_hold=CHARGE_RISK_PENDING!
  const midRow = env.DB.sql.prepare('SELECT settlement_issue, fee_attempts, risk_hold FROM purchases WHERE id = ?').get(p.id);
  const midHold = env.DB.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE ref = ?').get(p.id);
  assert.equal(midRow.settlement_issue, null);
  assert.equal(midRow.fee_attempts, 0);
  assert.equal(midRow.risk_hold, P.CHARGE_RISK_PENDING);
  assert.equal(midHold.evidence_hold, 1);
  assert.equal(await P.balanceOf(env, 'u_maker').then((b) => b.available), 0, 'still unwithdrawable until fillProcessingFees succeeds');

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/v1\/payment_intents\/pi_fee/);
    return Response.json({
      id: 'pi_fee',
      latest_charge: {
        balance_transaction: { id: 'txn_1', amount: 1000, fee: 35, net: 965, currency: 'gbp', available_on: 1750000000 },
        payment_method_details: { card: { fingerprint: 'fp_1', three_d_secure: { result: 'authenticated' } } },
        outcome: { risk_level: 'normal', type: 'authorized' },
      },
    });
  };
  try {
    assert.equal(await P.fillProcessingFees(env, 10), 1);
  } finally { globalThis.fetch = origFetch; }

  const doneRow = env.DB.sql.prepare('SELECT processing_cents, risk_hold FROM purchases WHERE id = ?').get(p.id);
  const doneHold = env.DB.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE ref = ?').get(p.id);
  assert.equal(doneRow.processing_cents, 35);
  assert.equal(doneRow.risk_hold, null);
  assert.equal(doneHold.evidence_hold, 0);
  assert.equal(await P.balanceOf(env, 'u_maker').then((b) => b.available), 850);
});

test('payouts follow(): funded() race stops before sent, safety_no cancels unfunded transfer, captureGbpUsdRate snapshots USD rate', async () => {
  // 1) funded() race: if funded() sees 0 rows changed (raced), follow() returns without marking payout 'sent'
  {
    const env = world(), wise = WiseMod.mockWise(true);
    await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
    await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } }, wise);
    env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_f1', paymentIntent: 'pi_f1' });
    env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
    // Seed a payout in 'funding' state with a Wise transfer whose status is already outgoing_payment_sent,
    // and force the funded UPDATE to lose its CAS race (by pre-setting status = 'held' just as getTransfer resolves)
    const poId = 'po_race_1';
    const recId = env.DB.sql.prepare('SELECT wise_recipient_id FROM payout_profiles').get().wise_recipient_id;
    const qObj = await wise.quote({ target: 'GBP', sourcePence: 500 });
    const tr = await wise.createTransfer({ recipientId: recId, quoteId: qObj.id, customerTransactionId: poId, reference: 'HC', details: {} });
    wise.transfers.get(tr.id).status = 'outgoing_payment_sent';
    env.DB.sql.prepare("INSERT INTO payouts (id, user_id, amount_pence, net_pence, status, recipient_id, target_currency, quote_id, wise_transfer_id, customer_transaction_id, authorized_at, requested_at, updated_at) VALUES (?, 'u_maker', 500, 500, 'funding', ?, 'GBP', ?, ?, ?, 1, 1, 1)")
      .run(poId, recId, qObj.id, tr.id, poId);
    const spyWise = {
      ...wise,
      getTransfer: async (id) => {
        const res = await wise.getTransfer(id);
        // Simulate another worker flipping status to 'canceled' before funded() runs
        env.DB.sql.prepare("UPDATE payouts SET status = 'canceled' WHERE id = ?").run(poId);
        return res;
      },
    };
    const out = await P.runPayouts(env, S, spyWise, 5);
    assert.equal(out.raced, 1);
    assert.equal(env.DB.sql.prepare('SELECT status, sent_at FROM payouts WHERE id = ?').get(poId).status, 'canceled');
  }

  // 2) safety_no cancels unfunded incoming_payment_waiting transfer cleanly; normal EUR payout captures gbp_usd_rate
  {
    const env = world(), wise = WiseMod.mockWise(true);
    await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
    env.DB.sql.exec("UPDATE payout_profiles SET currency = 'EUR', tax_form = 'W-8BEN', recipient_usable_at = 0 WHERE user_id = 'u_maker'");
    await P.bindRecipient(env, S, 'u_maker', { type: 'iban', details: { IBAN: 'DE89370400440532013000' } }, wise);
    env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_fx', paymentIntent: 'pi_fx' });
    env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
    const S_LOW = { ...S, payout_min_cents: 100 };
    const q = await P.requestPayout(env, S_LOW, 'u_maker', 500, wise);
    const poRow = env.DB.sql.prepare('SELECT quote_id, recipient_id FROM payouts WHERE id = ?').get(q.id);
    const tr = await wise.createTransfer({ recipientId: poRow.recipient_id, quoteId: poRow.quote_id, customerTransactionId: q.id, reference: 'HC', details: {} });
    env.DB.sql.prepare("UPDATE payouts SET status = 'funding', authorized_at = 1, wise_transfer_id = ? WHERE id = ?").run(tr.id, q.id);

    // payout_locked_at triggers safety_no -> cancels unfunded transfer and restores earnings
    env.DB.sql.prepare("UPDATE payout_profiles SET payout_locked_at = ? WHERE user_id = 'u_maker'").run(Date.now());
    await P.runPayouts(env, S_LOW, wise, 5);
    assert.equal(env.DB.sql.prepare('SELECT status FROM payouts WHERE id = ?').get(q.id).status, 'canceled');
    assert.equal(wise.transfers.get(tr.id).status, 'cancelled');

    // Clear safety_no, request & authorize a fresh EUR payout -> funded + captureGbpUsdRate sets gbp_usd_rate!
    env.DB.sql.exec("UPDATE payout_profiles SET payout_locked_at = NULL WHERE user_id = 'u_maker'");
    const q2 = await P.requestPayout(env, S_LOW, 'u_maker', 500, wise);
    await P.authorizePayout(env, 'u_maker', q2.id, wise, S_LOW);
    await P.runPayouts(env, S_LOW, wise, 5);
    const po2 = env.DB.sql.prepare('SELECT status, gbp_usd_rate FROM payouts WHERE id = ?').get(q2.id);
    assert.ok(po2.status === 'funding' || po2.status === 'sent');
    assert.ok(Number(po2.gbp_usd_rate) > 0, 'gbp_usd_rate snapshot captured on funding');
  }
});

test('refunds.ts: disputed reason, playTimes clean vs stale tail, accountReview deleted_abuse_hashes, syncRefund & removalRefunds sweep/coalesce', async () => {
  // 1) refundReasons 'disputed' & reasonText
  {
    const at = Date.now();
    const reasons = R.refundReasons(S, { status: 'paid', provider: 'stripe', payment_intent: 'pi_1', price_cents: 1000, created_at: at, dispute_open_at: at }, 0, at);
    assert.deepEqual(reasons, ['disputed']);
    assert.match(R.reasonText(S, 'disputed'), /disputed/i);
  }

  // 2) playTimes: clean ended session is confirmed (not unconfirmed), stale unclosed session >= CLOSED_SINCE is unconfirmed
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_pt1', paymentIntent: 'pi_pt1' });
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 2000, provider: 'stripe', providerRef: 'cs_pt2', paymentIntent: 'pi_pt2' });
    const t = Date.now();
    // g1: clean closed session (started after CLOSED_SINCE, closed = 1, renewed_at <= seen_at)
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, closed, renewed_at, seconds) VALUES ('pl_clean', 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 1, ?, 120)")
      .run(t - 300_000, t - 180_000, t - 180_000, t - 240_000);
    // g2: stale unclosed session (closed = 0, last seen > TAIL_GRACE_MS ago)
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, closed, seconds) VALUES ('pl_stale', 'g2', 1, 'live', 'u_buyer', ?, ?, ?, 0, 60)")
      .run(t - 300_000, t - 240_000, t - 240_000);

    const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g1'").get();
    const p2 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g2'").get();
    const states = await R.refundStates(env, S, 'u_buyer', [p1, p2]);
    assert.equal(states.get(p1.id).unconfirmed, false, 'clean closed session stays confirmed');
    assert.equal(states.get(p2.id).unconfirmed, true, 'stale unclosed session triggers unconfirmed');
  }

  // 3) accountReview reads deleted_abuse_hashes across deleted & recreated accounts
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_ab1', paymentIntent: 'pi_ab1' });
    const hEmail = await abuseHash(env, 'email', 'b@buyer.test');
    env.DB.sql.prepare("INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES ('email', ?, ?, 3, 0)").run(hEmail, Date.now() - 86400_000);
    const st = await R.gameRefundState(env, S, 'u_buyer', 'g1');
    assert.equal(st.review, true, 'carried refunds_30d triggers frequent review');
    env.DB.sql.prepare("UPDATE deleted_abuse_hashes SET refunds_30d = 0, ban_flag = 1 WHERE hash = ?").run(hEmail);
    const stBan = await R.gameRefundState(env, S, 'u_buyer', 'g1');
    assert.equal(stBan.review, true, 'ban_flag=1 triggers account review');
  }

  // 4) syncRefund calls caseRefundOutcome when charge.refunded already settled purchase before refund.updated arrives
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_sr', paymentIntent: 'pi_sr' });
    const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_sr'").get();
    const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please' });
    // Send pending refund from case (records 'refund_sent' message)
    await H.adminAct(env, S, 'u_admin', c.id, 'refund', '', { async refund(_pi, id) { return { id: 're_' + id, status: 'pending' }; } });
    // Simulate charge.refunded marking purchase 'refunded' directly before refund.updated arrives
    env.DB.sql.prepare("UPDATE purchases SET status = 'refunded', refunded_at = ? WHERE id = ?").run(Date.now(), p.id);
    await R.syncRefund(env, { id: 're_' + p.id, status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_sr' });
    const afterCase = await H.caseById(env, c.id);
    assert.equal(afterCase.status, 'resolved');
    assert.equal(afterCase.resolution, 'refunded');
  }

  // 5) removalRefunds: sweeps non-takedown pending/refunding rows, ignores stripe_unknown in retry count, coalesces creator mail
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_m1', paymentIntent: 'pi_m1' });
    await recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_m2', paymentIntent: 'pi_m2' });
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 2000, provider: 'stripe', providerRef: 'cs_live', paymentIntent: 'pi_live' });
    const pLive = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_live'").get();
    // Stuck non-takedown refund_request + stripe_refunds + creator_fee payment on live g2
    const oldTs = Date.now() - 2 * 86400_000;
    env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, refund_ref, refund_claimed_at, created_at) VALUES ('rr_stuck', ?, 'u_buyer', 'g2', 'u_maker', 2000, 'refunding', 0, ?, 're_stuck', ?, ?)")
      .run(pLive.id, oldTs, oldTs, oldTs);
    env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES ('re_stuck', 'pi_live', ?, 2000, 'gbp', 'pending', ?, ?)")
      .run(pLive.id, oldTs, oldTs);

    // Takedown g1 and test stripe_unknown does NOT increment refund_job_attempts
    await takedownGame(env, env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'fraud', 'broken', 'u_admin', async () => 0);
    const p1 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_m1'").get();
    const p2 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_m2'").get();

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/refunds?payment_intent=pi_live')) {
        return Response.json({ data: [{ id: 're_stuck', status: 'succeeded', amount: 2000, currency: 'gbp', payment_intent: 'pi_live' }] });
      }
      return Response.json({});
    };
    try {
      // First run: pay.refund throws stripe_unknown -> attempts remain 0!
      await R.removalRefunds(env, {
        async refund() { throw new AppError(502, 'The payment service could not complete this request. Try again.', 'stripe_unknown'); },
      }, 40, SITES.play);
      assert.equal(env.DB.sql.prepare('SELECT refund_job_attempts FROM purchases WHERE id = ?').get(p1.id).refund_job_attempts, 0);
      assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE id = ?").get(pLive.id).status, 'refunded', 'non-takedown stuck refunding swept');
      assert.equal(env.DB.sql.prepare("SELECT status FROM refund_requests WHERE id = 'rr_stuck'").get().status, 'refunded');

      // Reset retry_at and let both g1 sales refund -> coalesced into ONE creator email
      env.DB.sql.prepare('UPDATE purchases SET refund_job_retry_at = NULL WHERE id IN (?, ?)').run(p1.id, p2.id);
      devOutbox.length = 0;
      const count = await R.removalRefunds(env, {
        async refund(_pi, id) { return { id: 're_' + id, status: 'succeeded' }; },
      }, 40, SITES.play);
      assert.equal(count, 2);
      const creatorMails = devOutbox.filter((m) => m.to === 'm@studio.test');
      assert.equal(creatorMails.length, 1, 'multiple refunds for same creator coalesce into 1 email');
      assert.match(creatorMails[0].subject, /2 sales of Game One were refunded/);
    } finally { globalThis.fetch = origFetch; }
  }
});

test('earnings & api.ts: giftDeliveryIneligible, blockedRefund, openCheckout unpaid/expired, webhooks, /billing/confirm, ORDERS_SQL & Adaptive Pricing', async () => {
  // 1) giftDeliveryIneligible & recordPurchase
  {
    const env = world();
    env.DB.sql.prepare("INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ('u_friend', 'u_buyer', 0)").run();
    await assert.rejects(
      recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_blk', paymentIntent: 'pi_blk', giftedBy: 'u_buyer' }),
      (e) => e.code === 'gift_delivery_ineligible',
    );
    env.DB.sql.exec("DELETE FROM blocks; UPDATE projects SET status = 'draft' WHERE id = 'g1'");
    await assert.rejects(
      recordPurchase(env, S, { userId: 'u_friend', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_off', paymentIntent: 'pi_off', giftedBy: 'u_buyer' }),
      (e) => e.code === 'gift_delivery_ineligible',
    );
  }

  // 2) blockedRefund (offline/DMCA/gift invariant) + webhook expired/async_payment_failed + coupon cleanup
  {
    const env = world();
    const g1Row = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
    const d = await createDiscount(env.DB, g1Row, { percent_off: 50 });
    const t0 = Date.now();
    env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, session_id, created_at) VALUES ('ord_dmca', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 'gbp', 1000, 500, 1500, 'v7.3', 75, 425, 'open', 'cs_dmca', ?)")
      .run(t0);
    await checkDiscount(env.DB, d.code, g1Row, 'u_buyer', t0, true, { secret: env.SESSION_SECRET });
    await holdFor(env.DB, d.id, 'u_buyer', 'cs_dmca', t0).run();
    // Game goes under DMCA copyright_hold while checkout is open
    env.DB.sql.exec("UPDATE projects SET copyright_hold = 'cn_1' WHERE id = 'g1'");

    const refundsCalled = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/refunds')) {
        refundsCalled.push(init?.body?.toString() || '');
        return Response.json({ id: 're_dmca', status: 'succeeded', amount: 500, currency: 'gbp' });
      }
      return Response.json({});
    };
    try {
      await processStripeEvent(env, {
        id: 'evt_dmca',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_dmca', payment_status: 'paid', payment_intent: 'pi_dmca', amount_total: 500, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_dmca', coupon_id: d.id } } },
      });
    } finally { globalThis.fetch = origFetch; }
    assert.equal(refundsCalled.length, 1, 'DMCA hold triggers blockedRefund');
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_dmca'").get().status, 'blocked_seller');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ?').get(d.id).n, 0, 'coupon hold released on blockedRefund');

    // checkout.session.expired & async_payment_failed update orders & release coupon holds
    env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, session_id, created_at) VALUES ('ord_exp', 'u_buyer', 'game', 'g2', 'u_buyer', 'u_maker', 'gbp', 2000, 2000, 1500, 'v7.3', 300, 1700, 'open', 'cs_exp', ?), ('ord_fail', 'u_buyer', 'game', 'g2', 'u_buyer', 'u_maker', 'gbp', 2000, 2000, 1500, 'v7.3', 300, 1700, 'open', 'cs_fail', ?)")
      .run(t0, t0);
    await processStripeEvent(env, { id: 'evt_exp', type: 'checkout.session.expired', data: { object: { id: 'cs_exp', metadata: { order_id: 'ord_exp' } } } });
    await processStripeEvent(env, { id: 'evt_fail', type: 'checkout.session.async_payment_failed', data: { object: { id: 'cs_fail', metadata: { order_id: 'ord_fail' } } } });
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_exp'").get().status, 'expired');
    assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_fail'").get().status, 'failed');
  }

  // 3) openCheckout 'complete'+'unpaid' & 'expired', /billing/confirm ownership & rate limit, ORDERS_SQL dispute columns
  {
    const env = world();
    await putSettings(env, { gbp_prices_confirmed: true, min_paid_price_cents: 100 });
    await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
    const callBuyer = mountApi(env, { id: 'u_buyer', name: 'Buyer', role: 'user', status: 'active', email: 'b@buyer.test' });
    const callMaker = mountApi(env, { id: 'u_maker', name: 'Maker', role: 'user', status: 'active' });

    // Seed open order for g2 with complete+unpaid session at Stripe -> openCheckout rejects 409 checkout_unpaid
    const t0 = Date.now();
    env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, session_id, consent_at, created_at) VALUES ('ord_u', 'u_buyer', 'game', 'g2', 'u_buyer', 'u_maker', 'gbp', 2000, 2000, 1500, 'v7.3', 300, 1700, 'open', 'cs_unpaid', ?, ?)")
      .run(t0, t0);
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_b2', 'b2@buyer.test', 'B2', '', 'user', 'active', 0)").run();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/checkout/sessions/cs_unpaid')) {
        return Response.json({ id: 'cs_unpaid', status: 'complete', payment_status: 'unpaid', url: null });
      }
      return Response.json({ id: 'cs_new', url: 'https://checkout.stripe.test/c/pay/cs_new' });
    };
    try {
      const buyRes = await callBuyer('POST', '/games/g2/buy', { consent: true });
      assert.equal(buyRes.status, 409);
      assert.equal(buyRes.body.code, 'checkout_unpaid');
    } finally { globalThis.fetch = origFetch; }

    // Expired open order is marked 'expired', coupon hold released, and a fresh checkout session is opened
    env.DB.sql.prepare("UPDATE orders SET status = 'expired' WHERE id = 'ord_u'").run();
    const g2Row = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g2'").get();
    const cpOld = await createDiscount(env.DB, g2Row, { percent_off: 20 });
    await checkDiscount(env.DB, cpOld.code, g2Row, 'u_buyer', t0, true, { secret: env.SESSION_SECRET });
    await holdFor(env.DB, cpOld.id, 'u_buyer', 'cs_exp_old', t0).run();
    env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, discount, commission_bps, fee_policy, platform_pence, creator_pence, status, session_id, consent_at, created_at) VALUES ('ord_exp_buy', 'u_buyer', 'game', 'g2', 'u_buyer', 'u_maker', 'gbp', 2000, 1600, ?, 1500, 'v7.3', 240, 1360, 'open', 'cs_exp_old', ?, ?)")
      .run(JSON.stringify({ coupon: cpOld.id, funded_by: 'creator' }), t0, t0);
    globalThis.fetch = async (url) => {
      if (String(url).includes('/checkout/sessions/cs_exp_old')) {
        return Response.json({ id: 'cs_exp_old', status: 'expired', url: null });
      }
      return Response.json({ id: 'cs_fresh_1', url: 'https://checkout.stripe.test/c/pay/cs_fresh_1' });
    };
    try {
      const freshBuy = await callBuyer('POST', '/games/g2/buy', { consent: true });
      assert.equal(freshBuy.status, 200);
      assert.equal(freshBuy.body.url, 'https://checkout.stripe.test/c/pay/cs_fresh_1');
      assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_exp_buy'").get().status, 'expired');
      assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ?').get(cpOld.id).n, 0);
    } finally { globalThis.fetch = origFetch; }

    // /billing/confirm: missing or other user's checkout_sessions row -> 403 even if client_reference_id matches
    env.DB.sql.prepare("INSERT INTO checkout_sessions (id, user_id, kind, created_at, currency) VALUES ('cs_other_1', 'u_friend', 'game', ?, 'gbp')").run(t0);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_missing_1' })).status, 403);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_other_1' })).status, 403);
    // Rate limit enforcement (>60/hr -> 429)
    env.DB.sql.prepare('INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES (?, 60, ?)').run('billingconfirm:u_buyer', t0 + 3600_000);
    assert.equal((await callBuyer('POST', '/billing/confirm', { session_id: 'cs_other_1' })).status, 429);

    // ORDERS_SQL via /console/earnings includes dispute_open_at & dispute_ref on games & skills
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_ord1', paymentIntent: 'pi_ord1' });
    env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = ?, dispute_ref = 'dp_ord1' WHERE payment_intent = 'pi_ord1'").run(t0);
    const earnRes = await callMaker('GET', '/console/earnings');
    assert.equal(earnRes.status, 200);
    assert.equal(earnRes.body.orders[0].dispute_ref, 'dp_ord1');
    assert.ok(earnRes.body.orders[0].dispute_open_at);
  }

  // 4) Adaptive Pricing partial foreign refund clamping & dispute currency remaining calculation
  {
    const env = world();
    await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'gbp', presentmentCurrency: 'usd', presentmentAmount: 1300, provider: 'stripe', providerRef: 'cs_ap', paymentIntent: 'pi_ap' });
    // Tiny foreign partial refund (1 cent of 1300 USD -> scaled 0.77p) clamps to at least 1p, never 0
    assert.equal(await partialRefund(env, 'pi_ap', 1, 1300), true);
    const afterPartial = env.DB.sql.prepare("SELECT id, refunded_cents FROM purchases WHERE payment_intent = 'pi_ap'").get();
    assert.equal(afterPartial.refunded_cents, 1);
    env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, created_at, updated_at) VALUES ('re_ap_1', 'pi_ap', ?, 300, 'usd', 'succeeded', 1, 1)").run(afterPartial.id);
    // Dispute for remaining 1000 USD of 1300 USD (1300 - 300 = 1000 remaining) -> share = 1.0 -> full remaining creator share held/lost
    await applyDispute(env, { id: 'dp_ap', status: 'needs_response', amount: 1000, currency: 'usd', payment_intent: 'pi_ap', balance_transactions: [] });
    await applyDispute(env, { id: 'dp_ap', status: 'lost', amount: 1000, currency: 'usd', payment_intent: 'pi_ap', balance_transactions: [{ amount: -769 }] });
    assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_ap'").get().status, 'dispute_lost');
  }
});

test('stripe.ts & wise.ts: HTTP-Date Retry-After, 429/5xx retries, and zero-vendor error sanitization', async () => {
  // HTTP-Date Retry-After parsing
  const t0 = Date.UTC(2026, 11, 14, 12, 0, 0);
  const httpDate = new Date(t0 + 4000).toUTCString();
  assert.equal(StripeMod.retryAfterMs(httpDate, t0), 4000);
  assert.equal(StripeMod.retryAfterMs('3', t0), 3000);
  assert.equal(StripeMod.retryAfterMs('', t0), 0);
  assert.equal(WiseMod.retryAfterMs(httpDate, t0), 4000);
  assert.equal(WiseMod.retryAfterMs(null, t0), 2000);

  // Stripe retry on 429 then success + sanitized 400 error message (no 'Stripe' or 'Payment service:')
  const env = world({ STRIPE_API_BASE: 'https://stripe.test', WISE_API_BASE: 'https://wise.test', WISE_API_TOKEN: 'wt', WISE_PROFILE_ID: '1' });
  const origFetch = globalThis.fetch;
  let sCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('stripe.test')) {
      sCalls++;
      if (sCalls === 1) return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'retry-after': '0' } });
      if (String(url).includes('/bad')) return new Response(JSON.stringify({ error: { code: 'invalid_request', message: 'Stripe secret card token xyz invalid' } }), { status: 400 });
      return Response.json({ id: 'cs_ok' });
    }
    return new Response(JSON.stringify({ errors: [{ code: 'WiseError', message: 'Wise recipient bank invalid' }] }), { status: 400 });
  };
  try {
    const ok = await StripeMod.stripe(env, 'GET', '/ok');
    assert.equal(ok.id, 'cs_ok');
    assert.equal(sCalls, 2);

    await assert.rejects(
      StripeMod.stripe(env, 'GET', '/bad'),
      (e) => e instanceof AppError && !/Stripe|Payment service:/i.test(e.message) && e.code === 'stripe_error',
    );
    await assert.rejects(
      WiseMod.wise(env).getTransfer('tr_1'),
      (e) => e instanceof AppError && !/Wise|Payout service:/i.test(e.message) && e.code === 'wise_error',
    );
  } finally { globalThis.fetch = origFetch; }
});

test('stripe.ts & wise.ts regression: network/5xx/429/field/code errors never leak vendor names or raw details', async () => {
  const env = world({ STRIPE_API_BASE: 'https://api.stripe.com', WISE_API_BASE: 'https://api.wise-sandbox.com', WISE_API_TOKEN: 'wt', WISE_PROFILE_ID: '1' });
  await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
  const origFetch = globalThis.fetch;
  try {
    // 1) Stripe fetch failure must not leak raw error/URL in AppError.message
    globalThis.fetch = async () => { throw new Error('connect ETIMEDOUT api.stripe.com:443'); };
    await assert.rejects(
      StripeMod.stripe(env, 'GET', '/checkout/sessions/cs_1'),
      (e) => e instanceof AppError && e.code === 'stripe_unknown' && !/stripe|ETIMEDOUT|api\.stripe\.com/i.test(`${e.message} ${e.hint || ''}`),
    );

    // 2) Wise network failure & 5xx (WiseUnknown) must not leak 'Wise' or raw URL/network details
    globalThis.fetch = async () => { throw new Error('connect ECONNREFUSED api.wise.com:443'); };
    await assert.rejects(
      WiseMod.wise(env).quote({ target: 'GBP', sourcePence: 1000 }),
      (e) => e instanceof AppError && e.code === 'wise_unknown' && !/\b(Wise|TransferWise)\b|ECONNREFUSED|api\.wise\.com/i.test(`${e.message} ${e.hint || ''}`),
    );
    globalThis.fetch = async () => new Response('Bad Gateway', { status: 503 });
    await assert.rejects(
      WiseMod.wise(env).quote({ target: 'GBP', sourcePence: 1000 }),
      (e) => e instanceof AppError && e.code === 'wise_unknown' && !/\b(Wise|TransferWise)\b/i.test(`${e.message} ${e.hint || ''}`),
    );

    // 3) Wise 429 (WiseRateLimited) hint must not leak 'Wise'
    globalThis.fetch = async () => new Response('', { status: 429, headers: { 'retry-after': '0' } });
    await assert.rejects(
      WiseMod.wise(env).quote({ target: 'GBP', sourcePence: 1000 }),
      (e) => e instanceof AppError && e.status === 429 && !/\b(Wise|TransferWise)\b/i.test(`${e.message} ${e.hint || ''}`),
    );

    // 4) Wise 400 camelCase code (e.g. 'WiseError') must not leak in hint
    globalThis.fetch = async () => new Response(JSON.stringify({ errors: [{ code: 'WiseError', message: 'Wise rejected quote' }] }), { status: 400 });
    await assert.rejects(
      WiseMod.wise(env).quote({ target: 'GBP', sourcePence: 1000 }),
      (e) => e instanceof AppError && e.code === 'wise_error' && !/(Wise|TransferWise)/i.test(`${e.message} ${e.hint || ''}`),
    );

    // 5) Wise 400 WiseFieldError on /v1/accounts must sanitize vendor names in fields[].message
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/quotes')) return Response.json({ id: 'q1', sourceCurrency: 'GBP', targetCurrency: 'GBP', paymentOptions: [{ payIn: 'BALANCE', payOut: 'BANK_TRANSFER', sourceAmount: 100.2, targetAmount: 100, fee: { total: 0.2 } }], rate: 1, expirationTime: new Date(Date.now() + 60000).toISOString() });
      if (String(url).includes('account-requirements')) return Response.json([{ type: 'sort_code', title: 'Local', fields: [{ name: 'Sort code', group: [{ key: 'sortCode', type: 'text', required: true }] }] }]);
      return new Response(JSON.stringify({ errors: [{ path: 'sortCode', message: 'Wise could not verify sortCode' }] }), { status: 400 });
    };
    await assert.rejects(
      P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004' } }),
      (e) => e instanceof WiseMod.WiseFieldError && !e.fields.some((f) => /\b(Wise|TransferWise)\b/i.test(f.message)),
    );
  } finally { globalThis.fetch = origFetch; }
});

async function postStripeWebhook(call, secret, event) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return call('POST', '/stripe/webhook', payload, { 'stripe-signature': `t=${t},v1=${sig}` });
}

test('out-of-order Stripe EFW & dispute events defer and replay on checkout.session.completed', async () => {
  const secret = 'whsec_ooo_test_123';
  const env = world({ STRIPE_WEBHOOK_SECRET: secret });
  await putSettings(env, S);
  const call = mountApi(env, null);
  const recentSec = () => Math.floor(Date.now() / 1000) - 10;

  // 1a) OOO radar.early_fraud_warning.created on a small sale (1000p <= 2000p dispute_fee_cents -> autoRefundSmall refunds)
  {
    const efwEv = {
      id: 'evt_efw_small',
      type: 'radar.early_fraud_warning.created',
      created: recentSec(),
      data: { object: { id: 'issfr_small', object: 'radar.early_fraud_warning', payment_intent: 'pi_efw_small' } },
    };
    const csEv = {
      id: 'evt_cs_efw_small',
      type: 'checkout.session.completed',
      created: recentSec(),
      data: { object: { id: 'cs_efw_small', payment_status: 'paid', payment_intent: 'pi_efw_small', amount_total: 1000, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1' } } },
    };
    const refunds = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [] });
      if (u.includes('/v1/events/evt_efw_small')) return Response.json(efwEv);
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        refunds.push(init.body?.toString() || '');
        return Response.json({ id: 're_efw_small', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_efw_small' });
      }
      if (u.includes('/v1/refunds')) return Response.json({ data: [{ id: 're_efw_small', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_efw_small' }] });
      return Response.json({});
    };
    try {
      const res1 = await postStripeWebhook(call, secret, efwEv);
      assert.equal(res1.status, 200);
      const deferred = env.DB.sql.prepare("SELECT processed_at, attempts, error FROM stripe_events WHERE id = 'evt_efw_small'").get();
      assert.equal(deferred.processed_at, null);
      assert.equal(deferred.attempts, 0);
      assert.ok(deferred.error);

      const res2 = await postStripeWebhook(call, secret, csEv);
      assert.equal(res2.status, 200);
      const row = env.DB.sql.prepare("SELECT status, efw_ref, refunded_cents FROM purchases WHERE payment_intent = 'pi_efw_small'").get();
      assert.equal(row.efw_ref, 'issfr_small');
      assert.equal(row.status, 'refunded');
      assert.equal(row.refunded_cents, 1000);
      assert.equal(refunds.length, 1);
      const replayed = env.DB.sql.prepare("SELECT processed_at, attempts, error FROM stripe_events WHERE id = 'evt_efw_small'").get();
      assert.ok(replayed.processed_at != null);
      assert.equal(replayed.attempts, 1);
      assert.equal(replayed.error, null);
    } finally { globalThis.fetch = origFetch; }
  }

  // 1b) OOO radar.early_fraud_warning.created on a larger sale (2500p > 2000p -> risk_hold + alert, no refund)
  {
    const efwEv = {
      id: 'evt_efw_big',
      type: 'radar.early_fraud_warning.created',
      created: recentSec(),
      data: { object: { id: 'issfr_big', object: 'radar.early_fraud_warning', payment_intent: 'pi_efw_big' } },
    };
    const csEv = {
      id: 'evt_cs_efw_big',
      type: 'checkout.session.completed',
      created: recentSec(),
      data: { object: { id: 'cs_efw_big', payment_status: 'paid', payment_intent: 'pi_efw_big', amount_total: 2500, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_friend', project_id: 'g2' } } },
    };
    let refundCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [] });
      if (u.includes('/v1/events/evt_efw_big')) return Response.json(efwEv);
      if (u.includes('/v1/refunds') && init?.method === 'POST') { refundCalls++; return Response.json({}); }
      return Response.json({});
    };
    try {
      await postStripeWebhook(call, secret, efwEv);
      const deferred = env.DB.sql.prepare("SELECT processed_at, attempts FROM stripe_events WHERE id = 'evt_efw_big'").get();
      assert.equal(deferred.processed_at, null);
      assert.equal(deferred.attempts, 0);

      devOutbox.length = 0;
      await postStripeWebhook(call, secret, csEv);
      const row = env.DB.sql.prepare("SELECT id, status, efw_ref, risk_hold FROM purchases WHERE payment_intent = 'pi_efw_big'").get();
      assert.equal(row.efw_ref, 'issfr_big');
      assert.equal(row.status, 'paid');
      assert.match(row.risk_hold, /^early fraud warning issfr_big$/);
      assert.equal(env.DB.sql.prepare("SELECT evidence_hold FROM creator_ledger WHERE ref = ? AND kind = 'sale'").get(row.id).evidence_hold, 1);
      assert.equal(refundCalls, 0);
      const replayed = env.DB.sql.prepare("SELECT processed_at, error FROM stripe_events WHERE id = 'evt_efw_big'").get();
      assert.ok(replayed.processed_at != null);
      assert.equal(replayed.error, null);
    } finally { globalThis.fetch = origFetch; }
  }

  // 2) OOO charge.dispute.created (warning_needs_response inquiry) defers and replays on checkout.session.completed
  {
    const dpEv = {
      id: 'evt_dp_ooo',
      type: 'charge.dispute.created',
      created: recentSec(),
      data: { object: { id: 'dp_ooo_1', object: 'dispute', status: 'warning_needs_response', payment_intent: 'pi_dp_ooo' } },
    };
    const csEv = {
      id: 'evt_cs_dp_ooo',
      type: 'checkout.session.completed',
      created: recentSec(),
      data: { object: { id: 'cs_dp_ooo', payment_status: 'paid', payment_intent: 'pi_dp_ooo', amount_total: 1000, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_friend', project_id: 'g1' } } },
    };
    let refundPosts = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [] });
      if (u.includes('/v1/events/evt_dp_ooo')) return Response.json(dpEv);
      if (u.includes('/v1/disputes/dp_ooo_1')) {
        return Response.json({ id: 'dp_ooo_1', status: 'warning_needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_ooo', balance_transactions: [] });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        refundPosts++;
        return Response.json({ id: 're_dp_ooo', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_ooo' });
      }
      if (u.includes('/v1/refunds')) {
        return Response.json({ data: refundPosts ? [{ id: 're_dp_ooo', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_ooo' }] : [] });
      }
      return Response.json({});
    };
    try {
      const res1 = await postStripeWebhook(call, secret, dpEv);
      assert.equal(res1.status, 200);
      const deferred = env.DB.sql.prepare("SELECT processed_at, attempts FROM stripe_events WHERE id = 'evt_dp_ooo'").get();
      assert.equal(deferred.processed_at, null);
      assert.equal(deferred.attempts, 0);

      const res2 = await postStripeWebhook(call, secret, csEv);
      assert.equal(res2.status, 200);
      const row = env.DB.sql.prepare("SELECT status, dispute_ref, refunded_cents FROM purchases WHERE payment_intent = 'pi_dp_ooo'").get();
      assert.equal(row.dispute_ref, 'dp_ooo_1');
      assert.equal(row.status, 'refunded');
      assert.equal(row.refunded_cents, 1000);
      assert.equal(refundPosts, 1);
      const replayed = env.DB.sql.prepare("SELECT processed_at, error FROM stripe_events WHERE id = 'evt_dp_ooo'").get();
      assert.ok(replayed.processed_at != null);
      assert.equal(replayed.error, null);
    } finally { globalThis.fetch = origFetch; }
  }
});

test('out-of-order Stripe edge cases: syncPayment avoids replay recursion; unmatched old/omitted created settles cleanly', async () => {
  const secret = 'whsec_ooo_edge_123';
  const env = world({ STRIPE_WEBHOOK_SECRET: secret });
  await putSettings(env, S);
  const call = mountApi(env, null);
  const recentSec = Math.floor(Date.now() / 1000) - 10;

  // 1) Recent charge.dispute.created where syncPayment finds and applies the Checkout Session must NOT recurse on pending stripe_events
  {
    const paidSession = { id: 'cs_dp_norec', payment_status: 'paid', payment_intent: 'pi_dp_norec', amount_total: 1000, currency: 'gbp', metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1' } };
    const dpEv = {
      id: 'evt_dp_norec',
      type: 'charge.dispute.created',
      created: recentSec,
      data: { object: { id: 'dp_norec', object: 'dispute', status: 'warning_needs_response', payment_intent: 'pi_dp_norec' } },
    };
    let eventsReads = 0, disputeReads = 0, refundPosts = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/v1/events/')) { eventsReads++; return Response.json(dpEv); }
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [paidSession] });
      if (u.includes('/v1/disputes/dp_norec')) {
        disputeReads++;
        return Response.json({ id: 'dp_norec', status: 'warning_needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_norec', balance_transactions: [] });
      }
      if (u.includes('/v1/refunds') && init?.method === 'POST') {
        refundPosts++;
        return Response.json({ id: 're_dp_norec', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_norec' });
      }
      if (u.includes('/v1/refunds')) {
        return Response.json({ data: refundPosts ? [{ id: 're_dp_norec', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_dp_norec' }] : [] });
      }
      return Response.json({});
    };
    try {
      const res = await postStripeWebhook(call, secret, dpEv);
      assert.equal(res.status, 200);
      assert.equal(eventsReads, 0, 'syncPayment passes replayPending=false so handleStripeEvent never recurses into /events');
      assert.equal(disputeReads, 1);
      const row = env.DB.sql.prepare("SELECT status, dispute_ref FROM purchases WHERE payment_intent = 'pi_dp_norec'").get();
      assert.equal(row.dispute_ref, 'dp_norec');
      assert.equal(row.status, 'refunded');
      const evRow = env.DB.sql.prepare("SELECT processed_at, attempts, error FROM stripe_events WHERE id = 'evt_dp_norec'").get();
      assert.ok(evRow.processed_at != null);
      assert.equal(evRow.attempts, 1);
      assert.equal(evRow.error, null);
    } finally { globalThis.fetch = origFetch; }
  }

  // 2) Unmatched dispute/EFW with omitted or >10m-old event.created settles without throwing stripe_unknown
  {
    const staleSec = Math.floor((Date.now() - 601_000) / 1000);
    const cases = [
      { id: 'evt_unmatched_dp_omitted', type: 'charge.dispute.created', data: { object: { id: 'dp_um_1', object: 'dispute', status: 'needs_response', payment_intent: 'pi_um_1' } } },
      { id: 'evt_unmatched_dp_stale', type: 'charge.dispute.created', created: staleSec, data: { object: { id: 'dp_um_2', object: 'dispute', status: 'needs_response', payment_intent: 'pi_um_2' } } },
      { id: 'evt_unmatched_efw_omitted', type: 'radar.early_fraud_warning.created', data: { object: { id: 'issfr_um_1', object: 'radar.early_fraud_warning', payment_intent: 'pi_um_3' } } },
      { id: 'evt_unmatched_efw_stale', type: 'radar.early_fraud_warning.created', created: staleSec, data: { object: { id: 'issfr_um_2', object: 'radar.early_fraud_warning', payment_intent: 'pi_um_4' } } },
    ];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/v1/checkout/sessions')) return Response.json({ data: [] });
      if (u.includes('/v1/refunds')) return Response.json({ data: [] });
      if (u.includes('/v1/disputes/dp_um_1')) return Response.json({ id: 'dp_um_1', status: 'needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_um_1', balance_transactions: [] });
      if (u.includes('/v1/disputes/dp_um_2')) return Response.json({ id: 'dp_um_2', status: 'needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_um_2', balance_transactions: [] });
      return Response.json({});
    };
    try {
      for (const ev of cases) {
        env.DB.sql.prepare('INSERT INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)').run(ev.id, ev.type, Date.now());
        await processStripeEvent(env, ev);
        const evRow = env.DB.sql.prepare('SELECT processed_at, attempts, error FROM stripe_events WHERE id = ?').get(ev.id);
        assert.ok(evRow.processed_at != null, `${ev.id} settled`);
        assert.equal(evRow.attempts, 1, `${ev.id} attempts=1`);
        assert.equal(evRow.error, null, `${ev.id} error=null`);
      }
    } finally { globalThis.fetch = origFetch; }
  }
});
