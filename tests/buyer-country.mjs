// Buyer billing country (migration 0147_buyer_country.sql): recorded from Stripe Checkout customer_details.address.country
// on orders, purchases and skill_purchases, and kept through refunds, disputes and restorations.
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
  platform_fee_percent: 10,
  platform_fee_open_percent: 5,
  skill_fee_percent: 5,
  refund_window_hours: 0,
};
const ACCT = 'acct_maker';

function seedUsersAndGame(db) {
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_maker', 'maker@test.local', 'Maker', 'x', 'active', 0)").run();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_buyer', 'buyer@test.local', 'Buyer', 'x', 'active', 0)").run();
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_friend', 'friend@test.local', 'Friend', 'x', 'active', 0)").run();
  db.sql.prepare("UPDATE users SET stripe_account = ?, stripe_charges_enabled = 1, stripe_country = 'GB' WHERE id = 'u_maker'").run(ACCT);
  db.sql
    .prepare(
      "INSERT INTO projects (id, owner_id, slug, title, status, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game One', 'live', 1000, 1, 500, 0, 0)",
    )
    .run();
}

function insertOrder(db, { id, userId, kind, projectId = 'g1', beneficiaryId = null, ownerId = 'u_maker', amount = 1000, bps = 1000 }) {
  const platform = Math.round((amount * bps) / 10000);
  db.sql
    .prepare(
      `INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_cents, amount_cents, commission_bps, open_implementation, fee_policy, platform_cents, creator_cents, stripe_account, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'usd', ?, ?, ?, 0, 'connect-1', ?, ?, ?, 'open', 0)`,
    )
    .run(id, userId, kind, projectId, beneficiaryId || userId, ownerId, amount, amount, bps, platform, amount - platform, kind === 'license' ? null : ACCT);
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

test('applySession captures Stripe customer_details.address.country on orders, sales, gifts, skills and licenses', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };

  // 1. Game sale from a US buyer (lowercase normalized to uppercase)
  insertOrder(DB, { id: 'ord_game', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1000 });
  const rGame = await applySession(
    env,
    {
      id: 'cs_game_1',
      payment_status: 'paid',
      payment_intent: 'pi_game_1',
      currency: 'usd',
      amount_total: 1000,
      customer_details: { address: { country: 'us' } },
      metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_game' },
    },
    ACCT,
    false,
  );
  assert.equal(rGame, 'game');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_game'").get().buyer_country, 'US');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_game_1'").get().buyer_country, 'US');

  // 2. Gift sale from a UK buyer to a friend
  insertOrder(DB, { id: 'ord_gift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_friend', amount: 1000, bps: 1000 });
  const rGift = await applySession(
    env,
    {
      id: 'cs_gift_1',
      payment_status: 'paid',
      payment_intent: 'pi_gift_1',
      currency: 'usd',
      amount_total: 1000,
      customer_details: { address: { country: 'GB' } },
      metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_friend', project_id: 'g1', order_id: 'ord_gift' },
    },
    ACCT,
    false,
  );
  assert.equal(rGift, 'gift');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_gift'").get().buyer_country, 'GB');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_gift_1'").get().buyer_country, 'GB');

  // 3. Build skill sale from a Japanese buyer
  insertOrder(DB, { id: 'ord_skill', userId: 'u_buyer', kind: 'skill', amount: 500, bps: 500 });
  const rSkill = await applySession(
    env,
    {
      id: 'cs_skill_1',
      payment_status: 'paid',
      payment_intent: 'pi_skill_1',
      currency: 'usd',
      amount_total: 500,
      customer_details: { address: { country: 'JP' } },
      metadata: { kind: 'skill', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_skill' },
    },
    ACCT,
    false,
  );
  assert.equal(rSkill, 'skill');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_skill'").get().buyer_country, 'JP');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM skill_purchases WHERE provider_ref = 'cs_skill_1'").get().buyer_country, 'JP');

  // 4. Creator license from a German buyer records buyer_country on orders
  insertOrder(DB, { id: 'ord_lic', userId: 'u_buyer', kind: 'license', projectId: null, ownerId: null, amount: 2500, bps: 10000 });
  const rLic = await applySession(
    env,
    {
      id: 'cs_lic_1',
      payment_status: 'paid',
      payment_intent: 'pi_lic_1',
      currency: 'usd',
      amount_total: 2500,
      customer_details: { address: { country: 'DE' } },
      metadata: { kind: 'creator_fee', user_id: 'u_buyer', plan: 'lifetime', order_id: 'ord_lic' },
    },
    null,
    false,
  );
  assert.equal(rLic, 'creator_fee');
  assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_lic'").get().buyer_country, 'DE');

  // 5. The creator's share splits by the buyers' countries
  const byCountry = Object.fromEntries(
    DB.sql
      .prepare(
        "SELECT buyer_country, SUM(net_cents) AS total FROM (SELECT buyer_country, net_cents, owner_id FROM purchases UNION ALL SELECT buyer_country, net_cents, owner_id FROM skill_purchases) WHERE owner_id = 'u_maker' GROUP BY buyer_country",
      )
      .all()
      .map((r) => [r.buyer_country, r.total]),
  );
  assert.deepEqual(byCountry, { US: 900, GB: 900, JP: 475 });
});

test('buyer_country stays on a sale through partial refunds, full refunds, failed refunds and disputes', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB };
  const sell = (n, extra) =>
    recordPurchase(env, S, {
      userId: 'u_buyer',
      projectId: 'g1',
      ownerId: 'u_maker',
      title: 'Game One',
      priceCents: 1000,
      provider: 'stripe',
      providerRef: 'cs_' + n,
      paymentIntent: 'pi_' + n,
      stripeAccount: ACCT,
      ...extra,
    });
  const row = (n, table = 'purchases') => ({ ...DB.sql.prepare(`SELECT status, buyer_country FROM ${table} WHERE payment_intent = ?`).get('pi_' + n) });

  // Sale 1 (US): partial refund -> full refund -> the full refund fails and the sale is restored
  await sell('us_1', { buyerCountry: 'US' });
  const pur1 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_us_1'").get().id;
  assert.equal(await partialRefund(env, 'pi_us_1', 400), true);
  assert.deepEqual(row('us_1'), { status: 'paid', buyer_country: 'US' });
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_us_1' }), true);
  assert.deepEqual(row('us_1'), { status: 'refunded', buyer_country: 'US' });
  assert.equal(await restoreRefund(env, pur1), true);
  assert.deepEqual(row('us_1'), { status: 'paid', buyer_country: 'US' });

  // Sale 2 (US): dispute -> partial refund while disputed -> dispute won -> second dispute -> partial dispute lost: the
  // copy the buyer keeps carries the country too
  await sell('us_2', { userId: 'u_friend', buyerCountry: 'us' });
  const pur2 = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_us_2'").get().id;
  assert.equal(await disputePurchase(env, 'pi_us_2', 'dp_1'), true);
  assert.equal(await partialRefund(env, 'pi_us_2', 200), true);
  assert.equal(await disputeWon(env, 'pi_us_2', 'dp_1'), true);
  assert.equal(await disputePurchase(env, 'pi_us_2', 'dp_2'), true);
  assert.ok(await disputeLost(env, 'pi_us_2', 'dp_2', 'usd', 400));
  assert.deepEqual(row('us_2'), { status: 'dispute_lost', buyer_country: 'US' });
  const kept = DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider = 'chargeback_kept' AND provider_ref = ?").get(`kept:${pur2}`);
  assert.equal(kept?.buyer_country, 'US');

  // A refund while a dispute is open
  await sell('fr_1', { item: 'skill', buyerCountry: 'fr' });
  assert.equal(await disputePurchase(env, 'pi_fr_1', 'dp_3'), true);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_fr_1' }), true);
  assert.deepEqual(row('fr_1', 'skill_purchases'), { status: 'refunded', buyer_country: 'FR' });
  assert.equal(DB.sql.prepare("SELECT dispute_open_at FROM skill_purchases WHERE payment_intent = 'pi_fr_1'").get().dispute_open_at, null);

  // A sale whose Checkout named no country stays without one
  await sell('none_1', { userId: 'u_friend', item: 'skill' });
  assert.deepEqual(row('none_1', 'skill_purchases'), { status: 'paid', buyer_country: null });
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
        JSON.stringify({ id: `re_mock_${seq}`, status: 'succeeded', amount: amt, currency: 'usd', payment_intent: pi }),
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

test('blockedRefund persists buyer_country on orders for prohibited countries and unavailable sellers', async () => {
  const DB = d1();
  seedUsersAndGame(DB);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_API_BASE: 'https://stripe.invalid' };

  await withMockStripeRefundFetch(async () => {
    insertOrder(DB, { id: 'ord_blk_ir', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1000 });
    const resIr = await blockedRefund(
      env,
      {
        id: 'cs_blk_ir',
        payment_status: 'paid',
        payment_intent: 'pi_blk_ir',
        currency: 'usd',
        amount_total: 1000,
        customer_details: { address: { country: 'ir' } },
        metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_blk_ir' },
      },
      'pi_blk_ir',
      ACCT,
    );
    assert.equal(resIr, 'blocked_refunded');
    const ordIr = DB.sql.prepare("SELECT status, buyer_country FROM orders WHERE id = 'ord_blk_ir'").get();
    assert.deepEqual({ status: ordIr.status, buyer_country: ordIr.buyer_country }, { status: 'blocked', buyer_country: 'IR' });

    // Seller / game unavailable (game taken offline before payment completed)
    insertOrder(DB, { id: 'ord_blk_au', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1000 });
    DB.sql.prepare("UPDATE projects SET status = 'offline' WHERE id = 'g1'").run();
    const resAu = await blockedRefund(
      env,
      {
        id: 'cs_blk_au',
        payment_status: 'paid',
        payment_intent: 'pi_blk_au',
        currency: 'usd',
        amount_total: 1000,
        customer_details: { address: { country: 'au' } },
        metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_blk_au' },
      },
      'pi_blk_au',
      ACCT,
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
    insertOrder(DB, { id: 'ord_dup_game', userId: 'u_buyer', kind: 'game', amount: 1000, bps: 1000 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_game',
          payment_status: 'paid',
          payment_intent: 'pi_dup_game',
          currency: 'usd',
          amount_total: 1000,
          customer_details: { address: { country: 'ca' } },
          metadata: { kind: 'game', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_dup_game' },
        },
        ACCT,
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_game'").get().buyer_country, 'CA');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_game'").get().buyer_country, 'CA');

    // 2. Self-gift (recipient is the game's owner)
    insertOrder(DB, { id: 'ord_dup_selfgift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_maker', amount: 1000, bps: 1000 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_selfgift',
          payment_status: 'paid',
          payment_intent: 'pi_dup_selfgift',
          currency: 'usd',
          amount_total: 1000,
          customer_details: { address: { country: 'de' } },
          metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_maker', project_id: 'g1', order_id: 'ord_dup_selfgift' },
        },
        ACCT,
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_selfgift'").get().buyer_country, 'DE');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_selfgift'").get().buyer_country, 'DE');

    // 3. Duplicate gift (recipient already owns the game)
    insertOrder(DB, { id: 'ord_dup_gift', userId: 'u_buyer', kind: 'gift', beneficiaryId: 'u_friend', amount: 1000, bps: 1000 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_gift',
          payment_status: 'paid',
          payment_intent: 'pi_dup_gift',
          currency: 'usd',
          amount_total: 1000,
          customer_details: { address: { country: 'nl' } },
          metadata: { kind: 'gift', user_id: 'u_buyer', recipient_id: 'u_friend', project_id: 'g1', order_id: 'ord_dup_gift' },
        },
        ACCT,
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_gift'").get().buyer_country, 'NL');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM purchases WHERE provider_ref = 'cs_dup_gift'").get().buyer_country, 'NL');

    // 4. Duplicate skill
    insertOrder(DB, { id: 'ord_dup_skill', userId: 'u_buyer', kind: 'skill', amount: 500, bps: 500 });
    assert.equal(
      await applySession(
        env,
        {
          id: 'cs_dup_skill',
          payment_status: 'paid',
          payment_intent: 'pi_dup_skill',
          currency: 'usd',
          amount_total: 500,
          customer_details: { address: { country: 'se' } },
          metadata: { kind: 'skill', user_id: 'u_buyer', project_id: 'g1', order_id: 'ord_dup_skill' },
        },
        ACCT,
        false,
      ),
      'duplicate_refunded',
    );
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM orders WHERE id = 'ord_dup_skill'").get().buyer_country, 'SE');
    assert.equal(DB.sql.prepare("SELECT buyer_country FROM skill_purchases WHERE provider_ref = 'cs_dup_skill'").get().buyer_country, 'SE');
  });
});
