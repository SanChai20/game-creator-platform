// Refunds: the buyer's self-service refund and its policy, refunds made at Stripe, partial refunds, refunds that fail
// or stay pending, the frequent-refunder rule, manual review and the admin's decisions.
import { t, user, buy, pay, sale, sql, state, stripe, job, purchaseOf, ledgerOf, journalOf, sum, fmt, waitFor, sleep, rid, check, note, notTestable, done } from './lib.mjs';

const cr = await user('creator'), G = cr.games;
const admin = await user('admin');
const jsum = async (ref) => sum(await journalOf(ref), 'amount');
const refundsOf = async (pi) => (await stripe('GET', '/refunds', { payment_intent: pi })).data || [];
const paidSale = async (g, pm, o) => { const s = await sale(g, pm, o); const p = await waitFor(() => purchaseOf(s.order.id), 20000, 1000); if (!p) throw new Error('sale not recorded: ' + JSON.stringify(s.pay).slice(0, 300)); return { ...s, p }; };
// settings are cached 15 s per isolate (src/settings.ts): wait them out, as lib.mjs putSettingRow does
const setting = async (patch) => { const r = await admin.put('/api/admin/settings', patch); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); await sleep(16000); };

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
// B9 (#533, audit R14/E04) a partial refund that succeeds and then fails: Stripe's refund-fail card (its refunds succeed,
// then turn failed a little later), refunded in part at Stripe. Read at the end.
const a9p = await paidSale(G.C, 'pm_card_refundFail');
const sr9 = await stripe('POST', '/refunds', { payment_intent: a9p.pi, amount: 500 });
const p9now = await waitFor(async () => { const x = await purchaseOf(a9p.order.id); return x.refunded_cents === 500 ? x : null; }, 90000, 3000);
const l9now = await ledgerOf(a9p.p.id);
check(S, 'B9 (#533) a partial refund of £5 on £19.99 made at Stripe on the refund-fail card first succeeds: the creator gives back 424p, the buyer keeps the game',
  sr9?.status === 'succeeded' && !!p9now && p9now.status === 'paid' && sum(l9now) === 1699 - 424, { stripe: [sr9?.id, sr9?.status], refunded: p9now?.refunded_cents, ledger: fmt(l9now) });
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
await sql("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds, closed) VALUES (?, ?, 1, 'live', ?, 'play', ?, ?, ?, ?, 1)", ['pl_' + a10b.p.id.slice(4, 16), G.B.id, a10b.b.id, t0, t0 + maxPlay * 60000 - 2000, t0 + maxPlay * 60000 - 2000, maxPlay * 60 - 2], true);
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
const f9 = await waitFor(async () => { const x = await refundsOf(a9p.pi); return x[0]?.status === 'failed' ? x : null; }, 420000, 10000);
const p9b = await waitFor(async () => { const x = await purchaseOf(a9p.order.id); return f9 && (x.refunded_cents || 0) === 0 && (await ledgerOf(a9p.p.id)).some((l) => l.kind === 'refund_failed') ? x : null; }, 120000, 5000);
const l9b = await ledgerOf(a9p.p.id);
check(S, 'B9b (#533) Stripe then reports that partial refund failed: the refunded total goes back to 0, the creator\'s 424p share comes back once (a refund_failed line), the sale stays paid, journal balanced',
  !!f9 && !!p9b && p9b.status === 'paid' && sum(l9b) === 1699 && l9b.filter((l) => l.kind === 'refund_failed').length === 1 && (await jsum(a9p.p.id)) === 0,
  { stripe: f9?.map((x) => [x.amount, x.status, x.failure_reason]) ?? (await refundsOf(a9p.pi)).map((x) => [x.amount, x.status]), sale: [(await purchaseOf(a9p.order.id))?.status, (await purchaseOf(a9p.order.id))?.refunded_cents], ledger: fmt(l9b) });

// ---- a sale's risk hold (#533, audit R14/E06) ----
S = 'Sale holds';
const h1 = await paidSale(G.A), hp1 = await purchaseOf(h1.order.id), hl1 = await ledgerOf(hp1.id);
check(S, 'H1 (#533) a new sale, read back once its paid event is answered: no risk hold is left (the "risk check pending" hold its own write carries was cleared by the risk check) and the creator\'s credit is not held',
  hp1.risk_hold == null && hl1.length === 1 && hl1[0].evidence_hold === 0, { risk_hold: hp1.risk_hold, ledger: fmt(hl1) });
note(S, 'H1: the pending hold itself is written and cleared within the paid event\'s one request, so from outside only its end state can be read; H2 stages the state a sale is left in when its check never finishes');
await sql("UPDATE purchases SET risk_hold = 'risk check pending' WHERE id = ?", [hp1.id], true);
await sql("UPDATE creator_ledger SET evidence_hold = 1 WHERE ref = ? AND kind = 'sale'", [hp1.id], true);
const hs = (await state({ creator: cr.id })).sales.find((x) => x.id === hp1.id);
const hw = (await t('POST', 'event', { ...h1.event, id: 'evt_paytest_' + Math.random().toString(16).slice(2, 12), type: 'checkout.session.async_payment_succeeded' })).json;
await sleep(3000);
const hp2 = await purchaseOf(h1.order.id), hl2 = await ledgerOf(hp1.id), hn = (await sql('SELECT COUNT(*) AS n FROM purchases WHERE order_id = ?', [h1.order.id]))[0].n;
check(S, 'H2 (#533) a sale whose risk check never finished (SQL: risk_hold "risk check pending" and its credit held, as the sale\'s own write leaves it) is finished by the next delivery of the same payment: the hold cleared, the credit released, nothing booked twice',
  hs?.risk_hold === 'risk check pending' && hw.status === 200 && hp2.risk_hold == null && hl2.length === 1 && hl2[0].evidence_hold === 0 && hn === 1 && (await jsum(hp1.id)) === 0,
  { staged: hs?.risk_hold, answer: hw.status, risk_hold: hp2.risk_hold, ledger: fmt(hl2), sales: hn });
// ---- refunds the platform made on its own (#549, audit E05) ----
S = 'Refund origin';
{
  // E1: an admin's refund is not the buyer's own: buying the game again leaves the new purchase refundable (B2 is the
  // counterpart: after the buyer's own refund, a game bought again is final)
  const e1 = await paidSale(G.A);
  const ea = await admin.post(`/api/admin/purchases/${e1.p.id}/refund`, {});
  const ep = await waitFor(async () => { const x = await purchaseOf(e1.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
  const eq = (await sql('SELECT status, origin, review_reason FROM refund_requests WHERE purchase_id = ?', [e1.p.id]))[0];
  check(S, 'E1 (#549) an admin\'s refund is on record with origin "admin" (one Stripe refund, share reversed)',
    ea.status === 200 && !!ep && eq?.origin === 'admin' && eq.status === 'refunded' && (await refundsOf(e1.pi)).length === 1 && sum(await ledgerOf(e1.p.id)) === 0, { answer: ea.status, sale: ep?.status, request: eq });
  const again1 = await buy(e1.b, G.A); await pay(again1.order);
  const pa1 = await waitFor(async () => (await sql("SELECT * FROM purchases WHERE order_id = ? AND status = 'paid'", [again1.order.id]))[0], 20000, 1000);
  const re1 = pa1 ? await e1.b.post(`/api/me/purchases/${pa1.id}/refund`, {}) : { status: 0, text: 'not bought' };
  const rq1b = pa1 ? (await sql('SELECT status, origin, decided_by FROM refund_requests WHERE purchase_id = ?', [pa1.id]))[0] : null;
  check(S, 'E1b (#549) the buyer buys the game again after the admin\'s refund: their own self-service refund of it is allowed and settled at once, as if the admin\'s had not happened (origin buyer, decided automatically)',
    !!pa1 && re1.status === 200 && re1.json?.status === 'refunded' && rq1b?.origin === 'buyer' && rq1b.decided_by === 'auto', { answer: [re1.status, re1.text?.slice(0, 160)], request: rq1b });
  // E2: admin refunds do not count towards the frequent-refunder limit
  const eb = await user('buyer'), ec = await user('creator', { games: Object.fromEntries(Array.from({ length: limit + 1 }, (_, i) => ['E' + i, 199])) });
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
  check(S, `E2 (#549) after ${limit} admin refunds (the limit is ${limit}), the buyer's own next refund is still automatic, not "frequent", and the account keeps self-service`,
    adm.every((x) => x[0] === 200 && x[1] === 'refunded' && x[2] === 'admin') && re2.status === 200 && re2.json?.status === 'refunded' && !rv2, { admin_refunds: adm, own: [re2.status, re2.json?.status, re2.json?.review], refund_review_at: rv2 ?? null });
}

// ---- a creator's refund from a purchase-help case (#557, audit R16) ----
S = 'Creator refund';
{
  const fresh = { 'x-paytest-fresh': '1' };
  const caseFor = async (s, body) => { const r = await s.b.post(`/api/me/purchases/${s.p.id}/help`, { body, topic: 'other' }); if (r.status !== 200 || !r.json?.case?.id) throw new Error('case: ' + r.text.slice(0, 200)); return r.json.case.id; };
  const caseRow = async (id) => (await sql('SELECT status, resolution, escalated_at FROM purchase_cases WHERE id = ?', [id]))[0];
  // C1 covered: the creator's earnings cover their share, so the refund is made at once and the case closed
  const c1 = await user('creator', { games: { K: 1999 } });
  const s1 = await paidSale(c1.games.K), k1 = await caseFor(s1, 'paytest: please refund');
  const r1c = await c1.post(`/api/console/purchase-help/${k1}/refund`, { note: 'paytest: refunded' }, fresh);
  const p1c = await waitFor(async () => { const x = await purchaseOf(s1.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
  const q1c = (await sql('SELECT status, origin, review_reason FROM refund_requests WHERE purchase_id = ?', [s1.p.id]))[0], cs1 = await caseRow(k1);
  check(S, 'C1 (#557) a creator refunds a sale from the buyer\'s case when their earnings cover their share: one Stripe refund at once, share reversed, request refunded (origin creator), case closed as refunded',
    r1c.status === 200 && !!p1c && (await refundsOf(s1.pi)).length === 1 && sum(await ledgerOf(s1.p.id)) === 0 && q1c?.status === 'refunded' && q1c.origin === 'creator' && cs1?.status === 'resolved' && cs1.resolution === 'refunded',
    { answer: [r1c.status, r1c.json?.code], sale: p1c?.status, request: q1c, case: cs1 });
  // C2 not covered: the creator's earnings (after an admin debit of £10, through the admin adjustment route) are below
  // their 1699p share of the sale
  const c2 = await user('creator', { games: { K: 1999 } });
  const s2 = await paidSale(c2.games.K);
  const adj = await admin.post(`/api/admin/payouts/adjust/${c2.id}`, { amount: '-10.00', note: 'paytest #557: share already paid out', key: 'paytest-557-' + s2.p.id.slice(-10) });
  await t('POST', 'mature', { creator: c2.id });
  const k2 = await caseFor(s2, 'paytest: please refund');
  const bal0 = (await state({ creator: c2.id })).balance;
  const r2c = await c2.post(`/api/console/purchase-help/${k2}/refund`, { note: 'paytest: agreed' }, fresh);
  await sleep(3000);
  const p2c = await purchaseOf(s2.order.id), q2c = (await sql('SELECT id, status, origin, review_reason, decided_by FROM refund_requests WHERE purchase_id = ?', [s2.p.id]))[0], cs2 = await caseRow(k2);
  const bal1 = (await state({ creator: c2.id })).balance, st2 = await refundsOf(s2.pi);
  check(S, 'C2 (#557) the creator agrees to a refund their earnings cannot cover (total 699p, share 1699p): nothing is refunded at Stripe, the sale stays paid, the request waits for the platform (pending, creator_short, origin creator), the case goes to the platform (escalated)',
    adj.status === 200 && r2c.status === 200 && st2.length === 0 && p2c.status === 'paid' && q2c?.status === 'pending' && q2c.review_reason === 'creator_short' && q2c.origin === 'creator' && !q2c.decided_by && cs2?.status === 'escalated' && !!cs2.escalated_at,
    { adjust: adj.status, answer: [r2c.status, r2c.json?.case?.status], stripe: st2.length, sale: p2c.status, request: q2c, case: cs2 });
  check(S, 'C2b (#557) while it waits the sale\'s credit is held: the 1699p share is no longer cleared (balance read back before and after)',
    bal0 && bal1 && bal0.cleared - bal1.cleared === 1699 && bal1.total === bal0.total, { before: bal0 && { total: bal0.total, cleared: bal0.cleared, held: bal0.held }, after: bal1 && { total: bal1.total, cleared: bal1.cleared, held: bal1.held } });
  const r2d = await c2.post(`/api/console/purchase-help/${k2}/refund`, {}, fresh);
  check(S, 'C2c (#557) the creator pressing refund again is refused (409 refund_in_progress), still nothing at Stripe',
    r2d.status === 409 && r2d.json?.code === 'refund_in_progress' && (await refundsOf(s2.pi)).length === 0, [r2d.status, r2d.json?.code]);
  const a2c = await admin.post(`/api/admin/cases/${k2}`, { action: 'refund', note: 'paytest: platform finishes it' });
  const p2d = await waitFor(async () => { const x = await purchaseOf(s2.order.id); return x.status === 'refunded' ? x : null; }, 40000, 2000);
  const q2d = (await sql('SELECT id, status, origin, review_reason, decided_by FROM refund_requests WHERE purchase_id = ?', [s2.p.id])), cs2d = await caseRow(k2), l2 = await ledgerOf(s2.p.id);
  check(S, 'C2d (#557) the admin\'s refund button on the case sends it once: one Stripe refund, the sale refunded, the share reversed (creator total 699p - 1699p = -1000p), the same request refunded, the case resolved as refunded',
    a2c.status === 200 && !!p2d && (await refundsOf(s2.pi)).length === 1 && sum(l2) === 0 && (await jsum(s2.p.id)) === 0 && q2d.length === 1 && q2d[0].id === q2c?.id && q2d[0].status === 'refunded' && cs2d?.status === 'resolved' && cs2d.resolution === 'refunded' && (await state({ creator: c2.id })).balance?.total === -1000,
    { answer: [a2c.status, a2c.json?.code], sale: p2d?.status, request: q2d, case: cs2d, ledger: fmt(l2), total: (await state({ creator: c2.id })).balance?.total });
}

// ---- refunds when a game is removed (#548, audit R15) ----
S = 'Removal refunds';
{
  const rc = await user('creator', { games: { R: 299 } }), gR = rc.games.R;
  const rs = [];
  for (let i = 0; i < 3; i++) rs.push(await paidSale(gR));
  // the middle purchase's payment is one Stripe cannot find (SQL: its payment_intent changed to an id that does not
  // exist), so its refund fails at Stripe on every attempt; the other two are ordinary
  const badPi = 'pi_paytest_missing_' + rid(6);
  await sql('UPDATE purchases SET payment_intent = ? WHERE id = ?', [badPi, rs[1].p.id], true);
  const rm = await t('PATCH', `as/${admin.id}/api/admin/games/${gR.id}`, { action: 'remove', reason: 'paytest #548' }, { 'x-paytest-fresh': '1' });
  const g0 = (await sql('SELECT status, removal_refunds FROM projects WHERE id = ?', [gR.id]))[0];
  const j1 = await job('removal refunds');
  const pr = async () => Promise.all(rs.map(async (s) => (await sql('SELECT id, status, refund_job_attempts AS att, refund_job_retry_at AS retry FROM purchases WHERE id = ?', [s.p.id]))[0]));
  const after1 = await pr(), t1 = Date.now();
  const ok1 = await waitFor(async () => { const x = await pr(); return x[0].status === 'refunded' && x[2].status === 'refunded' ? x : null; }, 40000, 2000) || after1;
  const org = await sql(`SELECT purchase_id, origin, status FROM refund_requests WHERE purchase_id IN (?, ?, ?)`, rs.map((s) => s.p.id));
  const bad1 = ok1[1];
  check(S, 'D1 (#548) a removed game\'s buyers are refunded per order: the two good purchases are refunded (origin removal) although the one between them fails at Stripe; the failing one stays paid with 1 attempt and a retry about 2 minutes on; the game keeps its refund flag',
    rm.status === 200 && g0?.status === 'removed' && g0.removal_refunds === 1 && ok1[0].status === 'refunded' && ok1[2].status === 'refunded' && bad1.status === 'paid' && bad1.att >= 1 && bad1.retry > t1 && bad1.retry < t1 + 10 * 60000
      && org.filter((x) => x.purchase_id !== rs[1].p.id).every((x) => x.origin === 'removal' && x.status === 'refunded') && (await sql('SELECT removal_refunds FROM projects WHERE id = ?', [gR.id]))[0].removal_refunds === 1,
    { remove: rm.status, game: g0, run: j1?.result, purchases: ok1.map((x) => ({ status: x.status, att: x.att, retry_in_s: x.retry ? Math.round((x.retry - t1) / 1000) : null })), requests: org });
  const j2 = await job('removal refunds'), bad2 = (await pr())[1];
  check(S, 'D2 (#548) a run before the retry time leaves the failing purchase alone (attempts and retry time unchanged)',
    bad2.status === 'paid' && bad2.att === bad1.att && bad2.retry === bad1.retry, { run: j2?.result, before: { att: bad1.att, retry: bad1.retry }, after: { att: bad2.att, retry: bad2.retry } });
  // seven failures already (SQL: attempts 7, retry time passed): the eighth sets it aside, and the game is done
  await sql('UPDATE purchases SET refund_job_attempts = 7, refund_job_retry_at = ? WHERE id = ?', [Date.now() - 1000, rs[1].p.id], true);
  const j3 = await job('removal refunds'), bad3 = (await pr())[1], g3 = (await sql('SELECT removal_refunds FROM projects WHERE id = ?', [gR.id]))[0];
  const j4 = await job('removal refunds'), bad4 = (await pr())[1];
  check(S, 'D3 (#548) the eighth failure sets the purchase aside (a dead letter: attempts 8, never picked again, still paid, nothing refunded) and the game\'s refund flag is cleared, as nothing else is due',
    bad3.status === 'paid' && bad3.att === 8 && g3.removal_refunds === 0 && bad4.att === 8 && bad4.status === 'paid', { runs: [j3?.result, j4?.result], purchase: { status: bad3.status, att: bad3.att }, after_next_run: bad4.att, game_flag: g3.removal_refunds });
  note(S, 'D3: the admin email sent at the eighth attempt (moneyAlertMail "a removal refund was set aside") is not recorded anywhere the suite can read');
  // the refund's exchange check (#548): a refund whose currency matches neither the order nor what the buyer paid (SQL:
  // the stored refund's currency set to usd and its exchange result cleared) is set aside at once instead of being tried every run
  const rf = (await sql('SELECT id FROM stripe_refunds WHERE purchase_id = ? LIMIT 1', [rs[0].p.id]))[0];
  if (rf) {
    await sql("UPDATE stripe_refunds SET currency = 'usd', fx_cents = NULL, fx_attempts = 0, fx_retry_at = NULL WHERE id = ?", [rf.id], true);
    // the job takes 10 rows a run, and the suite's own fresh refunds wait for it too: run it until it reaches this row
    const fxOf = async () => (await sql('SELECT fx_cents, fx_attempts, fx_retry_at FROM stripe_refunds WHERE id = ?', [rf.id]))[0];
    const runs = []; let fx1 = await fxOf();
    for (let i = 0; i < 8 && fx1.fx_cents == null && !fx1.fx_attempts; i++) { runs.push((await job('refund exchange'))?.result); fx1 = await fxOf(); }
    const jy = await job('refund exchange'), fx2 = await fxOf();
    check(S, 'D4 (#548) a refund\'s exchange check that can never be done (SQL: currency usd on a GBP sale) is set aside the first time a run reaches it (1 attempt, retry time far in the future) and not tried again by the next run',
      fx1.fx_cents == null && fx1.fx_attempts === 1 && fx1.fx_retry_at > Date.now() + 365 * 86400000 && fx2.fx_attempts === 1 && fx2.fx_retry_at === fx1.fx_retry_at, { runs_to_reach_it: runs.length, runs: [...runs, jy?.result], first: fx1, second: fx2 });
    await sql("UPDATE stripe_refunds SET currency = 'gbp', fx_cents = 0 WHERE id = ?", [rf.id], true);
  } else check(S, 'D4 (#548) the removal refund is stored in stripe_refunds', false, 'no stripe_refunds row');
  notTestable(S, 'D5 (#548) a refund exchange check that waits for a settled balance transaction (backoff 2, 4, 8 ... minutes, set aside after 8): every sandbox refund is in the order\'s own currency (GBP) or settles at once, so the "not settled yet" path cannot be reached without faking Stripe\'s answer');
}

S = 'Stripe events';
const errs = await sql("SELECT type, error FROM stripe_events WHERE error IS NOT NULL OR processed_at IS NULL");
check(S, 'no Stripe event is left unprocessed or in error', errs.length === 0, errs.slice(0, 5));
note(S, `creator ${cr.id}, admin ${admin.id}`);
done();
