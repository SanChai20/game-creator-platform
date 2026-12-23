// A lost partial chargeback inside a violation takedown's window, against the Stripe Connect sandbox (USD).
// Owner decision 2026-12-20 (Refund Policy section 6): the dispute settles the purchase and the rest is not refunded,
// by the takedown or otherwise; Stripe refuses any further refund on a charge whose chargeback was lost (PL2).
import { t, user, sale, sql, stripe, refundsOf, purchaseOf, waitFor, sleep, check, note, notTestable, done } from './lib.mjs';

note('Partial loss', `sandbox block lists emptied: ${JSON.stringify((await t('POST', 'unblock')).json?.removed)}`);
const admin = await user('admin');
const cr = await user('creator', { games: { A: 1000, B: 1000 } }), G = cr.games;
const ACCT = cr.seller?.account || null;
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && cr.seller?.ready === true, cr.seller);

const P = (x) => purchaseOf(x.order.id);
const game = async (id) => (await sql('SELECT status, takedown_category, takedown_at, removal_refund_since, removal_refunds FROM projects WHERE id = ?', [id]))[0];
const kept = async (pid) => (await sql("SELECT id, status FROM purchases WHERE provider = 'chargeback_kept' AND provider_ref = ?", ['kept:' + pid]))[0] || null;
const takedown = (g) => t('PATCH', `as/${admin.id}/api/admin/games/${g.id}`, { action: 'takedown', category: 'fraud', reason: 'paytest: does not boot' });
const owns = async (uid, gid) => (await sql("SELECT COUNT(*) AS n FROM purchases WHERE user_id = ? AND project_id = ? AND status = 'paid'", [uid, gid]))[0].n > 0;
const runRefunds = async (n = 1) => { let r; for (let i = 0; i < n; i++) { r = await t('POST', 'job', { job: 'removal refunds' }); await sleep(2500); } return r?.json; };

// ---- PL1: the undisputed rest of a partial chargeback lost inside a takedown's window ----
let S = 'PL1 partial loss';
const [s0, s1] = [await sale(G.A), await sale(G.A)];
check(S, 'two $10 sales of game A went through', s0.paid && s1.paid, [s0.pay?.error, s1.pay?.error]);
const [p0, p1] = [await waitFor(() => P(s0), 30000, 1500), await waitFor(() => P(s1), 30000, 1500)];
const dp = { payment_intent: s1.pi, id: 'dp_paytest_' + s1.pi.slice(-10), amount: 400, currency: 'usd', balance_transactions: [{ id: 'txn_paytest_' + s1.pi.slice(-10), amount: -400, fee: 0, currency: 'usd' }] };
const open = await t('POST', 'dispute', { ...dp, status: 'needs_response' });
let q1 = await P(s1);
check(S, 'a $4 chargeback opened on the second sale: dispute_open_at and amount recorded', open.json?.ok && !!q1.dispute_open_at && q1.dispute_amount === 400,
  { answer: open.json, sale: { status: q1.status, dispute_amount: q1.dispute_amount, dispute_open_at: q1.dispute_open_at } });
const td = await takedown(G.A);
check(S, 'the admin takes game A down for fraud', td.status === 200 && (await game(G.A.id)).takedown_category === 'fraud',
  { status: td.status, body: td.text.slice(0, 200), game: await game(G.A.id) });
await runRefunds(1);
const r0 = await waitFor(async () => { const p = await P(s0); return p.status === 'refunded' ? p : null; }, 60000, 3000);
check(S, 'the undisputed first sale is refunded in full by the takedown on the connected account',
  !!r0 && (await refundsOf(s0.pi, ACCT)).reduce((a, r) => a + (r.status === 'succeeded' ? r.amount : 0), 0) === 1000,
  { sale: (await P(s0)).status, stripe: (await refundsOf(s0.pi, ACCT)).map((r) => [r.amount, r.status]) });
check(S, 'nothing is refunded at Stripe on the disputed sale while its chargeback is open', (await refundsOf(s1.pi, ACCT)).length === 0, (await refundsOf(s1.pi, ACCT)).map((r) => [r.amount, r.status]));
const lost = await t('POST', 'dispute', { ...dp, status: 'lost' });
q1 = await P(s1);
const k1 = await kept(p1.id);
check(S, 'the chargeback is lost: the sale ends dispute_lost and the buyer keeps a no-charge copy',
  lost.json?.ok && q1.status === 'dispute_lost' && q1.dispute_outcome === 'lost' && k1?.status === 'paid' && await owns(s1.b.id, G.A.id),
  { answer: lost.json, status: q1.status, kept: k1 });
await runRefunds(3);
const gA = await game(G.A.id);
q1 = await P(s1);
check(S, 'the takedown asks Stripe for no refund of the rest: nothing refunded on the disputed sale',
  (await refundsOf(s1.pi, ACCT)).length === 0 && !(q1.refunded_cents > 0),
  { refunds: (await refundsOf(s1.pi, ACCT)).map((r) => [r.amount, r.status]), refunded_cents: q1.refunded_cents });
check(S, 'the buyer keeps the no-charge copy (an admin can take it back)', (await kept(p1.id))?.status === 'paid' && await owns(s1.b.id, G.A.id), await kept(p1.id));
check(S, "the takedown's refund job finishes (removal_refunds 0)", gA.removal_refunds === 0, gA);

// ---- PL2: a real chargeback lost (the whole amount), then the takedown ----
S = 'PL2 real loss';
const s2 = await sale(G.B, 'pm_card_createDispute');
check(S, 'a $10 sale with the dispute test card went through', s2.paid, s2.pay?.error || s2.pay?.status);
let p2 = await waitFor(async () => { const p = await P(s2); return p && p.dispute_open_at ? p : null; }, 120000, 3000);
const d2 = (await stripe('GET', '/disputes', { payment_intent: s2.pi }, ACCT))?.data?.[0];
check(S, "Stripe's dispute is for the whole amount (no partial disputes in the sandbox)", d2?.amount === 1000 && p2?.dispute_amount === 1000,
  { stripe: d2 && [d2.id, d2.amount, d2.status], sale: p2 && p2.dispute_amount });
const early = await stripe('POST', '/refunds', { payment_intent: s2.pi, amount: 100 }, ACCT);
note(S, `Stripe's answer to a $1 refund while the chargeback is open: ${JSON.stringify(early).slice(0, 300)}`);
await stripe('POST', `/disputes/${d2.id}`, { evidence: { uncategorized_text: 'losing_evidence' }, submit: true }, ACCT);
p2 = await waitFor(async () => { const p = await P(s2); return p && p.status === 'dispute_lost' ? p : null; }, 180000, 5000);
check(S, 'the chargeback is lost: dispute_lost, no no-charge copy (the whole price was taken back)',
  !!p2 && !(await kept(p2.id)), p2 ? { status: p2.status, kept: await kept(p2.id) } : await P(s2));
const after = await stripe('POST', '/refunds', { payment_intent: s2.pi, amount: 100 }, ACCT);
note(S, `Stripe's answer to a $1 refund after the chargeback was lost: ${JSON.stringify(after).slice(0, 300)}`);
check(S, 'Stripe refuses a further refund on a charge whose whole amount was lost to a chargeback', !after?.id, after);
const td2 = await takedown(G.B);
await runRefunds(3);
const gB = await game(G.B.id);
check(S, 'the takedown asks Stripe for nothing on it and its job finishes',
  td2.status === 200 && gB.removal_refunds === 0 && (await refundsOf(s2.pi, ACCT)).filter((r) => r.status !== 'failed' && r.status !== 'canceled').length === 0,
  { takedown: td2.status, game: gB, refunds: (await refundsOf(s2.pi, ACCT)).map((r) => [r.amount, r.status]) });

notTestable('Partial loss', "a partial chargeback that leaves an undisputed rest: Stripe's sandbox opens disputes for the whole amount left on the charge, so whether Stripe accepts the refund of the rest after a real partial loss is only provable live (PL1 checks the platform's side on a real charge)");
done();
