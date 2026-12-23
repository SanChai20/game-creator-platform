// Buyer billing country (migration 0147_buyer_country.sql): recorded from Stripe Checkout customer_details.address.country
// on orders, purchases, skill_purchases and creator_ledger, and propagated across refunds, disputes and restorations so
// US-source vs non-US-source creator earnings always reconcile cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const {
  normalizeCountry,
  recordPurchase,
  partialRefund,
  refundPurchase,
  restoreRefund,
  disputePurchase,
  disputeWon,
  disputeLost,
} = await import('../src/earnings.ts');
const { applySession, blockedRefund } = await import('../src/services/orders.ts');
const { returnTakedownFees } = await import('../src/takedown.ts');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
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
  const batch = async (list) => {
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
  return { prepare: (q) => stmt(q), batch, sql };
}

const S = {
  platform_fee_percent: 15,
  platform_fee_open_percent: 8,
  skill_fee_percent: 20,
  refund_window_hours: 0,
  earnings_hold_days: 14,
};

function seedUsersAndGame(db) {
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_maker', 'maker@test.local', 'Maker', 'x', 'active', 0)").run();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_buyer', 'buyer@test.local', 'Buyer', 'x', 'active', 0)").run();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_friend', 'friend@test.local', 'Friend', 'x', 'active', 0)").run();
  db.sql
    .prepare(
      "INSERT INTO projects (id, owner_id, slug, title, status, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game One', 'live', 1000, 1, 500, 0, 0)",
    )
    .run();
}

function insertOrder(db, { id, userId, kind, projectId = 'g1', beneficiaryId = null, ownerId = 'u_maker', amount = 1000, bps = 1500 }) {
  const platform = Math.round((amount * bps) / 10000);
  db.sql
    .prepare(
      `INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, open_implementation, fee_policy, platform_pence, creator_pence, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'gbp', ?, ?, ?, 0, 'v7.3', ?, ?, 'open', 0)`,
    )
    .run(id, userId, kind, projectId, beneficiaryId || userId, ownerId, amount, amount, bps, platform, amount - platform);
}

test('normalizeCountry accepts valid ISO alpha-2 codes and rejects malformed values', () => {
  assert.equal(normalizeCountry('us'), 'US');
  assert.equal(normalizeCountry(' gb '), 'GB');
  assert.equal(normalizeCountry('JP'), 'JP');
  assert.equal(normalizeCountry(''), null);
  assert.equal(normalizeCountry(null), null);
  assert.equal(normalizeCountry(undefined), null);
  assert.equal(normalizeCountry('USA'), null);
  assert.equal(normalizeCountry('12'), null);
});

test('applySession captures Stripe customer_details.address.country on orders, sales, skills, licenses and creator_ledger', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };

  // 1. Game sale from a US buyer (lowercase normalized to uppercase)
  insertOrder(DB, { id: 'ord_game', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1500 });
  const rGame = await applySession(
    env,
    {
      id: 'cs_game_1',
      payment_status: 'paid',
      payment_intent: 'pi_game_1',
      currency: 'gbp',
      amount_total: 1000,
      customer_details: { address: { country: 'us' } },
      metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_game' },
    },
    false,
  );
  assert.equal(rGame, 'game');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_game'").get().buyer_country, 'US');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_game_1'").get().buyer_country, 'US');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM creator_ledger WHERE kind = 'sale'").get().buyer_country, 'US');

  // 2. Gift sale from a UK buyer to a friend
  insertOrder(DB, { id: 'ord_gift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_friend', amount: 1000, bps: 1500 });
  const rGift = await applySession(
    env,
    {
      id: 'cs_gift_1',
      payment_status: 'paid',
      payment_intent: 'pi_gift_1',
      currency: 'gbp',
      amount_total: 1000,
      customer_details: { address: { country: 'GB' } },
      metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_friend', project_id: 'g1', order_id: 'ord_gift' },
    },
    false,
  );
  assert.equal(rGift, 'gift');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_gift'").get().buyer_country, 'GB');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_gift_1'").get().buyer_country, 'GB');
  const giftPurId = DB.sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_gift_1'").get().id;
  assert.equal(DB.sql.prepare('SELECT buyer_country FROM creator_ledger WHERE ref = ?').get(giftPurId).buyer_country, 'GB');

  // 3. Build skill sale from a Japanese buyer
  insertOrder(DB, { id: 'ord_skill', userId: 'u_buyer', kind: 'skill', amount: 500, bps: 2000 });
  const rSkill = await applySession(
    env,
    {
      id: 'cs_skill_1',
      payment_status: 'paid',
      payment_intent: 'pi_skill_1',
      currency: 'gbp',
      amount_total: 500,
      customer_details: { address: { country: 'JP' } },
      metadata: { kind: 'skill', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_skill' },
    },
    false,
  );
  assert.equal(rSkill, 'skill');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_skill'").get().buyer_country, 'JP');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM skill_purchases WHERE provider_ref = 'cs_skill_1'").get().buyer_country, 'JP');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM creator_ledger WHERE kind = 'skill_sale'").get().buyer_country, 'JP');

  // 4. Creator license from a German buyer records buyer_country on orders
  insertOrder(DB, { id: 'ord_lic', userId: 'u_buyer', kind: 'license', projectId: null, ownerId: null, amount: 2500, bps: 10000 });
  const rLic = await applySession(
    env,
    {
      id: 'cs_lic_1',
      payment_status: 'paid',
      payment_intent: 'pi_lic_1',
      currency: 'gbp',
      amount_total: 2500,
      customer_details: { address: { country: 'DE' } },
      metadata: { kind: 'creator_fee', user_id: 'u_buyer', plan: 'lifetime', order_id: 'ord_lic' },
    },
    false,
  );
  assert.equal(rLic, 'creator_fee');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_lic'").get().buyer_country, 'DE');

  // 5. Totals split cleanly by buyer_country
  const byCountry = Object.fromEntries(
    DB.sql
      .prepare("SELECT buyer_country, SUM(amount_cents) AS total FROM creator_ledger WHERE user_id = 'u_maker' GROUP BY buyer_country")
      .all()
      .map((r) => [r.buyer_country, r.total]),
  );
  assert.deepEqual(byCountry, { US: 850, GB: 850, JP: 400 });
});

test('buyer_country propagates across partial refunds, full refunds, failed refunds and disputes', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };

  // Sale 1 (US): partial refund -> full refund -> failed full refund restore
  await recordPurchase(env, S, {
    userId: 'u_buyer',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_us_1',
    paymentIntent: 'pi_us_1',
    buyerCountry: 'US',
  });
  const pur1 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_us_1'").get().id;
  assert.equal(await partialRefund(env, 'pi_us_1', 400), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_us_1' }), true);
  assert.equal(await restoreRefund(env, pur1), true);

  const rows1 = DB.sql.prepare('SELECT kind, amount_cents, buyer_country FROM creator_ledger WHERE ref = ? ORDER BY id').all(pur1);
  assert.deepEqual(
    rows1.map((r) => [r.kind, r.buyer_country]),
    [
      ['sale', 'US'],
      ['partial_refund', 'US'],
      ['refund', 'US'],
      ['refund_failed', 'US'],
    ],
  );
  // After partial refund (-340) + full refund (-510) + full refund failed (+510), US net share is 510
  assert.equal(
    DB.sql.prepare("SELECT SUM(amount_cents) AS s FROM creator_ledger WHERE ref = ? AND buyer_country = 'US'").get(pur1).s,
    510,
  );

  // Sale 2 (US): dispute -> partial refund while disputed -> dispute won -> second dispute -> partial dispute lost (kept copy)
  await recordPurchase(env, S, {
    userId: 'u_friend',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_us_2',
    paymentIntent: 'pi_us_2',
    buyerCountry: 'us',
  });
  const pur2 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_us_2'").get().id;
  assert.equal(await disputePurchase(env, 'pi_us_2', 'dp_1'), true);
  assert.equal(await partialRefund(env, 'pi_us_2', 200), true);
  assert.equal(await disputeWon(env, 'pi_us_2', 'dp_1'), true);
  assert.equal(await disputePurchase(env, 'pi_us_2', 'dp_2'), true);
  assert.equal(await disputeLost(env, 'pi_us_2', 'dp_2', 400), true);

  const rows2 = DB.sql.prepare('SELECT kind, buyer_country FROM creator_ledger WHERE ref = ? ORDER BY id').all(pur2);
  assert.ok(rows2.length >= 5);
  for (const r of rows2) assert.equal(r.buyer_country, 'US', `${r.kind} keeps buyer_country`);
  const kept = DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider = 'chargeback_kept' AND provider_ref = ?").get(`kept:${pur2}`);
  assert.equal(kept?.buyer_country, 'US');

  // Sale 3 (GB): missing country on a 4th sale stays NULL and does not bleed into US totals
  await recordPurchase(env, S, {
    userId: 'u_buyer',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_gb_1',
    paymentIntent: 'pi_gb_1',
    item: 'skill',
    buyerCountry: 'GB',
  });
  await recordPurchase(env, S, {
    userId: 'u_friend',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_none_1',
    paymentIntent: 'pi_none_1',
    item: 'skill',
  });
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_gb_1' }), true);
  assert.equal(
    DB.sql.prepare("SELECT SUM(amount_cents) AS s FROM creator_ledger WHERE buyer_country = 'GB'").get().s,
    0,
    'refunded GB sale nets to 0 within GB bucket',
  );
  assert.equal(
    DB.sql.prepare('SELECT SUM(amount_cents) AS s FROM creator_ledger WHERE buyer_country IS NULL').get().s,
    800,
    'sale without buyerCountry stays NULL',
  );
});

async function withMockStripeRefundFetch(fn) {
  const origFetch = globalThis.fetch;
  let seq = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://stripe.invalid/v1/refunds') && init?.method === 'POST') {
      seq += 1;
      const params = new URLSearchParams(String(init.body || ''));
      const pi = params.get('payment_intent') || 'pi_mock';
      const amt = Number(params.get('amount') || 1000);
      return new Response(
        JSON.stringify({ id: `re_mock_${seq}`, status: 'succeeded', amount: amt, currency: 'gbp', payment_intent: pi }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return origFetch(url, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

test('returnTakedownFees preserves buyer_country when returning takedown fee adjustments', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };

  DB.sql
    .prepare(
      "INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) VALUES ('u_maker', 'adjustment', -35, 'pur_td_us', 'Takedown fee', 0, 0, 'gbp', 'takedown_fee:pur_td_us', 'US')",
    )
    .run();
  DB.sql
    .prepare(
      "INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) VALUES ('u_maker', 'adjustment', -25, 'pur_td_null', 'Takedown fee', 0, 0, 'gbp', 'takedown_fee:pur_td_null', NULL)",
    )
    .run();

  const n = await returnTakedownFees(env);
  assert.equal(n, 2);

  const usBack = DB.sql.prepare("SELECT amount_cents, buyer_country FROM creator_ledger WHERE event_key = 'back:takedown_fee:pur_td_us'").get();
  assert.deepEqual({ amount_cents: usBack.amount_cents, buyer_country: usBack.buyer_country }, { amount_cents: 35, buyer_country: 'US' });

  const nullBack = DB.sql.prepare("SELECT amount_cents, buyer_country FROM creator_ledger WHERE event_key = 'back:takedown_fee:pur_td_null'").get();
  assert.deepEqual({ amount_cents: nullBack.amount_cents, buyer_country: nullBack.buyer_country }, { amount_cents: 25, buyer_country: null });

  const j = DB.sql.prepare("SELECT SUM(amount) AS s FROM finance_journal WHERE ref IN ('back:pur_td_us', 'back:pur_td_null')").get();
  assert.equal(j.s, 0);

  // Idempotent on second call
  assert.equal(await returnTakedownFees(env), 0);
});

test('refundDisputed settles open dispute holds and preserves buyer_country', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };

  // Standard dispute followed by full refund while dispute is open
  await recordPurchase(env, S, {
    userId: 'u_buyer',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_rd_1',
    paymentIntent: 'pi_rd_1',
    buyerCountry: 'fr',
  });
  const pur1 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_rd_1'").get().id;
  assert.equal(await disputePurchase(env, 'pi_rd_1', 'dp_rd_1'), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_rd_1' }), true);

  const row1 = DB.sql.prepare('SELECT status, dispute_open_at, buyer_country FROM purchases WHERE id = ?').get(pur1);
  assert.equal(row1.status, 'refunded');
  assert.equal(row1.dispute_open_at, null);
  assert.equal(row1.buyer_country, 'FR');
  assert.equal(DB.sql.prepare("SELECT SUM(amount_cents) AS s FROM creator_ledger WHERE ref = ? AND buyer_country = 'FR'").get(pur1).s, 0);
  const dispMoved = DB.sql
    .prepare("SELECT account, amount FROM finance_journal WHERE ref = ? AND instr(entry, ?) = 1 ORDER BY account")
    .all(pur1, `${pur1}:dispute_refunded:dp_rd_1:`);
  assert.deepEqual(
    dispMoved.map((r) => [r.account, r.amount]),
    [
      ['dispute_suspense', 1000],
      ['stripe_clearing', -1000],
    ],
  );

  // Fallback to purchases.buyer_country when prior ledger rows lack buyer_country and a positive credit remains
  await recordPurchase(env, S, {
    userId: 'u_friend',
    projectId: 'g1',
    ownerId: 'u_maker',
    title: 'Game One',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_rd_2',
    paymentIntent: 'pi_rd_2',
    buyerCountry: 'CA',
  });
  const pur2 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_rd_2'").get().id;
  assert.equal(await disputePurchase(env, 'pi_rd_2', 'dp_rd_2'), true);
  DB.sql.prepare('UPDATE creator_ledger SET buyer_country = NULL WHERE ref = ?').run(pur2);
  DB.sql
    .prepare(
      "INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key, buyer_country) VALUES ('u_maker', 'adjustment', 100, ?, 'Extra credit', 0, 0, 'gbp', 'adj_rd_2', NULL)",
    )
    .run(pur2);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_rd_2' }), true);
  const refRow = DB.sql.prepare("SELECT amount_cents, buyer_country FROM creator_ledger WHERE ref = ? AND kind = 'refund'").get(pur2);
  assert.deepEqual({ amount_cents: refRow.amount_cents, buyer_country: refRow.buyer_country }, { amount_cents: -100, buyer_country: 'CA' });
});

test('blockedRefund persists buyer_country on orders for prohibited countries and unavailable sellers', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_API_BASE: 'https://stripe.invalid' };

  await withMockStripeRefundFetch(async () => {
    insertOrder(DB, { id: 'ord_blk_ir', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1500 });
    const resIr = await blockedRefund(
      env,
      {
        id: 'cs_blk_ir',
        payment_status: 'paid',
        payment_intent: 'pi_blk_ir',
        currency: 'gbp',
        amount_total: 1000,
        customer_details: { address: { country: 'ir' } },
        metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_blk_ir' },
      },
      'pi_blk_ir',
    );
    assert.equal(resIr, 'blocked_refunded');
    const ordIr = DB.sql.prepare("SELECT status, buyer_country FROM orders WHERE id = 'ord_blk_ir'").get();
    assert.deepEqual({ status: ordIr.status, buyer_country: ordIr.buyer_country }, { status: 'blocked', buyer_country: 'IR' });

    // Seller / game unavailable (game taken offline before payment completed)
    insertOrder(DB, { id: 'ord_blk_au', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1500 });
    DB.sql.prepare("UPDATE projects SET status = 'offline' WHERE id = 'g1'").run();
    const resAu = await blockedRefund(
      env,
      {
        id: 'cs_blk_au',
        payment_status: 'paid',
        payment_intent: 'pi_blk_au',
        currency: 'gbp',
        amount_total: 1000,
        customer_details: { address: { country: 'au' } },
        metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_blk_au' },
      },
      'pi_blk_au',
    );
    assert.equal(resAu, 'unavailable_refunded');
    const ordAu = DB.sql.prepare("SELECT status, buyer_country FROM orders WHERE id = 'ord_blk_au'").get();
    assert.deepEqual({ status: ordAu.status, buyer_country: ordAu.buyer_country }, { status: 'blocked_seller', buyer_country: 'AU' });
  });
});

test('duplicate non-license applySession paths persist buyer_country on orders and duplicate rows', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_API_BASE: 'https://stripe.invalid' };

  await withMockStripeRefundFetch(async () => {
    // Seed initial purchases so subsequent checkouts hit duplicate paths
    await recordPurchase(env, S, {
      userId: 'u_buyer',
      projectId: 'g1',
      ownerId: 'u_maker',
      title: 'Game One',
      priceCents: 1000,
      provider: 'stripe',
      providerRef: 'cs_seed_game',
      paymentIntent: 'pi_seed_game',
      buyerCountry: 'GB',
    });
    await recordPurchase(env, S, {
      userId: 'u_friend',
      projectId: 'g1',
      ownerId: 'u_maker',
      title: 'Game One',
      priceCents: 1000,
      provider: 'stripe',
      providerRef: 'cs_seed_friend',
      paymentIntent: 'pi_seed_friend',
      buyerCountry: 'GB',
    });
    await recordPurchase(env, S, {
      userId: 'u_buyer',
      projectId: 'g1',
      ownerId: 'u_maker',
      title: 'Game One',
      priceCents: 500,
      provider: 'stripe',
      providerRef: 'cs_seed_skill',
      paymentIntent: 'pi_seed_skill',
      item: 'skill',
      buyerCountry: 'GB',
    });

    // 1. Duplicate game
    insertOrder(DB, { id: 'ord_dup_game', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1500 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_game',
          payment_status: 'paid',
          payment_intent: 'pi_dup_game',
          currency: 'gbp',
          amount_total: 1000,
          customer_details: { address: { country: 'ca' } },
          metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_dup_game' },
        },
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_game'").get().buyer_country, 'CA');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_game'").get().buyer_country, 'CA');

    // 2. Self-gift (recipient is the game's owner)
    insertOrder(DB, { id: 'ord_dup_selfgift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_maker', amount: 1000, bps: 1500 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_selfgift',
          payment_status: 'paid',
          payment_intent: 'pi_dup_selfgift',
          currency: 'gbp',
          amount_total: 1000,
          customer_details: { address: { country: 'de' } },
          metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_maker', project_id: 'g1', order_id: 'ord_dup_selfgift' },
        },
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_selfgift'").get().buyer_country, 'DE');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_selfgift'").get().buyer_country, 'DE');

    // 3. Duplicate gift (recipient already owns the game)
    insertOrder(DB, { id: 'ord_dup_gift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_friend', amount: 1000, bps: 1500 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_gift',
          payment_status: 'paid',
          payment_intent: 'pi_dup_gift',
          currency: 'gbp',
          amount_total: 1000,
          customer_details: { address: { country: 'nl' } },
          metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_friend', project_id: 'g1', order_id: 'ord_dup_gift' },
        },
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_gift'").get().buyer_country, 'NL');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_gift'").get().buyer_country, 'NL');

    // 4. Duplicate skill
    insertOrder(DB, { id: 'ord_dup_skill', userId: 'u_buyer', kind: 'skill', amount: 500, bps: 2000 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_skill',
          payment_status: 'paid',
          payment_intent: 'pi_dup_skill',
          currency: 'gbp',
          amount_total: 500,
          customer_details: { address: { country: 'se' } },
          metadata: { kind: 'skill', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_dup_skill' },
        },
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_skill'").get().buyer_country, 'SE');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM skill_purchases WHERE provider_ref = 'cs_dup_skill'").get().buyer_country, 'SE');
  });
});
