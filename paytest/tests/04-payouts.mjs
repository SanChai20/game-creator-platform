// Withdrawals through the Wise sandbox: the platform's real routes, Wise's real answers, Wise's real webhooks.
// What a fundable Wise profile is needed for (the funding call itself, sent, delivered, returned) is in 06-payout-transfer.mjs.
import { t, user, as, sale, sql, state, job, wise, settings, purchaseOf, sum, waitFor, sleep, rid, check, note, finding, done } from './lib.mjs';

const S0 = await settings();
const num = (k, d) => Number(S0[k] ?? d);
const MIN = num('payout_min_cents', 10000), RESERVE = num('new_creator_reserve_percent', 10);
const admin = await user('admin');
const setting = async (patch) => { const r = await admin.put('/api/admin/settings', patch); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); await sleep(16000); };   // settings are cached 15 s per isolate
// a legal name Wise accepts (letters only), different for every creator: Wise returns the same recipient for the same name and account
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const ACCOUNTS = [['231470', '28821822'], ['200000', '55779911'], ['404784', '70872490']];
const details = (i = 0) => ({ legalType: 'PRIVATE', sortCode: ACCOUNTS[i][0], accountNumber: ACCOUNTS[i][1] });
const checks = (id, body) => admin.post(`/api/admin/payouts/profiles/${id}/checks`, body);
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const ledger = (id) => sql('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ? ORDER BY id', [id]);
const journal = (id) => sql('SELECT kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', [id]);
const balanced = (rows) => { const by = {}; for (const r of rows) by[r.kind] = (by[r.kind] || 0) + r.amount; return rows.length > 0 && Object.values(by).every((v) => v === 0); };
const jf = (rows) => rows.map((r) => `${r.kind}/${r.account}:${r.amount}`).join(' ');
const lf = (rows) => rows.map((r) => `${r.kind}:${r.amount_cents}`);
const bal = async (id) => (await state({ creator: id })).balance;
// the scheduled run (every minute) and this one share a lease: a run that found it taken did nothing, so it is asked again
const run = async () => { for (let i = 0; ; i++) { const r = (await job('payouts')).result; if (!r?.locked || i >= 15) return r; await sleep(4000); } };

/** A creator with two-factor sign-in, an approved payout profile and n matured sales of £80 (6800p each). */
async function creator(n = 2, o = {}) {
  const cr = await user('creator', { two_factor: o.two_factor !== false, games: { H: 8000 }, legal_name: o.legal_name || legal(), ...o });
  if (n) {
    const xs = await Promise.all(Array.from({ length: n }, () => sale(cr.games.H)));
    // #533: a sale is written with a "risk check pending" hold that its risk check then clears; the fixture waits for it
    for (const x of xs) if (!x.paid || !(await waitFor(async () => { const p = await purchaseOf(x.order.id); return p && p.risk_hold !== 'risk check pending' ? p : null; }, 30000, 1000))) throw new Error('fixture sale failed: ' + JSON.stringify(x.pay).slice(0, 200));
    cr.sales = xs;
    await t('POST', 'mature', { creator: cr.id });
  }
  return cr;
}
/** Links a GBP account and completes the checks the sandbox recipient needs (it always lands on the fallback check). */
async function linked(cr, i = 0, first = true) {
  const b = await cr.put('/api/console/payout-recipient', { type: 'sort_code', details: details(i) });
  if (b.status !== 200) throw new Error('bind failed: ' + b.text.slice(0, 300));
  await checks(cr.id, { tier2: { status: 'approved', ref: 'paytest' } });
  const f = await checks(cr.id, { fallback_doc: true, ...(first ? { first_payout: true } : {}) });
  if (f.status !== 200) throw new Error('checks failed: ' + f.text.slice(0, 300));
  return b.json.profile;
}
const request = (cr, amount) => cr.post('/api/console/payouts', { amount_pence: amount });
const authorize = (cr, id, h) => cr.post(`/api/console/payouts/${id}/authorize`, {}, h);

// ---- before an account is linked ------------------------------------------------------------------------------------
let S = 'Payout account';
const c0 = await creator(2, { two_factor: false });
const b0 = await bal(c0.id);
check(S, 'K1 two sales of £80 at 15% give the creator 2 x 6800p, all available once matured', b0.total === 13600 && b0.available === 13600, b0);
const req0 = await c0.get('/api/console/payout-requirements');
const types0 = (req0.json?.types || []).map((x) => x.type);
check(S, 'K2 the payout account form comes from Wise\'s live requirements for the creator\'s currency', req0.status === 200 && req0.json.currency === 'GBP' && types0.includes('sort_code') && !types0.some((x) => /alipay/i.test(x)), { currency: req0.json?.currency, holder_is_legal_name: req0.json?.holder === c0.name || !!req0.json?.holder, types: types0 });
// F9 (owner's decision 2026-12-12): Wise's email recipient type is removed completely
check(S, 'K2b (F9) the form offers no "email" recipient type (Wise offers one for every currency; the platform drops it)', req0.status === 200 && !types0.some((x) => String(x).toLowerCase() === 'email'), { types: types0 });
// Individual-only lockdown (owner's decision 2026-12-16): hide legalType and drop business-only types
check(S, 'K2d the form hides legalType and offers no business-only recipient type', req0.status === 200 && !types0.some((x) => /business/i.test(String(x))) && !(req0.json?.types || []).some((y) => (y.fields || []).some((f) => String(f.key).toLowerCase() === 'legaltype')), { types: types0 });
const nb = await c0.put('/api/console/payout-recipient', { type: 'sort_code', details: details(0) });
check(S, 'K3 linking a payout account without two-factor sign-in is refused', nb.status === 403 && nb.json?.code === 'mfa_setup_required', [nb.status, nb.json?.code]);
const nr = await request(c0, MIN);
check(S, 'K4 a withdrawal without a linked account is refused', nr.status === 409 && nr.json?.code === 'recipient_required', [nr.status, nr.json?.code]);
const cu = await user('creator', { two_factor: true, games: { H: 8000 }, approve: false, legal_name: legal() });
const ru = await cu.get('/api/console/payout-requirements');
check(S, 'K5 a creator whose identity and tax review is not approved cannot link an account', ru.status === 409 && ru.json?.code === 'payout_review_pending', [ru.status, ru.json?.code]);

// ---- linking ------------------------------------------------------------------------------------------------------
const c1 = await creator(2);
const biz = await c1.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'BUSINESS', sortCode: ACCOUNTS[0][0], accountNumber: ACCOUNTS[0][1] } });
check(S, 'K2e linking a BUSINESS legalType account is refused (400 personal_account_only) before any Wise call', biz.status === 400 && biz.json?.code === 'personal_account_only', [biz.status, biz.json?.code]);
const bad = await c1.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '000000', accountNumber: '1' } });
const pBad = (await sql('SELECT wise_recipient_id FROM payout_profiles WHERE user_id = ?', [c1.id]))[0];
check(S, 'K6 account details Wise rejects are refused with Wise\'s field errors and nothing is saved', bad.status >= 400 && bad.status < 500 && !pBad.wise_recipient_id, [bad.status, bad.json?.code, JSON.stringify(bad.json?.fields || bad.json?.error).slice(0, 200)]);
// F9: a hand-built bind of the email type is refused before any Wise call (no quote, no recipient made at Wise)
{
  const em = { legalType: 'PRIVATE', email: `pt-${rid(4)}@example.com` };
  const viaRoute = await c1.put('/api/console/payout-recipient', { type: 'email', details: em });
  const viaFn = (await t('POST', 'payout', { user: c1.id, action: 'bind', type: 'email', details: em, wise: { quote: 'lower:0@always', createRecipient: 'verify:NONE:NONE@always' } })).json;
  const name = (await sql('SELECT legal_name, wise_recipient_id FROM payout_profiles WHERE user_id = ?', [c1.id]))[0];
  const atWise = ((await wise('GET', `/v2/accounts?profileId=${Number((await t('GET', 'env')).json?.wise?.profile)}&currency=GBP&size=100`)).json?.content || []).filter((a) => a.name?.fullName === name?.legal_name);
  check(S, 'K2c (F9) linking an "email" account, through the route or the platform\'s own function, is refused with a 4xx before any Wise call: no quote or recipient call, nothing saved, no recipient in this name at Wise',
    viaRoute.status >= 400 && viaRoute.status < 500 && viaFn?.ok === false && viaFn.status >= 400 && viaFn.status < 500 && (viaFn.faults || []).length === 0 && !name?.wise_recipient_id && atWise.length === 0,
    { route: [viaRoute.status, viaRoute.json?.code], fn: [viaFn?.status, viaFn?.code], wise_calls: viaFn?.faults, saved: name?.wise_recipient_id || null, at_wise_in_this_name: atWise.length });
}
const b1 = await c1.put('/api/console/payout-recipient', { type: 'sort_code', details: details(0) });
const prof1 = b1.json?.profile || {};
const dbProf1 = (await sql('SELECT wise_recipient_id, recipient_hash, verification_outcome FROM payout_profiles WHERE user_id = ?', [c1.id]))[0] || {};
const wr1 = dbProf1.wise_recipient_id ? (await wise('GET', '/v2/accounts/' + dbProf1.wise_recipient_id)).json : null;
check(S, 'K7 a valid account is created at Wise in the creator\'s legal name', b1.status === 200 && !!wr1 && wr1.active === true && wr1.name?.fullName === prof1.legal_name && wr1.currency === 'GBP' && prof1.wise_recipient_id === undefined && prof1.recipient_hash === undefined, { status: b1.status, recipient: dbProf1.wise_recipient_id, wise_name_matches: wr1?.name?.fullName === prof1.legal_name, type: wr1?.type });
const stored = JSON.stringify([await sql('SELECT * FROM payout_profiles WHERE user_id = ?', [c1.id]), await sql('SELECT * FROM payout_recipients WHERE user_id = ?', [c1.id])]);
check(S, 'K8 the platform keeps only Wise\'s recipient id and the last digits, never the account number', !stored.includes(ACCOUNTS[0][1]) && !stored.includes(ACCOUNTS[0][0]) && prof1.recipient_last4 === ACCOUNTS[0][1].slice(-4), { last4: prof1.recipient_last4, summary: prof1.recipient_summary });
check(S, 'K9 Wise gave no name-check result in the sandbox, so the account waits for the fallback check', prof1.verification_status === 'fallback', { verification_status: prof1.verification_status, outcome: dbProf1.verification_outcome ?? null });
const rr = await request(c1, MIN);
check(S, 'K10 no withdrawal while the account check is open', rr.status === 409 && rr.json?.code === 'recipient_review', [rr.status, rr.json?.code]);
const notAdmin = await c1.post(`/api/admin/payouts/profiles/${c1.id}/checks`, { fallback_doc: true });
check(S, 'K11 a creator cannot record their own checks (admin route)', notAdmin.status === 403 || notAdmin.status === 404, notAdmin.status);
const early = await checks(c1.id, { fallback_doc: true });
check(S, 'K12 the fallback check cannot pass before the document and selfie check', early.status === 409 && early.json?.code === 'identity_check', [early.status, early.json?.code]);
await checks(c1.id, { tier2: { status: 'approved', ref: 'paytest' } });
const fb = await checks(c1.id, { fallback_doc: true });
check(S, 'K13 with the identity check passed and the bank document reviewed, the account is cleared', fb.status === 200 && fb.json?.profile?.verification_status === 'fallback_passed' && !!fb.json?.profile?.fallback_doc_reviewed_by, { status: fb.status, verification_status: fb.json?.profile?.verification_status });

// ---- asking for a withdrawal ----------------------------------------------------------------------------------------
S = 'Withdrawal';
const reserve = Math.round(13600 * RESERVE / 100), can = 13600 - reserve;
const low = await request(c1, MIN - 1), high = await request(c1, can + 1);
check(S, `Q1 the amount must be between the minimum (${MIN}p) and what can be withdrawn`, low.status === 400 && low.json?.code === 'payout_amount' && high.status === 400 && high.json?.code === 'payout_amount', { below: [low.status, low.json?.code], above: [high.status, high.json?.code, high.json?.hint] });
const q1 = await request(c1, MIN), quote = q1.json?.quote || {};
check(S, `Q2 a new creator keeps a ${RESERVE}% reserve: of 13600p, ${reserve}p stays and ${can}p can be withdrawn`, q1.status === 200 && q1.json.balance?.reserve === reserve && q1.json.balance?.withdrawable === can, { reserve: q1.json?.balance?.reserve, withdrawable: q1.json?.balance?.withdrawable });
check(S, 'Q3 the quote shows what arrives and that HearthCade pays Wise\'s fee: GBP to GBP, the creator receives exactly what they asked for', quote.status === 'quoted' && quote.amount_pence === MIN && quote.net_pence === MIN && quote.withholding_pence === 0 && quote.receive_currency === 'GBP' && quote.estimated_receipt === MIN && quote.quote_expires_at > Date.now(), quote);
check(S, 'Q4 nothing is reserved by a quote', (await ledger(quote.id)).length === 0 && (await bal(c1.id)).available === 13600);
const dup = await request(c1, MIN);
check(S, 'Q5 a second withdrawal while one is open is refused', dup.status === 409 && dup.json?.code === 'payout_open', [dup.status, dup.json?.code]);
const other = await authorize(cu, quote.id);
check(S, 'Q6 another account (with its own second factor) cannot authorise this withdrawal', other.status === 404 && (await payout(quote.id)).status === 'quoted', [other.status, other.json?.code]);
const cq = await c1.post(`/api/console/payouts/${quote.id}/cancel`, {});
check(S, 'Q7 the creator cancels the quote: closed, nothing booked', cq.status === 200 && (await payout(quote.id)).status === 'canceled' && (await ledger(quote.id)).length === 0, [cq.status, (await payout(quote.id)).note]);

// stale second factor
const q2 = (await request(c1, MIN)).json?.quote;
await sql('UPDATE sessions SET mfa_at = mfa_at - 660000 WHERE user_id = ?', [c1.id], true);
const stale = await authorize(c1, q2.id);
check(S, 'Q8 authorising needs a second factor from the last ten minutes', stale.status === 403 && stale.json?.code === 'mfa_required', [stale.status, stale.json?.code]);
// ten authorisations at once (a new sign-in with a fresh second factor)
await authorize(c1, 'po_none', { 'x-paytest-fresh': '1' });
const many = await Promise.all(Array.from({ length: 10 }, () => authorize(c1, q2.id)));
const l2 = await ledger(q2.id), j2 = await journal(q2.id), b2 = await bal(c1.id);
check(S, 'Q9 ten authorisations at once reserve the amount exactly once', many.filter((r) => r.status === 200 && r.json?.authorized).length >= 1 && l2.length === 1 && l2[0].kind === 'payout' && l2[0].amount_cents === -MIN, { answers: many.map((r) => r.status).join(','), ledger: lf(l2) });
check(S, 'Q10 the reservation is in the books: creator payable down, payout payable up, balanced', balanced(j2) && j2.some((x) => x.account === 'creator_payable' && x.amount === MIN) && j2.some((x) => x.account === 'payout_payable' && x.amount === -MIN) && j2.length === 2, jf(j2));
check(S, 'Q11 the creator\'s balance shows the reservation', b2.total === 13600 - MIN && b2.reserved === MIN && b2.available === 13600 - MIN, b2);
const again = await authorize(c1, q2.id);
check(S, 'Q12 an authorised withdrawal cannot be authorised again', again.status === 404, [again.status, again.json?.code]);
const cc = await c1.post(`/api/console/payouts/${q2.id}/cancel`, {});
const l2c = await ledger(q2.id), j2c = await journal(q2.id), b2c = await bal(c1.id);
check(S, 'Q13 cancelled before it is sent: the amount comes back once, books balanced, balance as before', cc.status === 200 && sum(l2c) === 0 && l2c.length === 2 && balanced(j2c) && b2c.total === 13600 && b2c.available === 13600 && b2c.reserved === 0, { ledger: lf(l2c), journal: jf(j2c), balance: b2c });
const cc2 = await c1.post(`/api/console/payouts/${q2.id}/cancel`, {});
check(S, 'Q14 cancelling again changes nothing', cc2.status === 409 && (await ledger(q2.id)).length === 2, [cc2.status, cc2.json?.code]);

// ---- the payout run -------------------------------------------------------------------------------------------------
S = 'Payout run';
const q3 = (await request(c1, MIN)).json?.quote;
const a3 = await authorize(c1, q3.id);
let r3 = await run(), p3 = await payout(q3.id);
check(S, 'U1 a creator\'s first withdrawal waits for the owner\'s review (payout_first_review is on); nothing is sent to Wise', a3.status === 200 && p3.status === 'held' && p3.hold_reason === 'first_payout_review' && !p3.wise_transfer_id && !p3.action_due_at, { run: r3, status: p3.status, hold_reason: p3.hold_reason });
await checks(c1.id, { first_payout: true });
r3 = await run(); p3 = await payout(q3.id);
const tr3 = p3.wise_transfer_id ? (await wise('GET', '/v1/transfers/' + p3.wise_transfer_id)).json : null;
check(S, 'U2 once reviewed, the run creates the transfer at Wise for the authorised quote, recipient and amount', !!tr3 && String(tr3.targetAccount) === String(p3.recipient_id) && tr3.quoteUuid === p3.quote_id && tr3.customerTransactionId === p3.customer_transaction_id && Math.round(tr3.targetValue * 100) === MIN && tr3.targetCurrency === 'GBP' && tr3.reference === 'HearthCade' && Number(tr3.business) === Number(num('x', 0) || tr3.business), tr3 && { run: r3, transfer: tr3.id, status: tr3.status, target: tr3.targetValue, reference: tr3.reference, same_customer_transaction_id: tr3.customerTransactionId === p3.customer_transaction_id });
const ev3 = await waitFor(async () => { const e = await sql('SELECT state, event_type, processed_at FROM wise_events WHERE transfer_id = ? ORDER BY received_at', [String(p3.wise_transfer_id)]); return e.length ? e : null; }, 30000, 2000);
check(S, 'U3 Wise\'s own webhook for the new transfer arrived, passed the signature check against Wise\'s key and was stored', !!ev3 && ev3[0].event_type === 'transfers#state-change' && ev3[0].state === 'incoming_payment_waiting', ev3);
const funded = !!p3.funded_at;
if (!funded) {
  check(S, 'U4 Wise refuses the funding call for this sandbox profile: the withdrawal stays reserved in "funding", is not given back and not marked sent', p3.status === 'funding' && !p3.funded_at && sum(await ledger(q3.id)) === -MIN && tr3?.status === 'incoming_payment_waiting', { run: r3, status: p3.status, hold_reason: p3.hold_reason, wise: tr3?.status });
  if (!p3.alerted_reason && !p3.action_due_at) finding(S, `Wise refused the funding call (HTTP 403, hold_reason "${p3.hold_reason}"): the withdrawal stays in "funding" and is retried on every run, with no alert to the owner and no deadline (alerted_reason and action_due_at are empty)`);
} else {
  const j3f = await journal(q3.id), debit = p3.source_debit_pence, fee = debit - MIN;
  check(S, 'U4 the run funds the transfer from the GBP balance once and books it: payout payable cleared, Wise\'s fee as an expense, Wise cash down by what Wise debits, balanced', p3.status === 'funding' && balanced(j3f) && j3f.some((x) => x.kind === 'payout_funded' && x.account === 'wise_cash' && x.amount === -debit) && j3f.some((x) => x.kind === 'payout_funded' && x.account === 'payout_payable' && x.amount === MIN) && (fee === 0 || j3f.some((x) => x.account === 'provider_expense' && x.amount === fee)), { run: r3, status: p3.status, wise_fee: fee, journal: jf(j3f) });
}
const r3b = await run(), r3c = await run();
// every page of the profile's transfers since yesterday (the sandbox profile makes well over 50 a day: one page missed it)
const list3 = [];
for (let offset = 0; offset < 5000; offset += 100) {
  const page = (await wise('GET', `/v1/transfers?profile=${tr3?.business}&limit=100&offset=${offset}&createdDateStart=${new Date(Date.now() - 86400000).toISOString().slice(0, 10)}`)).json;
  if (!Array.isArray(page)) { list3.push(page); break; }
  list3.push(...page);
  if (page.length < 100) break;
}
check(S, 'U5 two more runs make no second transfer for the same withdrawal', !r3b?.locked && !r3c?.locked && Array.isArray(list3) && list3.filter((x) => x.customerTransactionId === p3.customer_transaction_id).length === 1 && (await payout(q3.id)).attempts === 1, { runs: [r3b, r3c], transfers_for_this_withdrawal: Array.isArray(list3) ? list3.filter((x) => x.customerTransactionId === p3.customer_transaction_id).length : list3 });
const cl = await c1.post(`/api/console/payouts/${q3.id}/cancel`, {});
check(S, 'U6 a withdrawal that has a transfer at Wise can no longer be cancelled by the creator', cl.status === 409 && cl.json?.code === 'payout_locked' && (await payout(q3.id)).status === 'funding', [cl.status, cl.json?.code]);
const nxt = await request(c1, MIN);
check(S, 'U7 no second withdrawal while this one is on its way', nxt.status === 409 && ['payout_open', 'payout_below_minimum'].includes(nxt.json?.code), [nxt.status, nxt.json?.code]);
if (!funded) {
  // the sandbox can move an unfunded transfer to "processing": the platform sees it only from Wise's own record
  const sim = await wise('GET', `/v1/simulation/transfers/${p3.wise_transfer_id}/processing`);
  const p3p = await waitFor(async () => { const p = await payout(q3.id); return p.funded_at ? p : null; }, 40000, 3000);
  const j3 = await journal(q3.id);
  check(S, 'U8 when Wise\'s record shows the transfer is being processed, the platform books it as funded once: payout payable cleared against Wise cash, balanced', sim.status === 200 && !!p3p && p3p.wise_status === 'processing' && balanced(j3) && j3.filter((x) => x.kind === 'payout_funded').length === 2 && j3.some((x) => x.kind === 'payout_funded' && x.account === 'wise_cash' && x.amount === -MIN), { simulate: sim.status, status: p3p?.status, wise_status: p3p?.wise_status, journal: jf(j3) });
  await run();
  check(S, 'U9 a later run does not book the funding twice', (await journal(q3.id)).filter((x) => x.kind === 'payout_funded').length === 2);
}
if (funded) {
  // Wise's sandbox moves a funded transfer on only when asked to, at least 5 seconds apart
  for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) { await wise('GET', `/v1/simulation/transfers/${p3.wise_transfer_id}/${st}`); await sleep(6500); }
  let sent = await waitFor(async () => { const p = await payout(q3.id); return p.status === 'sent' ? p : null; }, 20000, 3000);
  const byWebhook = !!sent;
  if (!sent) { await run(); sent = await payout(q3.id); }
  const b3 = await bal(c1.id);
  check(S, 'U8 when Wise reports the transfer sent, the withdrawal is marked sent with the amount Wise sent, and the reservation is over', sent.status === 'sent' && !!sent.sent_at && sent.target_sent === MIN && sent.wise_status === 'outgoing_payment_sent' && b3.reserved === 0 && b3.total === 13600 - MIN, { status: sent.status, target_sent: sent.target_sent, by: byWebhook ? 'Wise webhook' : 'payout run', balance: b3 });
  check(S, 'U9 the funding was booked exactly once along the way', (await journal(q3.id)).filter((x) => x.kind === 'payout_funded' && x.account === 'wise_cash').length === 1 && balanced(await journal(q3.id)));
}

// ---- a refund between authorisation and sending ---------------------------------------------------------------------
S = 'Payout holds';
const c2 = await creator(2); await linked(c2, 1);
const q4 = (await request(c2, MIN)).json?.quote; await authorize(c2, q4.id);
const pur = await purchaseOf(c2.sales[0].order.id);
const rf = await admin.post(`/api/admin/purchases/${pur.id}/refund`, {});
const r4 = await run(), p4 = await payout(q4.id), l4 = await ledger(q4.id), b4 = await bal(c2.id);
check(S, 'H1 a sale refunded after the authorisation: the withdrawal no longer stands on cleared earnings, so it is stopped before anything is sent and its amount returned', rf.status === 200 && p4.status === 'canceled' && !p4.wise_transfer_id && sum(l4) === 0 && balanced(await journal(q4.id)) && b4.total === 6800, { refund: rf.status, run: r4, status: p4.status, note: p4.note, ledger: lf(l4), balance: b4 });

// payouts switched off
const c3 = await creator(2); await linked(c3, 2);
// From here to H11 the suite holds the payouts lease and hands it to each of its own runs (as 08 does), so the scheduled
// run (every minute) cannot fund or create a transfer for the staged withdrawal between steps (or during H2's 16s settings wait)
const HL = 'paytest-04-h-' + rid(4);
const takeLease = async () => { for (let i = 0; i < 90; i++) { if ((await t('POST', 'lease', { action: 'take', holder: HL, ms: 300000 })).json?.held) return; await sleep(2000); } throw new Error('could not take the payouts lease in 3 minutes'); };
const hrun = async () => { await takeLease(); return (await t('POST', 'job', { job: 'payouts', unhold: HL, rehold: { holder: HL, ms: 300000 } })).json?.result; };
await takeLease();
const q5 = (await request(c3, MIN)).json?.quote; await authorize(c3, q5.id);
await setting({ payouts_enabled: false });
try {
  const off = await request(c0, MIN), r5 = await hrun(), p5 = await payout(q5.id);
  check(S, 'H2 with payouts switched off, new requests are refused and the run sends nothing', off.status === 409 && off.json?.code === 'payouts_off' && p5.status === 'authorized' && !p5.wise_transfer_id, { request: [off.status, off.json?.code], run: r5, status: p5.status });
} finally {
  await setting({ payouts_enabled: true });
}

// not enough cash at Wise above the reserve floor
const floor0 = num('payout_reserve_floor_cents', 0);
await setting({ payout_reserve_floor_cents: 1000000000 });   // £10 million: more than the sandbox balance
try {
  const r6 = await hrun(), p6 = await payout(q5.id);
  check(S, 'H3 when the Wise balance less the reserve floor cannot cover it, the withdrawal waits (insufficient_cash) with no deadline, and nothing is sent', p6.status === 'held' && p6.hold_reason === 'insufficient_cash' && !p6.wise_transfer_id && !p6.action_due_at, { run: r6, status: p6.status, hold_reason: p6.hold_reason });
} finally {
  await setting({ payout_reserve_floor_cents: floor0 });
}

// the sign-in email changed
await sql('UPDATE users SET email_changed_at = ? WHERE id = ?', [Date.now(), c3.id], true);
const r7 = await hrun(), p7 = await payout(q5.id);
check(S, 'H4 after the sign-in email changed, an authorised withdrawal waits 48 hours (email_change_hold)', p7.status === 'held' && p7.hold_reason === 'email_change_hold' && !p7.wise_transfer_id, { run: r7, hold_reason: p7.hold_reason });
await sql('UPDATE users SET email_changed_at = ? WHERE id = ?', [Date.now() - 49 * 3600000, c3.id], true);

// the identity check is asked for again
await checks(c3.id, { tier2: { status: 'required' } });
const r8 = await hrun(), p8 = await payout(q5.id);
check(S, 'H5 when the identity check is required again, the withdrawal waits (identity_check) and the creator gets a deadline', p8.status === 'held' && p8.hold_reason === 'identity_check' && p8.action_due_at > Date.now(), { run: r8, hold_reason: p8.hold_reason, due_in_days: p8.action_due_at ? Math.round((p8.action_due_at - Date.now()) / 86400000) : null });
await checks(c3.id, { tier2: { status: 'approved', ref: 'paytest' } });

// the payout account is changed while a withdrawal waits
const ch = await c3.put('/api/console/payout-recipient', { type: 'sort_code', details: details(0) }, { 'x-paytest-fresh': '1' });
const prof3 = ch.json?.profile || {};
const dbProf3 = (await sql('SELECT wise_recipient_id FROM payout_profiles WHERE user_id = ?', [c3.id]))[0] || {};
const r9 = await hrun(), p9 = await payout(q5.id);
check(S, 'H6 a changed payout account can be used only after 48 hours, and its checks start again', ch.status === 200 && prof3.recipient_usable_at > Date.now() + 47 * 3600000 && prof3.verification_status === 'fallback' && !!dbProf3.wise_recipient_id && String(dbProf3.wise_recipient_id) !== String(p9.recipient_id), { usable_in_hours: Math.round((prof3.recipient_usable_at - Date.now()) / 3600000), verification_status: prof3.verification_status });
check(S, 'H7 the withdrawal authorised for the old account is not sent to the new one: it waits (recipient_changed)', p9.status === 'held' && p9.hold_reason === 'recipient_changed' && !p9.wise_transfer_id, { run: r9, hold_reason: p9.hold_reason });
const oldRec = (await sql('SELECT replaced_at, deactivated_at FROM payout_recipients WHERE id = ?', [String(p9.recipient_id)]))[0];
check(S, 'H8 the old account is kept while a withdrawal still names it', !!oldRec?.replaced_at && !oldRec?.deactivated_at && (await wise('GET', '/v2/accounts/' + p9.recipient_id)).json?.active === true, oldRec);
const nw = await request(c3, MIN);
check(S, 'H9 a new withdrawal is refused while one is open', nw.status === 409, [nw.status, nw.json?.code]);
// the deadline passes: cancelled and returned
await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, q5.id], true);
const r10 = await hrun(), p10 = await payout(q5.id), l10 = await ledger(q5.id);
check(S, 'H10 when the creator\'s step is not taken in time, the unsent withdrawal is cancelled and its amount returned once', p10.status === 'canceled' && sum(l10) === 0 && l10.length === 2 && balanced(await journal(q5.id)), { run: r10, note: p10.note, ledger: lf(l10) });
await hrun();
await t('POST', 'lease', { action: 'drop', holder: HL });
const oldRec2 = (await sql('SELECT deactivated_at FROM payout_recipients WHERE id = ?', [String(p9.recipient_id)]))[0];
check(S, 'H11 once nothing uses it, the replaced account is deactivated at Wise', !!oldRec2?.deactivated_at && (await wise('GET', '/v2/accounts/' + p9.recipient_id)).json?.active === false, oldRec2);
const hold = await request(c3, MIN);
check(S, 'H12 a withdrawal to the changed account is refused until the wait is over', hold.status === 409 && hold.json?.code === 'payout_account_hold', [hold.status, hold.json?.code]);

// an established creator has no new-creator reserve
await sql("UPDATE creator_ledger SET created_at = created_at - 100 * 86400000 WHERE user_id = ? AND kind = 'sale'", [c0.id], true);
const eNew = (await c2.get('/api/console/earnings?summary=1')).json, eOld = (await c0.get('/api/console/earnings?summary=1')).json;
const pick = (e) => e?.payouts?.balance || e?.balance || e?.payout?.balance || null;
check(S, 'H13 the earnings page shows the reserve: a new creator keeps 10% of recent sales, one whose first sale is older than the new-creator period keeps none', pick(eNew)?.reserve === Math.round(6800 * RESERVE / 100) && pick(eOld)?.reserve === 0 && pick(eOld)?.withdrawable === 13600, { new_creator: pick(eNew), established: pick(eOld), keys: Object.keys(eOld || {}) });

// ---- #531 (audit R07/E10): the new-creator reserve is kept at authorisation, as at the request --------------------
S = 'Reserve';
const c5 = await creator(2); await linked(c5, 2);
const adj5 = (amount) => admin.post(`/api/admin/payouts/adjust/${c5.id}`, { amount, note: 'paytest N1 (#531)', key: 'pt-n1-' + rid(4) });
const w50 = (await state({ creator: c5.id })).withdrawable;
const q51 = (await request(c5, w50.available)).json?.quote;
const a51 = await adj5('-5.00');
const w51 = (await state({ creator: c5.id })).withdrawable, b51 = await bal(c5.id);
const z51 = await authorize(c5, q51?.id), p51 = await payout(q51?.id);
check(S, `N1 (#531) a new creator asks for all they can withdraw (${w50.available}p, ${w50.reserve}p reserve kept back), then an admin debit of 500p: the amount still fits what is available (${b51.available}p) but not with the reserve (${w51.available}p withdrawable): the authorisation is refused (409 payout_amount), nothing reserved`,
  !!q51 && a51.status === 200 && b51.available >= w50.available && w51.available < w50.available && z51.status === 409 && z51.json?.code === 'payout_amount' && p51.status === 'quoted' && (await ledger(q51.id)).length === 0,
  { withdrawable_before: w50, adjust: a51.status, available_after: b51.available, withdrawable_after: w51, answer: [z51.status, z51.json?.code], status: p51?.status });
await c5.post(`/api/console/payouts/${q51?.id}/cancel`, {});
await adj5('5.00');
const w52 = (await state({ creator: c5.id })).withdrawable;
const q52 = (await request(c5, w52.available)).json?.quote;
// the payouts lease is held from the authorisation to the cancel, so the scheduled run cannot fund this control meanwhile
const H5 = 'paytest-04-' + rid(4);
for (let i = 0; i < 60 && !(await t('POST', 'lease', { action: 'take', holder: H5, ms: 120000 })).json?.held; i++) await sleep(2000);
const z52 = await authorize(c5, q52?.id), l52 = await ledger(q52?.id);
check(S, 'N1b control: with the 500p credited back, the same whole withdrawable amount authorises (reserved once)', !!q52 && w52.available === w50.available && z52.status === 200 && z52.json?.authorized === true && l52.length === 1 && l52[0].amount_cents === -w50.available,
  { withdrawable: w52, answer: [z52.status, z52.json?.authorized], ledger: lf(l52) });
const cn52 = await c5.post(`/api/console/payouts/${q52?.id}/cancel`, {});
await t('POST', 'lease', { action: 'drop', holder: H5 });
note(S, `N1b withdrawal ${q52?.id} cancelled by the creator (${cn52.status}) before any run could fund it; ledger ${lf(await ledger(q52?.id)).join(' ')}`);

await sleep(3000);
const stuck = await sql("SELECT id, state, event_type FROM wise_events WHERE processed_at IS NULL AND received_at < ?", [Date.now() - 120000]);
note(S, `Wise events still waiting after two minutes: ${stuck.length}`);
note(S, `creators: ${[c0, c1, c2, c3, c5].map((c) => c.id).join(', ')}; admin ${admin.id}; first transfer ${p3.wise_transfer_id}`);
done();
