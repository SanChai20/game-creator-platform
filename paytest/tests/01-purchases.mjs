// Buying a game: the gates before Checkout, the webhook's signature checks, and what a paid session records.
import { t, user, as, buy, pay, sale, sql, stripe, purchaseOf, ledgerOf, journalOf, sum, fmt, waitFor, sleep, rid, raw, BASE, check, note, done, LICENSE_DECLARATION } from './lib.mjs';

const cr = await user('creator');
const G = cr.games;
const sessionEvent = async (order, patch = {}, ev = {}) => ({ id: 'evt_paytest_' + rid(10), object: 'event', api_version: '2026-11-18.endive', created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed', data: { object: { ...(await stripe('GET', '/checkout/sessions/' + order.session_id)), ...patch } }, ...ev });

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
const s0 = await stripe('GET', '/checkout/sessions/' + x0.order.session_id);
check(S, 'G8 the Checkout Session is as designed: one-off payment in GBP, Adaptive Pricing on, Alipay excluded, automatic tax off, order metadata set',
  s0.mode === 'payment' && s0.currency === 'gbp' && s0.amount_total === 499 && s0.adaptive_pricing?.enabled === true && (s0.excluded_payment_method_types || []).includes('alipay') && s0.automatic_tax?.enabled === false && s0.metadata?.order_id === x0.order.id && s0.metadata?.kind === 'game' && s0.client_reference_id === b0.id && !!s0.metadata?.immediate_access_consent_at,
  { mode: s0.mode, currency: s0.currency, total: s0.amount_total, adaptive: s0.adaptive_pricing, excluded: s0.excluded_payment_method_types, tax: s0.automatic_tax?.enabled, metadata: s0.metadata });
check(S, 'G9 the order locks the split: 15% commission of £4.99 is 75p, creator 424p', x0.order.commission_bps === 1500 && x0.order.platform_pence === 75 && x0.order.creator_pence === 424 && x0.order.status === 'open', { bps: x0.order.commission_bps, platform: x0.order.platform_pence, creator: x0.order.creator_pence, status: x0.order.status });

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
let p = (await waitFor(async () => { const r = await purchaseOf(a.order.id); return r && r.risk_hold !== 'risk check pending' ? r : null; }, 20000, 1000)) || await purchaseOf(a.order.id);
check(S, 'A1 the sale is recorded as paid with the order split', p && p.status === 'paid' && p.price_cents === 499 && p.fee_cents === 75 && p.net_cents === 424 && p.payment_intent === a.pi && p.currency === 'gbp', p && { status: p.status, price: p.price_cents, fee: p.fee_cents, net: p.net_cents, bps: p.commission_bps });
const led = p ? await ledgerOf(p.id) : [];
const hold = Number((await sql("SELECT value FROM settings WHERE key = 'earnings_hold_days'"))[0]?.value || 14);
check(S, `A1 one ledger credit of 424p, available after the ${hold}-day hold`, led.length === 1 && led[0].amount_cents === 424 && led[0].evidence_hold === 0 && Math.abs(led[0].available_at - (p.created_at + hold * 86400000)) < 5000, led);
const j = p ? await journalOf(p.id) : [];
check(S, 'A1 the journal entry balances: clearing +499, creator payable -424, commission -75', j.length === 3 && sum(j, 'amount') === 0 && j.find((x) => x.account === 'stripe_clearing')?.amount === 499, j.map((x) => `${x.account}:${x.amount}`).join(' '));
const ord = (await sql('SELECT status, paid_at FROM orders WHERE id = ?', [a.order.id]))[0];
check(S, 'A1 the order is marked paid', ord.status === 'paid' && !!ord.paid_at, ord);
const owns = await a.b.get(`/api/games/${G.A.slug}`);
check(S, 'A1 the buyer owns the game', /"owned":true/.test(owns.text), owns.text.match(/"owned":[a-z]+/)?.[0] || owns.status);
const w2 = (await t('POST', 'event', a.event)).json;
check(S, 'A2 the same event delivered again is answered as a duplicate', w2.status === 200 && w2.json?.duplicate === true, w2);
const w3 = (await t('POST', 'event', { ...a.event, id: 'evt_paytest_' + rid(10), type: 'checkout.session.async_payment_succeeded' })).json;
await sleep(3000);
const n = (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [a.order.id]))[0].n, ln = (await sql('SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = ?', [p.id]))[0].n, jn = (await journalOf(p.id)).length;
check(S, 'A3 a second event for the same session credits nothing more', w3.status === 200 && n === 1 && ln === 1 && jn === 3, { n, ln, jn });
const again = await buy(a.b, G.A);
check(S, 'A4 buying a game already owned is refused', again.error === 'already', again.error);
const cf = await a.b.post('/api/billing/confirm', { session_id: a.order.session_id });
check(S, 'A5 the return-page confirmation (billing/confirm) for a session not paid at Stripe grants nothing more', cf.status === 200 && (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [a.order.id]))[0].n === 1, [cf.status, cf.text.slice(0, 120)]);
const other = await user('buyer');
const cf2 = await other.post('/api/billing/confirm', { session_id: a.order.session_id });
check(S, 'A5 another account cannot confirm someone else\'s session', cf2.status === 403, cf2.status);

// A6 unpaid session
const b6 = await user('buyer'), x6 = await buy(b6, G.B);
const w6 = (await t('POST', 'event', await sessionEvent(x6.order, { payment_status: 'unpaid', status: 'open' }))).json; await sleep(2500);
check(S, 'A6 an unpaid session grants nothing', w6.status === 200 && !(await purchaseOf(x6.order.id)));
// A7 paid at another amount than the order
const b7 = await user('buyer'), x7 = await buy(b7, G.B); await pay(x7.order, 'pm_card_visa', { amount: 150 });
// the sale row and its hold are written one after the other: wait for the hold reason, not just the row
const p7 = (await waitFor(async () => { const p = await purchaseOf(x7.order.id); return p?.risk_hold ? p : null; }, 20000, 1000)) || await purchaseOf(x7.order.id), l7 = p7 ? await ledgerOf(p7.id) : [];
check(S, 'A7 paid at another amount than the order: the buyer gets the game, the earnings are held for review', p7 && p7.status === 'paid' && !!p7.risk_hold && l7.length === 1 && l7[0].evidence_hold === 1, p7 && { price: p7.price_cents, net: p7.net_cents, risk_hold: p7.risk_hold, ledger: l7.map((x) => [x.amount_cents, x.evidence_hold]) });
// A8 Adaptive Pricing
const b8 = await user('buyer'), x8 = await buy(b8, G.B); await pay(x8.order, 'pm_card_visa', { session: { presentment_details: { presentment_currency: 'eur', presentment_amount: 239 } } });
const p8 = await waitFor(() => purchaseOf(x8.order.id), 20000, 1000);
check(S, 'A8 Adaptive Pricing: booked in GBP at the order amount; what the buyer paid in their currency is kept', p8 && p8.currency === 'gbp' && p8.price_cents === 199 && p8.presentment_currency === 'eur' && p8.presentment_amount === 239, p8 && { currency: p8.currency, price: p8.price_cents, pc: p8.presentment_currency, pa: p8.presentment_amount });
// A9 a session settled in another currency
const b9 = await user('buyer'), x9 = await buy(b9, G.B); await pay(x9.order, 'pm_card_visa', { amount: 250, currency: 'usd' });
const p9 = await waitFor(() => purchaseOf(x9.order.id), 20000, 1000), l9 = p9 ? await ledgerOf(p9.id) : [];
check(S, 'A9 a session settled in USD is never credited as pence', p9 && p9.currency === 'usd' && l9.every((x) => x.amount_cents === 0 || x.evidence_hold), p9 && { currency: p9.currency, price: p9.price_cents, net: p9.net_cents, ledger: l9.map((x) => [x.amount_cents, x.evidence_hold]) });
// A10 / A11 events of the other mode, or naming an account
const b10 = await user('buyer'), x10 = await buy(b10, G.B);
const w10 = await pay(x10.order, 'pm_card_visa', { event: { livemode: true } }); await sleep(2000);
check(S, 'A10 a live-mode event is ignored by a test-key deployment', w10.webhook?.json?.ignored === 'mode' && !(await purchaseOf(x10.order.id)), w10.webhook);
const w11 = (await t('POST', 'event', { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false, account: 'acct_other' })).json; await sleep(2000);
check(S, 'A11 an event that names an account is ignored', w11.json?.ignored === 'account' && !(await purchaseOf(x10.order.id)), w11);
// A12 a paid session whose game does not exist
// on a payment of its own: the platform refunds a payment for something it cannot sell ("the seller can no longer sell"),
// so sharing A10's payment would refund the sale A13 records
const b12 = await user('buyer'), x12 = await buy(b12, G.B), p12 = await pay(x12.order, 'pm_card_visa', { deliver: false });
const e12 = await sessionEvent(x12.order, { id: 'cs_test_none_' + rid(8), status: 'complete', payment_status: 'paid', payment_intent: p12.payment_intent, metadata: { kind: 'game', order_id: 'ord_none', project_id: 'p_none', user_id: b12.id } });
const w12 = (await t('POST', 'event', e12)).json;
const s12 = (await waitFor(async () => { const r = (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12.id]))[0]; return r?.processed_at || r?.error ? r : null; }, 20000, 1000)) || (await sql('SELECT processed_at, error, attempts FROM stripe_events WHERE id = ?', [e12.id]))[0];
const r12 = (await stripe('GET', '/refunds', { payment_intent: p12.payment_intent })).data || [];
check(S, 'A12 a paid session for an unknown game is processed without an error, records nothing and is refunded once', w12.status === 200 && !!s12?.processed_at && !s12.error && (await sql("SELECT COUNT(*) AS n FROM purchases WHERE project_id = 'p_none'"))[0].n === 0 && r12.length === 1 && r12[0].amount === x12.order.amount_pence, { event: s12, refunds: r12.map((r) => [r.amount, r.status, r.metadata?.why]) });
// A13 the paid event after all: delivered as it would have been
const w13 = (await t('POST', 'event', { ...w10.event, id: 'evt_paytest_' + rid(10), livemode: false })).json;
const p13 = (await waitFor(async () => { const r = await purchaseOf(x10.order.id); return r && r.risk_hold !== 'risk check pending' ? r : null; }, 20000, 1000)) || await purchaseOf(x10.order.id);
check(S, 'A13 the genuine test-mode event for that payment records the sale, not held', w13.status === 200 && p13?.status === 'paid' && !p13.risk_hold, p13 && { status: p13.status, risk_hold: p13.risk_hold });

// A14 the processing fee, card fingerprint and Radar level are filled by the scheduled job
// F5 (fixed in #509): the job takes the oldest sales first, 50 a run, and a sale whose fee cannot be read stops taking a
// slot after 20 tries (src/payouts.ts fillProcessingFees). So a new sale is reached within ceil((waiting before it + 1) / 50)
// runs, whatever earlier suites left waiting.
const FEE_WAITING = "processing_cents IS NULL AND settlement_issue IS NULL AND currency = 'gbp' AND provider = 'stripe' AND payment_intent IS NOT NULL AND (created_at > ?1 OR fee_released_at IS NOT NULL) AND fee_attempts < 20 AND created_at < ?2";
const older = (await sql(`SELECT (SELECT COUNT(*) FROM purchases WHERE duplicate = 0 AND ${FEE_WAITING}) + (SELECT COUNT(*) FROM skill_purchases WHERE ${FEE_WAITING}) AS n`, [Date.now() - 30 * 86400000, p.created_at]))[0].n;
const runsNeeded = Math.ceil((older + 1) / 50);
const jobErr = (r) => (r?.last_error && (!r.last_ok_at || (r.last_error_at || 0) >= r.last_ok_at) ? r.last_error : null);
let jr = null, runs = 0;
for (let i = 0; i < Math.max(6, runsNeeded + 1); i++) { jr = (await t('POST', 'job', { job: 'processing fees' })).json; runs++; p = await purchaseOf(a.order.id); if (p.processing_cents != null || jobErr(jr.run)) break; }
check(S, `A14b (F5) oldest first, 50 a run: with ${older} older sales waiting for their fee, the new sale is reached within ${runsNeeded} run(s)`, p.processing_cents != null && runs <= runsNeeded, { older_waiting: older, runs, runs_allowed: runsNeeded, last_run: jr.result });
const bt = await stripe('GET', '/payment_intents/' + a.pi, { 'expand[0]': 'latest_charge.balance_transaction' });
check(S, 'A14 the "processing fees" job records Stripe\'s fee, the card fingerprint and the Radar level', !jobErr(jr.run) && p.processing_cents === bt.latest_charge?.balance_transaction?.fee && p.processing_cents > 0 && !!p.card_fp && p.radar_level === 'normal', { job: jr.result, processing_cents: p.processing_cents, stripe_fee: bt.latest_charge?.balance_transaction?.fee, card_fp: !!p.card_fp, radar: p.radar_level, run_err: jobErr(jr.run) });
const j14 = await journalOf(p.id);
check(S, 'A14 the fee is booked as a provider expense and the journal still balances', sum(j14, 'amount') === 0 && j14.some((x) => x.account === 'provider_expense' && x.amount === p.processing_cents), j14.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' '));

// A15 a declined card: no sale, the failure is counted against the buyer (Stripe's own payment_intent.payment_failed event)
const b15 = await user('buyer'), x15 = await buy(b15, G.B), p15 = await pay(x15.order, 'pm_card_chargeDeclined');
const f15 = await waitFor(async () => (await sql('SELECT code, order_id FROM payment_failures WHERE buyer_id = ?', [b15.id]))[0], 40000, 2500);
check(S, 'A15 a declined card: not paid, no sale, and the failure is recorded for the buyer from Stripe\'s event', p15.paid === false && !(await purchaseOf(x15.order.id)) && !!f15, { pay: [p15.paid, p15.code || p15.error], failure: f15 });
// A16 / A17 (#527, audit R03/E01-E02): the same paid session applied several times at the same moment (the webhook and
// the return page, or Stripe's retries): five deliveries of the paid session at once, each its own event id. A2/A3 cover
// the same deliveries one after another; these are concurrent.
const refundsOf = async (pi) => (await stripe('GET', '/refunds', { payment_intent: pi })).data || [];
const burst = async (order, pi) => { const evs = await Promise.all(Array.from({ length: 5 }, () => sessionEvent(order, { status: 'complete', payment_status: 'paid', payment_intent: pi }))); return Promise.all(evs.map((e) => t('POST', 'event', e).then((r) => r.json))); };
const b16 = await user('buyer'), x16 = await buy(b16, G.C), p16 = await pay(x16.order, 'pm_card_visa', { deliver: false });
const w16 = p16.paid ? await burst(x16.order, p16.payment_intent) : [];
await sleep(4000);
const s16 = await sql('SELECT id, status FROM purchases WHERE order_id = ?', [x16.order.id]);
const l16 = s16[0] ? await ledgerOf(s16[0].id) : [], j16 = s16[0] ? await journalOf(s16[0].id) : [], r16 = p16.paid ? await refundsOf(p16.payment_intent) : [];
check(S, 'A16 (#527) a game\'s paid session delivered five times at once (five event ids): every delivery answered 200, one sale, one ledger credit, one journal entry, nothing refunded at Stripe',
  p16.paid && w16.length === 5 && w16.every((w) => w.status === 200) && s16.length === 1 && s16[0].status === 'paid' && l16.length === 1 && j16.length === 3 && sum(j16, 'amount') === 0 && r16.length === 0,
  { answers: w16.map((w) => `${w.status}${w.json?.duplicate ? ':dup' : ''}${w.json?.error ? ':' + w.json.error : ''}`), sales: s16, ledger: fmt(l16), journal_rows: j16.length, stripe_refunds: r16.length });
const b17 = await user('buyer'), lic = await b17.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION });
const o17 = (await sql("SELECT * FROM orders WHERE user_id = ? AND kind = 'license' ORDER BY created_at DESC LIMIT 1", [b17.id]))[0];
const p17 = o17 ? await pay(o17, 'pm_card_visa', { deliver: false }) : { paid: false, error: 'no license order: ' + lic.status + ' ' + lic.text.slice(0, 120) };
const w17 = p17.paid ? await burst(o17, p17.payment_intent) : [];
await sleep(4000);
const pay17 = o17 ? await sql('SELECT status, provider_ref, plan FROM payments WHERE user_id = ?', [b17.id]) : [];
const r17 = p17.paid ? await refundsOf(p17.payment_intent) : [], u17 = (await sql('SELECT creator FROM users WHERE id = ?', [b17.id]))[0];
check(S, 'A17 (#527) a creator license\'s paid session delivered five times at once: every delivery answered 200, one paid license payment, none recorded as a refunded duplicate, nothing refunded at Stripe, the account licensed',
  p17.paid && w17.length === 5 && w17.every((w) => w.status === 200) && pay17.length === 1 && pay17[0].status === 'paid' && r17.length === 0 && u17?.creator === 1,
  { order: o17 && { kind: o17.kind, amount: o17.amount_pence }, pay: p17.paid ?? p17, answers: w17.map((w) => `${w.status}${w.json?.duplicate ? ':dup' : ''}${w.json?.error ? ':' + w.json.error : ''}`), payments: pay17, stripe_refunds: r17.map((x) => [x.amount, x.status]), creator: u17?.creator });
note(S, `creator ${cr.id}; first sale ${p.id}`);
done();
