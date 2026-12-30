// Creators' selling accounts (src/sellers.ts, docs/connect-usd.md): opening one (country, agreement, what Stripe is asked
// for), going on with one, the way into its dashboard, dropping one that never sold anything, reading its state back from
// Stripe, the change events, what the creator's page and Admin show, and the routes with the second factor they need. And
// the account safety track that guards the way in (src/safety.ts): a takeover pattern asks "Was this you?", a "no" or the
// emergency stop locks it until an admin has checked, and sales go on. Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCT, SITES, mountApi, refused, userRow, withStripe, world } from './helpers/connect.mjs';

const Sl = await import('../src/sellers.ts');
const Sf = await import('../src/safety.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { SETTING_DEFS, putSettings } = await import('../src/settings.ts');
const { devOutbox, safetyEmergencySig } = await import('../src/mail.ts');

const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const OPEN = { country: 'GB', agree: true };
const code = (c) => (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); assert.doesNotMatch(e.message, /stripe/i); return true; };
/** Stripe opening accounts and links: each account gets the next id. */
const opens = () => { let n = 0; return (c) => c.path === '/v2/core/accounts' ? { id: `acct_new${++n}` } : c.path === '/v2/core/account_links' ? { url: `https://connect.stripe.test/${c.params.account}/${c.params.use_case.type}` } : undefined; };
/** An Accounts v2 object as Stripe returns it. */
const account = (o = {}) => ({ id: ACCT, configuration: { merchant: { capabilities: { card_payments: { status: o.card ?? 'active' } } } }, requirements: { entries: o.entries ?? [] }, closed: o.closed ?? false });
const due = (status, who = 'user') => ({ awaiting_action_from: who, minimum_deadline: { status } });
const open = (env, input = OPEN) => Sl.openSeller(env, userRow(env), input, SITES);
const sale = (env, account = ACCT) => recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, currency: 'usd', provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1', stripeAccount: account });

// ---- opening one -------------------------------------------------------------------------------------------------------

test('opening a selling account asks Stripe for an individual\'s account that Stripe itself charges, pays out and backs', async () => {
  const env = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    const r = await open(env, { country: 'gb', agree: true });
    assert.deepEqual(r, { url: 'https://connect.stripe.test/acct_new1/account_onboarding' });
    const [made, link] = calls;
    assert.equal(calls.length, 2);
    assert.deepEqual([made.method, made.path, made.account], ['POST', '/v2/core/accounts', null]);
    assert.deepEqual(made.params, {
      contact_email: 'm@studio.test', display_name: 'Maker', dashboard: 'express',
      identity: { country: 'gb', entity_type: 'individual' },
      defaults: {
        responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' },
        profile: { product_description: 'Browser games and game-building guides sold on HearthCade', business_url: 'https://hearthcade.test/u/u_maker' },
      },
      configuration: { merchant: { mcc: '5816', capabilities: { card_payments: { requested: true } } } },
      metadata: { user_id: 'u_maker' },
    });
    assert.match(made.key, /^seller:u_maker:[0-9a-f]{24}:\d+$/);
    // the creator comes back to their own earnings page, whether they finished or the link ran out
    assert.deepEqual(link.params, {
      account: 'acct_new1',
      use_case: { type: 'account_onboarding', account_onboarding: { collection_options: { fields: 'eventually_due' }, refresh_url: `${SITES.creator}/console/earnings?seller=retry`, return_url: `${SITES.creator}/console/earnings?seller=done` } },
    });
  });
  const u = userRow(env);
  assert.deepEqual([u.stripe_account, u.stripe_country, u.stripe_charges_enabled, u.stripe_requirements_due], ['acct_new1', 'GB', 0, 1]);
  assert.equal(u.seller_agreement_version, Sl.SELLER_AGREEMENT_VERSION);
  assert.ok(Date.now() - u.seller_agreement_at < 60_000);
});

test('nothing is asked of Stripe until the creator chose an open country and accepted the agreement', async () => {
  const env = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    for (const country of [undefined, '', 'United Kingdom', 'G1']) await assert.rejects(open(env, { country, agree: true }), (e) => e.status === 400 && /country/i.test(e.message));
    // Brazil and India (no direct charges from this platform), mainland China (Stripe opens none), Iran (sanctioned)
    for (const country of ['BR', 'IN', 'CN', 'IR']) await assert.rejects(open(env, { country, agree: true }), code('seller_country_closed'));
    env.DB.sql.exec('DELETE FROM rate_limits');   // ten tries an hour
    for (const agree of [undefined, false, 'true', 1]) await assert.rejects(open(env, { country: 'GB', agree }), code('agreement_required'));
    assert.equal(userRow(env).seller_agreement_version, null);
    assert.equal(calls.length, 0);
  });
});

test('the admin setting narrows where accounts open; an account needs something it could sell, and a creator who may sell', async () => {
  const env = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    await putSettings(env, { seller_countries: 'US, JP' });
    await assert.rejects(open(env), code('seller_country_closed'));
    await putSettings(env, { seller_countries: '', paid_games_enabled: false, paid_skills_enabled: false });
    await assert.rejects(open(env), code('selling_off'));
    await putSettings(env, { paid_skills_enabled: true });
    env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, finding_level, level_since, updated_at) VALUES ('u_maker', 4, 4, 0, 0)");
    await assert.rejects(open(env), code('seller_barred'));
    assert.equal(calls.length, 0);
    env.DB.sql.exec('DELETE FROM risk_cases');
    await open(env);   // selling build skills alone is enough
    assert.equal(userRow(env).stripe_account, 'acct_new1');
  });
});

test('going on with an account already open makes only a new link: no second account, no country, no agreement', async () => {
  const env = await world();
  await putSettings(env, { paid_games_enabled: false, paid_skills_enabled: false });
  await withStripe(opens(), async (calls) => {
    assert.deepEqual(await open(env, {}), { url: `https://connect.stripe.test/${ACCT}/account_onboarding` });
    assert.deepEqual(calls.map((c) => c.path), ['/v2/core/account_links']);
  });
  assert.equal(userRow(env).stripe_account, ACCT);
});

test('two clicks at once: the same request carries the same key, and only the first account sticks', async () => {
  const env = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    const [a, b] = await Promise.all([open(env), open(env)]);
    const made = calls.filter((c) => c.path === '/v2/core/accounts');
    assert.equal(made.length, 2);
    assert.equal(made[0].key, made[1].key, 'Stripe answers both with one account');
    // even had Stripe opened two, both clicks go on with the one that was saved
    assert.equal(a.url, b.url);
  });
  assert.equal(userRow(env).stripe_account, 'acct_new1');
  // another country is another request, with another key
  const other = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    await open(other); const first = calls[0].key;
    other.DB.sql.exec("UPDATE users SET stripe_account = NULL WHERE id = 'u_maker'");
    await open(other, { country: 'JP', agree: true });
    assert.notEqual(calls.find((c, i) => i && c.path === '/v2/core/accounts').key, first);
  });
});

test('Stripe refusing the account leaves the creator without one, told in plain words', async () => {
  const env = await world({ seller: false });
  await withStripe(() => refused('Invalid country for this platform'), async () => {
    await assert.rejects(open(env), code('stripe_error'));
  });
  assert.equal(userRow(env).stripe_account, null);
  await withStripe(() => ({ id: 'not-an-account' }), async () => { await assert.rejects(open(env), code('stripe_error')); });
  assert.equal(userRow(env).stripe_account, null);
});

// ---- its dashboard, its state, dropping it -----------------------------------------------------------------------------

test('the dashboard link is made for the creator\'s own account and brings an expired one back to the earnings page', async () => {
  const env = await world();
  await withStripe(opens(), async (calls) => {
    assert.deepEqual(await Sl.sellerDashboard(env, userRow(env), SITES), { url: `https://connect.stripe.test/${ACCT}/account_dashboard` });
    assert.deepEqual(calls[0].params, { account: ACCT, use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: `${SITES.creator}/console/earnings?dashboard=1` } } });
    env.DB.sql.exec("UPDATE users SET stripe_account = NULL WHERE id = 'u_maker'");
    await assert.rejects(Sl.sellerDashboard(env, userRow(env), SITES), code('seller_setup_required'));
    assert.equal(calls.length, 1);
  });
});

test('an account\'s state is what Stripe says now: ready only with card payments active, due only for what the creator must do', async () => {
  const env = await world();
  const read = (o) => withStripe(() => account(o), () => Sl.sellerStatus(env, ACCT));
  assert.deepEqual(await read(), { ready: true, requirements_due: false, closed: false, rejected: false });
  assert.deepEqual(await read({ card: 'pending', entries: [due('currently_due')] }), { ready: false, requirements_due: true, closed: false, rejected: false });
  assert.deepEqual(await read({ entries: [due('past_due', 'stripe'), due('eventually_due')] }), { ready: true, requirements_due: false, closed: false, rejected: false }, 'Stripe\'s own review and later needs are not the creator\'s to act on');
  assert.deepEqual(await read({ card: 'rejected' }), { ready: false, requirements_due: false, closed: false, rejected: true });
  assert.deepEqual(await read({ closed: true, entries: [due('past_due')] }), { ready: false, requirements_due: false, closed: true, rejected: false });
});

test('refreshing saves what Stripe says; an account of the other mode cannot take payments', async () => {
  const env = await world({ seller: false });
  assert.deepEqual(await Sl.refreshSeller(env, userRow(env)), { ready: false, requirements_due: false, closed: false, rejected: false }, 'no account: nothing to read');
  env.DB.sql.prepare("UPDATE users SET stripe_account = ?, stripe_country = 'GB' WHERE id = 'u_maker'").run(ACCT);
  await withStripe(() => account(), async (calls) => {
    assert.equal((await Sl.refreshSeller(env, userRow(env))).ready, true);
    assert.deepEqual([calls[0].method, calls[0].path, calls[0].params.include], ['GET', `/v2/core/accounts/${ACCT}`, 'requirements']);
  });
  assert.deepEqual([userRow(env).stripe_charges_enabled, userRow(env).stripe_requirements_due], [1, 0]);
  await withStripe(() => refused('Permission denied. The key provided does not have the required permission to access account.', { status: 403 }), async () => {
    assert.equal((await Sl.refreshSeller(env, userRow(env))).other_mode, true);
  });
  assert.equal(userRow(env).stripe_charges_enabled, 0);
  await withStripe(() => new Response('{}', { status: 500, headers: { 'stripe-should-retry': 'false' } }), async () => {
    await assert.rejects(Sl.refreshSeller(env, userRow(env)), code('stripe_unknown'), 'an outage changes nothing');
  });
});

test('an account that never sold anything can be dropped to pick another country; one with a sale stays while it exists', async () => {
  const env = await world();
  await withStripe(() => account(), async (calls) => {
    await Sl.resetSeller(env, userRow(env));
    assert.equal(calls.length, 0, 'without a sale nothing depends on it');
    const u = userRow(env);
    assert.deepEqual([u.stripe_account, u.stripe_country, u.stripe_charges_enabled, u.stripe_requirements_due], [null, null, 0, 0]);
    await assert.rejects(Sl.resetSeller(env, u), code('seller_setup_required'));

    env.DB.sql.prepare("UPDATE users SET stripe_account = ?, stripe_country = 'GB', stripe_charges_enabled = 1 WHERE id = 'u_maker'").run(ACCT);
    await sale(env);
    await assert.rejects(Sl.resetSeller(env, userRow(env)), code('seller_in_use'));
    assert.equal(userRow(env).stripe_account, ACCT);
  });
  // closed for good at Stripe: the creator may open another, and the sale keeps the account it was paid to
  await withStripe(() => account({ closed: true }), () => Sl.resetSeller(env, userRow(env)));
  assert.equal(userRow(env).stripe_account, null);
  assert.equal(env.DB.sql.prepare("SELECT stripe_account FROM purchases WHERE payment_intent = 'pi_1'").get().stripe_account, ACCT);
});

test('a sold account of the other mode (a sandbox one after going live) can be dropped too', async () => {
  const env = await world();
  await sale(env);
  await withStripe(() => refused('Permission denied. The key provided does not have the required permission to access account.', { status: 403 }), () => Sl.resetSeller(env, userRow(env)));
  assert.equal(userRow(env).stripe_account, null);
});

test('a change Stripe reports is read back; an account nobody here has is left alone; closing needs no read', async () => {
  const env = await world();
  await withStripe(() => account({ card: 'restricted', entries: [due('past_due')] }), async (calls) => {
    assert.equal(await Sl.syncSeller(env, 'acct_someone_else'), null);
    assert.equal(await Sl.syncSeller(env, 'not an account'), null);
    assert.equal(calls.length, 0);
    assert.deepEqual(await Sl.syncSeller(env, ACCT), { userId: 'u_maker', ready: false, was: true, status: { ready: false, requirements_due: true, closed: false, rejected: false } });
    assert.deepEqual([userRow(env).stripe_charges_enabled, userRow(env).stripe_requirements_due], [0, 1]);
    assert.equal((await Sl.syncSeller(env, ACCT)).was, false, 'the second report of the same change is no news');
    assert.equal(calls.length, 2);
    assert.equal((await Sl.syncSeller(env, ACCT, true)).status.closed, true);
    assert.equal(calls.length, 2);
  });
});

// ---- what the creator's page and Admin show ----------------------------------------------------------------------------

test('the creator\'s page gets the account\'s state, whether it can be dropped, and the country they declared with their license', async () => {
  const env = await world({ seller: false });
  env.DB.sql.exec("INSERT INTO license_declarations (id, user_id, plan, version, country, selling_supported, created_at) VALUES ('d1', 'u_maker', 'term', 'v', 'JP', 1, 1), ('d2', 'u_maker', 'lifetime', 'v', 'AU', 1, 2)");
  let v = await Sl.sellerView(env, S, 'u_maker');
  assert.deepEqual([v.has_account, v.ready, v.country, v.suggested_country, v.can_reset, v.locked], [false, false, null, 'AU', false, false]);
  assert.deepEqual(v.agreement, { version: Sl.SELLER_AGREEMENT_VERSION, accepted: false, accepted_at: null });
  assert.ok(v.countries.includes('AU') && !v.countries.includes('CN'));
  assert.equal((await Sl.sellerView(env, { seller_countries: 'US,GB' }, 'u_maker')).suggested_country, null, 'only a country that is open is suggested');

  env.DB.sql.prepare("UPDATE users SET stripe_account = ?, stripe_country = 'GB', stripe_charges_enabled = 1, seller_agreement_version = 'older', seller_agreement_at = 5, selling_locked_at = 7 WHERE id = 'u_maker'").run(ACCT);
  v = await Sl.sellerView(env, S, 'u_maker');
  assert.deepEqual([v.has_account, v.ready, v.country, v.can_reset, v.locked], [true, true, 'GB', true, true]);
  assert.deepEqual([v.agreement.accepted, v.agreement.accepted_at], [false, 5], 'a newer agreement is asked for again');
  await sale(env);
  assert.equal((await Sl.sellerView(env, S, 'u_maker')).can_reset, false);
  assert.equal(await Sl.knownSellerAccount(env, ACCT), true);
  assert.equal(await Sl.knownSellerAccount(env, 'acct_other'), false);
});

test('Admin lists who sells or could: locked first, then those whose priced games cannot be bought, with sales after refunds', async () => {
  const env = await world();
  env.DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at, selling_locked_at, stripe_account, stripe_charges_enabled, seller_agreement_version) VALUES
      ('u_locked', 'locked@x.test', 'Locked', '', 'user', 'active', 5, 9, 'acct_locked', 1, NULL), ('u_noacct', 'noacct@x.test', 'No Account', '', 'user', 'active', 6, NULL, NULL, 0, NULL),
      ('u_free', 'free@x.test', 'Free', '', 'user', 'active', 7, NULL, NULL, 0, NULL);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g3', 'u_noacct', 'g3', 'G3', 'live', 500, 0, 0), ('g4', 'u_free', 'g4', 'G4', 'live', 0, 0, 0)`);
  await sale(env);
  env.DB.sql.exec("UPDATE purchases SET refunded_cents = 250 WHERE payment_intent = 'pi_1'");
  const { sellers, total } = await Sl.sellerList(env, { limit: 20, offset: 0 });
  assert.equal(total, 3, 'a creator with only free games is not listed');
  assert.deepEqual(sellers.map((x) => x.user_id), ['u_locked', 'u_noacct', 'u_maker']);
  const maker = sellers[2];
  assert.deepEqual([maker.account, maker.country, maker.ready, maker.priced, maker.sales, maker.gross_cents, maker.fee_cents], [ACCT, 'GB', 1, 3, 1, 750, 75]);
  // looked up by email, name or account id, in any letter case; a whole long address works too (D1 refuses a LIKE over 50 bytes)
  const find = async (q) => (await Sl.sellerList(env, { q, limit: 20, offset: 0 })).sellers.map((x) => x.user_id);
  assert.deepEqual(await find('LOCKED@x'), ['u_locked']);
  assert.deepEqual(await find('acct_maker'), ['u_maker']);
  assert.deepEqual(await find('%'), []);
  assert.deepEqual(await find('a.very.long.address.that.no.like.pattern.could.hold@studio.example.test'), []);
  assert.deepEqual((await Sl.sellerList(env, { limit: 1, offset: 2 })).sellers.map((x) => x.user_id), ['u_maker']);
});

// ---- the routes --------------------------------------------------------------------------------------------------------

test('the way into the selling account needs a second factor used in the last ten minutes; reading its state does not', async () => {
  const env = await world();
  await putSettings(env, { creator_fee_required: false });
  const doors = ['/billing/seller-account', '/billing/seller-account/dashboard', '/billing/seller-account/reset'];
  await withStripe((c) => c.method === 'GET' ? account() : opens()(c), async (calls) => {
    const none = await mountApi(env, 'u_maker', { factor: null });
    for (const p of doors) assert.deepEqual([(await none('POST', p, OPEN)).status, (await none('POST', p, OPEN)).body.code], [403, 'mfa_setup_required'], p);
    const stale = await mountApi(env, 'u_maker', { factor: 11 * 60_000 });
    for (const p of doors) assert.deepEqual([(await stale('POST', p, OPEN)).status, (await stale('POST', p, OPEN)).body.code], [403, 'mfa_required'], p);
    assert.equal(calls.length, 0);
    assert.equal((await stale('POST', '/billing/seller-account/refresh', {})).body.ready, true);
    const fresh = await mountApi(env, 'u_maker');
    assert.equal((await fresh('POST', '/billing/seller-account/dashboard', {})).body.url, `https://connect.stripe.test/${ACCT}/account_dashboard`);
    assert.equal((await fresh('POST', '/billing/seller-account', {})).body.url, `https://connect.stripe.test/${ACCT}/account_onboarding`);
    assert.deepEqual((await fresh('POST', '/billing/seller-account/reset', {})).body, { ok: true });
  });
  assert.equal(userRow(env).stripe_account, null);
  const out = await mountApi(env, null);
  for (const p of [...doors, '/billing/seller-account/refresh', '/billing/seller-account/agreement']) assert.equal((await out('POST', p, OPEN)).status, 401, p);
});

test('a license is needed only to open a selling account, never to finish one or to reach the money in it', async () => {
  const env = await world({ seller: false });
  await withStripe(opens(), async (calls) => {
    const call = await mountApi(env, 'u_maker');
    const r = await call('POST', '/billing/seller-account', OPEN);
    assert.deepEqual([r.status, r.body.code], [403, 'license_required']);
    assert.equal(calls.length, 0);
    env.DB.sql.prepare("UPDATE users SET stripe_account = ?, stripe_country = 'GB' WHERE id = 'u_maker'").run(ACCT);
    assert.equal((await call('POST', '/billing/seller-account', {})).status, 200);
    assert.equal((await call('POST', '/billing/seller-account/dashboard', {})).status, 200);
    env.DB.sql.exec("UPDATE users SET stripe_account = NULL WHERE id = 'u_maker'");
    env.DB.sql.exec("UPDATE users SET creator = 1, creator_plan = 'lifetime' WHERE id = 'u_maker'");
    env.DB.sql.exec("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency) VALUES ('pay1', 'u_maker', 'creator_fee', 5000, 'stripe', 'cs_l', 'paid', 'lifetime', 1, 'usd')");
    assert.equal((await call('POST', '/billing/seller-account', OPEN)).status, 200);
  });
});

test('a newer agreement is accepted on its own; each version is recorded once', async () => {
  const env = await world(), call = await mountApi(env, 'u_maker', { factor: null });
  assert.equal((await call('POST', '/billing/seller-account/agreement', {})).body.code, 'agreement_required');
  assert.equal(userRow(env).seller_agreement_version, null);
  assert.equal((await call('POST', '/billing/seller-account/agreement', { agree: true })).status, 200);
  const at = userRow(env).seller_agreement_at;
  assert.equal(userRow(env).seller_agreement_version, Sl.SELLER_AGREEMENT_VERSION);
  env.DB.sql.exec("UPDATE users SET seller_agreement_at = 5 WHERE id = 'u_maker'");
  await Sl.acceptAgreement(env, 'u_maker');
  assert.equal(userRow(env).seller_agreement_at, 5, 'accepting it again keeps the first time');
  assert.ok(at > 5);
});

test('Admin reads an account back from Stripe and unlocks it; the creator is told once when it stops taking payments', async () => {
  const env = await world(), call = await mountApi(env, 'u_admin', { site: 'admin' });
  env.DB.sql.exec("UPDATE users SET selling_locked_at = 5 WHERE id = 'u_maker'");
  devOutbox.length = 0;
  await withStripe(() => account({ card: 'restricted' }), async () => {
    const r = await call('POST', '/admin/sellers/u_maker/refresh', {});
    assert.deepEqual([r.status, r.body.status.ready], [200, false]);
    await call('POST', '/admin/sellers/u_maker/refresh', {});
  });
  assert.deepEqual(devOutbox.filter((m) => m.to === 'm@studio.test').map((m) => /off sale for now/.test(m.subject)), [true]);
  assert.equal((await call('POST', '/admin/sellers/u_buyer/refresh', {})).body.code, 'seller_setup_required');
  assert.equal((await call('POST', '/admin/sellers/u_nobody/refresh', {})).status, 404);
  const list = await call('GET', '/admin/sellers?q=maker');
  assert.deepEqual([list.status, list.body.sellers[0].user_id, list.body.sellers[0].locked_at, list.body.total], [200, 'u_maker', 5, 1]);
  assert.equal((await call('POST', '/admin/sellers/u_maker/unlock', {})).status, 200);
  assert.equal(userRow(env).selling_locked_at, null);
  // a creator cannot reach any of it
  assert.equal((await (await mountApi(env, 'u_buyer', { site: 'admin' }))('GET', '/admin/sellers')).status, 403);
});

// ---- the account safety track (creator risk model design §8.4) ---------------------------------------------------------

/** What a takeover looks like: a sign-in from a new network and device an hour ago, then a changed email. */
function takeover(env, ua = 'ua2') {
  const t = Date.now();
  env.DB.sql.exec(`INSERT INTO account_signins (user_id, at, ip_hash, ua_hash) VALUES ('u_maker', ${t - 10 * 86400000}, 'net1', 'ua1'), ('u_maker', ${t - 3600000}, 'net2', '${ua}')`);
  env.DB.sql.exec(`INSERT INTO account_security (user_id, at, kind, old_email) VALUES ('u_maker', ${t - 1800000}, 'email_changed', 'old@x.test')`);
}
const dashboard = (env) => withStripe(opens(), () => Sl.sellerDashboard(env, userRow(env), SITES));

test('safety track: after a takeover pattern every way into the selling account waits for the creator\'s answer; yes opens it', async () => {
  const env = await world();
  takeover(env);
  devOutbox.length = 0;
  await withStripe(opens(), async (calls) => {
    await assert.rejects(Sl.sellerDashboard(env, userRow(env), SITES), code('safety_check'));
    await assert.rejects(open(env, {}), code('safety_check'));
    await assert.rejects(Sl.resetSeller(env, userRow(env)), code('safety_check'));
    assert.equal(calls.length, 0);
  });
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  assert.ok(c);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM safety_checks').get().n, 1, 'asked once');
  assert.deepEqual(devOutbox.map((m) => m.to).sort(), ['m@studio.test', 'old@x.test'], 'at the address on file and at the earlier one');
  // sales go on: buyers pay the creator's own account
  const { sellerBlock } = await import('../src/earnings.ts');
  assert.equal(await sellerBlock(env, 'u_maker'), null);
  assert.equal(await Sf.answerSafety(env, 'u_maker', c.id, true), true);
  assert.equal(await Sf.answerSafety(env, 'u_maker', c.id, false), false, 'one answer');
  assert.match((await dashboard(env)).url, /account_dashboard$/);
  assert.equal(env.DB.sql.prepare("SELECT level FROM risk_cases WHERE creator_id = 'u_maker'").get()?.level ?? 0, 0, 'never a risk matter');
});

test('safety track: "not me" locks the way in until an admin unlocks it; the earlier "no" counts no more after that', async () => {
  const env = await world();
  takeover(env);
  assert.equal(await Sf.safetyGate(env, 'u_maker'), 'safety_hold');
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  devOutbox.length = 0;
  assert.equal(await Sf.answerSafety(env, 'u_maker', c.id, false), true);
  assert.ok(userRow(env).selling_locked_at);
  assert.ok(devOutbox.some((m) => m.to === 'a@hc.test' && /changes they did not make/.test(m.subject)), 'the admins are told');
  await assert.rejects(dashboard(env), code('selling_locked'));
  await Sf.unlockSelling(env, 'u_maker');
  assert.equal(await Sf.safetyGate(env, 'u_maker'), null, 'while the pattern still matches');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM safety_checks WHERE status = 'unlocked'").get().n, 1);
  assert.match((await dashboard(env)).url, /account_dashboard$/);
});

test('safety track: a sign-in from a known device is not the pattern; an unanswered check outlives the 72 hours', async () => {
  const known = await world();
  takeover(known, 'ua1');
  assert.equal(await Sf.safetyGate(known, 'u_maker'), null);
  const env = await world();
  takeover(env);
  assert.equal(await Sf.safetyGate(env, 'u_maker'), 'safety_hold');
  env.DB.sql.exec('UPDATE account_signins SET at = at - 5 * 86400000; UPDATE account_security SET at = at - 5 * 86400000');
  assert.equal(await Sf.takeoverPattern(env, 'u_maker'), null);
  assert.equal(await Sf.safetyGate(env, 'u_maker'), 'safety_hold');
});

test('safety track: the emergency stop from the email locks the way in, signs every device out and works once', async () => {
  const env = await world();
  takeover(env);
  await Sf.safetyGate(env, 'u_maker');
  await mountApi(env, 'u_maker');   // signed in
  const c = await Sf.openSafetyCheck(env, 'u_maker'), sig = await safetyEmergencySig(env, c.id, 'u_maker');
  assert.deepEqual(await Sf.emergencyStopSafety(env, c.id, '0'.repeat(sig.length)), { ok: false, reason: 'invalid' });
  assert.equal(userRow(env).selling_locked_at, null);
  assert.deepEqual(await Sf.emergencyStopSafety(env, c.id, sig), { ok: true, userId: 'u_maker', already: false });
  assert.ok(userRow(env).selling_locked_at);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u_maker'").get().n, 0);
  assert.deepEqual(await Sf.emergencyStopSafety(env, c.id, sig), { ok: true, userId: 'u_maker', already: true });
});

test('the answer through the site locks the way in and ends the other sessions, not this one from before the changes', async () => {
  const env = await world();
  takeover(env);
  await Sf.safetyGate(env, 'u_maker');
  const here = await mountApi(env, 'u_maker');
  // a session from before the takeover stays; one opened after is ended too (PR #714 / ACC-2)
  env.DB.sql.prepare("UPDATE sessions SET created_at = created_at - 3 * 86400000 WHERE user_id = 'u_maker'").run();
  await mountApi(env, 'u_maker', { site: 'play', factor: 5 });
  const c = await Sf.openSafetyCheck(env, 'u_maker');
  const r = await here('POST', `/console/safety/${c.id}`, { yes: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(userRow(env).selling_locked_at);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u_maker'").get().n, 1);
});
