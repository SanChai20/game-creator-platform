// A withdrawal's whole life at Wise, on a sandbox profile that can fund by API: funded, sent, confirmed received,
// bounced back and refunded, a payout failure, and a transfer cancelled at Wise. Wise's own state changes and webhooks only.
import { t, user, sale, sql, state, job, wise, purchaseOf, sum, waitFor, sleep, rid, check, note, finding, notTestable, done } from './lib.mjs';

const admin = await user('admin');
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const ledger = (id) => sql('SELECT kind, amount_cents, note FROM creator_ledger WHERE ref = ? ORDER BY id', [id]);
const journal = (id) => sql('SELECT kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', [id]);
const balanced = (rows) => { const by = {}; for (const r of rows) by[r.kind] = (by[r.kind] || 0) + r.amount; return rows.length > 0 && Object.values(by).every((v) => v === 0); };
const jf = (rows) => rows.map((r) => `${r.kind}/${r.account}:${r.amount}`).join(' ');
const lf = (rows) => rows.map((r) => `${r.kind}:${r.amount_cents}`);
const bal = async (id) => (await state({ creator: id })).balance;
const run = async () => { for (let i = 0; ; i++) { const r = (await job('payouts')).result; if (!r?.locked || i >= 15) return r; await sleep(4000); } };
const events = (id) => sql('SELECT state, event_type, refund_amount, refund_currency, processed_at FROM wise_events WHERE transfer_id = ? ORDER BY received_at', [String(id)]);
const PROFILE = (await t('GET', 'env')).json?.wise?.profile;
const gbpCash = async () => Math.round(((await wise('GET', `/v4/profiles/${PROFILE}/balances?types=STANDARD`)).json || []).find((b) => b.currency === 'GBP')?.amount?.value * 100);
const sim = async (id, st) => { const r = await wise('GET', `/v1/simulation/transfers/${id}/${st}`); await sleep(6500); return r.status; };
/** Waits for the platform to reach a state through Wise's webhook; if it has not, the payout run looks the transfer up. */
async function reach(id, test, ms = 20000) {
  let p = await waitFor(async () => { const x = await payout(id); return test(x) ? x : null; }, ms, 3000), by = 'Wise webhook';
  if (!p) { await run(); p = await payout(id); by = 'payout run'; }
  return { p, by };
}
async function creator(n, i) {
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, legal_name: legal() });
  const xs = await Promise.all(Array.from({ length: n }, () => sale(cr.games.H)));
  for (const x of xs) if (!x.paid || !(await waitFor(() => purchaseOf(x.order.id), 30000, 1000))) throw new Error('fixture sale failed');
  await t('POST', 'mature', { creator: cr.id });
  const acct = [['231470', '28821822'], ['200000', '55779911'], ['404784', '70872490']][i];
  const b = await cr.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: acct[0], accountNumber: acct[1] } });
  if (b.status !== 200) throw new Error('bind failed: ' + b.text.slice(0, 300));
  cr.verification = b.json.profile.verification_status;
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { ...(cr.verification === 'fallback' ? { fallback_doc: true } : {}), first_payout: true });
  return cr;
}
async function withdraw(cr, amount = 10000) {
  const q = (await cr.post('/api/console/payouts', { amount_pence: amount })).json?.quote;
  if (!q?.id) throw new Error('no quote');
  const a = await cr.post(`/api/console/payouts/${q.id}/authorize`, {}, { 'x-paytest-fresh': '1' });
  if (a.status !== 200) throw new Error('authorize failed: ' + a.text.slice(0, 200));
  return q.id;
}

let S = 'Transfer';
const c1 = await creator(2, 0);   // 13600p, 1360p reserve (more sales at once and the risk model holds them: see 08-risk)
const cash0 = await gbpCash();
const id1 = await withdraw(c1);
const r1 = await run(); let p1 = await payout(id1);
const T1 = p1.wise_transfer_id;
if (!T1 || !p1.funded_at) { notTestable(S, `funding by API is refused for this sandbox profile (${p1.status}, ${p1.hold_reason}); the transfer lifecycle needs a profile that can fund`); done(); process.exit(); }
const cash1 = await gbpCash(), j1 = await journal(id1), debit = p1.source_debit_pence, fee = debit - p1.net_pence;
check(S, 'T1 the run creates and funds the transfer: Wise answers COMPLETED and the GBP balance at Wise drops by exactly what was quoted', cash0 - cash1 === debit && p1.status === 'funding' && !p1.hold_reason, { run: r1, wise_balance_before: cash0, after: cash1, debit, wise_fee: fee });
check(S, 'T2 the funding is booked once: payout payable cleared, Wise cash down by the debit, Wise\'s fee (if any) as the platform\'s expense', balanced(j1) && j1.some((x) => x.kind === 'payout_funded' && x.account === 'wise_cash' && x.amount === -debit) && j1.some((x) => x.kind === 'payout_funded' && x.account === 'payout_payable' && x.amount === p1.net_pence) && (fee === 0 || j1.some((x) => x.account === 'provider_expense' && x.amount === fee)), jf(j1));
const r1b = await run(), cash1b = await gbpCash();
check(S, 'T3 another run does not fund it a second time', cash1b === cash1 && (await journal(id1)).length === j1.length, { run: r1b, wise_balance: cash1b });

const s1 = [await sim(T1, 'processing'), await sim(T1, 'funds_converted')];
p1 = await payout(id1);
check(S, 'T4 while Wise is processing the transfer the withdrawal stays "funding" (not sent, not returned)', s1.every((x) => x === 200) && p1.status === 'funding', { simulate: s1, status: p1.status, wise_status: p1.wise_status });
await sim(T1, 'outgoing_payment_sent');
let x = await reach(id1, (p) => p.status === 'sent'); p1 = x.p;
const b1 = await bal(c1.id);
check(S, 'T5 Wise sends the money: the withdrawal is "sent" with the amount Wise sent; the creator\'s balance is down by it and nothing is reserved any more', p1.status === 'sent' && !!p1.sent_at && p1.target_sent === 10000 && b1.total === 13600 - 10000 && b1.reserved === 0, { by: x.by, status: p1.status, target_sent: p1.target_sent, balance: b1 });
await run();   // an event that arrived while a run held the queue is worked on by the next run
const ev1 = await events(T1);
check(S, 'T6 every state change arrived as a webhook from Wise, signed by Wise, and each was processed', ['incoming_payment_waiting', 'processing', 'funds_converted', 'outgoing_payment_sent'].every((st) => ev1.some((e) => e.state === st)) && ev1.every((e) => e.processed_at), ev1.map((e) => `${e.state}${e.processed_at ? '' : ' (waiting)'}`));
const other = await creator(0, 1).catch(() => null);
const cf0 = other ? await other.post(`/api/console/payouts/${id1}/received`, {}) : { status: 0 };
const cf1 = await c1.post(`/api/console/payouts/${id1}/received`, {}), cf2 = await c1.post(`/api/console/payouts/${id1}/received`, {});
p1 = await payout(id1);
check(S, 'T7 the creator confirms the money arrived: "delivered"; only the owner can, and only once', cf0.status !== 200 && cf1.status === 200 && cf2.status === 409 && p1.status === 'delivered' && !!p1.delivered_at, { other_account: cf0.status, first: cf1.status, again: [cf2.status, cf2.json?.code] });

// the bank sends it back after it was delivered
S = 'Returned transfer';
const cash2 = await gbpCash();
await sim(T1, 'bounced_back');
const midP = await payout(id1), midL = await ledger(id1);
check(S, 'R1 a bounce-back alone returns nothing yet: the money is back only when Wise has refunded it', ['delivered', 'sent'].includes(midP.status) && midL.length === 1, { status: midP.status, wise_status: midP.wise_status, hold_reason: midP.hold_reason, ledger: lf(midL) });
// Wise's payout-failure event (the sandbox sends it for a bounced transfer)
const pf = await wise('POST', `/v1/simulation/transfers/${T1}/payout-failure`, { failure_reason_code: 'ACCOUNT_CLOSED' });
await sleep(8000);
const evPf = (await events(T1)).filter((e) => e.event_type === 'transfers#payout-failure');
if (pf.status === 200 && !evPf.length) finding(S, `Wise's real transfers#payout-failure webhook (simulated for transfer ${T1}, reason ${pf.json?.failure_reason_code || 'ACCOUNT_CLOSED'}) is not stored: the route reads data.resource.id, the event carries data.transfer_id. The failure reason is lost`);
else if (pf.status === 200) {
  check(S, 'R2 the payout failure event is stored against the transfer', evPf.length >= 1, evPf);
  // F1 fix: the reason Wise gives is kept on the withdrawal and admins are alerted once
  await waitFor(async () => { const e = (await events(T1)).filter((x) => x.event_type === 'transfers#payout-failure'); if (e.length && e.every((x) => x.processed_at)) return true; await run(); return false; }, 60000, 4000);
  const pfp = await payout(id1), stored = (await sql("SELECT failure_code, failure_description FROM wise_events WHERE transfer_id = ? AND event_type = 'transfers#payout-failure'", [String(T1)]))[0];
  check(S, 'R2b (F1) Wise\'s own payout-failure webhook is processed: its reason is kept on the withdrawal (wise_failure) and admins are alerted once (alerted_reason payout_failure:<code>)',
    !!stored?.failure_code && (pfp.wise_failure || '').startsWith(stored.failure_code) && pfp.alerted_reason === `payout_failure:${stored.failure_code}`,
    { event: stored, wise_failure: pfp.wise_failure, alerted_reason: pfp.alerted_reason, status: pfp.status });
}
else note(S, `payout-failure simulation answered ${pf.status}: ${JSON.stringify(pf.json || pf.text).slice(0, 200)}`);
await sim(T1, 'funds_refunded');
x = await reach(id1, (p) => p.status === 'returned', 30000); p1 = x.p;
if (p1.status !== 'returned') { await sleep(5000); await run(); p1 = await payout(id1); }
const l1 = await ledger(id1), jr = await journal(id1), b1r = await bal(c1.id), evR = (await events(T1)).find((e) => e.event_type === 'transfers#refund');
const back = p1.returned_pence, short = 10000 - (back ?? 10000);
check(S, 'R3 Wise refunds the transfer: the withdrawal is "returned" and the creator gets back what Wise says came back', p1.status === 'returned' && !!evR && evR.refund_currency === 'GBP' && back === Math.min(10000, evR.refund_amount) && sum(l1) === -short && b1r.total === 13600 - short, { by: x.by, status: p1.status, wise_refund_event: evR && [evR.refund_amount, evR.refund_currency], returned_pence: back, ledger: lf(l1), balance: b1r });
check(S, 'R4 the return is in the books once: Wise cash up by what came back, the creator owed that again, balanced', balanced(jr) && jr.filter((r) => r.kind === 'payout_returned' && r.account === 'wise_cash').length === 1 && jr.some((r) => r.kind === 'payout_returned' && r.account === 'wise_cash' && r.amount === back) && jr.some((r) => r.kind === 'payout_returned' && r.account === 'creator_payable' && r.amount === -(10000 - short)), jf(jr));
const cash3 = await gbpCash();
note(S, `Wise GBP balance before the bounce ${cash2}, after the refund ${cash3} (the sandbox's balance always shows the full refund)`);
await run(); await run();
check(S, 'R5 later runs and repeated webhooks do not return it twice', (await ledger(id1)).length === l1.length && (await journal(id1)).length === jr.length);
const again = await c1.post('/api/console/payouts', { amount_pence: 10000 });
check(S, 'R6 the creator can ask for the money again after the return', again.status === 200 && again.json?.quote?.status === 'quoted', [again.status, again.json?.code]);
if (again.json?.quote?.id) await c1.post(`/api/console/payouts/${again.json.quote.id}/cancel`, {});

// a transfer cancelled at Wise after it was funded
S = 'Cancelled at Wise';
const c2 = await creator(2, 2);
const id2 = await withdraw(c2); await run();
let p2 = await payout(id2);
const can = await wise('PUT', `/v1/transfers/${p2.wise_transfer_id}/cancel`, {});
await sleep(6000);
x = await reach(id2, (p) => p.status === 'returned', 30000); p2 = x.p;
const tr2 = (await wise('GET', '/v1/transfers/' + p2.wise_transfer_id)).json, l2 = await ledger(id2), ev2 = await events(p2.wise_transfer_id);
// the sandbox refunds a cancelled, funded transfer at once (cancelled, then funds_refunded, with its refund event)
check(S, 'X1 a funded transfer cancelled at Wise: nothing is given back for the cancellation itself; once Wise reports the refund the amount is returned once, books balanced', can.status === 200 && ev2.some((e) => e.state === 'cancelled') && tr2?.status === 'funds_refunded' && p2.status === 'returned' && p2.returned_pence === 10000 && l2.length === 2 && sum(l2) === 0 && balanced(await journal(id2)), { by: x.by, cancel: can.status, wise: tr2?.status, status: p2.status, returned_pence: p2.returned_pence, ledger: lf(l2), events: ev2.map((e) => e.state || e.event_type) });
// F7 fix: a transfer cancelled before it was sent is not described as returned by the bank, and keeps no hold
check(S, 'X1b (F7) the cancelled-before-sent return reads "Cancelled before it was sent, and refunded" and keeps no hold reason or next check',
  p2.status === 'returned' && !p2.sent_at && p2.note === 'Cancelled before it was sent, and refunded' && p2.hold_reason == null && p2.next_check_at == null,
  { status: p2.status, sent_at: p2.sent_at, note: p2.note, hold_reason: p2.hold_reason, next_check_at: p2.next_check_at });
await run(); await run();
check(S, 'X2 later runs change nothing more', (await ledger(id2)).length === 2 && (await payout(id2)).status === 'returned');
const left = await sql('SELECT COUNT(*) AS n FROM wise_events WHERE processed_at IS NULL AND transfer_id IN (?, ?)', [String(T1), String(p2.wise_transfer_id)]);
check(S, 'X3 no Wise event for these transfers is left unprocessed after the runs', left[0].n === 0, left[0]);

notTestable('Transfer', 'Wise answering the funding call with "insufficient funds": the platform checks the Wise balance (less the reserve floor) before funding, so the sandbox cannot be brought to refuse; covered by the unit tests with the mock Wise');
note(S, `creators ${c1.id}, ${c2.id}; transfers ${T1}, ${p2.wise_transfer_id}`);
done();
