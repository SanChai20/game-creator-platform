// Chargebacks, inquiries and early fraud warnings, with Stripe's own dispute test cards and Stripe's own events.
import { t, user, sale, sql, stripe, purchaseOf, ledgerOf, journalOf, sum, fmt, waitFor, sleep, check, note, done } from './lib.mjs';

// A refund made as "fraudulent" (D1 below) puts the test card on the sandbox's Radar block list: emptied first.
note('Dispute', `sandbox block lists emptied: ${JSON.stringify((await t('POST', 'unblock')).json?.removed)}`);
const fee = Number((await sql("SELECT value FROM settings WHERE key = 'dispute_fee_cents'"))[0]?.value ?? 2000);
const cr = await user('creator', { games: { A: 499, B: 199, C: 1999, D: 2500, E: fee, F: fee + 1 } }), G = cr.games;
const disputeOf = async (pi) => (await stripe('GET', '/disputes', { payment_intent: pi })).data?.[0] || null;
const evidence = (id, text) => stripe('POST', `/disputes/${id}`, { evidence: { uncategorized_text: text }, submit: true });
const refundsOf = async (pi) => (await stripe('GET', '/refunds', { payment_intent: pi })).data || [];
const P = (x) => purchaseOf(x.order.id);
const held = async (x) => { const p = await P(x); return p && p.dispute_open_at ? p : null; };

let S = 'Dispute';
// every charge first: Stripe opens the dispute a few seconds after the charge
const [c1, c2, c3, c4, c5, c8, c9, d1, d2] = await Promise.all([
  sale(G.A, 'pm_card_createDispute'), sale(G.A, 'pm_card_createDispute'), sale(G.B, 'pm_card_createDisputeInquiry'), sale(G.D, 'pm_card_createDisputeInquiry'),
  sale(G.C, 'pm_card_createDisputeProductNotReceived'), sale(G.E, 'pm_card_createDisputeInquiry'), sale(G.F, 'pm_card_createDisputeInquiry'),
  sale(G.B, 'pm_card_createIssuerFraudRecord'), sale(G.D, 'pm_card_createIssuerFraudRecord'),
]);
const all = { c1, c2, c3, c4, c5, c8, c9, d1, d2 };
const notPaid = Object.entries(all).filter(([, v]) => !v.paid).map(([k, v]) => `${k}: ${v.pay?.code || v.pay?.error || v.pay?.status}`);
check(S, 'every test charge went through (a failure here is the sandbox, not the platform)', notPaid.length === 0, notPaid);
for (const [k, v] of Object.entries(all)) if (v.paid && !(await waitFor(() => P(v), 20000, 1000))) note(S, `${k}: the sale was not recorded`);

// C1 a chargeback is opened, then won
let p1 = await waitFor(() => held(c1), 120000, 3000);
check(S, 'C1 chargeback opened: the creator\'s share is held, the dispute is on the sale', !!p1 && !!p1.dispute_ref && sum(await ledgerOf(p1.id)) === 0, p1 ? { status: p1.status, dispute_ref: p1.dispute_ref, amount: p1.dispute_amount, reason: p1.dispute_reason, ledger: fmt(await ledgerOf(p1.id)) } : await P(c1));
check(S, 'C1 the buyer keeps access while the dispute is open', /"owned":true/.test((await c1.b.get(`/api/games/${G.A.slug}`)).text));
const dd1 = await disputeOf(c1.pi);
check(S, 'C1 Stripe withdrew the amount and its dispute fee', dd1?.status === 'needs_response' && dd1.balance_transactions?.[0]?.amount === -499 && dd1.balance_transactions?.[0]?.fee === fee, dd1 && { status: dd1.status, reason: dd1.reason, balance: dd1.balance_transactions?.map((b) => [b.amount, b.fee]) });
const jf = await sql("SELECT kind, account, amount FROM finance_journal WHERE entry LIKE ? OR kind LIKE ? ORDER BY id", [`%${dd1?.id}%`, `%${dd1?.id}%`]);
check(S, 'C1 the books carry the dispute: the sale\'s reversal and the dispute fee as a provider expense, each entry balanced', jf.some((x) => x.account === 'provider_expense' && x.amount === fee) && sum(jf, 'amount') === 0, jf.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' '));
// C7 the buyer asks for a refund while the chargeback is open
const rq = await c1.b.post(`/api/me/purchases/${p1?.id}/refund`, {});
const rqRow = (await sql('SELECT status, review_reason FROM refund_requests WHERE purchase_id = ?', [p1?.id]))[0];
check(S, 'C7 a buyer\'s refund request during an open chargeback refunds nothing', (await refundsOf(c1.pi)).length === 0 && (await P(c1)).status === 'paid', { answer: [rq.status, rq.json?.status, rq.json?.review], request: rqRow });
// F4 (fixed in #509, src/refunds.ts requestRefund): a chargeback in progress (read from Stripe) is refused up front with
// refund_disputed, before any request is recorded or Stripe is asked; before the fix the request was sent to Stripe, which
// refused (charge_disputed), and left pending/refund_failed in the admin queue
check(S, 'C7b (F4) the request is refused up front (409 refund_disputed, the dispute decides): no refund request is recorded, nothing is sent to Stripe', rq.status === 409 && rq.json?.code === 'refund_disputed' && !rqRow && (await refundsOf(c1.pi)).length === 0, { answer: [rq.status, rq.json?.code, rq.json?.error], request: rqRow || null });
await evidence(dd1.id, 'winning_evidence');
p1 = await waitFor(async () => { const p = await P(c1); return p && !p.dispute_open_at ? p : null; }, 180000, 5000);
const l1 = p1 ? await ledgerOf(p1.id) : [];
check(S, 'C1 dispute won: the share is given back once, the sale stays paid', !!p1 && p1.status === 'paid' && sum(l1) === 424 && l1.length === 3, p1 ? { status: p1.status, ledger: fmt(l1) } : { note: 'still open after 180 s', stripe: (await disputeOf(c1.pi))?.status });
const jf1 = await sql("SELECT kind, account, amount FROM finance_journal WHERE entry LIKE ? OR kind LIKE ? ORDER BY id", [`%${dd1?.id}%`, `%${dd1?.id}%`]);
note(S, `C1 books after the win: ${jf1.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' ')}`);

// C2 a chargeback lost
let p2 = await waitFor(() => held(c2), 90000, 3000); const dd2 = await disputeOf(c2.pi);
await evidence(dd2.id, 'losing_evidence');
p2 = await waitFor(async () => { const p = await P(c2); return p && p.status !== 'paid' ? p : null; }, 180000, 5000);
const l2 = p2 ? await ledgerOf(p2.id) : [];
check(S, 'C2 dispute lost: the sale ends as dispute_lost and the creator\'s share stays taken back', !!p2 && p2.status === 'dispute_lost' && sum(l2) === 0, p2 ? { status: p2.status, ledger: fmt(l2) } : { note: 'still paid after 180 s', stripe: (await disputeOf(c2.pi))?.status });
check(S, 'C2 access ends after a lost dispute', /"owned":false/.test((await c2.b.get(`/api/games/${G.A.slug}`)).text));
if (p2) { const j2 = await journalOf(p2.id); check(S, 'C2 the journal balances after the loss', sum(j2, 'amount') === 0, j2.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' ')); }

// C3 an inquiry on a small sale: refunded in full at once
const p3 = await waitFor(async () => { const p = await P(c3); return p && p.status === 'refunded' ? p : null; }, 150000, 4000);
const refs3 = await refundsOf(c3.pi);
check(S, 'C3 an inquiry on £1.99 (not above the dispute fee) is refunded in full automatically, once', !!p3 && refs3.length === 1 && refs3[0].amount === 199 && refs3[0].metadata?.auto === 'inquiry' && sum(await ledgerOf(p3.id)) === 0, { sale: (await P(c3))?.status, stripe: refs3.map((x) => [x.amount, x.status, x.reason, x.metadata]) });
// C8 / C9 the threshold itself
const p8 = await waitFor(async () => { const p = await P(c8); return p && p.status === 'refunded' ? p : null; }, 150000, 4000);
check(S, `C8 an inquiry on a sale of exactly the dispute fee (${fee}p) is refunded automatically`, !!p8 && (await refundsOf(c8.pi)).length === 1, { sale: (await P(c8))?.status, refunds: (await refundsOf(c8.pi)).length });
let p9 = await waitFor(() => held(c9), 120000, 3000); await sleep(6000);
check(S, `C9 an inquiry on a sale one penny above it (${fee + 1}p) is held for an admin, not refunded`, !!p9 && (await P(c9)).status === 'paid' && (await refundsOf(c9.pi)).length === 0, p9 ? { status: p9.status, refunds: (await refundsOf(c9.pi)).length, ledger: fmt(await ledgerOf(p9.id)) } : await P(c9));
// C4 an inquiry on a larger sale: held; then escalated to a chargeback
let p4 = await waitFor(() => held(c4), 120000, 3000);
check(S, 'C4 an inquiry on £25 is held for an admin, with no automatic refund', !!p4 && p4.status === 'paid' && (await refundsOf(c4.pi)).length === 0 && sum(await ledgerOf(p4.id)) === 0, p4 && { status: p4.status, dispute_ref: p4.dispute_ref, ledger: fmt(await ledgerOf(p4.id)) });
const dd4 = await disputeOf(c4.pi);
await evidence(dd4.id, 'escalate_inquiry_evidence');
const esc = await waitFor(async () => { const d = await disputeOf(c4.pi); return d && !/^warning_/.test(d.status) ? d : null; }, 120000, 4000);
await sleep(8000); p4 = await P(c4);
check(S, 'C4 escalated to a chargeback: still held, sale still paid, counted once', esc?.status === 'needs_response' && !!p4.dispute_open_at && p4.status === 'paid' && sum(await ledgerOf(p4.id)) === 0 && (await ledgerOf(p4.id)).length === 2, { stripe: esc?.status, status: p4.status, ledger: fmt(await ledgerOf(p4.id)) });
// C5 product not received
const p5 = await waitFor(() => held(c5), 120000, 3000);
check(S, 'C5 a "product not received" dispute is held the same way', !!p5 && sum(await ledgerOf(p5.id)) === 0, p5 ? { status: p5.status, reason: p5.dispute_reason, ledger: fmt(await ledgerOf(p5.id)) } : await P(c5));

// ---- early fraud warnings ----
S = 'Fraud warning';
const q1 = await waitFor(async () => { const p = await P(d1); return p && p.status === 'refunded' ? p : null; }, 180000, 4000);
const refsd1 = await refundsOf(d1.pi);
check(S, 'D1 an early fraud warning on £1.99 is refunded in full automatically, as fraudulent', !!q1 && refsd1.length === 1 && refsd1[0].amount === 199 && refsd1[0].reason === 'fraudulent' && sum(await ledgerOf(q1.id)) === 0, { sale: (await P(d1))?.status, efw: (await P(d1))?.efw_ref, stripe: refsd1.map((x) => [x.amount, x.status, x.reason]) });
const q2 = await waitFor(async () => { const p = await P(d2); return p && p.efw_ref ? p : null; }, 180000, 4000);
const l2d = q2 ? await ledgerOf(q2.id) : [];
check(S, 'D2 an early fraud warning on £25 holds the earnings, with no automatic refund', !!q2 && q2.status === 'paid' && (await refundsOf(d2.pi)).length === 0 && l2d.some((x) => x.evidence_hold), q2 ? { status: q2.status, efw: q2.efw_ref, ledger: fmt(l2d) } : 'no warning recorded after 180 s');
const bal = (await t('GET', `state?creator=${cr.id}`)).json?.balance;
// balanceOf (src/payouts.ts): inside its 14-day review period a held share is "pending" like any other; "held" is what
// has passed the period and is still kept back. So: nothing available now, and once the period is over it shows as held.
check(S, 'D2 nothing of the warned sale is available while its review period runs', !!bal && bal.available === 0 && bal.pending >= 2125, bal);
await t('POST', 'sql', { sql: 'UPDATE creator_ledger SET available_at = ? WHERE ref = ?', params: [Date.now() - 1000, q2?.id] }, { 'x-paytest-write': '1' });
const bal2 = (await t('GET', `state?creator=${cr.id}`)).json?.balance;
check(S, 'D2 after the review period the warned sale is still not available: it is shown as held', !!bal2 && bal2.held === 2125 && bal2.available === bal.available, bal2);
const bl = (await t('POST', 'unblock')).json?.removed || [];
check(S, 'D3 the fraudulent refund put the card on Stripe\'s block list (as Stripe documents), so that card cannot buy again', bl.some((x) => x.startsWith('card_fingerprint_blocklist')), bl);

await sleep(5000);
const errs = await sql("SELECT type, error FROM stripe_events WHERE error IS NOT NULL OR processed_at IS NULL");
check(S, 'no Stripe event is left unprocessed or in error', errs.length === 0, errs.slice(0, 5));
const types = await sql("SELECT type, COUNT(*) AS n FROM stripe_events WHERE id NOT LIKE 'evt_paytest%' AND id NOT LIKE 'evt_sbx%' AND received_at > ? GROUP BY type ORDER BY type", [Date.now() - 30 * 60000]);
note(S, `Stripe's own events received in the last 30 minutes: ${types.map((x) => `${x.type} x${x.n}`).join(', ')}`);
note(S, `creator ${cr.id}`);
done();
