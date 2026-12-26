// Refunds on Stripe Connect direct charges (USD): the buyer's self-service refund and its policy, refunds made at Stripe
// (with application fee returned by HearthCade), partial refunds, failed and pending refunds, frequent-refunder rule,
// manual review, admin decisions, refund origins, creator refunds from purchase-help cases, and removal refunds.
import { t, user, buy, pay, sale, sql, stripe, refundsOf, applicationFeeOf, job, purchaseOf, waitFor, sleep, rid, check, note, done, split } from './lib.mjs';

const cr = await user('creator'), G = cr.games;
const ACCT = cr.seller?.account || null;
const admin = await user('admin');
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && cr.seller?.ready === true, cr.seller);

const paidSale = async (g, pm, o) => {
  const s = await sale(g, pm, o);
  const p = await waitFor(async () => { const x = await purchaseOf(s.order.id); return x && x.risk_checked_at != null ? x : null; }, 20000, 1000);
  if (!p) throw new Error('sale not recorded: ' + JSON.stringify(s.pay).slice(0, 300));
  return { ...s, p, account: p.stripe_account || ACCT };
};
// settings are cached 15 s per isolate (src/settings.ts): wait them out
const setting = async (patch) => {
  const r = await admin.put('/api/admin/settings', patch);
  if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200));
  await sleep(16000);
};
const fee499 = split(499, 1000);
const fee1999 = split(1999, 1000);

let S = 'Refund';
// B1 self-service refund: unplayed, inside the window
const z = await paidSale(G.A);
const r1 = await z.b.post(`/api/me/purchases/${z.p.id}/refund`, { note: 'paytest' });
check(S, "B1 the buyer's refund request is settled at once", r1.status === 200 && r1.json?.status === 'refunded', [r1.status, r1.text.slice(0, 160)]);
let pz = await waitFor(async () => { const x = await purchaseOf(z.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
const refs1 = await refundsOf(z.pi, z.account);
const fee1 = await waitFor(async () => { const f = await applicationFeeOf(z.pi, z.account); return f && f.amount_refunded === fee499.platform ? f : null; }, 20000, 1500) || await applicationFeeOf(z.pi, z.account);
check(S, 'B1 the sale is refunded and Stripe holds exactly one full refund on the connected account',
  !!pz && refs1.length === 1 && refs1[0].amount === 499 && refs1[0].status === 'succeeded',
  { sale: pz?.status, stripe: refs1.map((x) => [x.amount, x.status, x.reason]) });
check(S, 'B1 the application fee is returned with the refund (refund_application_fee)',
  fee1 && fee1.amount === fee499.platform && fee1.amount_refunded === fee499.platform,
  fee1 && { amount: fee1.amount, refunded: fee1.amount_refunded });
check(S, 'B1 the buyer no longer owns the game', /"owned":false/.test((await z.b.get(`/api/games/${G.A.slug}`)).text));
const rq1 = (await sql('SELECT status, decided_by, platform_fee_cents, creator_net_cents FROM refund_requests WHERE purchase_id = ?', [z.p.id]))[0];
check(S, 'B1 the request is on record as refunded automatically with the split it reversed',
  rq1?.status === 'refunded' && rq1.decided_by === 'auto' && rq1.platform_fee_cents === fee499.platform && rq1.creator_net_cents === fee499.creator, rq1);
const r1b = await z.b.post(`/api/me/purchases/${z.p.id}/refund`, {});
check(S, 'B2 a second request for the same purchase is refused', r1b.status === 409 && r1b.json?.code === 'refund_requested', [r1b.status, r1b.json?.code]);
const stranger = await user('buyer');
const r1c = await stranger.post(`/api/me/purchases/${z.p.id}/refund`, {});
check(S, "B2 another account cannot refund someone else's purchase", r1c.status === 404, r1c.status);
// B2b bought again after a refund: final
const again = await buy(z.b, G.A);
await pay(again.order);
const pa = await waitFor(async () => (await sql("SELECT * FROM purchases WHERE order_id = ? AND status = 'paid'", [again.order.id]))[0], 20000, 1000);
const r1d = pa ? await z.b.post(`/api/me/purchases/${pa.id}/refund`, {}) : { status: 0 };
check(S, 'B2 a game bought again after a refund cannot be refunded a second time', !!pa && r1d.status === 409 && /refunded_before/.test(r1d.text), [r1d.status, r1d.json?.code, r1d.text?.slice(0, 160)]);

// B3 a full refund made at Stripe on the connected account (as from the Express Dashboard)
const a3 = await paidSale(G.B);
const sr3 = await stripe('POST', '/refunds', { payment_intent: a3.pi }, a3.account);
const p3 = await waitFor(async () => { const x = await purchaseOf(a3.order.id); return x.status === 'refunded' ? x : null; }, 90000, 3000);
const fee3 = await waitFor(async () => { const f = await applicationFeeOf(a3.pi, a3.account); return f && f.amount_refunded === f.amount ? f : null; }, 60000, 3000);
check(S, 'B3 a refund made in the connected account reverses the sale AND HearthCade returns its application fee',
  !!p3 && !!fee3 && fee3.amount_refunded === a3.p.fee_cents,
  { stripe: sr3?.status, sale: p3?.status, fee: fee3 && { amount: fee3.amount, refunded: fee3.amount_refunded } });

// B4 / B5 a partial refund ($5 on $19.99), then the rest
const a4 = await paidSale(G.C);
await stripe('POST', '/refunds', { payment_intent: a4.pi, amount: 500 }, a4.account);
let p4 = await waitFor(async () => { const x = await purchaseOf(a4.order.id); return x.refunded_cents > 0 ? x : null; }, 90000, 3000);
const partFeeWant = Math.floor(fee1999.platform * 500 / 1999);
const fee4p = await waitFor(async () => { const f = await applicationFeeOf(a4.pi, a4.account); return f && f.amount_refunded >= partFeeWant ? f : null; }, 60000, 3000);
check(S, `B4 a partial refund of $5 on $19.99: buyer keeps game, refunded_cents 500, proportional application fee (${partFeeWant}¢) returned`,
  !!p4 && p4.status === 'paid' && p4.refunded_cents === 500 && fee4p?.amount_refunded === partFeeWant,
  { status: p4?.status, refunded: p4?.refunded_cents, fee_refunded: fee4p?.amount_refunded, want_fee: partFeeWant });
await stripe('POST', '/refunds', { payment_intent: a4.pi }, a4.account);
p4 = await waitFor(async () => { const x = await purchaseOf(a4.order.id); return x.status === 'refunded' ? x : null; }, 90000, 3000);
const fee4f = await waitFor(async () => { const f = await applicationFeeOf(a4.pi, a4.account); return f && f.amount_refunded === f.amount ? f : null; }, 60000, 3000);
check(S, 'B5 refunding the rest ends the sale and returns the full application fee',
  !!p4 && !!fee4f && fee4f.amount_refunded === fee1999.platform,
  { status: p4?.status, fee: fee4f && { amount: fee4f.amount, refunded: fee4f.amount_refunded } });

// B6 / B7 started now, read at the end (Stripe changes the refund's state a little later)
const a6 = await paidSale(G.B, 'pm_card_refundFail');
const r6 = await a6.b.post(`/api/me/purchases/${a6.p.id}/refund`, {});
const a9p = await paidSale(G.C, 'pm_card_refundFail');
const sr9 = await stripe('POST', '/refunds', { payment_intent: a9p.pi, amount: 500 }, a9p.account);
const p9now = await waitFor(async () => { const x = await purchaseOf(a9p.order.id); return x.refunded_cents === 500 ? x : null; }, 90000, 3000);
check(S, 'B9 a partial refund of $5 on $19.99 on refund-fail card first succeeds: refunded_cents 500, buyer keeps game',
  sr9?.status === 'succeeded' && !!p9now && p9now.status === 'paid',
  { stripe: [sr9?.id, sr9?.status], refunded: p9now?.refunded_cents });
const a7 = await paidSale(G.B, 'pm_card_pendingRefund');
const r7 = await a7.b.post(`/api/me/purchases/${a7.p.id}/refund`, {});
const p7now = await purchaseOf(a7.order.id);
check(S, 'B7 a refund Stripe keeps pending: request shows processing and buyer keeps access meanwhile',
  r7.status === 200 && r7.json?.status === 'pending' && r7.json?.review === 'processing' && p7now.status === 'paid',
  [r7.status, r7.text.slice(0, 140), p7now.status]);

// B8 ten requests for one purchase at the same moment
const a8 = await paidSale(G.B);
const rs8 = await Promise.all(Array.from({ length: 10 }, () => a8.b.post(`/api/me/purchases/${a8.p.id}/refund`, {})));
await sleep(8000);
const refs8 = await refundsOf(a8.pi, a8.account);
check(S, 'B8 ten refund requests at once make exactly one Stripe refund on the connected account',
  refs8.length === 1 && refs8[0].amount === 199,
  { answers: rs8.map((x) => x.status).join(','), stripe: refs8.map((x) => [x.amount, x.status]) });

// ---- policy ----
S = 'Refund policy';
const win = Number((await sql("SELECT value FROM settings WHERE key = 'refund_window_hours'"))[0]?.value ?? 24);
const maxPlay = Number((await sql("SELECT value FROM settings WHERE key = 'refund_max_play_minutes'"))[0]?.value ?? 15);
const a9 = await paidSale(G.B);
await sql('UPDATE purchases SET created_at = created_at - ? WHERE id = ?', [(win * 3600 + 60) * 1000, a9.p.id], true);
const r9 = await a9.b.post(`/api/me/purchases/${a9.p.id}/refund`, {});
check(S, `P1 a purchase older than the ${win}-hour window is not refundable`, r9.status === 409 && r9.json?.code === 'not_refundable' && /window/.test(JSON.stringify(r9.json)), [r9.status, r9.json?.code, r9.json?.error?.slice(0, 120)]);
check(S, 'P1 nothing was refunded at Stripe', (await refundsOf(a9.pi, a9.account)).length === 0);

const a10 = await paidSale(G.B), t0 = Date.now() - 3600000;
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, ?, ?)", ['pl_' + a10.p.id.slice(4, 16), G.B.id, a10.b.id, t0, t0 + maxPlay * 60000, t0 + maxPlay * 60000, maxPlay * 60], true);
const r10 = await a10.b.post(`/api/me/purchases/${a10.p.id}/refund`, {});
check(S, `P2 a game played for ${maxPlay} minutes or more is not refundable`, r10.status === 409 && r10.json?.code === 'not_refundable' && /played/.test(JSON.stringify(r10.json)), [r10.status, r10.json?.code]);

const a10b = await paidSale(G.B);
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds, closed) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, ?, ?, 1)", ['pl_' + a10b.p.id.slice(4, 16), G.B.id, a10b.b.id, t0, t0 + maxPlay * 60000 - 2000, t0 + maxPlay * 60000 - 2000, maxPlay * 60 - 2], true);
const r10b = await a10b.b.post(`/api/me/purchases/${a10b.p.id}/refund`, {});
check(S, 'P2 one played just under the limit is refunded', r10b.status === 200 && r10b.json?.status === 'refunded', [r10b.status, r10b.text.slice(0, 140)]);

const a11 = await paidSale(G.B);
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, NULL, 0)", ['pl_' + a11.p.id.slice(4, 16), G.B.id, a11.b.id, t0, t0], true);
const r11 = await a11.b.post(`/api/me/purchases/${a11.p.id}/refund`, {});
check(S, 'P3 a play session that never checked in sends the refund to a person (play_unconfirmed), nothing refunded yet',
  r11.status === 200 && r11.json?.status === 'pending' && r11.json?.review === 'play_unconfirmed' && (await refundsOf(a11.pi, a11.account)).length === 0,
  [r11.status, r11.text.slice(0, 140)]);
const d11 = await admin.post(`/api/admin/refunds/${r11.json?.id}`, { action: 'deny', note: 'paytest: played' });
const p11 = await purchaseOf(a11.order.id);
check(S, 'P3 an admin denies it: the sale stays, nothing is refunded', d11.status === 200 && d11.json?.status === 'denied' && p11.status === 'paid' && (await refundsOf(a11.pi, a11.account)).length === 0, [d11.status, d11.text.slice(0, 120)]);
const r11b = await a11.b.post(`/api/me/purchases/${a11.p.id}/refund`, {});
check(S, 'P3 a denied purchase cannot be asked again', r11b.status === 409, [r11b.status, r11b.json?.code]);

// P4 frequent-refunder rule
const limit = Number((await sql("SELECT value FROM settings WHERE key = 'refund_limit_count'"))[0]?.value ?? 3);
const fb = await user('buyer');
const fr = await user('creator', { games: Object.fromEntries(Array.from({ length: limit + 2 }, (_, i) => ['G' + i, 199])) });
const got = [];
let lastItem = null;
for (let i = 0; i < limit + 1; i++) {
  const s = await paidSale(fr.games['G' + i], 'pm_card_visa', { buyer: fb });
  const rr = await fb.post(`/api/me/purchases/${s.p.id}/refund`, {});
  got.push([rr.status, rr.json?.status, rr.json?.review]);
  if (i === limit) lastItem = { s, rr };
}
check(S, `P4 the first ${limit} refunds are automatic, the next waits for a person as "frequent"`,
  got.slice(0, limit).every((x) => x[1] === 'refunded') && got[limit][1] === 'pending' && got[limit][2] === 'frequent',
  got.map((x) => x.join('/')));
check(S, 'P4 the account has lost self-service refunds', !!(await sql('SELECT refund_review_at FROM users WHERE id = ?', [fb.id]))[0]?.refund_review_at);
const ap = await admin.post(`/api/admin/refunds/${lastItem.rr.json?.id}`, { action: 'approve', note: 'paytest' });
const pf = await waitFor(async () => { const x = await purchaseOf(lastItem.s.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
check(S, 'P4 an admin approves the waiting request: refunded once on the connected account',
  ap.status === 200 && !!pf && (await refundsOf(lastItem.s.pi, lastItem.s.account)).length === 1,
  [ap.status, pf?.status]);
const s5 = await paidSale(fr.games['G' + (limit + 1)], 'pm_card_visa', { buyer: fb });
const rr5 = await fb.post(`/api/me/purchases/${s5.p.id}/refund`, {});
check(S, "P4 that account's later refunds wait for a person too (account)", rr5.json?.status === 'pending' && rr5.json?.review === 'account', [rr5.status, rr5.text.slice(0, 120)]);
const back = await admin.post(`/api/admin/users/${fb.id}/refund-review`, { on: false });
check(S, 'P4 an admin can give self-service back', back.status === 200 && !(await sql('SELECT refund_review_at FROM users WHERE id = ?', [fb.id]))[0]?.refund_review_at, back.status);

// P5 A/B: automatic refunds off, then on again
await setting({ refund_auto: false });
const a12 = await paidSale(G.B);
const r12 = await a12.b.post(`/api/me/purchases/${a12.p.id}/refund`, {});
await setting({ refund_auto: true });
check(S, 'P5 with automatic refunds switched off an eligible refund waits for an admin (manual)',
  r12.json?.status === 'pending' && r12.json?.review === 'manual' && (await refundsOf(a12.pi, a12.account)).length === 0,
  [r12.status, r12.text.slice(0, 120)]);
const a13 = await paidSale(G.B);
const r13 = await a13.b.post(`/api/me/purchases/${a13.p.id}/refund`, {});
check(S, 'P5 switched on again, the same request is settled at once', r13.json?.status === 'refunded', [r13.status, r13.text.slice(0, 120)]);

// P6 refunds switched off altogether
await setting({ refund_window_hours: 0 });
const a14 = await paidSale(G.B);
const r14 = await a14.b.post(`/api/me/purchases/${a14.p.id}/refund`, {});
await setting({ refund_window_hours: win });
check(S, 'P6 with the refund window set to 0, refund requests are off', r14.status === 409 && r14.json?.code === 'not_refundable', [r14.status, r14.json?.code]);

// ---- admin ----
S = 'Admin refund';
const a15 = await paidSale(G.D);
await sql('UPDATE purchases SET created_at = created_at - ? WHERE id = ?', [5 * 86400000, a15.p.id], true);
const ar = await admin.post(`/api/admin/purchases/${a15.p.id}/refund`, {});
const p15 = await waitFor(async () => { const x = await purchaseOf(a15.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
check(S, "R1 an admin refunds a purchase directly, outside the buyer's window: one Stripe refund on the connected account",
  ar.status === 200 && !!p15 && (await refundsOf(a15.pi, a15.account)).length === 1, [ar.status, p15?.status]);
const ar2 = await admin.post(`/api/admin/purchases/${a15.p.id}/refund`, {});
check(S, 'R1 refunding it again does nothing more', (await refundsOf(a15.pi, a15.account)).length === 1, [ar2.status, ar2.json?.code]);
const nb = await user('buyer');
const ar3 = await nb.post(`/api/admin/purchases/${a13.p.id}/refund`, {});
check(S, 'R2 an ordinary account cannot use the admin refund route', ar3.status === 401 || ar3.status === 403 || ar3.status === 404, ar3.status);
const log = await sql("SELECT method, path, status FROM admin_log WHERE admin_id = ? AND path LIKE '/purchases/%/refund' ORDER BY id", [admin.id]);
check(S, "R3 the admin's refund and refused repeat are written to the admin log", log.some((x) => x.status === 200) && log.some((x) => x.status === 400), log.map((x) => `${x.method} ${x.status}`));

// ---- B6 / B7 / B9b read back ----
S = 'Refund';
const f6 = await waitFor(async () => { const x = await refundsOf(a6.pi, a6.account); return x[0]?.status === 'failed' ? x : null; }, 420000, 10000);
const p6 = await waitFor(async () => { const x = await purchaseOf(a6.order.id); return f6 && x.status === 'paid' ? x : null; }, 120000, 5000);
const rq6 = (await sql('SELECT status, review_reason, failure_reason FROM refund_requests WHERE purchase_id = ?', [a6.p.id]))[0];
check(S, 'B6 a refund that Stripe reports failed afterwards: sale restored, request back to admin as refund_failed, buyer owns game again',
  r6.json?.status === 'refunded' && !!f6 && !!p6 && rq6?.status === 'pending' && rq6.review_reason === 'refund_failed' && /"owned":true/.test((await a6.b.get(`/api/games/${G.B.slug}`)).text),
  { first_answer: r6.json?.status, stripe: f6?.map((x) => [x.status, x.failure_reason]), sale: p6?.status, request: rq6 });
const sl = await admin.get('/api/admin/sellers');
check(S, 'B6 the failed refund is listed for the admin under Admin > Sellers (failed_refunds)',
  sl.status === 200 && (sl.json?.failed_refunds || []).some((x) => x.purchase_id === a6.p.id), sl.status);

const p7 = await waitFor(async () => { const x = await purchaseOf(a7.order.id); return x.status === 'refunded' ? x : null; }, 300000, 10000);
check(S, 'B7 once Stripe reports the pending refund succeeded, the sale ends',
  !!p7 && (await refundsOf(a7.pi, a7.account)).length === 1,
  { sale: p7?.status ?? (await purchaseOf(a7.order.id)).status, stripe: (await refundsOf(a7.pi, a7.account)).map((x) => x.status) });

const f9 = await waitFor(async () => { const x = await refundsOf(a9p.pi, a9p.account); return x[0]?.status === 'failed' ? x : null; }, 420000, 10000);
const p9b = await waitFor(async () => { const x = await purchaseOf(a9p.order.id); return f9 && (x.refunded_cents || 0) === 0 ? x : null; }, 120000, 5000);
check(S, 'B9b a partial refund that fails afterwards resets refunded_cents to 0 and keeps the sale paid',
  !!f9 && !!p9b && p9b.status === 'paid',
  { stripe: f9?.map((x) => [x.amount, x.status, x.failure_reason]), sale: [(await purchaseOf(a9p.order.id))?.status, (await purchaseOf(a9p.order.id))?.refunded_cents] });

// ---- sale risk check retry ----
S = 'Sale checks';
const h1 = await paidSale(G.A), hp1 = await purchaseOf(h1.order.id);
check(S, 'H1 a new sale has risk_checked_at set once its paid event is answered', hp1.risk_checked_at != null, { risk_checked_at: hp1.risk_checked_at });
await sql('UPDATE purchases SET risk_checked_at = NULL WHERE id = ?', [hp1.id], true);
const hw = (await t('POST', 'event', { ...h1.event, id: 'evt_paytest_' + rid(6), type: 'checkout.session.async_payment_succeeded' })).json;
await sleep(3000);
const hp2 = await purchaseOf(h1.order.id), hn = (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [h1.order.id]))[0].n;
check(S, 'H2 a sale whose risk check never finished (risk_checked_at NULL) is finished on redelivery without duplicating the purchase',
  hw.status === 200 && hp2.risk_checked_at != null && hn === 1, { answer: hw.status, risk_checked_at: hp2.risk_checked_at, sales: hn });

// ---- refund origin ----
S = 'Refund origin';
{
  const e1 = await paidSale(G.A);
  const ea = await admin.post(`/api/admin/purchases/${e1.p.id}/refund`, {});
  const ep = await waitFor(async () => { const x = await purchaseOf(e1.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
  const eq = (await sql('SELECT status, origin FROM refund_requests WHERE purchase_id = ?', [e1.p.id]))[0];
  check(S, 'E1 an admin refund is recorded with origin "admin"', ea.status === 200 && !!ep && eq?.origin === 'admin' && eq.status === 'refunded', { answer: ea.status, request: eq });
  const again1 = await buy(e1.b, G.A);
  await pay(again1.order);
  const pa1 = await waitFor(async () => (await sql("SELECT * FROM purchases WHERE order_id = ? AND status = 'paid'", [again1.order.id]))[0], 20000, 1000);
  const re1 = pa1 ? await e1.b.post(`/api/me/purchases/${pa1.id}/refund`, {}) : { status: 0 };
  const rq1b = pa1 ? (await sql('SELECT status, origin, decided_by FROM refund_requests WHERE purchase_id = ?', [pa1.id]))[0] : null;
  check(S, "E1b after an admin refund, buying again allows the buyer's own automatic refund",
    !!pa1 && re1.status === 200 && re1.json?.status === 'refunded' && rq1b?.origin === 'buyer' && rq1b.decided_by === 'auto', { request: rq1b });

  const eb = await user('buyer');
  const ec = await user('creator', { games: Object.fromEntries(Array.from({ length: limit + 1 }, (_, i) => ['E' + i, 199])) });
  const adm = [];
  for (let i = 0; i < limit; i++) {
    const s = await paidSale(ec.games['E' + i], 'pm_card_visa', { buyer: eb });
    const r = await admin.post(`/api/admin/purchases/${s.p.id}/refund`, {});
    const x = await waitFor(async () => { const y = await purchaseOf(s.order.id); return y.status === 'refunded' ? y : null; }, 40000, 2000);
    adm.push([r.status, x?.status, (await sql('SELECT origin FROM refund_requests WHERE purchase_id = ?', [s.p.id]))[0]?.origin]);
  }
  const e2 = await paidSale(ec.games['E' + limit], 'pm_card_visa', { buyer: eb });
  const re2 = await eb.post(`/api/me/purchases/${e2.p.id}/refund`, {});
  const rv2 = (await sql('SELECT refund_review_at FROM users WHERE id = ?', [eb.id]))[0]?.refund_review_at;
  check(S, `E2 after ${limit} admin refunds, the buyer's own next refund is still automatic`,
    adm.every((x) => x[0] === 200 && x[1] === 'refunded' && x[2] === 'admin') && re2.status === 200 && re2.json?.status === 'refunded' && !rv2,
    { admin_refunds: adm, own: [re2.status, re2.json?.status, re2.json?.review], refund_review_at: rv2 ?? null });
}

// ---- creator refund from a purchase-help case ----
S = 'Creator refund';
{
  const fresh = { 'x-paytest-fresh': '1' };
  const caseFor = async (s, body) => {
    const r = await s.b.post(`/api/me/purchases/${s.p.id}/help`, { body, topic: 'other' });
    if (r.status !== 200 || !r.json?.case?.id) throw new Error('case: ' + r.text.slice(0, 200));
    return r.json.case.id;
  };
  const caseRow = async (id) => (await sql('SELECT status, resolution FROM purchase_cases WHERE id = ?', [id]))[0];
  const c1 = await user('creator', { games: { K: 1999 } });
  const s1 = await paidSale(c1.games.K), k1 = await caseFor(s1, 'paytest: please refund');
  const r1c = await c1.post(`/api/console/purchase-help/${k1}/refund`, { note: 'paytest: refunded' }, fresh);
  const p1c = await waitFor(async () => { const x = await purchaseOf(s1.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
  const q1c = (await sql('SELECT status, origin FROM refund_requests WHERE purchase_id = ?', [s1.p.id]))[0], cs1 = await caseRow(k1);
  check(S, "C1 a creator refunds a sale from a buyer's case directly on their connected account (no platform balance check)",
    r1c.status === 200 && !!p1c && (await refundsOf(s1.pi, s1.account)).length === 1 && q1c?.status === 'refunded' && q1c.origin === 'creator' && cs1?.status === 'resolved' && cs1.resolution === 'refunded',
    { answer: [r1c.status, r1c.json?.code], sale: p1c?.status, request: q1c, case: cs1 });
}

// ---- refunds when a game is removed ----
S = 'Removal refunds';
{
  const rc = await user('creator', { games: { R: 299 } }), gR = rc.games.R;
  const rs = [];
  for (let i = 0; i < 3; i++) rs.push(await paidSale(gR));
  const badPi = 'pi_paytest_missing_' + rid(6);
  await sql('UPDATE purchases SET payment_intent = ? WHERE id = ?', [badPi, rs[1].p.id], true);
  const rm = await t('PATCH', `as/${admin.id}/api/admin/games/${gR.id}`, { action: 'remove', reason: 'paytest removal' }, { 'x-paytest-fresh': '1' });
  const g0 = (await sql('SELECT status, removal_refunds FROM projects WHERE id = ?', [gR.id]))[0];
  const j1 = await job('removal refunds');
  const pr = async () => Promise.all(rs.map(async (s) => (await sql('SELECT id, status, refund_job_attempts AS att, refund_job_retry_at AS retry FROM purchases WHERE id = ?', [s.p.id]))[0]));
  const after1 = await pr(), t1 = Date.now();
  const ok1 = await waitFor(async () => { const x = await pr(); return x[0].status === 'refunded' && x[2].status === 'refunded' ? x : null; }, 40000, 2000) || after1;
  const org = await sql('SELECT purchase_id, origin, status FROM refund_requests WHERE purchase_id IN (?, ?, ?)', rs.map((s) => s.p.id));
  const bad1 = ok1[1];
  check(S, 'D1 removal refunds run per order: the two good sales are refunded (origin removal), the failing one waits for retry',
    rm.status === 200 && g0?.status === 'removed' && g0.removal_refunds === 1 && ok1[0].status === 'refunded' && ok1[2].status === 'refunded'
      && bad1.status === 'paid' && bad1.att >= 1 && bad1.retry > t1 && bad1.retry < t1 + 10 * 60000
      && org.filter((x) => x.purchase_id !== rs[1].p.id).every((x) => x.origin === 'removal' && x.status === 'refunded')
      && (await sql('SELECT removal_refunds FROM projects WHERE id = ?', [gR.id]))[0].removal_refunds === 1,
    { remove: rm.status, game: g0, run: j1?.result, purchases: ok1.map((x) => ({ status: x.status, att: x.att })), requests: org });
  const j2 = await job('removal refunds'), bad2 = (await pr())[1];
  check(S, 'D2 a run before the retry time leaves the failing purchase alone',
    bad2.status === 'paid' && bad2.att === bad1.att && bad2.retry === bad1.retry, { run: j2?.result, before: bad1.att, after: bad2.att });
  await sql('UPDATE purchases SET refund_job_attempts = 7, refund_job_retry_at = ? WHERE id = ?', [Date.now() - 1000, rs[1].p.id], true);
  const j3 = await job('removal refunds'), bad3 = (await pr())[1], g3 = (await sql('SELECT removal_refunds FROM projects WHERE id = ?', [gR.id]))[0];
  await job('removal refunds');
  const bad4 = (await pr())[1];
  check(S, 'D3 the eighth failure sets the purchase aside (dead letter: attempts 8) and clears removal_refunds',
    bad3.status === 'paid' && bad3.att === 8 && g3.removal_refunds === 0 && bad4.att === 8 && bad4.status === 'paid',
    { run: j3?.result, att: [bad3.att, bad4.att], game_flag: g3.removal_refunds });
}

S = 'Stripe events';
const errs = await sql('SELECT type, error FROM stripe_events WHERE error IS NOT NULL OR processed_at IS NULL');
check(S, 'no Stripe event is left unprocessed or in error', errs.length === 0, errs.slice(0, 5));
note(S, `creator ${cr.id} (${ACCT}), admin ${admin.id}`);
done();
