// PR-1D Owner Decision D3 acceptance & regression tests:
// Paid game (price_cents > 0) review eligibility & retention:
// - Pure trial user (plays.counted = 1, no purchase) -> GET /games/:slug returns purchased: false, can_review: false;
//   POST /games/:slug/reviews returns 403 reviews_purchase_required
// - 'paid' buyer before playing (counted = 0) -> purchased: true, can_review: false; POST blocked 403
// - 'paid' buyer with counted = 1 -> purchased: true, can_review: true; POST succeeds and review is visible
// - 'refunded' buyer -> keeps existing review in GET /games/:slug & GET /games/:slug/reviews AND can still update/re-review
// - 'dispute_lost' buyer -> purchased: false, can_review: false; POST blocked 403 reviews_purchase_required
// - Free game (price_cents = 0) -> unchanged (counted = 1 play without purchase can review)
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
const { api } = await import('../src/routes/api.ts');
const { recordPurchase, refundPurchase, disputePurchase, disputeLost, disputeWon } = await import('../src/earnings.ts');
const { getSettings, putSettings, SETTING_DEFS } = await import('../src/settings.ts');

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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };
const EXEC_CTX = { waitUntil() {}, passThroughOnException() {} };
const T = Date.now();
const OLD = T - 30 * 86400_000;

function world() {
  const DB = d1();
  DB.sql.prepare(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES
      ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', ?, ?),
      ('u_trial', 't@x.test', 'TrialUser', '', 'user', 'active', ?, ?),
      ('u_buyer', 'b@x.test', 'BuyerUser', '', 'user', 'active', ?, ?),
      ('u_refund', 'r@x.test', 'RefundUser', '', 'user', 'active', ?, ?),
      ('u_dispute', 'd@x.test', 'DisputeUser', '', 'user', 'active', ?, ?),
      ('u_free', 'f@x.test', 'FreePlayer', '', 'user', 'active', ?, ?),
      ('u_member', 'mem@x.test', 'TeamMember', '', 'user', 'active', ?, ?)
  `).run(OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD);
  DB.sql.prepare(`
    INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, trial_minutes, created_at, updated_at) VALUES
      ('g_paid', 'u_maker', 'paid-quest', 'Paid Quest', 'live', 1, 1000, 10, ?, ?),
      ('g_free', 'u_maker', 'free-quest', 'Free Quest', 'live', 1, 0, 0, ?, ?)
  `).run(OLD, OLD, OLD, OLD);
  DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g_paid', 'u_member', 'write', 'u_maker', ?, ?)").run(OLD, OLD);
  return {
    DB,
    DEV_MAIL: '1',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: SITES.play,
    SESSION_SECRET: 'test-sec-d3',
  };
}

function addPlay(env, projectId, userId, counted = 1) {
  env.DB.sql.prepare(
    "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, counted, seconds) VALUES (?, ?, 1, 'live', ?, 'player', ?, ?, ?, ?)",
  ).run(`pl_${projectId}_${userId}_${Math.random()}`, projectId, userId, T - 1000, T - 500, counted, counted ? 120 : 5);
}

function clientFor(env, userId) {
  const user = userId ? env.DB.sql.prepare('SELECT * FROM users WHERE id = ?').get(userId) : null;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', user);
    c.set('sites', SITES);
    c.set('site', 'play');
    c.set('origin', SITES.play);
    c.set('reqOrigin', SITES.play);
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (method, path, body) => {
    const res = await app.request(
      SITES.play + '/api' + path,
      {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      env,
      EXEC_CTX,
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

test('D3: paid game blocks pure trial users (403 reviews_purchase_required) and exposes purchased/can_review accurately', async () => {
  const env = world();
  addPlay(env, 'g_paid', 'u_trial', 1);

  const trialApi = clientFor(env, 'u_trial');
  const gameView = await trialApi('GET', '/games/paid-quest');
  assert.equal(gameView.status, 200);
  assert.equal(gameView.body.played, true);
  assert.equal(gameView.body.purchased, false);
  assert.equal(gameView.body.can_review, false);

  const postRes = await trialApi('POST', '/games/paid-quest/reviews', { rating: 5, body: 'Tried for 2 minutes' });
  assert.equal(postRes.status, 403);
  assert.equal(postRes.body.code, 'reviews_purchase_required');

  // Unauthenticated visitor sees purchased: false, can_review: false
  const anonApi = clientFor(env, null);
  const anonView = await anonApi('GET', '/games/paid-quest');
  assert.equal(anonView.status, 200);
  assert.equal(anonView.body.purchased, false);
  assert.equal(anonView.body.can_review, false);

  // Team member with a purchase still cannot review
  await recordPurchase(env, S, { userId: 'u_member', projectId: 'g_paid', ownerId: 'u_maker', title: 'Paid Quest', priceCents: 1000, provider: 'stripe', providerRef: 'cs_mem', paymentIntent: 'pi_mem' });
  addPlay(env, 'g_paid', 'u_member', 1);
  const memApi = clientFor(env, 'u_member');
  assert.equal((await memApi('GET', '/games/paid-quest')).body.can_review, false);
  assert.equal((await memApi('POST', '/games/paid-quest/reviews', { rating: 5, body: 'Great' })).status, 403);
});

test('D3: paid buyer requires counted = 1 to review, and refunded buyer retains existing review and can update/re-review', async () => {
  const env = world();
  await recordPurchase(env, S, {
    userId: 'u_buyer',
    projectId: 'g_paid',
    ownerId: 'u_maker',
    title: 'Paid Quest',
    priceCents: 1000,
    provider: 'stripe',
    providerRef: 'cs_buy1',
    paymentIntent: 'pi_buy1',
  });

  const buyerApi = clientFor(env, 'u_buyer');

  // Before playing (counted = 0): purchased: true, can_review: false
  addPlay(env, 'g_paid', 'u_buyer', 0);
  const prePlayView = await buyerApi('GET', '/games/paid-quest');
  assert.equal(prePlayView.body.purchased, true);
  assert.equal(prePlayView.body.played, false);
  assert.equal(prePlayView.body.can_review, false);
  const prePlayPost = await buyerApi('POST', '/games/paid-quest/reviews', { rating: 4, body: 'Not played yet' });
  assert.equal(prePlayPost.status, 403);

  // After qualifying play (counted = 1): review succeeds
  addPlay(env, 'g_paid', 'u_buyer', 1);
  const readyView = await buyerApi('GET', '/games/paid-quest');
  assert.equal(readyView.body.purchased, true);
  assert.equal(readyView.body.played, true);
  assert.equal(readyView.body.can_review, true);

  const okPost = await buyerApi('POST', '/games/paid-quest/reviews', { rating: 4, body: 'Solid game' });
  assert.equal(okPost.status, 200);
  assert.deepEqual(okPost.body, { ok: true });

  // Refund the purchase: existing review stays visible & buyer can still update/re-review
  const refunded = await refundPurchase(env, { paymentIntent: 'pi_buy1' });
  assert.equal(refunded, true);
  assert.equal(env.DB.sql.prepare("SELECT status FROM purchases WHERE payment_intent = 'pi_buy1'").get().status, 'refunded');

  const afterRefundView = await buyerApi('GET', '/games/paid-quest');
  assert.equal(afterRefundView.status, 200);
  assert.equal(afterRefundView.body.owned, false);
  assert.equal(afterRefundView.body.purchased, true);
  assert.equal(afterRefundView.body.can_review, true);
  assert.equal(afterRefundView.body.reviews_total, 1);
  assert.equal(afterRefundView.body.reviews.length, 1);
  assert.equal(afterRefundView.body.reviews[0].body, 'Solid game');

  const listAfterRefund = await clientFor(env, null)('GET', '/games/paid-quest/reviews');
  assert.equal(listAfterRefund.status, 200);
  assert.equal(listAfterRefund.body.reviews.length, 1);
  assert.equal(listAfterRefund.body.reviews[0].body, 'Solid game');

  // Refunded buyer can update their existing review
  const updateRes = await buyerApi('POST', '/games/paid-quest/reviews', { rating: 2, body: 'Updated after refund' });
  assert.equal(updateRes.status, 200);
  const listUpdated = await clientFor(env, null)('GET', '/games/paid-quest/reviews');
  assert.equal(listUpdated.body.reviews.length, 1);
  assert.equal(listUpdated.body.reviews[0].rating, 2);
  assert.equal(listUpdated.body.reviews[0].body, 'Updated after refund');

  // A buyer already in 'refunded' status with counted = 1 who has not reviewed yet can also leave a review
  env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, refunded_at) VALUES ('pur_ref', 'u_refund', 'g_paid', 'u_maker', 1000, 100, 900, 'stripe', 'cs_ref', 'pi_ref', 'refunded', ?, ?)",
  ).run(T - 5000, T - 1000);
  addPlay(env, 'g_paid', 'u_refund', 1);
  const refApi = clientFor(env, 'u_refund');
  assert.equal((await refApi('GET', '/games/paid-quest')).body.purchased, true);
  assert.equal((await refApi('GET', '/games/paid-quest')).body.can_review, true);
  assert.equal((await refApi('POST', '/games/paid-quest/reviews', { rating: 3, body: 'First review post-refund' })).status, 200);
});

test('D3: dispute_lost buyer is blocked (403 reviews_purchase_required), and free games remain unchanged', async () => {
  const env = world();

  // dispute_lost buyer on paid game
  env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('pur_dl', 'u_dispute', 'g_paid', 'u_maker', 1000, 100, 900, 'stripe', 'cs_dl', 'pi_dl', 'dispute_lost', ?)",
  ).run(T - 5000);
  addPlay(env, 'g_paid', 'u_dispute', 1);

  const dispApi = clientFor(env, 'u_dispute');
  const dispView = await dispApi('GET', '/games/paid-quest');
  assert.equal(dispView.status, 200);
  assert.equal(dispView.body.purchased, false);
  assert.equal(dispView.body.can_review, false);

  const dispPost = await dispApi('POST', '/games/paid-quest/reviews', { rating: 1, body: 'Lost chargeback' });
  assert.equal(dispPost.status, 403);
  assert.equal(dispPost.body.code, 'reviews_purchase_required');

  // Free game: counted = 1 without purchase still allows reviews
  addPlay(env, 'g_free', 'u_free', 1);
  const freeApi = clientFor(env, 'u_free');
  const freeView = await freeApi('GET', '/games/free-quest');
  assert.equal(freeView.status, 200);
  assert.equal(freeView.body.purchased, true);
  assert.equal(freeView.body.can_review, true);

  const freePost = await freeApi('POST', '/games/free-quest/reviews', { rating: 5, body: 'Fun free game!' });
  assert.equal(freePost.status, 200);
  assert.deepEqual(freePost.body, { ok: true });
});

test('D3: gift recipient can review (giver cannot), and dispute_won / won_duplicate retain review rights', async () => {
  const env = world();
  env.DB.sql.prepare(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES
      ('u_rec', 'rec@x.test', 'Recipient', '', 'user', 'active', ?, ?),
      ('u_giv', 'giv@x.test', 'Giver', '', 'user', 'active', ?, ?),
      ('u_dwon', 'dwon@x.test', 'DWon', '', 'user', 'active', ?, ?),
      ('u_wdup', 'wdup@x.test', 'WDup', '', 'user', 'active', ?, ?)
  `).run(OLD, OLD, OLD, OLD, OLD, OLD, OLD, OLD);

  // Gift: recipient owns & played counted=1 -> can review; giver played counted=1 -> 403 reviews_purchase_required
  await recordPurchase(env, S, {
    userId: 'u_rec', projectId: 'g_paid', ownerId: 'u_maker', title: 'Paid Quest',
    priceCents: 1000, provider: 'stripe', providerRef: 'cs_gift', paymentIntent: 'pi_gift', giftedBy: 'u_giv',
  });
  addPlay(env, 'g_paid', 'u_rec', 1);
  addPlay(env, 'g_paid', 'u_giv', 1);

  const recApi = clientFor(env, 'u_rec');
  assert.equal((await recApi('GET', '/games/paid-quest')).body.purchased, true);
  assert.equal((await recApi('GET', '/games/paid-quest')).body.can_review, true);
  assert.equal((await recApi('POST', '/games/paid-quest/reviews', { rating: 5, body: 'Great gift!' })).status, 200);

  const givApi = clientFor(env, 'u_giv');
  assert.equal((await givApi('GET', '/games/paid-quest')).body.purchased, false);
  assert.equal((await givApi('GET', '/games/paid-quest')).body.can_review, false);
  const givPost = await givApi('POST', '/games/paid-quest/reviews', { rating: 5, body: 'Only gifted it' });
  assert.equal(givPost.status, 403);
  assert.equal(givPost.body.code, 'reviews_purchase_required');

  // status = 'dispute_won' retains purchase & review eligibility
  env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at) VALUES ('pur_dwon', 'u_dwon', 'g_paid', 'u_maker', 1000, 100, 900, 'stripe', 'cs_dwon', 'pi_dwon', 'dispute_won', ?)",
  ).run(T - 5000);
  addPlay(env, 'g_paid', 'u_dwon', 1);
  const dwonApi = clientFor(env, 'u_dwon');
  assert.equal((await dwonApi('GET', '/games/paid-quest')).body.purchased, true);
  assert.equal((await dwonApi('GET', '/games/paid-quest')).body.can_review, true);
  assert.equal((await dwonApi('POST', '/games/paid-quest/reviews', { rating: 4, body: 'Won inquiry' })).status, 200);

  // status = 'won_duplicate' (buy P1 -> disputeLost P1 -> buy P2 -> disputeWon P1 -> disputeLost P2) retains review eligibility
  await recordPurchase(env, S, { userId: 'u_wdup', projectId: 'g_paid', ownerId: 'u_maker', title: 'Paid Quest', priceCents: 1000, provider: 'stripe', providerRef: 'cs_w1', paymentIntent: 'pi_w1' });
  await disputePurchase(env, 'pi_w1', 'dp_w1');
  await disputeLost(env, 'pi_w1', 'dp_w1');
  await recordPurchase(env, S, { userId: 'u_wdup', projectId: 'g_paid', ownerId: 'u_maker', title: 'Paid Quest', priceCents: 1000, provider: 'stripe', providerRef: 'cs_w2', paymentIntent: 'pi_w2' });
  await disputeWon(env, 'pi_w1', 'dp_w1');
  await disputePurchase(env, 'pi_w2', 'dp_w2');
  await disputeLost(env, 'pi_w2', 'dp_w2');
  addPlay(env, 'g_paid', 'u_wdup', 1);

  const wdupApi = clientFor(env, 'u_wdup');
  assert.equal((await wdupApi('GET', '/games/paid-quest')).body.purchased, true);
  assert.equal((await wdupApi('GET', '/games/paid-quest')).body.can_review, true);
  assert.equal((await wdupApi('POST', '/games/paid-quest/reviews', { rating: 4, body: 'Won duplicate' })).status, 200);
});

test('D3: GET /games/:slug matches POST /games/:slug/reviews when review_requires_play = 0 and for unpurchased non-owner admins', async () => {
  const env = world();
  env.DB.sql.prepare(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, email_verified_at) VALUES
      ('u_admin', 'adm@x.test', 'Admin', '', 'admin', 'active', ?, ?),
      ('u_buy0', 'b0@x.test', 'Buyer0', '', 'user', 'active', ?, ?)
  `).run(OLD, OLD, OLD, OLD);

  // 1) Non-owner admin who has NOT purchased the paid game (even with counted = 1) -> purchased: false, can_review: false, POST 403
  addPlay(env, 'g_paid', 'u_admin', 1);
  const admApi = clientFor(env, 'u_admin');
  const admView = await admApi('GET', '/games/paid-quest');
  assert.equal(admView.status, 200);
  assert.equal(admView.body.owned, true);
  assert.equal(admView.body.purchased, false);
  assert.equal(admView.body.can_review, false);
  const admPost = await admApi('POST', '/games/paid-quest/reviews', { rating: 5, body: 'Admin without purchase' });
  assert.equal(admPost.status, 403);
  assert.equal(admPost.body.code, 'reviews_purchase_required');

  // 2) Even when review_requires_play = 0, a paid-game buyer with counted = 0 gets can_review: false & POST 403
  await recordPurchase(env, S, {
    userId: 'u_buy0', projectId: 'g_paid', ownerId: 'u_maker', title: 'Paid Quest',
    priceCents: 1000, provider: 'stripe', providerRef: 'cs_b0', paymentIntent: 'pi_b0',
  });
  addPlay(env, 'g_paid', 'u_buy0', 0);
  await putSettings(env, { review_requires_play: false });
  await getSettings(env, true);
  try {
    const b0Api = clientFor(env, 'u_buy0');
    const b0View = await b0Api('GET', '/games/paid-quest');
    assert.equal(b0View.status, 200);
    assert.equal(b0View.body.purchased, true);
    assert.equal(b0View.body.can_review, false);
    const b0Post = await b0Api('POST', '/games/paid-quest/reviews', { rating: 4, body: 'Need counted=1' });
    assert.equal(b0Post.status, 403);
  } finally {
    await putSettings(env, { review_requires_play: true });
    await getSettings(env, true);
  }
});
