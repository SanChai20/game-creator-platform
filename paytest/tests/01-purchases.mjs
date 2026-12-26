// Buying a game on Stripe Connect (direct charges, USD): the gates before Checkout, the webhook's signature and endpoint
// checks, what a paid session records, application_fee_amount, charge reading, and concurrent deliveries.
import { t, user, buy, pay, sale, sql, stripe, refundsOf, applicationFeeOf, purchaseOf, mail, waitFor, sleep, rid, raw, BASE, check, note, done, LICENSE_DECLARATION, split } from './lib.mjs';

const cr = await user('creator');
const ACCT = cr.seller?.account || null;
const G = cr.games;
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && cr.seller?.ready === true, cr.seller);

const sessionEvent = async (order, patch = {}, ev = {}) => {
  const acct = order.stripe_account || null;
  const s = await stripe('GET', '/checkout/sessions/' + order.session_id, undefined, acct);
  return {
    id: 'evt_paytest_' + rid(10),
    object: 'event',
    ...(acct ? { account: acct } : {}),
    api_version: '2026-11-18.endive',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type: 'checkout.session.completed',
    data: { object: { ...s, ...patch } },
    ...ev,
  };
};

// ---- gates before Checkout ----
let S = 'Buy gates';
const b0 = await user('buyer');
let r = await b0.post(`/api/games/${G.A.slug}/buy`, { consent: false });
check(S, 'G1 buying without the immediate-access consent is refused', r.status === 400 && r.json?.code === 'consent_required', [r.status, r.json?.code]);
r = await raw('POST', `/api/games/${G.A.slug}/buy`, JSON.stringify({ consent: true }), { 'content-type': 'application/json', origin: BASE });
check(S, 'G2 buying while signed out is refused', r.status === 401, r.status);
r = await cr.post(`/api/games/${G.A.slug}/buy`, { consent: true });
check(S, 'G3 a creator cannot buy their own game', r.status === 400 || r.status === 409, [r.status, r.json?.code, r.json?.error]);
r = await b0.post(`/api/games/${G.A.slug}/buy`, { consent: true }, { 'x-paytest-country': 'IR' });
check(S, 'G4 a buyer in a prohibited country is refused (451)', r.status === 451 && r.json?.code === 'sale_prohibited', [r.status, r.json?.code]);
r = await b0.post(`/api/games/${G.A.slug}/buy`, { consent: true }, { 'x-paytest-country': 'UA', 'x-paytest-region': '43' });
check(S, 'G5 a buyer in a prohibited region (Crimea) is refused (451)', r.status === 451, [r.status, r.json?.code]);
r = await b0.post('/api/games/no-such-game-zz/buy', { consent: true });
check(S, 'G6 an unknown game is 404', r.status === 404, r.status);
const x0 = await buy(b0, G.A), x0b = await buy(b0, G.A);
check(S, 'G7 asking twice reuses the open order and its Checkout Session', x0.order && x0b.order && x0.order.id === x0b.order.id && x0.url === x0b.url, { a: x0.order?.id, b: x0b.order?.id });
const s0 = await stripe('GET', '/checkout/sessions/' + x0.order.session_id, undefined, ACCT);
check(S, 'G8 the Checkout Session is a direct charge on the creator account: USD, Adaptive Pricing on, Alipay excluded, automatic tax off, order metadata set',
  s0.mode === 'payment' && s0.currency === 'usd' && s0.amount_total === 499 && s0.adaptive_pricing?.enabled === true
    && (s0.excluded_payment_method_types || []).includes('alipay') && !s0.automatic_tax?.enabled
    && s0.metadata?.order_id === x0.order.id && s0.metadata?.kind === 'game' && s0.client_reference_id === b0.id
    && !!s0.metadata?.immediate_access_consent_at && x0.order.stripe_account === ACCT,
  { mode: s0.mode, currency: s0.currency, total: s0.amount_total, adaptive: s0.adaptive_pricing, excluded: s0.excluded_payment_method_types, tax: s0.automatic_tax?.enabled, metadata: s0.metadata, account: x0.order.stripe_account });
const exp0 = split(499, 1000);
check(S, `G9 the order locks the split: 10% commission of $4.99 is ${exp0.platform}¢, creator ${exp0.creator}¢`,
  x0.order.currency === 'usd' && x0.order.commission_bps === 1000 && x0.order.platform_cents === exp0.platform && x0.order.creator_cents === exp0.creator && x0.order.status === 'open' && x0.order.stripe_account === ACCT,
  { currency: x0.order.currency, bps: x0.order.commission_bps, platform: x0.order.platform_cents, creator: x0.order.creator_cents, status: x0.order.status });

// ---- webhook signature ----
S = 'Webhook signature';
const ev0 = await sessionEvent(x0.order, { status: 'complete', payment_status: 'paid' });
const sig = async (o) => (await t('POST', 'event', { event: { ...ev0, id: 'evt_paytest_' + rid(10) }, ...o })).json;
for (const [name, o, want] of [['W1 no signature', { unsigned: true }, 400], ['W2 signed with another secret', { wrong_secret: true }, 400], ['W3 body changed after signing', { tamper: true }, 400], ['W4 a v0 signature only', { scheme: 'v0' }, 400],
  ['W5 signed an hour ago', { at: Math.floor(Date.now() / 1000) - 3600 }, 400], ['W6 signed an hour ahead', { at: Math.floor(Date.now() / 1000) + 3600 }, 400]]) {
  const w = await sig(o);
  check(S, `${name} is refused`, w.status === want, [w.status, w.json?.code || w.json?.error]);
}
await sleep(1500);
check(S, 'W7 none of the refused deliveries recorded a sale', !(await purchaseOf(x0.order.id)));

// ---- a paid session ----
S = 'Purchase';
const a = await sale(G.A);
check(S, 'A1 the paid event is answered 200', a.pay.webhook?.status === 200 && a.pay.webhook?.json?.received === true, a.pay.webhook);
let p = await waitFor(async () => { const x = await purchaseOf(a.order.id); return x && x.risk_checked_at != null ? x : null; }, 20000, 1000);
check(S, 'A1 the sale is recorded as paid in USD on the creator account with the order split',
  p && p.status === 'paid' && p.price_cents === 499 && p.fee_cents === exp0.platform && p.net_cents === exp0.creator
    && p.payment_intent === a.pi && p.currency === 'usd' && p.stripe_account === ACCT && p.risk_checked_at != null,
  p && { status: p.status, price: p.price_cents, fee: p.fee_cents, net: p.net_cents, currency: p.currency, account: p.stripe_account, bps: p.commission_bps, risk_checked_at: p.risk_checked_at });
const piObj = await stripe('GET', '/payment_intents/' + a.pi, undefined, ACCT);
const feeObj = await waitFor(async () => { const f = await applicationFeeOf(a.pi, ACCT); return f?.id ? f : null; }, 20000, 1500);
check(S, `A1 Stripe holds the direct charge on ${ACCT} with application_fee_amount ${exp0.platform}¢`,
  piObj?.status === 'succeeded' && piObj.currency === 'usd' && piObj.amount === 499 && piObj.application_fee_amount === exp0.platform && feeObj?.amount === exp0.platform,
  { pi_status: piObj?.status, amount: piObj?.amount, app_fee: piObj?.application_fee_amount, fee_id: feeObj?.id, fee_amount: feeObj?.amount });
const ord = (await sql('SELECT status, paid_at FROM orders WHERE id = ?', [a.order.id]))[0];
check(S, 'A1 the order is marked paid', ord.status === 'paid' && !!ord.paid_at, ord);
const owns = await a.b.get(`/api/games/${G.A.slug}`);
check(S, 'A1 the buyer owns the game', /"owned":true/.test(owns.text), owns.text.match(/"owned":[a-z]+/)?.[0] || owns.status);
const w2 = (await t('POST', 'event', a.event)).json;
check(S, 'A2 the same event delivered again is answered as a duplicate', w2.status === 200 && w2.json?.duplicate === true, w2);
const w3 = (await t('POST', 'event', { ...a.event, id: 'evt_paytest_' + rid(10), type: 'checkout.session.async_payment_succeeded' })).json;
await sleep(3000);
const n = (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [a.order.id]))[0].n;
check(S, 'A3 a second event for the same session records nothing more', w3.status === 200 && n === 1, { n });
const again = await buy(a.b, G.A);
check(S, 'A4 buying a game already owned is refused', again.error === 'already', again.error);
const cf = await a.b.post('/api/billing/confirm', { session_id: a.order.session_id });
check(S, 'A5 the return-page confirmation (billing/confirm) for a session not paid at Stripe grants nothing more', cf.status === 200 && (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [a.order.id]))[0].n === 1, [cf.status, cf.text.slice(0, 120)]);
const other = await user('buyer');
const cf2 = await other.post('/api/billing/confirm', { session_id: a.order.session_id });
check(S, "A5 another account cannot confirm someone else's session", cf2.status === 403, cf2.status);

// A6 unpaid session
const b6 = await user('buyer'), x6 = await buy(b6, G.B);
const w6 = (await t('POST', 'event', await sessionEvent(x6.order, { payment_status: 'unpaid', status: 'open' }))).json; await sleep(2500);
check(S, 'A6 an unpaid session grants nothing', w6.status === 200 && !(await purchaseOf(x6.order.id)));

// A7 paid at another amount than the order
const b7 = await user('buyer'), x7 = await buy(b7, G.B);
await pay(x7.order, 'pm_card_visa', { amount: 150 });
const p7 = await waitFor(() => purchaseOf(x7.order.id), 20000, 1000);
const m7 = Boolean(await waitFor(async () => (await mail()).some((x) => /another amount/i.test(x.subject) && x.text.includes(p7?.id || '___')), 15000, 1000));
check(S, 'A7 paid at another amount than the order: the buyer gets the game and an admin alert is sent',
  p7 && p7.status === 'paid' && p7.price_cents === 150 && m7,
  p7 && { id: p7.id, price: p7.price_cents, net: p7.net_cents, alerted: m7 });

// A8 Adaptive Pricing
const b8 = await user('buyer'), x8 = await buy(b8, G.B);
await pay(x8.order, 'pm_card_visa', { session: { presentment_details: { presentment_currency: 'eur', presentment_amount: 239 } } });
const p8 = await waitFor(() => purchaseOf(x8.order.id), 20000, 1000);
check(S, 'A8 Adaptive Pricing: recorded in USD at the order amount; what the buyer paid in their currency is kept',
  p8 && p8.currency === 'usd' && p8.price_cents === 199 && p8.presentment_currency === 'eur' && p8.presentment_amount === 239,
  p8 && { currency: p8.currency, price: p8.price_cents, pc: p8.presentment_currency, pa: p8.presentment_amount });

// A9 a session settled in another currency (GBP)
const b9 = await user('buyer'), x9 = await buy(b9, G.B);
await pay(x9.order, 'pm_card_visa', { amount: 250, currency: 'gbp' });
const p9 = await waitFor(() => purchaseOf(x9.order.id), 20000, 1000);
const m9 = Boolean(await waitFor(async () => (await mail()).some((x) => /another currency than USD/i.test(x.subject) && x.text.includes(p9?.id || '___')), 15000, 1000));
check(S, 'A9 a session settled in GBP is recorded with currency gbp and alerts an admin',
  p9 && p9.currency === 'gbp' && m9,
  p9 && { currency: p9.currency, price: p9.price_cents, alerted: m9 });

// A10 / A11 events of the other mode, unknown account, or wrong endpoint
const b10 = await user('buyer'), x10 = await buy(b10, G.B);
const w10 = await pay(x10.order, 'pm_card_visa', { event: { livemode: true } }); await sleep(2000);
check(S, 'A10 a live-mode event is ignored by a test-key deployment', w10.webhook?.json?.ignored === 'mode' && !(await purchaseOf(x10.order.id)), w10.webhook);
const w11 = (await t('POST', 'event', { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false, account: 'acct_00000000other000' })).json; await sleep(2000);
check(S, 'A11 an event that names an unknown connected account is ignored', w11.json?.ignored === 'account' && !(await purchaseOf(x10.order.id)), w11);
const w11b = (await t('POST', 'event', { event: { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false }, endpoint: 'platform' })).json; await sleep(1500);
check(S, 'A11b a connected-account event sent to the platform endpoint is ignored', w11b.json?.ignored === 'endpoint' && !(await purchaseOf(x10.order.id)), w11b);
const { account: _dropAcct, ...noAcctEv } = { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false };
const w11c = (await t('POST', 'event', { event: noAcctEv, endpoint: 'connect' })).json; await sleep(1500);
check(S, 'A11c a platform event sent to the connected-accounts endpoint is ignored', w11c.json?.ignored === 'endpoint' && !(await purchaseOf(x10.order.id)), w11c);

// A12a foreign-order guard on a connected account (unknown order_id is ignored with 0 refunds)
// A12b genuine HearthCade order whose game no longer exists (blockedRefund refunds once on the connected account + returns application fee)
const b12 = await user('buyer'), x12 = await buy(b12, G.B), p12 = await pay(x12.order, 'pm_card_visa', { deliver: false });
const e12a = await sessionEvent(x12.order, { id: 'cs_test_none_' + rid(8), status: 'complete', payment_status: 'paid', payment_intent: p12.payment_intent, metadata: { kind: 'game', order_id: 'ord_none', project_id: 'p_none', user_id: b12.id } });
const w12a = (await t('POST', 'event', e12a)).json;
const s12a = (await waitFor(async () => { const r = (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12a.id]))[0]; return r?.processed_at || r?.error ? r : null; }, 20000, 1000)) || (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12a.id]))[0];
const r12a = await refundsOf(p12.payment_intent, ACCT);
check(S, 'A12a a connected-account paid session with an unknown order_id is ignored cleanly (no purchase, no refund)',
  w12a.status === 200 && !!s12a?.processed_at && !s12a.error && (await sql("SELECT COUNT(*) AS n FROM purchases WHERE project_id = 'p_none'"))[0].n === 0 && r12a.length === 0,
  { event: s12a, refunds: r12a.map((x) => [x.amount, x.status, x.metadata?.why]) });

await sql("UPDATE orders SET project_id = 'p_none' WHERE id = ?", [x12.order.id], true);
const e12b = await sessionEvent(x12.order, { status: 'complete', payment_status: 'paid', payment_intent: p12.payment_intent, metadata: { kind: 'game', order_id: x12.order.id, project_id: 'p_none', user_id: b12.id } });
const w12b = (await t('POST', 'event', e12b)).json;
const s12b = (await waitFor(async () => { const r = (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12b.id]))[0]; return r?.processed_at || r?.error ? r : null; }, 20000, 1000)) || (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12b.id]))[0];
const r12b = await refundsOf(p12.payment_intent, ACCT);
const fee12b = await waitFor(async () => { const f = await applicationFeeOf(p12.payment_intent, ACCT); return f && f.amount_refunded === f.amount ? f : null; }, 20000, 1500) || await applicationFeeOf(p12.payment_intent, ACCT);
check(S, 'A12b a paid session for a HearthCade order whose game no longer exists records nothing and is refunded once on the connected account with application fee returned',
  w12b.status === 200 && !!s12b?.processed_at && !s12b.error && (await sql("SELECT COUNT(*) AS n FROM purchases WHERE project_id = 'p_none' OR order_id = ?", [x12.order.id]))[0].n === 0
    && r12b.length === 1 && r12b[0].amount === x12.order.amount_cents && r12b[0].metadata?.why === 'the seller can no longer sell'
    && !!fee12b && fee12b.amount_refunded === fee12b.amount,
  { event: s12b, refunds: r12b.map((x) => [x.amount, x.status, x.metadata?.why]), fee: fee12b && { amount: fee12b.amount, refunded: fee12b.amount_refunded } });

// A13 the genuine test-mode event for A10's payment
const w13 = (await t('POST', 'event', { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false })).json;
const p13 = await waitFor(() => purchaseOf(x10.order.id), 20000, 1000);
check(S, 'A13 the genuine test-mode connect event records the sale', w13.status === 200 && p13?.status === 'paid' && p13.stripe_account === ACCT, p13 && { status: p13.status, account: p13.stripe_account });

// A14 the "sale charges" job reads card fingerprint and Radar level back from the connected account
const UNREAD = "charge_read_at IS NULL AND provider = 'stripe' AND payment_intent IS NOT NULL AND charge_tries < 20 AND created_at < ?1";
const older = (await sql(`SELECT (SELECT COUNT(*) FROM purchases WHERE ${UNREAD}) + (SELECT COUNT(*) FROM skill_purchases WHERE ${UNREAD}) AS n`, [p.created_at]))[0].n;
const runsNeeded = Math.ceil((older + 1) / 50);
const jobErr = (jr) => (jr?.last_error && (!jr.last_ok_at || (jr.last_error_at || 0) >= jr.last_ok_at) ? jr.last_error : null);
let jr = null, runs = 0;
for (let i = 0; i < Math.max(6, runsNeeded + 1); i++) {
  jr = (await t('POST', 'job', { job: 'sale charges' })).json;
  runs++;
  p = await purchaseOf(a.order.id);
  if (p.charge_read_at != null || jobErr(jr.run)) break;
}
check(S, `A14 the "sale charges" job reads the connected-account charge within ${runsNeeded} run(s): card_fp, radar_level and charge_read_at set`,
  !jobErr(jr.run) && p.charge_read_at != null && runs <= runsNeeded && !!p.card_fp && p.radar_level === 'normal',
  { older_waiting: older, runs, runs_allowed: runsNeeded, result: jr?.result, card_fp: !!p.card_fp, radar: p.radar_level, run_err: jobErr(jr?.run) });

// A15 a declined card: no sale, failure recorded for buyer
const b15 = await user('buyer'), x15 = await buy(b15, G.B), p15 = await pay(x15.order, 'pm_card_chargeDeclined');
const f15 = await waitFor(async () => (await sql('SELECT code, order_id FROM payment_failures WHERE buyer_id = ?', [b15.id]))[0], 40000, 2500);
check(S, 'A15 a declined card: not paid, no sale, and the failure is recorded for the buyer from Stripe\'s event',
  p15.paid === false && !(await purchaseOf(x15.order.id)) && !!f15,
  { pay: [p15.paid, p15.code || p15.error], failure: f15 });

// A16 / A17 concurrent deliveries of paid sessions (game on connected account, license on platform account)
const burst = async (order, pi) => {
  const evs = await Promise.all(Array.from({ length: 5 }, () => sessionEvent(order, { status: 'complete', payment_status: 'paid', payment_intent: pi })));
  return Promise.all(evs.map((e) => t('POST', 'event', e).then((x) => x.json)));
};
const b16 = await user('buyer'), x16 = await buy(b16, G.C), p16 = await pay(x16.order, 'pm_card_visa', { deliver: false });
const w16 = p16.paid ? await burst(x16.order, p16.payment_intent) : [];
await sleep(4000);
const s16 = await sql('SELECT id, status FROM purchases WHERE order_id = ?', [x16.order.id]);
const r16 = p16.paid ? await refundsOf(p16.payment_intent, ACCT) : [];
check(S, 'A16 a game\'s paid session delivered five times at once (five event ids): every delivery 200, one sale, nothing refunded',
  p16.paid && w16.length === 5 && w16.every((w) => w.status === 200) && s16.length === 1 && s16[0].status === 'paid' && r16.length === 0,
  { answers: w16.map((w) => `${w.status}${w.json?.duplicate ? ':dup' : ''}`), sales: s16, stripe_refunds: r16.length });

const b17 = await user('buyer');
const lic = await b17.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION });
const o17 = (await sql("SELECT * FROM orders WHERE user_id = ? AND kind = 'license' ORDER BY created_at DESC LIMIT 1", [b17.id]))[0];
const p17 = o17 ? await pay(o17, 'pm_card_visa', { deliver: false }) : { paid: false, error: 'no license order: ' + lic.status + ' ' + lic.text.slice(0, 120) };
const w17 = p17.paid ? await burst(o17, p17.payment_intent) : [];
await sleep(4000);
const pay17 = o17 ? await sql('SELECT status, provider_ref, plan FROM payments WHERE user_id = ?', [b17.id]) : [];
const r17 = p17.paid ? await refundsOf(p17.payment_intent, null) : [];
const u17 = (await sql('SELECT creator FROM users WHERE id = ?', [b17.id]))[0];
check(S, 'A17 a creator license (platform account, no stripe_account) delivered five times at once: one paid license payment, nothing refunded, account licensed',
  p17.paid && !o17.stripe_account && w17.length === 5 && w17.every((w) => w.status === 200) && pay17.length === 1 && pay17[0].status === 'paid' && r17.length === 0 && u17?.creator === 1,
  { order: o17 && { kind: o17.kind, amount: o17.amount_cents, account: o17.stripe_account }, answers: w17.map((w) => `${w.status}${w.json?.duplicate ? ':dup' : ''}`), payments: pay17, stripe_refunds: r17.length, creator: u17?.creator });

note(S, `creator ${cr.id} (${ACCT}); first sale ${p.id}`);
done();
