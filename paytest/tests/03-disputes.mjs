// Chargebacks, inquiries and early fraud warnings on Stripe Connect direct charges.
// Under Connect (docs/stripe.md "Disputes"), creators answer disputes in their own Express Dashboard: HearthCade does not
// hold earnings, does not auto-refund inquiries or early fraud warnings, and returns its application fee once on a loss.
import { t, user, sale, sql, stripe, refundsOf, applicationFeeOf, purchaseOf, mail, waitFor, sleep, check, note, done } from './lib.mjs';

note('Dispute', `sandbox block lists emptied: ${JSON.stringify((await t('POST', 'unblock')).json?.removed)}`);
const cr = await user('creator', { games: { A: 499, B: 199, C: 1999, D: 2500 } }), G = cr.games;
const ACCT = cr.seller?.account || null;
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && cr.seller?.ready === true, cr.seller);

const disputeOf = async (pi) => (await stripe('GET', '/disputes', { payment_intent: pi }, ACCT))?.data?.[0] || null;
const evidence = (id, text) => stripe('POST', `/disputes/${id}`, { evidence: { uncategorized_text: text }, submit: true }, ACCT);
const P = (x) => purchaseOf(x.order.id);
const held = async (x) => { const p = await P(x); return p && p.dispute_open_at ? p : null; };

let S = 'Dispute';
const [c1, c2, c3, c4, c5, d1] = await Promise.all([
  sale(G.A, 'pm_card_createDispute'),
  sale(G.A, 'pm_card_createDispute'),
  sale(G.B, 'pm_card_createDisputeInquiry'),
  sale(G.D, 'pm_card_createDisputeInquiry'),
  sale(G.C, 'pm_card_createDisputeProductNotReceived'),
  sale(G.D, 'pm_card_createIssuerFraudRecord'),
]);
const all = { c1, c2, c3, c4, c5, d1 };
const notPaid = Object.entries(all).filter(([, v]) => !v.paid).map(([k, v]) => `${k}: ${v.pay?.code || v.pay?.error || v.pay?.status}`);
check(S, 'every test charge went through on the connected account', notPaid.length === 0, notPaid);
for (const [k, v] of Object.entries(all)) if (v.paid && !(await waitFor(() => P(v), 20000, 1000))) note(S, `${k}: the sale was not recorded`);

// C1 a chargeback is opened, then won
let p1 = await waitFor(() => held(c1), 120000, 3000);
check(S, 'C1 chargeback opened: dispute_ref and dispute_open_at recorded on the sale', !!p1 && !!p1.dispute_ref && p1.stripe_account === ACCT,
  p1 ? { status: p1.status, dispute_ref: p1.dispute_ref, amount: p1.dispute_amount, reason: p1.dispute_reason } : await P(c1));
check(S, 'C1 the buyer keeps access while the dispute is open', /"owned":true/.test((await c1.b.get(`/api/games/${G.A.slug}`)).text));
const dd1 = await disputeOf(c1.pi);
check(S, 'C1 Stripe opened the dispute on the creator\'s connected account', dd1?.status === 'needs_response' && dd1.amount === 499, dd1 && { id: dd1.id, status: dd1.status, amount: dd1.amount, reason: dd1.reason });
const creatorDisputeMail = await waitFor(async () => (await mail()).find((m) => m.to === cr.email && /dispute/i.test(m.subject + ' ' + m.text)), 30000, 2000);
check(S, 'C1 the creator is emailed the dispute facts (only they can answer it in their dashboard)', !!creatorDisputeMail, creatorDisputeMail?.subject || null);

// C7 buyer's refund request during open chargeback
const rq = await c1.b.post(`/api/me/purchases/${p1?.id}/refund`, {});
const rqRow = (await sql('SELECT status, review_reason FROM refund_requests WHERE purchase_id = ?', [p1?.id]))[0];
check(S, 'C7 a refund request during an open chargeback is refused up front (409 refund_disputed): no request row, nothing sent to Stripe',
  rq.status === 409 && rq.json?.code === 'refund_disputed' && !rqRow && (await refundsOf(c1.pi, ACCT)).length === 0,
  { answer: [rq.status, rq.json?.code], request: rqRow || null });

await evidence(dd1.id, 'winning_evidence');
p1 = await waitFor(async () => { const p = await P(c1); return p && !p.dispute_open_at ? p : null; }, 180000, 5000);
const fee1 = await applicationFeeOf(c1.pi, ACCT);
check(S, 'C1 dispute won: dispute_open_at cleared, dispute_outcome won, sale stays paid, application fee NOT refunded',
  !!p1 && p1.status === 'paid' && p1.dispute_outcome === 'won' && (fee1?.amount_refunded || 0) === 0,
  p1 ? { status: p1.status, outcome: p1.dispute_outcome, fee_refunded: fee1?.amount_refunded } : { note: 'still open after 180 s', stripe: (await disputeOf(c1.pi))?.status });

// C2 a chargeback lost: sale ends, buyer loses access, HearthCade returns its application fee once
let p2 = await waitFor(() => held(c2), 90000, 3000);
const dd2 = await disputeOf(c2.pi);
await evidence(dd2.id, 'losing_evidence');
p2 = await waitFor(async () => { const p = await P(c2); return p && p.status !== 'paid' ? p : null; }, 180000, 5000);
const fee2 = await waitFor(async () => { const f = await applicationFeeOf(c2.pi, ACCT); return f && f.amount_refunded === f.amount ? f : null; }, 60000, 3000);
check(S, 'C2 dispute lost: sale ends as dispute_lost, outcome lost, buyer loses access',
  !!p2 && p2.status === 'dispute_lost' && p2.dispute_outcome === 'lost' && /"owned":false/.test((await c2.b.get(`/api/games/${G.A.slug}`)).text),
  p2 ? { status: p2.status, outcome: p2.dispute_outcome } : { note: 'still paid after 180 s', stripe: (await disputeOf(c2.pi))?.status });
check(S, 'C2 HearthCade returned its application fee once on the lost dispute (tagged with dispute id)',
  !!fee2 && fee2.amount_refunded === p2?.fee_cents && (fee2.refunds?.data || []).some((rf) => rf.metadata?.dispute === dd2.id),
  fee2 && { amount: fee2.amount, refunded: fee2.amount_refunded, refunds: fee2.refunds?.data?.map((rf) => [rf.amount, rf.metadata]) });

// C3 an inquiry on a small sale: NOT auto-refunded under Connect (creator decides in their dashboard)
let p3 = await waitFor(() => held(c3), 120000, 3000);
await sleep(6000);
check(S, 'C3 an inquiry on $1.99 is marked open with NO automatic refund (creator decides)',
  !!p3 && (await P(c3)).status === 'paid' && (await refundsOf(c3.pi, ACCT)).length === 0,
  p3 ? { status: (await P(c3)).status, dispute_ref: p3.dispute_ref, refunds: (await refundsOf(c3.pi, ACCT)).length } : await P(c3));

// C4 an inquiry on $25 escalated to a chargeback
let p4 = await waitFor(() => held(c4), 120000, 3000);
check(S, 'C4 an inquiry on $25 is marked open with no automatic refund',
  !!p4 && p4.status === 'paid' && (await refundsOf(c4.pi, ACCT)).length === 0,
  p4 && { status: p4.status, dispute_ref: p4.dispute_ref });
const dd4 = await disputeOf(c4.pi);
await evidence(dd4.id, 'escalate_inquiry_evidence');
const esc = await waitFor(async () => { const d = await disputeOf(c4.pi); return d && !/^warning_/.test(d.status) ? d : null; }, 120000, 4000);
await sleep(6000);
p4 = await P(c4);
check(S, 'C4 escalated to a chargeback: still open, sale still paid',
  esc?.status === 'needs_response' && !!p4.dispute_open_at && p4.status === 'paid',
  { stripe: esc?.status, status: p4.status });

// C5 product not received dispute
const p5 = await waitFor(() => held(c5), 120000, 3000);
check(S, 'C5 a "product not received" dispute is marked open the same way', !!p5 && !!p5.dispute_reason,
  p5 ? { status: p5.status, reason: p5.dispute_reason } : await P(c5));

// ---- early fraud warnings ----
S = 'Fraud warning';
const q1 = await waitFor(async () => { const p = await P(d1); return p && p.efw_ref ? p : null; }, 180000, 4000);
await sleep(5000);
check(S, 'D1 an early fraud warning is recorded on the sale with NO automatic refund (creator decides)',
  !!q1 && q1.status === 'paid' && (await refundsOf(d1.pi, ACCT)).length === 0,
  q1 ? { status: q1.status, efw: q1.efw_ref, refunds: (await refundsOf(d1.pi, ACCT)).length } : 'no warning recorded after 180 s');

await sleep(5000);
const errs = await sql("SELECT type, error FROM stripe_events WHERE error IS NOT NULL OR processed_at IS NULL");
check(S, 'no Stripe event is left unprocessed or in error', errs.length === 0, errs.slice(0, 5));
const types = await sql("SELECT type, COUNT(*) AS n FROM stripe_events WHERE id NOT LIKE 'evt_paytest%' AND received_at > ? GROUP BY type ORDER BY type", [Date.now() - 30 * 60000]);
note(S, `Stripe's own events received in the last 30 minutes: ${types.map((x) => `${x.type} x${x.n}`).join(', ')}`);
note(S, `creator ${cr.id} (${ACCT})`);
done();
