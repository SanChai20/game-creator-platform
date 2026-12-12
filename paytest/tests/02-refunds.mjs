// Refunds: the buyer's self-service refund and its policy, refunds made at Stripe, partial refunds, refunds that fail
// or stay pending, the frequent-refunder rule, manual review and the admin's decisions.
import { t, user, buy, pay, sale, sql, stripe, purchaseOf, ledgerOf, journalOf, sum, fmt, waitFor, sleep, check, note, done } from './lib.mjs';

const cr = await user('creator'), G = cr.games;
const admin = await user('admin');
const jsum = async (ref) => sum(await journalOf(ref), 'amount');
const refundsOf = async (pi) => (await stripe('GET', '/refunds', { payment_intent: pi })).data || [];
const paidSale = async (g, pm, o) => { const s = await sale(g, pm, o); const p = await waitFor(() => purchaseOf(s.order.id), 20000, 1000); if (!p) throw new Error('sale not recorded: ' + JSON.stringify(s.pay).slice(0, 300)); return { ...s, p }; };
const setting = async (patch) => { const r = await admin.put('/api/admin/settings', patch); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); };

let S = 'Refund';
// B1 self-service refund: unplayed, inside the window
const z = await paidSale(G.A);
const r1 = await z.b.post(`/api/me/purchases/${z.p.id}/refund`, { note: 'paytest' });
check(S, 'B1 the buyer\'s refund request is settled at once', r1.status === 200 && r1.json?.status === 'refunded', [r1.status, r1.text.slice(0, 160)]);
let pz = await waitFor(async () => { const x = await purchaseOf(z.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
const refs1 = await refundsOf(z.pi);
check(S, 'B1 the sale is refunded and Stripe holds exactly one full refund', !!pz && refs1.length === 1 && refs1[0].amount === 499 && refs1[0].status === 'succeeded', { sale: pz?.status, stripe: refs1.map((x) => [x.amount, x.status, x.reason]) });
check(S, 'B1 the creator\'s share is taken back in full and the journal balances', sum(await ledgerOf(z.p.id)) === 0 && (await jsum(z.p.id)) === 0, fmt(await ledgerOf(z.p.id)));
check(S, 'B1 the buyer no longer owns the game', /"owned":false/.test((await z.b.get(`/api/games/${G.A.slug}`)).text));
const rq1 = (await sql('SELECT status, decided_by, platform_fee_cents, creator_net_cents FROM refund_requests WHERE purchase_id = ?', [z.p.id]))[0];
check(S, 'B1 the request is on record as refunded automatically with the split it reversed', rq1?.status === 'refunded' && rq1.decided_by === 'auto' && rq1.platform_fee_cents === 75 && rq1.creator_net_cents === 424, rq1);
const r1b = await z.b.post(`/api/me/purchases/${z.p.id}/refund`, {});
check(S, 'B2 a second request for the same purchase is refused', r1b.status === 409 && r1b.json?.code === 'refund_requested', [r1b.status, r1b.json?.code]);
const stranger = await user('buyer');
const r1c = await stranger.post(`/api/me/purchases/${z.p.id}/refund`, {});
check(S, 'B2 another account cannot refund someone else\'s purchase', r1c.status === 404, r1c.status);
// B2b bought again after a refund: final
const again = await buy(z.b, G.A); await pay(again.order);
const pa = await waitFor(async () => (await sql("SELECT * FROM purchases WHERE order_id = ? AND status = 'paid'", [again.order.id]))[0], 20000, 1000);
const r1d = pa ? await z.b.post(`/api/me/purchases/${pa.id}/refund`, {}) : { status: 0 };
check(S, 'B2 a game bought again after a refund cannot be refunded a second time', !!pa && r1d.status === 409 && /refunded_before/.test(r1d.text), [r1d.status, r1d.json?.code, r1d.text?.slice(0, 160)]);

// B3 a full refund made at Stripe (as from the Dashboard): reversed through Stripe's own events
const a3 = await paidSale(G.B);
const sr3 = await stripe('POST', '/refunds', { payment_intent: a3.pi });
const p3 = await waitFor(async () => { const x = await purchaseOf(a3.order.id); return x.status === 'refunded' ? x : null; }, 90000, 3000);
check(S, 'B3 a refund made at Stripe reverses the sale through the webhook', !!p3 && sum(await ledgerOf(a3.p.id)) === 0 && (await jsum(a3.p.id)) === 0, { stripe: sr3.status, sale: p3?.status, ledger: fmt(await ledgerOf(a3.p.id)) });
// B4 / B5 a partial refund, then the rest
const a4 = await paidSale(G.C);
await stripe('POST', '/refunds', { payment_intent: a4.pi, amount: 500 });
let p4 = await waitFor(async () => { const x = await purchaseOf(a4.order.id); return x.refunded_cents > 0 ? x : null; }, 90000, 3000);
let l4 = await ledgerOf(a4.p.id);
check(S, 'B4 a partial refund of £5 on £19.99: the buyer keeps the game; the creator gives back floor(1699 x 500 / 1999) = 424p', !!p4 && p4.status === 'paid' && p4.refunded_cents === 500 && sum(l4) === 1699 - 424 && (await jsum(a4.p.id)) === 0, { status: p4?.status, refunded: p4?.refunded_cents, ledger: fmt(l4) });
await stripe('POST', '/refunds', { payment_intent: a4.pi });
p4 = await waitFor(async () => { const x = await purchaseOf(a4.order.id); return x.status === 'refunded' ? x : null; }, 90000, 3000);
check(S, 'B5 refunding the rest ends the sale; the two reversals add up to the whole share, journal balanced', !!p4 && sum(await ledgerOf(a4.p.id)) === 0 && (await jsum(a4.p.id)) === 0, { status: p4?.status, ledger: fmt(await ledgerOf(a4.p.id)) });

// B6 / B7 started now, read at the end (Stripe changes the refund's state a little later)
const a6 = await paidSale(G.B, 'pm_card_refundFail');
const r6 = await a6.b.post(`/api/me/purchases/${a6.p.id}/refund`, {});
const a7 = await paidSale(G.B, 'pm_card_pendingRefund');
const r7 = await a7.b.post(`/api/me/purchases/${a7.p.id}/refund`, {});
const p7now = await purchaseOf(a7.order.id);
check(S, 'B7 a refund Stripe keeps pending: the request shows processing and the buyer keeps access meanwhile', r7.status === 200 && r7.json?.status === 'pending' && r7.json?.review === 'processing' && p7now.status === 'paid', [r7.status, r7.text.slice(0, 140), p7now.status]);

// B8 ten requests for one purchase at the same moment
const a8 = await paidSale(G.B);
const rs8 = await Promise.all(Array.from({ length: 10 }, () => a8.b.post(`/api/me/purchases/${a8.p.id}/refund`, {})));
await sleep(8000);
const refs8 = await refundsOf(a8.pi);
check(S, 'B8 ten refund requests at once make exactly one Stripe refund and one reversal', refs8.length === 1 && refs8[0].amount === 199 && sum(await ledgerOf(a8.p.id)) === 0 && (await ledgerOf(a8.p.id)).length === 2, { answers: rs8.map((x) => x.status).join(','), stripe: refs8.map((x) => [x.amount, x.status]), ledger: fmt(await ledgerOf(a8.p.id)) });

// ---- policy ----
S = 'Refund policy';
const win = Number((await sql("SELECT value FROM settings WHERE key = 'refund_window_hours'"))[0]?.value ?? 24), maxPlay = Number((await sql("SELECT value FROM settings WHERE key = 'refund_max_play_minutes'"))[0]?.value ?? 15);
// P1 outside the window (the purchase is dated back; nothing else about it changes)
const a9 = await paidSale(G.B);
await sql('UPDATE purchases SET created_at = created_at - ? WHERE id = ?', [(win * 3600 + 60) * 1000, a9.p.id], true);
const r9 = await a9.b.post(`/api/me/purchases/${a9.p.id}/refund`, {});
check(S, `P1 a purchase older than the ${win}-hour window is not refundable`, r9.status === 409 && r9.json?.code === 'not_refundable' && /window/.test(JSON.stringify(r9.json)), [r9.status, r9.json?.code, r9.json?.error?.slice(0, 120)]);
check(S, 'P1 nothing was refunded at Stripe', (await refundsOf(a9.pi)).length === 0);
// P2 played too long (a play session measured by the platform's own check-ins)
const a10 = await paidSale(G.B), t0 = Date.now() - 3600000;
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, ?, ?)", ['pl_' + a10.p.id.slice(4, 16), G.B.id, a10.b.id, t0, t0 + maxPlay * 60000, t0 + maxPlay * 60000, maxPlay * 60], true);
const r10 = await a10.b.post(`/api/me/purchases/${a10.p.id}/refund`, {});
check(S, `P2 a game played for ${maxPlay} minutes or more is not refundable`, r10.status === 409 && r10.json?.code === 'not_refundable' && /played/.test(JSON.stringify(r10.json)), [r10.status, r10.json?.code, r10.json?.error?.slice(0, 120)]);
// P2b just under the limit is refundable
const a10b = await paidSale(G.B);
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, ?, ?)", ['pl_' + a10b.p.id.slice(4, 16), G.B.id, a10b.b.id, t0, t0 + maxPlay * 60000 - 2000, t0 + maxPlay * 60000 - 2000, maxPlay * 60 - 2], true);
const r10b = await a10b.b.post(`/api/me/purchases/${a10b.p.id}/refund`, {});
check(S, 'P2 one played just under the limit is refunded', r10b.status === 200 && r10b.json?.status === 'refunded', [r10b.status, r10b.text.slice(0, 140)]);
// P3 a session that never reported in: the play time cannot be confirmed, so a person decides
const a11 = await paidSale(G.B);
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, NULL, 0)", ['pl_' + a11.p.id.slice(4, 16), G.B.id, a11.b.id, t0, t0], true);
const r11 = await a11.b.post(`/api/me/purchases/${a11.p.id}/refund`, {});
check(S, 'P3 a play session that never checked in sends the refund to a person (play_unconfirmed), nothing refunded yet', r11.status === 200 && r11.json?.status === 'pending' && r11.json?.review === 'play_unconfirmed' && (await refundsOf(a11.pi)).length === 0, [r11.status, r11.text.slice(0, 140)]);
const d11 = await admin.post(`/api/admin/refunds/${r11.json?.id}`, { action: 'deny', note: 'paytest: played' });
const p11 = await purchaseOf(a11.order.id);
check(S, 'P3 an admin denies it: the sale stays, nothing is refunded', d11.status === 200 && d11.json?.status === 'denied' && p11.status === 'paid' && (await refundsOf(a11.pi)).length === 0, [d11.status, d11.text.slice(0, 120)]);
const r11b = await a11.b.post(`/api/me/purchases/${a11.p.id}/refund`, {});
check(S, 'P3 a denied purchase cannot be asked again', r11b.status === 409, [r11b.status, r11b.json?.code]);

// P4 the frequent-refunder rule: after refund_limit_count refunds the next goes to a person and self-service ends
const limit = Number((await sql("SELECT value FROM settings WHERE key = 'refund_limit_count'"))[0]?.value ?? 3);
const fb = await user('buyer'), fr = await user('creator', { games: Object.fromEntries(Array.from({ length: limit + 2 }, (_, i) => ['G' + i, 199])) });
const got = [];
for (let i = 0; i < limit + 1; i++) { const s = await paidSale(fr.games['G' + i], 'pm_card_visa', { buyer: fb }); const rr = await fb.post(`/api/me/purchases/${s.p.id}/refund`, {}); got.push([rr.status, rr.json?.status, rr.json?.review]); if (i === limit) { got.last = { s, rr }; } }
check(S, `P4 the first ${limit} refunds are automatic, the next waits for a person as "frequent"`, got.slice(0, limit).every((x) => x[1] === 'refunded') && got[limit][1] === 'pending' && got[limit][2] === 'frequent', got.map((x) => x.join('/')));
check(S, 'P4 the account has lost self-service refunds', !!(await sql('SELECT refund_review_at FROM users WHERE id = ?', [fb.id]))[0]?.refund_review_at);
const ap = await admin.post(`/api/admin/refunds/${got.last.rr.json?.id}`, { action: 'approve', note: 'paytest' });
const pf = await waitFor(async () => { const x = await purchaseOf(got.last.s.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
check(S, 'P4 an admin approves the waiting request: refunded once at Stripe, share reversed', ap.status === 200 && !!pf && (await refundsOf(got.last.s.pi)).length === 1 && sum(await ledgerOf(got.last.s.p.id)) === 0, [ap.status, ap.text.slice(0, 120), pf?.status]);
const s5 = await paidSale(fr.games['G' + (limit + 1)], 'pm_card_visa', { buyer: fb }); const rr5 = await fb.post(`/api/me/purchases/${s5.p.id}/refund`, {});
check(S, 'P4 that account\'s later refunds wait for a person too (account)', rr5.json?.status === 'pending' && rr5.json?.review === 'account', [rr5.status, rr5.text.slice(0, 120)]);
const back = await admin.post(`/api/admin/users/${fb.id}/refund-review`, { on: false });
check(S, 'P4 an admin can give self-service back', back.status === 200 && !(await sql('SELECT refund_review_at FROM users WHERE id = ?', [fb.id]))[0]?.refund_review_at, back.status);

// P5 A/B: automatic refunds off, then on again
await setting({ refund_auto: false });
const a12 = await paidSale(G.B);
const r12 = await a12.b.post(`/api/me/purchases/${a12.p.id}/refund`, {});
await setting({ refund_auto: true });
check(S, 'P5 with automatic refunds switched off an eligible refund waits for an admin (manual)', r12.json?.status === 'pending' && r12.json?.review === 'manual' && (await refundsOf(a12.pi)).length === 0, [r12.status, r12.text.slice(0, 120)]);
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
await sql('UPDATE purchases SET created_at = created_at - ? WHERE id = ?', [5 * 86400000, a15.p.id], true);   // far outside the buyer's window
const ar = await admin.post(`/api/admin/purchases/${a15.p.id}/refund`, {});
const p15 = await waitFor(async () => { const x = await purchaseOf(a15.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
check(S, 'R1 an admin refunds a purchase directly, outside the buyer\'s window: one Stripe refund, share reversed, journal balanced', ar.status === 200 && !!p15 && (await refundsOf(a15.pi)).length === 1 && sum(await ledgerOf(a15.p.id)) === 0 && (await jsum(a15.p.id)) === 0, [ar.status, ar.text.slice(0, 120), p15?.status]);
const ar2 = await admin.post(`/api/admin/purchases/${a15.p.id}/refund`, {});
check(S, 'R1 refunding it again does nothing more', (await refundsOf(a15.pi)).length === 1 && sum(await ledgerOf(a15.p.id)) === 0, [ar2.status, ar2.json?.code]);
const nb = await user('buyer');
const ar3 = await nb.post(`/api/admin/purchases/${a13.p.id}/refund`, {});
check(S, 'R2 an ordinary account cannot use the admin refund route', ar3.status === 401 || ar3.status === 403 || ar3.status === 404, ar3.status);
// R1 called the route twice on purpose (the refund, then the refused repeat): both calls must be on record
const log = await sql("SELECT method, path, status FROM admin_log WHERE admin_id = ? AND path LIKE '/purchases/%/refund' ORDER BY id", [admin.id]);
check(S, 'R3 the admin\'s refund is written to the admin log, and so is the refused repeat', log.some((x) => x.status === 200) && log.some((x) => x.status === 400), log.map((x) => `${x.method} ${x.status}`));

// ---- B6 / B7 read back ----
S = 'Refund';
const f6 = await waitFor(async () => { const x = await refundsOf(a6.pi); return x[0]?.status === 'failed' ? x : null; }, 420000, 10000);
const p6 = await waitFor(async () => { const x = await purchaseOf(a6.order.id); return f6 && x.status === 'paid' && (await ledgerOf(a6.p.id)).some((l) => l.kind === 'refund_failed') ? x : null; }, 120000, 5000);
const rq6 = (await sql('SELECT status, review_reason, failure_reason FROM refund_requests WHERE purchase_id = ?', [a6.p.id]))[0];
check(S, 'B6 a refund that Stripe reports failed afterwards: the sale and the creator\'s share are restored, the request goes back to an admin, journal balanced',
  r6.json?.status === 'refunded' && !!f6 && !!p6 && sum(await ledgerOf(a6.p.id)) === 169 && (await jsum(a6.p.id)) === 0 && rq6?.status === 'pending' && rq6.review_reason === 'refund_failed' && /"owned":true/.test((await a6.b.get(`/api/games/${G.B.slug}`)).text),
  { first_answer: r6.json?.status, stripe: f6?.map((x) => [x.status, x.failure_reason]), sale: p6?.status, ledger: fmt(await ledgerOf(a6.p.id)), request: rq6 });
const fl = await admin.get('/api/admin/money');
check(S, 'B6 the failed refund is listed for the admin on the Money page', fl.status === 200 && JSON.stringify(fl.json).includes(a6.p.id), fl.status);
const p7 = await waitFor(async () => { const x = await purchaseOf(a7.order.id); return x.status === 'refunded' ? x : null; }, 300000, 10000);
check(S, 'B7 once Stripe reports the pending refund succeeded, the sale ends and the share is reversed once', !!p7 && sum(await ledgerOf(a7.p.id)) === 0 && (await ledgerOf(a7.p.id)).length === 2 && (await refundsOf(a7.pi)).length === 1, { sale: p7?.status ?? (await purchaseOf(a7.order.id)).status, stripe: (await refundsOf(a7.pi)).map((x) => [x.status]), ledger: fmt(await ledgerOf(a7.p.id)) });
const errs = await sql("SELECT type, error FROM stripe_events WHERE error IS NOT NULL OR processed_at IS NULL");
check(S, 'no Stripe event is left unprocessed or in error', errs.length === 0, errs.slice(0, 5));
note(S, `creator ${cr.id}, admin ${admin.id}`);
done();
