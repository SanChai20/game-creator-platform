// Direct sales on creators' accounts (docs/connect-usd.md, docs/stripe.md): a game, a gift or a build skill is checked out
// on its creator's own Stripe account with the platform's commission as the application fee, a creator license on the
// platform's own account without one; a sale is only what an order here opened; and an event is acted on only when the
// endpoint it belongs to signed it (the platform's payments, creators' accounts, account changes). Real migrations,
// in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, SITES, mountApi, postEvent, userRow, withStripe, world } from './helpers/connect.mjs';

const { checkout, sellerOf } = await import('../src/services/orders.ts');
const { putSettings } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');

const session = (c) => c.path === '/v1/checkout/sessions' && c.method === 'POST' ? { id: `cs_${c.params['metadata[order_id]']}`, url: `https://checkout.stripe.test/${c.params['metadata[order_id]']}` } : undefined;
const order = (env, id) => env.DB.sql.prepare('SELECT * FROM orders WHERE id = ?').get(id);
/** A shop that is open: prices in US dollars are confirmed. */
async function shop(o = {}) {
  const env = await world(o);
  await putSettings(env, { usd_prices_confirmed: true });
  return env;
}
/** Every parameter whose name has one of these words. */
const named = (params, re) => Object.keys(params).filter((k) => re.test(k));

// ---- opening a checkout ------------------------------------------------------------------------------------------------

test('a game is checked out on its creator\'s account, in US dollars, with the commission as the application fee', async () => {
  const env = await shop(), call = await mountApi(env, 'u_buyer', { site: 'play' });
  await withStripe(session, async (calls) => {
    const r = await call('POST', '/games/g1/buy', { consent: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(calls.length, 1);
    const { account, key, params: p } = calls[0], o = order(env, p['metadata[order_id]']);
    assert.equal(account, ACCT);
    assert.equal(key, o.id, 'the order is the idempotency key: one order opens one checkout');
    assert.equal(r.body.url, `https://checkout.stripe.test/${o.id}`);
    assert.deepEqual([p.mode, p['line_items[0][price_data][currency]'], p['line_items[0][price_data][unit_amount]'], p['line_items[0][quantity]']], ['payment', 'usd', '1000', '1']);
    assert.equal(p['payment_intent_data[application_fee_amount]'], '100', '10% of $10');
    assert.equal(p['payment_intent_data[metadata][order_id]'], o.id);
    assert.equal(p['line_items[0][price_data][product_data][description]'], 'Sold by Maker on HearthCade');
    assert.equal(p['adaptive_pricing[enabled]'], 'true');
    assert.equal(p.integration_identifier, 'hearthcade_checkout_kqzvmrtd');
    assert.equal(p.client_reference_id, 'u_buyer');
    assert.equal(p.success_url, `${SITES.play}/g/g1?paid={CHECKOUT_SESSION_ID}`);
    // dynamic payment methods; tax on a creator's sale is theirs; Managed Payments is the platform's own setting
    assert.deepEqual(named(p, /^payment_method_types|automatic_tax|managed_payments|tax_code|on_behalf_of|transfer_data/), []);
    assert.deepEqual([o.stripe_account, o.currency, o.list_cents, o.amount_cents, o.commission_bps, o.platform_cents, o.creator_cents, o.status, o.session_id], [ACCT, 'usd', 1000, 1000, 1000, 100, 900, 'open', `cs_${o.id}`]);
    assert.equal(env.DB.sql.prepare('SELECT stripe_account FROM checkout_sessions WHERE id = ?').get(o.session_id).stripe_account, ACCT);
  });
});

test('a gift is the creator\'s sale too; a build skill takes its own lower commission', async () => {
  const env = await shop(), t = Date.now();
  env.DB.sql.exec(`INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_buyer', 'u_friend', ${t}), ('u_friend', 'u_buyer', ${t})`);
  const call = await mountApi(env, 'u_buyer', { site: 'play' });
  await withStripe(session, async (calls) => {
    const r = await call('POST', '/games/g2/gift', { to: 'u_friend', consent: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([calls[0].account, calls[0].params['metadata[recipient_id]'], calls[0].params['payment_intent_data[application_fee_amount]']], [ACCT, 'u_friend', '200']);
    const c = { env, req: { raw: new Request(SITES.creator + '/'), json: async () => ({ consent: true }) }, get: (k) => (k === 'origin' ? SITES.play : k === 'sites' ? SITES : undefined), json: (o) => o };
    await checkout(c, userRow(env, 'u_buyer'), 'Build skill: Game One', 500, { kind: 'skill', user_id: 'u_buyer', project_id: 'g1' }, '/creator-store/g1', { listCents: 500, owner: 'u_maker', digitalGoods: true, returnOrigin: SITES.creator });
    assert.deepEqual([calls[1].account, calls[1].params['payment_intent_data[application_fee_amount]'], calls[1].params.cancel_url], [ACCT, '25', `${SITES.creator}/creator-store/g1`], '5% of $5');
  });
});

const DECLARED = { individual: true, country: 'GB', truthful: true };
test('a creator license is the platform\'s own sale: on its own account, without an application fee, with its tax settings', async () => {
  const env = await shop({ seller: false }), call = await mountApi(env, 'u_maker');
  await withStripe(session, async (calls) => {
    const r = await call('POST', '/billing/license', { plan: 'term', declaration: DECLARED });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const { account, params: p } = calls[0], o = order(env, p['metadata[order_id]']);
    assert.equal(account, null);
    assert.deepEqual([p['line_items[0][price_data][unit_amount]'], p['line_items[0][price_data][currency]'], p['managed_payments[enabled]']], ['1000', 'usd', 'false']);
    assert.deepEqual(named(p, /application_fee|automatic_tax|tax_behavior/), []);
    assert.deepEqual([o.kind, o.stripe_account, o.owner_id, o.platform_cents, o.creator_cents], ['license', null, null, 1000, 0]);
    assert.equal(env.DB.sql.prepare('SELECT stripe_account FROM checkout_sessions WHERE id = ?').get(o.session_id).stripe_account, null);
  });
  const taxed = await shop({ seller: false });
  await putSettings(taxed, { stripe_tax_enabled: true });
  await withStripe(session, async (calls) => {
    await (await mountApi(taxed, 'u_maker'))('POST', '/billing/license', { plan: 'lifetime', declaration: DECLARED });
    assert.deepEqual([calls[0].params['automatic_tax[enabled]'], calls[0].params['line_items[0][price_data][tax_behavior]']], ['true', 'inclusive']);
  });
});

test('nothing is sold while the creator\'s account cannot take payments, prices are not confirmed, or a review paused sales', async () => {
  const env = await shop(), call = await mountApi(env, 'u_buyer', { site: 'play' });
  const buy = async () => { const r = await call('POST', '/games/g1/buy', { consent: true }); return [r.status, r.body.code]; };
  await withStripe(session, async (calls) => {
    env.DB.sql.exec("UPDATE users SET stripe_charges_enabled = 0 WHERE id = 'u_maker'");
    assert.deepEqual(await buy(), [409, 'not_for_sale']);
    assert.deepEqual(await sellerOf(env, 'g1'), { name: 'Maker', account: null, ready: false });
    env.DB.sql.exec("UPDATE users SET stripe_charges_enabled = 1, stripe_account = NULL WHERE id = 'u_maker'");
    assert.deepEqual(await buy(), [409, 'not_for_sale']);
    env.DB.sql.exec("UPDATE users SET stripe_account = 'acct_maker' WHERE id = 'u_maker'");
    env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, manual_level, level_since, updated_at) VALUES ('u_maker', 0, 3, 0, 0)");
    assert.deepEqual(await buy(), [409, 'not_for_sale'], 'a reviewer paused new sales');
    env.DB.sql.exec('DELETE FROM risk_cases');
    // the way into the selling account being locked stops no sale
    env.DB.sql.exec("UPDATE users SET selling_locked_at = 1 WHERE id = 'u_maker'");
    assert.equal((await sellerOf(env, 'g1')).account, ACCT);
    await putSettings(env, { usd_prices_confirmed: false });
    assert.deepEqual(await buy(), [409, 'prices_unconfirmed']);
    assert.equal(calls.length, 0);
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  });
});

test('an open checkout is used again only on the account it was opened on', async () => {
  const env = await shop(), call = await mountApi(env, 'u_buyer', { site: 'play' });
  const answer = (c) => session(c) ?? (c.method === 'GET' && c.path.startsWith('/v1/checkout/sessions/') ? { id: c.path.split('/').pop(), status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.test/again' } : undefined);
  await withStripe(answer, async (calls) => {
    await call('POST', '/games/g1/buy', { consent: true });
    assert.deepEqual((await call('POST', '/games/g1/buy', { consent: true })).body, { url: 'https://checkout.stripe.test/again', reused: true });
    assert.deepEqual(calls.map((c) => [c.method, c.account]), [['POST', ACCT], ['GET', ACCT]]);
    // the creator opened a new selling account meanwhile: the buyer pays there
    env.DB.sql.exec("UPDATE users SET stripe_account = 'acct_new' WHERE id = 'u_maker'");
    calls.length = 0;
    const r = await call('POST', '/games/g1/buy', { consent: true });
    assert.equal(r.body.reused, undefined);
    assert.deepEqual(calls.map((c) => [c.method, c.account]), [['GET', ACCT], ['POST', 'acct_new']]);
  });
});

// ---- the payment -------------------------------------------------------------------------------------------------------

const SECRETS = { STRIPE_WEBHOOK_SECRET: 'whsec_platform', STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_connect', STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_accounts' };
const paid = (o, extra = {}) => ({ id: o.session_id, object: 'checkout.session', status: 'complete', payment_status: 'paid', payment_intent: `pi_${o.id}`, amount_total: o.amount_cents, currency: 'usd', client_reference_id: o.user_id, customer_details: { address: { country: 'US' } }, metadata: { kind: 'game', user_id: o.user_id, project_id: o.project_id, order_id: o.id }, ...extra });
const completed = (id, object, account = ACCT) => ({ id, type: 'checkout.session.completed', ...(account ? { account } : {}), data: { object } });
/** A buyer's open checkout for g1. */
async function opened(env) {
  const call = await mountApi(env, 'u_buyer', { site: 'play' });
  let id;
  await withStripe(session, async (calls) => { await call('POST', '/games/g1/buy', { consent: true }); id = calls[0].params['metadata[order_id]']; });
  return { call, o: order(env, id) };
}

test('the paid checkout becomes the creator\'s sale with the account it was paid on, once, from the event or the return page', async () => {
  const env = await shop(SECRETS), { call, o } = await opened(env);
  await withStripe((c) => c.path === `/v1/checkout/sessions/${o.session_id}` ? paid(o) : undefined, async (calls) => {
    assert.deepEqual((await call('POST', '/billing/confirm', { session_id: o.session_id })).body, { result: 'game' });
    assert.equal(calls[0].account, ACCT, 'read back on the account it was opened on');
    assert.deepEqual((await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_1', paid(o)))).body, { received: true });
    assert.deepEqual((await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_1', paid(o)))).body, { received: true, duplicate: true });
  });
  const sales = env.DB.sql.prepare('SELECT user_id, status, price_cents, fee_cents, net_cents, currency, stripe_account, order_id, buyer_country FROM purchases').all();
  assert.deepEqual(sales.map((x) => ({ ...x })), [{ user_id: 'u_buyer', status: 'paid', price_cents: 1000, fee_cents: 100, net_cents: 900, currency: 'usd', stripe_account: ACCT, order_id: o.id, buyer_country: 'US' }]);
  assert.equal(order(env, o.id).status, 'paid');
});

test('a second payment for a game already owned goes back on the creator\'s account, with the commission', async () => {
  const env = await shop(SECRETS), { call, o } = await opened(env);
  env.DB.sql.exec(`INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, stripe_account, status, created_at, currency) VALUES ('pur_first', 'u_buyer', 'g1', 'u_maker', 1000, 100, 900, 'stripe', 'cs_first', 'pi_first', '${ACCT}', 'paid', 1, 'usd')`);
  const refund = { id: 're_dup', object: 'refund', status: 'succeeded', amount: 1000, currency: 'usd', payment_intent: `pi_${o.id}` };
  await withStripe((c) => c.path === '/v1/refunds' && c.method === 'POST' ? refund : undefined, async (calls) => {
    await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_1', paid(o)));
    await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_2', paid(o)));
    const sent = calls.filter((c) => c.method === 'POST');
    assert.deepEqual(sent.map((c) => [c.path, c.account, c.params.payment_intent, c.params.refund_application_fee, c.key])[0], ['/v1/refunds', ACCT, `pi_${o.id}`, 'true', `dup:${o.session_id}`]);
    assert.ok(sent.every((c) => c.key === `dup:${o.session_id}`), 'a replay is the same refund');
  });
  assert.deepEqual(env.DB.sql.prepare('SELECT id, status FROM purchases WHERE duplicate = 0').all().map((x) => ({ ...x })), [{ id: 'pur_first', status: 'paid' }]);
});

test('a license is granted only by a payment on the platform\'s own account', async () => {
  const env = await shop({ seller: false, ...SECRETS }), call = await mountApi(env, 'u_maker');
  let o;
  await withStripe(session, async (calls) => { await call('POST', '/billing/license', { plan: 'lifetime', declaration: DECLARED }); o = order(env, calls[0].params['metadata[order_id]']); });
  const lic = paid(o, { metadata: { kind: 'creator_fee', user_id: 'u_maker', plan: 'lifetime', order_id: o.id } });
  const active = () => env.DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE kind = 'creator_fee' AND status = 'paid'").get().n;
  env.DB.sql.prepare("UPDATE users SET stripe_account = ? WHERE id = 'u_buyer'").run(ACCT);
  await withStripe(() => undefined, async (calls) => {
    // a creator could open such a session on their own account and pay themselves
    await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_fake', lic));
    assert.equal(active(), 0);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'and nothing of theirs is refunded');
    await postEvent(call, SECRETS.STRIPE_WEBHOOK_SECRET, completed('evt_real', lic, null));
    assert.equal(active(), 1);
  });
  assert.equal(userRow(env).creator_plan, 'lifetime');
});

// ---- which endpoint may say what ---------------------------------------------------------------------------------------

test('an event is acted on only when the endpoint it belongs to signed it, for an account and a mode that are ours', async () => {
  const env = await shop(SECRETS), { call, o } = await opened(env);
  const sale = completed('evt_sale', paid(o)), { STRIPE_WEBHOOK_SECRET: platform, STRIPE_CONNECT_WEBHOOK_SECRET: connect, STRIPE_ACCOUNTS_WEBHOOK_SECRET: accounts } = SECRETS;
  const said = async (secret, ev) => { const r = await postEvent(call, secret, ev); return r.status === 200 ? r.body.ignored ?? (r.body.duplicate ? 'duplicate' : 'done') : r.status; };
  await withStripe(() => undefined, async () => {
    assert.equal(await said('whsec_someone_else', sale), 400);
    // a creator's sale signed by the platform's endpoint, or the platform's own event by the connected one
    assert.equal(await said(platform, sale), 'endpoint');
    assert.equal(await said(accounts, sale), 'endpoint');
    assert.equal(await said(connect, completed('evt_own', paid(o), null)), 'endpoint');
    assert.equal(await said(connect, { ...sale, account: 'not-an-account' }), 'endpoint');
    assert.equal(await said(connect, { ...sale, account: 'acct_stranger' }), 'account');
    assert.equal(await said(connect, { ...sale, livemode: true }), 'mode', 'a live event with a test key');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM stripe_events').get().n, 0, 'none of these is kept');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
    assert.equal(await said(connect, { ...sale, livemode: false }), 'done');
    assert.equal(await said(connect, sale), 'duplicate');
  });
  assert.deepEqual({ ...env.DB.sql.prepare("SELECT stripe_account, payment_intent FROM stripe_events WHERE id = 'evt_sale'").get() }, { stripe_account: ACCT, payment_intent: `pi_${o.id}` });
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 1);
});

test('an endpoint without its secret yet refuses its events; the others go on', async () => {
  const env = await shop({ STRIPE_CONNECT_WEBHOOK_SECRET: SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET }), { call, o } = await opened(env);
  assert.equal((await postEvent(call, SECRETS.STRIPE_WEBHOOK_SECRET, completed('evt_1', paid(o), null))).status, 400);
  await withStripe(() => undefined, async () => { assert.equal((await postEvent(call, SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET, completed('evt_2', paid(o)))).status, 200); });
  const none = await shop();
  assert.equal((await postEvent(await mountApi(none, null), 'whsec_x', completed('evt_3', {}))).status, 503);
});

test('a change to a creator\'s account is read back from Stripe; they are told once that their games went off sale', async () => {
  const env = await shop(SECRETS), call = await mountApi(env, null, { site: 'play' });
  const changed = (type = 'v2.core.account[requirements].updated', id = ACCT) => ({ id: `evt_${type}`, object: 'v2.core.event', type, related_object: { id, type: 'v2.core.account', url: `/v2/core/accounts/${id}` } });
  const post = async (ev, secret = SECRETS.STRIPE_ACCOUNTS_WEBHOOK_SECRET) => (await postEvent(call, secret, ev)).body;
  let card = 'active';
  const answer = (c) => c.path === `/v2/core/accounts/${ACCT}` ? { id: ACCT, configuration: { merchant: { capabilities: { card_payments: { status: card } } } }, requirements: { entries: [] } } : undefined;
  devOutbox.length = 0;
  const mails = () => devOutbox.filter((m) => m.to === 'm@studio.test').map((m) => m.text);
  await withStripe(answer, async (calls) => {
    assert.deepEqual(await post(changed(), SECRETS.STRIPE_CONNECT_WEBHOOK_SECRET), { received: true, ignored: 'endpoint' });
    assert.deepEqual(await post(changed(undefined, 'acct_stranger')), { received: true, ignored: 'account' });
    assert.deepEqual(await post({ ...changed(), related_object: { id: ACCT, type: 'v2.core.person' } }), { received: true, ignored: 'account' });
    assert.equal(calls.length, 0);
    assert.deepEqual(await post(changed()), { received: true });
    assert.equal(mails().length, 0, 'still taking payments: no news');
    card = 'restricted';
    await post(changed()); await post(changed());
    assert.equal(userRow(env).stripe_charges_enabled, 0);
    assert.equal(mails().length, 1);
    assert.match(mails()[0], /cannot take payments right now/);
    card = 'active';
    await post(changed());
    assert.equal(userRow(env).stripe_charges_enabled, 1, 'back on sale by itself');
    calls.length = 0;
    await post(changed('v2.core.account.closed'));
    assert.equal(calls.length, 0, 'a closed account needs no look');
    assert.equal(userRow(env).stripe_charges_enabled, 0);
    assert.match(mails()[1], /selling account was closed/);
  });
  assert.doesNotMatch(mails().join('\n'), /stripe/i);
});

test('a failed look at the account answers an error, so Stripe sends the change again', async () => {
  const env = await shop(SECRETS), call = await mountApi(env, null, { site: 'play' });
  await withStripe(() => new Response('{}', { status: 503, headers: { 'stripe-should-retry': 'false' } }), async () => {
    const r = await postEvent(call, SECRETS.STRIPE_ACCOUNTS_WEBHOOK_SECRET, { id: 'evt_1', type: 'v2.core.account[configuration.merchant].capability_status_updated', related_object: { id: ACCT, type: 'v2.core.account' } });
    assert.equal(r.status, 502);
  });
  assert.equal(userRow(env).stripe_charges_enabled, 1, 'nothing changed');
});
