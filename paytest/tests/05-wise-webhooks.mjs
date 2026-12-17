// The Wise webhook route (/api/wise/webhook): signature, duplicates, what an event may and may not change.
// Wise's own deliveries are checked against Wise's key (04-payouts U3). Exact events are delivered through /t/wise-event,
// which signs with a key pair made in the test Worker and gives the real route that public key for the one request.
import { t, user, sale, sql, job, wise, raw, purchaseOf, waitFor, sleep, rid, check, note, finding, done } from './lib.mjs';

const admin = await user('admin');
const PROFILE = Number((await t('GET', 'env')).json?.wise?.profile);   // the sandbox profile this deployment pays from
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const ev = (b) => t('POST', 'wise-event', b).then((r) => r.json);
const event = (type, data, v = '4.0.0') => ({ data, subscription_id: '01234567-89ab-cdef-0123-456789abcdef', event_type: type, schema_version: v, sent_at: new Date().toISOString() });
const stateChange = (id, state, prev = 'processing') => event('transfers#state-change', { resource: { type: 'transfer', id: Number(id), profile_id: PROFILE, account_id: 1 }, current_state: state, previous_state: prev, occurred_at: new Date().toISOString() });
const rows = (id) => sql('SELECT id, state, event_type, refund_amount, refund_currency, processed_at, retry_at FROM wise_events WHERE transfer_id = ? ORDER BY received_at', [String(id)]);
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];

// a withdrawal with a real transfer at Wise
const cr = await user('creator', { two_factor: true, games: { H: 8000 }, legal_name: legal() });
const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
for (const x of xs) if (!x.paid || !(await waitFor(() => purchaseOf(x.order.id), 30000, 1000))) throw new Error('fixture sale failed');
await t('POST', 'mature', { creator: cr.id });
const bind = await cr.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '231470', accountNumber: '28821822' } });
if (bind.status !== 200) throw new Error('bind failed: ' + bind.text.slice(0, 300));
await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { fallback_doc: true, first_payout: true });
const q = (await cr.post('/api/console/payouts', { amount_pence: 10000 })).json?.quote;
await cr.post(`/api/console/payouts/${q.id}/authorize`, {});
for (let i = 0; ; i++) { const r = (await job('payouts')).result; if (!r?.locked || i >= 15) break; await sleep(4000); }
let p = await payout(q.id);
if (!p.wise_transfer_id) throw new Error('no Wise transfer was created: ' + JSON.stringify({ status: p.status, hold: p.hold_reason }));
const T = p.wise_transfer_id, real = (await wise('GET', '/v1/transfers/' + T)).json?.status;
note('Wise webhook', `withdrawal ${q.id}, Wise transfer ${T} (${real} at Wise), platform status ${p.status}`);

let S = 'Wise webhook';
const body = JSON.stringify(stateChange(T, 'outgoing_payment_sent'));
// Wise's own deliveries for this transfer (waiting, processing) can arrive at any moment: only rows with the state the
// refused requests claimed count as "stored"
const claimed = async () => (await rows(T)).filter((r) => r.state === 'outgoing_payment_sent').length;
const n0 = await claimed();
const u1 = await raw('POST', '/api/wise/webhook', body, { 'content-type': 'application/json' });
const u2 = await raw('POST', '/api/wise/webhook', body, { 'content-type': 'application/json', 'x-signature-sha256': 'AAAA' + Buffer.from('not a signature').toString('base64') });
const u3 = await ev({ raw: body, own_key: true });
const u4 = await ev({ raw: body, tamper: true });
const u5 = await ev({ raw: body, unsigned: true });
check(S, 'V1 an event with no signature, a made-up signature, a signature by another key, or a body changed after signing is refused (400) and nothing is stored', [u1.status, u2.status, u3.status, u4.status, u5.status].every((s) => s === 400) && (await claimed()) === n0, { unsigned: u1.status, garbage: u2.status, other_key: u3.status, tampered: u4.status, unsigned_via_harness: u5.status });

// a correctly signed event that claims more than Wise's own record says
const d1 = 'paytest-' + rid(8), t0 = Date.now();
const a1 = await ev({ raw: body, delivery: d1 }), ms = Date.now() - t0;
// the route answers at once and works on the event after; when the scheduled run holds the lease the event waits for a run
await waitFor(async () => { const r = (await rows(T)).find((x) => x.id === d1); if (r?.processed_at) return true; await job('payouts'); return false; }, 90000, 4000);
p = await payout(q.id);
const e1 = (await rows(T)).find((r) => r.id === d1);
check(S, 'V2 a signed event is stored and answered at once (Wise asks for an answer within 5 seconds)', a1.status === 200 && a1.json?.received === true && !!e1 && e1.event_type === 'transfers#state-change' && ms < 5000, { answer: a1.json, ms });
check(S, 'V3 the event\'s own claim ("sent") is not believed: the withdrawal follows Wise\'s record of the transfer, which has not moved', !!e1?.processed_at && p.status !== 'sent' && !p.sent_at && p.wise_status === (await wise('GET', '/v1/transfers/' + T)).json?.status && p.wise_status !== 'outgoing_payment_sent', { platform_status: p.status, wise_status: p.wise_status, wise_record: real, event_claimed: 'outgoing_payment_sent' });
const a2 = await ev({ raw: body, delivery: d1 });
check(S, 'V4 the same delivery again (Wise retries with the same X-Delivery-Id) is recognised as a duplicate and stored once', a2.status === 200 && a2.json?.duplicate === true && (await rows(T)).filter((r) => r.id === d1).length === 1, a2.json);
const a3 = await ev({ raw: body });
const hashed = await claimed();
const a3b = await ev({ raw: body });
check(S, 'V5 without a delivery id the body itself identifies the delivery: the same body twice is stored once', a3.status === 200 && a3b.json?.duplicate === true && (await claimed()) === hashed, [a3.json, a3b.json]);

// a transfer the platform does not know
const unknown = '99' + String(Date.now()).slice(-8), d2 = 'paytest-' + rid(8);
const a4 = await ev({ event: stateChange(unknown, 'outgoing_payment_sent'), delivery: d2 });
await job('payouts');
const e4 = (await rows(unknown))[0];
// audit R10: it may be another business's transfer, or one whose id this platform saves a moment later, so it is kept and
// looked at again for a day (retry_at) before it is closed as not ours; it changes nothing meanwhile
check(S, 'V6 an event for a transfer that is not one of ours is answered 200, stored, kept for a later look (not done yet) and changes nothing', a4.status === 200 && !!e4 && (!!e4.processed_at || !!e4.retry_at), { answer: a4.json, stored: e4 });

// refund amounts (Wise sends major units)
const mk = (id, amount, cur) => event('transfers#refund', { resource: { type: 'transfer', id: Number(id), profile_id: PROFILE, account_id: 1, refund_amount: amount, refund_currency: cur }, occurred_at: new Date().toISOString() });
let seq = 0; const u = () => '98' + String(Date.now()).slice(-6) + String(++seq).padStart(2, '0');
const ids = { gbp: u(), jpy: u(), eur: u(), krw: u() };
await ev({ event: mk(ids.gbp, 95.5, 'GBP') }); await ev({ event: mk(ids.jpy, 15000, 'JPY') }); await ev({ event: mk(ids.eur, 10.07, 'EUR') }); await ev({ event: mk(ids.krw, 170000, 'KRW') });
const amt = async (id) => { const r = (await rows(id))[0]; return r ? [r.refund_amount, r.refund_currency] : null; };
const got = { gbp: await amt(ids.gbp), jpy: await amt(ids.jpy), eur: await amt(ids.eur), krw: await amt(ids.krw) };
check(S, 'V7 a refund event\'s amount is kept in minor units of its currency: £95.50 is 9550, €10.07 is 1007, ¥15000 is 15000, ₩170000 is 170000', got.gbp?.[0] === 9550 && got.eur?.[0] === 1007 && got.jpy?.[0] === 15000 && got.krw?.[0] === 170000, got);
// a refund event for our transfer while Wise's record says it was not returned
const a5 = await ev({ event: mk(T, 100, 'GBP'), delivery: 'paytest-' + rid(8) });
await job('payouts'); p = await payout(q.id);
const led = await sql('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ? ORDER BY id', [q.id]);
check(S, 'V8 a refund event alone gives nothing back: the withdrawal is returned only when Wise\'s own record of the transfer says so', a5.status === 200 && !['returned', 'failed', 'canceled'].includes(p.status) && led.length === 1 && led[0].kind === 'payout', { status: p.status, ledger: led.map((r) => `${r.kind}:${r.amount_cents}`) });

// a payout failure, in the shape Wise documents (data.transfer_id, no data.resource)
const fail = event('transfers#payout-failure', { transfer_id: Number(T), profile_id: PROFILE, failure_reason_code: 'ACCOUNT_CLOSED', failure_description: 'Recipient account is closed', occurred_at: new Date().toISOString() });
const d6 = 'paytest-' + rid(8), a6 = await ev({ event: fail, delivery: d6 });
const e6 = (await rows(T)).find((r) => r.id === d6);
check(S, 'V9 a payout-failure event is answered 200', a6.status === 200, a6.json);
if (a6.json?.ignored || !e6) finding(S, `transfers#payout-failure is dropped: Wise documents its payload as data.transfer_id (no data.resource), the route reads data.resource.id, so it answers ${JSON.stringify(a6.json)} and stores nothing. The failure reason Wise gives (here ACCOUNT_CLOSED) is never recorded, and a failure that changes no transfer state goes unnoticed`);
else {
  check(S, 'V10 the payout failure is stored against its transfer', e6.event_type === 'transfers#payout-failure', e6);
  // F1 fix: the reason is kept on the payout and admins are told once (followEvent > payoutFailure, src/payouts.ts)
  const done6 = await waitFor(async () => { const r = (await rows(T)).find((x) => x.id === d6); if (r?.processed_at) return r; await job('payouts'); return null; }, 90000, 4000);
  const pf = await payout(q.id);
  const again = await ev({ event: fail, delivery: 'paytest-' + rid(8) });
  await waitFor(async () => { const r = (await rows(T)).filter((x) => x.event_type === 'transfers#payout-failure' && !x.processed_at); if (!r.length) return true; await job('payouts'); return false; }, 90000, 4000);
  const pf2 = await payout(q.id);
  check(S, 'V10b (F1) the payout failure is processed: its reason (ACCOUNT_CLOSED: Recipient account is closed) is kept on the withdrawal and admins are alerted once (alerted_reason payout_failure:ACCOUNT_CLOSED); a second delivery of the same failure changes nothing',
    !!done6?.processed_at && /ACCOUNT_CLOSED/.test(pf.wise_failure || '') && /closed/i.test(pf.wise_failure || '') && pf.alerted_reason === 'payout_failure:ACCOUNT_CLOSED' && again.status === 200 && pf2.alerted_reason === pf.alerted_reason && pf2.wise_failure === pf.wise_failure && pf2.status === pf.status,
    { processed: !!done6?.processed_at, wise_failure: pf.wise_failure, alerted_reason: pf.alerted_reason, status: pf.status, second: { answer: again.json, alerted_reason: pf2.alerted_reason } });
}

// balances#update
S = 'Wise balance';
const balEv = (o) => event('balances#update', { resource: { type: 'balance-account', id: 2, profile_id: o.profile ?? PROFILE }, amount: o.amount, balance_id: 445099, channel_name: 'TRANSFER', currency: o.currency || 'GBP', occurred_at: new Date().toISOString(), post_transaction_balance_amount: 1000, step_id: Date.now(), transaction_type: o.type || 'credit', transfer_reference: o.ref });
const odd = 70000 + Math.floor(Math.random() * 20000) + 0.37, dB = 'paytest-' + rid(8);
const b1 = await ev({ event: balEv({ amount: odd }), delivery: dB });
const c1 = (await sql('SELECT amount, currency, settlement, payout_id FROM wise_credits WHERE id = ?', [dB]))[0];
check(S, 'B1 a GBP credit on the Wise balance that matches no Stripe payout is stored in pence and left unmatched', b1.status === 200 && b1.json?.balance === 'unmatched' && c1?.amount === Math.round(odd * 100) && c1.settlement === 1 && !c1.payout_id, { answer: b1.json, stored: c1 });
const b2 = await ev({ event: balEv({ amount: 50, type: 'debit' }) }), b3 = await ev({ event: balEv({ amount: 50, currency: 'EUR' }) }), b4 = await ev({ event: balEv({ amount: 50, profile: 123 }) });
check(S, 'B2 debits, other currencies and other profiles are ignored', [b2, b3, b4].every((r) => r.status === 200 && (r.json?.balance === 'ignored' || r.json?.ignored === 'profile')), [b2.json, b3.json, b4.json]);
const dR = 'paytest-' + rid(8), b5 = await ev({ event: balEv({ amount: 100, ref: String(T) }), delivery: dR });
const c5 = (await sql('SELECT amount, settlement, reference FROM wise_credits WHERE id = ?', [dR]))[0];
check(S, 'B3 a credit that names one of our own transfers is that transfer coming back, never counted as a Stripe settlement', b5.json?.balance === 'returned_transfer' && c5?.settlement === 0, { answer: b5.json, stored: c5 });

// cash matching (#546, audit R13): a Wise GBP credit is matched to a Stripe payout only when the pair is the one answer
// near the arrival (same amount, within 5 days of the payout's expected arrival, no other open payout or unclaimed credit
// of that amount in the window). Stripe's payout.paid and payout.failed are delivered signed to the real Stripe webhook
// (/t/event); each case uses an amount no other row has.
S = 'Cash matching';
{
  const spo = (id) => sql('SELECT id, status, wise_credit, arrival_date FROM stripe_payouts WHERE id = ?', [id]).then((r) => r[0]);
  const cred = (id) => sql('SELECT id, payout_id, settlement FROM wise_credits WHERE id = ?', [id]).then((r) => r[0]);
  // the webhook answers once the event is stored and handles it just after (stripe_events.processed_at): each delivery
  // is waited for until it is processed, so the next step sees its effect
  const stripeEv = async (type, o) => {
    const id = 'evt_paytest_' + rid(10);
    const r = (await t('POST', 'event', { event: { id, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { object: 'payout', currency: 'gbp', status: type === 'payout.paid' ? 'paid' : 'failed', ...o } } } })).json;
    const done = await waitFor(async () => (await sql('SELECT processed_at FROM stripe_events WHERE id = ?', [id]))[0]?.processed_at, 20000, 300);
    return { ...r, processed: !!done };
  };
  const paid = (amount, arrivalDays = 0) => { const id = 'po_paytest_' + rid(8); return stripeEv('payout.paid', { id, amount, arrival_date: Math.floor((Date.now() + arrivalDays * 86400000) / 1000) }).then((r) => ({ id, r })); };
  const credit = async (pence) => { const d = 'paytest-' + rid(8); const r = await ev({ event: balEv({ amount: pence / 100 }), delivery: d }); return { id: d, r }; };
  const amt = () => 600000 + Math.floor(Math.random() * 300000);   // £6,000 to £9,000 and odd pence: no other row has it
  const tidy = [];
  // M1 one payout and one credit of its amount near the arrival: matched
  const a1 = amt(), p1 = await paid(a1), c1m = await credit(a1), sp1 = await spo(p1.id), cr1 = await cred(c1m.id);
  check(S, 'M1 (#546) a credit with exactly one open payout of its amount near the arrival (and no other credit) is matched: payout arrived, credit claimed',
    p1.r?.status === 200 && p1.r?.processed && c1m.r?.json?.balance === 'matched' && sp1?.status === 'arrived' && sp1.wise_credit === c1m.id && cr1?.payout_id === p1.id, { webhook: p1.r?.status, credit: c1m.r?.json, payout: sp1, stored: cr1 });
  // M2 the credit first, then the payout (webhooks are not ordered): matched when the payout arrives
  const a2 = amt(), c2m = await credit(a2), p2 = await paid(a2), sp2 = await spo(p2.id), cr2 = await cred(c2m.id);
  check(S, 'M2 (#546) a credit that lands before Stripe\'s payout.paid is left unmatched, then matched when the payout of its amount is reported',
    c2m.r?.json?.balance === 'unmatched' && sp2?.status === 'arrived' && sp2.wise_credit === c2m.id && cr2?.payout_id === p2.id, { credit: c2m.r?.json, payout: sp2, stored: cr2 });
  // M3 two open payouts of the same amount: a credit of that amount is not matched to either
  const a3 = amt(), p3a = await paid(a3), p3b = await paid(a3), c3m = await credit(a3), s3 = [await spo(p3a.id), await spo(p3b.id)], cr3 = await cred(c3m.id);
  check(S, 'M3 (#546) two open payouts of the same amount near the arrival: a credit of that amount is matched to neither (left for an admin); both stay in transit',
    c3m.r?.json?.balance === 'unmatched' && s3.every((x) => x?.status === 'paid' && !x.wise_credit) && !cr3?.payout_id, { credit: c3m.r?.json, payouts: s3, stored: cr3 });
  tidy.push(p3a, p3b);
  // M4 a payout expected 10 days ago: a credit of its amount today is outside the 5-day window (an owner's top-up, say)
  const a4 = amt(), p4 = await paid(a4, -10), c4m = await credit(a4), sp4 = await spo(p4.id), cr4 = await cred(c4m.id);
  check(S, 'M4 (#546) a credit of the same amount 10 days from the payout\'s expected arrival is not taken for it (outside the 5-day window)',
    c4m.r?.json?.balance === 'unmatched' && sp4?.status === 'paid' && !sp4.wise_credit && !cr4?.payout_id, { credit: c4m.r?.json, payout: sp4, stored: cr4 });
  tidy.push(p4);
  // M5 two unclaimed credits of the same amount, then one payout: matched to neither
  const a5 = amt(), c5a = await credit(a5), c5b = await credit(a5), p5 = await paid(a5), sp5 = await spo(p5.id), cr5 = [await cred(c5a.id), await cred(c5b.id)];
  check(S, 'M5 (#546) two unclaimed credits of the same amount, then one payout of it: the payout is matched to neither',
    [c5a, c5b].every((x) => x.r?.json?.balance === 'unmatched') && sp5?.status === 'paid' && !sp5.wise_credit && cr5.every((x) => !x?.payout_id), { payout: sp5, credits: cr5 });
  tidy.push(p5);
  // M6 a run of the cash job (reconcileCash first retries open matches) still matches none of the ambiguous ones
  const jr = await job('cash in transit');
  const s6 = await Promise.all(tidy.map((x) => spo(x.id)));
  check(S, 'M6 (#546) the reconcile job\'s retry of open matches leaves the ambiguous and out-of-window payouts unmatched', !jr?.error && s6.every((x) => x?.status === 'paid' && !x.wise_credit), { run: jr?.result ?? jr, payouts: s6.map((x) => [x?.id, x?.status]) });
  // the payouts left in transit are failed (payout.failed), so no late-payout alert is made for them later
  for (const x of tidy) { const { amount } = (await sql('SELECT amount FROM stripe_payouts WHERE id = ?', [x.id]))[0]; await stripeEv('payout.failed', { id: x.id, amount }); }
  const left = await Promise.all(tidy.map((x) => spo(x.id)));
  note(S, `M3-M5 payouts closed with payout.failed after the cases: ${left.map((x) => x?.status).join(', ')}`);
}

// odd bodies
S = 'Wise webhook';
const o1 = await ev({ raw: 'not json' }), o2 = await ev({ raw: '{}' }), o3 = await ev({ event: event('transfers#state-change', {}) });
check(S, 'V11 a signed body that is empty or names no transfer (Wise\'s test notification) is answered 200 and ignored', o2.status === 200 && o3.status === 200, [o2.json, o3.json]);
if (o1.status >= 500) finding(S, `a correctly signed body that is not JSON makes the route fail with HTTP ${o1.status} (Wise would retry it); answering 400 would be cleaner`);
else check(S, 'V12 (F2) a signed body that is not JSON is refused with 400 (bad body), so Wise does not retry it', o1.status === 400, [o1.status, o1.json]);

await sleep(2000);
note(S, `creator ${cr.id}, admin ${admin.id}`);
done();
