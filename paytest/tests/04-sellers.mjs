// Selling account onboarding, Express Dashboard access, Accounts v2 thin webhook sync, reset rules, and the account
// safety lock ("Was this you?" + Admin unlock) on Stripe Connect + USD.
import { t, user, buy, pay, sql, stripe, mail, waitFor, rid, check, note, done } from './lib.mjs';

const admin = await user('admin');
const fresh = { 'x-paytest-fresh': '1' };

// ======================================================================================================================
let S = 'Onboarding gates';
const unlicensed = await user('buyer', { two_factor: true });
let r = await unlicensed.post('/api/billing/seller-account', { country: 'US', agree: true }, fresh);
check(S, 'SG1 account without a creator license cannot open a selling account', [402, 403, 409].includes(r.status), [r.status, r.json?.code]);

const licensedNoMfa = await user('creator', { seller: false });
r = await licensedNoMfa.post('/api/billing/seller-account', { country: 'US', agree: true });
check(S, 'SG2 opening a selling account without two-step verification is refused', [401, 403].includes(r.status), [r.status, r.json?.code]);

const licensed = await user('creator', { seller: false, two_factor: true });
r = await licensed.post('/api/billing/seller-account', { country: 'CN', agree: true }, fresh);
check(S, 'SG3 a closed country (CN) is refused (400 seller_country_closed)', r.status === 400 && r.json?.code === 'seller_country_closed', [r.status, r.json?.code]);
r = await licensed.post('/api/billing/seller-account', { country: 'US', agree: false }, fresh);
check(S, 'SG4 missing Creator Distribution Agreement consent is refused (400 agreement_required)', r.status === 400 && r.json?.code === 'agreement_required', [r.status, r.json?.code]);
r = await licensed.post('/api/billing/seller-account/agreement', { agree: false });
check(S, 'SG5 agreement route requires agree: true', r.status === 400 && r.json?.code === 'agreement_required', [r.status, r.json?.code]);
r = await licensed.post('/api/billing/seller-account/agreement', { agree: true });
check(S, 'SG6 agreement route records acceptance', r.status === 200 && r.json?.ok === true, [r.status, r.json]);
r = await licensed.post('/api/billing/seller-account/dashboard', {}, fresh);
check(S, 'SG7 dashboard link without a selling account is refused (409 seller_setup_required)', r.status === 409 && r.json?.code === 'seller_setup_required', [r.status, r.json?.code]);
r = await licensed.post('/api/billing/seller-account/reset', {}, fresh);
check(S, 'SG8 reset without a selling account is refused (409 seller_setup_required)', r.status === 409 && r.json?.code === 'seller_setup_required', [r.status, r.json?.code]);
r = await licensed.get('/api/console/earnings');
check(S, 'SG9 earnings view reports has_account false and open countries list',
  r.status === 200 && r.json?.seller?.has_account === false && Array.isArray(r.json?.seller?.countries) && r.json.seller.countries.includes('US'),
  r.json?.seller && { has_account: r.json.seller.has_account, countries: r.json.seller.countries?.length, agreed: r.json.seller.agreement?.accepted });

// ======================================================================================================================
S = 'Connected account & v2 webhook';
const cr = await user('creator', { two_factor: true });
const ACCT = cr.seller?.account || null;
check(S, 'SC1 creator assigned a ready selling account from PAYTEST_ACCOUNTS', !!ACCT && cr.seller?.ready === true, cr.seller);

const v2 = await stripe('GET', `/v2/core/accounts/${ACCT}?include[0]=configuration.merchant&include[1]=identity&include[2]=defaults`);
check(S, 'SC2 Accounts v2 object is Express, individual, fees_collector=stripe, losses_collector=stripe',
  v2?.dashboard === 'express' && v2?.identity?.entity_type === 'individual'
    && v2?.defaults?.responsibilities?.fees_collector === 'stripe'
    && v2?.defaults?.responsibilities?.losses_collector === 'stripe',
  { dashboard: v2?.dashboard, entity: v2?.identity?.entity_type, resp: v2?.defaults?.responsibilities });

r = await cr.post('/api/billing/seller-account/refresh', {});
check(S, 'SC3 refresh endpoint reads live status back from Stripe', r.status === 200 && r.json?.ready === true && r.json?.closed === false, r.json);

r = await cr.post('/api/billing/seller-account/dashboard', {}, fresh);
check(S, 'SC4 Express Dashboard link created for unlocked creator with MFA', r.status === 200 && /^https:\/\//.test(r.json?.url || ''), { status: r.status, has_url: !!r.json?.url });

// Thin v2.core.account webhook endpoint guards
const thin = (acctId, type = 'v2.core.account[configuration.merchant].capability_status_updated') => ({
  id: 'evt_paytest_' + rid(10),
  object: 'v2.core.event',
  type,
  created: new Date().toISOString(),
  livemode: false,
  related_object: { id: acctId, type: 'v2.core.account', url: `/v2/core/accounts/${acctId}` },
});
let w = (await t('POST', 'event', { event: thin(ACCT), endpoint: 'platform' })).json;
check(S, 'SC5 thin v2 account event sent to platform endpoint is ignored', w?.json?.ignored === 'endpoint', w);
w = (await t('POST', 'event', { event: thin(ACCT), endpoint: 'connect' })).json;
check(S, 'SC6 thin v2 account event sent to connect endpoint is ignored', w?.json?.ignored === 'endpoint', w);
w = (await t('POST', 'event', { event: thin('acct_unknown_00000000'), endpoint: 'accounts' })).json;
check(S, 'SC7 thin v2 account event for unknown account is ignored', w?.json?.ignored === 'account', w);
// flip cached ready flag to 0, then send thin event on accounts endpoint: platform reads Stripe back and restores it to 1
await sql('UPDATE users SET stripe_charges_enabled = 0 WHERE id = ?', [cr.id], true);
w = (await t('POST', 'event', { event: thin(ACCT), endpoint: 'accounts' })).json;
const afterSync = (await sql('SELECT stripe_charges_enabled FROM users WHERE id = ?', [cr.id]))[0];
check(S, 'SC8 thin v2 account event on accounts endpoint re-reads Stripe and restores ready=1', w?.status === 200 && afterSync?.stripe_charges_enabled === 1, { webhook: w, ready: afterSync?.stripe_charges_enabled });

// ======================================================================================================================
S = 'Reset guard';
// Check that a selling account WITH a sale cannot be reset (409 seller_in_use)
const b1 = await user('buyer');
const ox = await buy(b1, cr.games.A);
await pay(ox.order);
await waitFor(async () => (await sql('SELECT id FROM purchases WHERE order_id = ?', [ox.order.id]))[0], 20000, 1000);
r = await cr.post('/api/billing/seller-account/reset', {}, fresh);
check(S, 'SR1 reset is refused once the account has a sale (409 seller_in_use)', r.status === 409 && r.json?.code === 'seller_in_use', [r.status, r.json?.code]);

// Check that a selling account with NO sales (staged dummy id that never sold) can be dropped cleanly
const noSales = await user('creator', { seller: false, two_factor: true });
await sql("UPDATE users SET stripe_account = ?, stripe_country = 'US', stripe_charges_enabled = 0, stripe_requirements_due = 1 WHERE id = ?", ['acct_paytest_nosales_' + rid(4), noSales.id], true);
r = await noSales.post('/api/billing/seller-account/reset', {}, fresh);
const dropped = (await sql('SELECT stripe_account, stripe_country FROM users WHERE id = ?', [noSales.id]))[0];
check(S, 'SR2 reset succeeds when the selling account has no sales', r.status === 200 && dropped?.stripe_account === null && dropped?.stripe_country === null, { status: r.status, dropped });

// ======================================================================================================================
S = 'Safety lock';
const nowMs = Date.now();
async function stageTakeover(u) {
  const older = nowMs - 10 * 86400000;
  await sql('UPDATE users SET totp_enabled_at = ? WHERE id = ? AND totp_enabled_at IS NOT NULL', [older, u.id], true);
  await sql("UPDATE account_security SET at = ? WHERE user_id = ? AND kind = 'two_factor_on'", [older, u.id], true);
  await sql('INSERT INTO account_signins (user_id, at, ip_hash, ua_hash, country) VALUES (?, ?, ?, ?, ?)', [u.id, older, 'ip_old_' + rid(4), 'ua_old_' + rid(4), 'US'], true);
  await sql('INSERT INTO account_signins (user_id, at, ip_hash, ua_hash, country) VALUES (?, ?, ?, ?, ?)', [u.id, nowMs - 3600000, 'ip_new_' + rid(4), 'ua_new_' + rid(4), 'GB'], true);
  await sql("INSERT INTO account_security (user_id, at, kind, old_email) VALUES (?, ?, 'email_changed', ?)", [u.id, nowMs - 1800000, 'pt-prev-' + u.email], true);
}

// "No" flow: locks selling account, sales continue, admin unlocks
await stageTakeover(cr);
r = await cr.post('/api/billing/seller-account/dashboard', {}, fresh);
check(S, 'SL1 takeover pattern pauses dashboard access with 409 safety_check', r.status === 409 && r.json?.code === 'safety_check', [r.status, r.json?.code]);
const sc = (await sql("SELECT id, status FROM safety_checks WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [cr.id]))[0];
check(S, 'SL2 pending safety_checks row created and "Was this you?" mail queued',
  !!sc && (await mail()).some((m) => /was this you/i.test(m.subject + ' ' + m.text)),
  { check: sc });

r = await cr.post(`/api/console/safety/${sc.id}`, { answer: 'no' });
const lockedRow = (await sql('SELECT selling_locked_at FROM users WHERE id = ?', [cr.id]))[0];
check(S, 'SL3 answering "no" locks selling_locked_at', r.status === 200 && lockedRow?.selling_locked_at != null, { status: r.status, locked_at: lockedRow?.selling_locked_at });
r = await cr.post('/api/billing/seller-account/dashboard', {}, fresh);
check(S, 'SL4 locked creator cannot open Express Dashboard (403 selling_locked)', r.status === 403 && r.json?.code === 'selling_locked', [r.status, r.json?.code]);

// Sales MUST keep flowing while selling account access is locked
const b2 = await user('buyer');
const ox2 = await buy(b2, cr.games.B);
const p2 = ox2.order ? await pay(ox2.order) : { paid: false };
check(S, 'SL5 sales keep flowing while the way into the selling account is locked', !!ox2.order && p2.paid === true, { order: ox2.error || ox2.order?.id, paid: p2.paid });

// Admin sees locked seller first, refreshes, and unlocks
const admList = await admin.get('/api/admin/sellers');
check(S, 'SL6 admin sellers list shows the locked creator', admList.status === 200 && (admList.json?.sellers || []).some((x) => x.user_id === cr.id && x.locked_at != null), admList.status);
const admRef = await admin.post(`/api/admin/sellers/${cr.id}/refresh`, {});
check(S, 'SL7 admin can refresh the selling account from Stripe', admRef.status === 200 && admRef.json?.status?.ready === true, admRef.json);
const admUn = await admin.post(`/api/admin/sellers/${cr.id}/unlock`, {});
const unlockedRow = (await sql('SELECT selling_locked_at FROM users WHERE id = ?', [cr.id]))[0];
const scAfter = (await sql('SELECT status FROM safety_checks WHERE id = ?', [sc.id]))[0];
check(S, 'SL8 admin unlock clears selling_locked_at and marks safety check unlocked', admUn.status === 200 && unlockedRow?.selling_locked_at === null && scAfter?.status === 'unlocked', { unlock: admUn.status, sc: scAfter });
r = await cr.post('/api/billing/seller-account/dashboard', {}, fresh);
check(S, 'SL9 unlocked creator can open Express Dashboard again', r.status === 200 && /^https:\/\//.test(r.json?.url || ''), r.status);

// "Yes" flow on a second creator
const cr2 = await user('creator', { seller: false, two_factor: true });
await sql("UPDATE users SET stripe_account = ?, stripe_country = 'US', stripe_charges_enabled = 1 WHERE id = ?", ['acct_paytest_yes_' + rid(4), cr2.id], true);
await stageTakeover(cr2);
r = await cr2.post('/api/billing/seller-account/reset', {}, fresh);
const sc2 = (await sql("SELECT id, status FROM safety_checks WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [cr2.id]))[0];
check(S, 'SL10 second creator hits safety_check', r.status === 409 && r.json?.code === 'safety_check' && !!sc2, [r.status, r.json?.code]);
r = await cr2.post(`/api/console/safety/${sc2.id}`, { answer: 'yes' }, fresh);
const sc2After = (await sql('SELECT status FROM safety_checks WHERE id = ?', [sc2.id]))[0];
check(S, 'SL11 answering "yes" with fresh MFA marks check yes and clears the wait', r.status === 200 && sc2After?.status === 'yes', [r.status, sc2After]);

note(S, `creator ${cr.id} (${ACCT}), admin ${admin.id}`);
done();
