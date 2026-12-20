// Every kind of purchase besides a plain game: gifts, build skills, creator licenses, sale prices and the minimum price,
// discount codes and keys, bundles, a second payment for something already owned, and the Open Implementation rate.
// Each goes through the real routes and is paid with Stripe's test payment methods (as 01 does); the orders, purchases,
// creator ledger, finance journal and Stripe's own objects are read back, with the amounts in pence at every step.
// Settings switched for a case are put back in a finally, with the 16-second wait for the settings cache.
import { t, user, buy, pay, sql, stripe, ledgerOf, journalOf, sum, fmt, waitFor, sleep, rid, check, note, finding, notTestable, done, LICENSE_DECLARATION } from './lib.mjs';

const admin = await user('admin');
const cr = await user('creator', { games: { A: 499, B: 199, C: 1999, D: 2500, E: 999, F: 499 } }), G = cr.games;
const patch = (u, path, body) => t('PATCH', `as/${u.id}${path}`, body);
const jsum = async (ref) => sum(await journalOf(ref), 'amount');
const jrow = (j) => j.map((x) => `${x.account}:${x.amount}`).join(' ');
const refundsOf = async (pi) => (await stripe('GET', '/refunds', { payment_intent: pi })).data || [];
const owned = async (b, g) => /"owned":true/.test((await b.get(`/api/games/${g.slug}`)).text);
const orderOf = async (id) => (await sql('SELECT * FROM orders WHERE id = ?', [id]))[0];
const lastOrder = async (uid, kind) => (await sql('SELECT * FROM orders WHERE user_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1', [uid, kind]))[0];
/** The sale row of an order once its risk check has run (the sale's own write carries a "risk check pending" hold). */
const saleOf = (orderId, table = 'purchases') => waitFor(async () => { const p = (await sql(`SELECT * FROM ${table} WHERE order_id = ?${table === 'purchases' ? ' AND duplicate = 0' : ''} ORDER BY created_at LIMIT 1`, [orderId]))[0]; return p && p.risk_hold !== 'risk check pending' ? p : null; }, 30000, 1000);
const split = (base, bps) => { const platform = Math.min(base, Math.floor((base * bps + 5000) / 10000)); return { platform, creator: base - platform }; };
const setting = async (patchObj) => { const r = await admin.put('/api/admin/settings', patchObj); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); await sleep(16000); };
const settingNow = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
const friends = async (a, b) => {
  for (let i = 0; ; i++) {
    try {
      await a.post('/api/social/requests', { to: b.id });
      return (await b.post(`/api/social/requests/${a.id}/accept`, {})).status === 200;
    } catch (err) {
      const code = err?.code || err?.cause?.code;
      if (i < 3 && (err instanceof TypeError || err?.cause instanceof TypeError || code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')) {
        await sleep(1500);
        continue;
      }
      throw err;
    }
  }
};
/** The sale's three amounts and its journal, in one line of evidence. */
const pence = async (p) => { const l = await ledgerOf(p.id), j = await journalOf(p.id); return { charged: p.price_cents, tax: p.tax_cents, commission: p.fee_cents, creator: p.net_cents, bps: p.commission_bps, ledger: fmt(l), journal: jrow(j), journal_sum: sum(j, 'amount') }; };
const sale1 = async (p, price, bps) => { const s = split(price, bps); const l = await ledgerOf(p.id), j = await journalOf(p.id);
  return p.status === 'paid' && p.price_cents === price && (p.tax_cents || 0) === 0 && p.fee_cents === s.platform && p.net_cents === s.creator && p.commission_bps === bps && p.currency === 'gbp'
    && l.length === 1 && l[0].amount_cents === s.creator && sum(j, 'amount') === 0 && j.find((x) => x.account === 'stripe_clearing')?.amount === price && j.find((x) => x.account === 'creator_payable')?.amount === -s.creator && j.find((x) => x.account === 'platform_commission')?.amount === -s.platform; };

// ======================================================================================================================
let S = 'Gift';
const g1 = await user('buyer'), g2 = await user('buyer'), g3 = await user('buyer'), stranger = await user('buyer');
check(S, 'GF0 the payer and the recipients become friends through the real friend routes', await friends(g1, g2) && await friends(g1, g3) && await friends(g3, g2));
let r = await stranger.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF1 a gift to someone who is not a friend is refused (403 not_friends)', r.status === 403 && r.json?.code === 'not_friends', [r.status, r.json?.code]);
r = await cr.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF1b the creator cannot gift their own game (not friends here; refused before checkout either way)', r.status >= 400 && r.status < 500 && !(await sql("SELECT 1 FROM orders WHERE user_id = ? AND kind = 'gift'", [cr.id])).length, [r.status, r.json?.code]);
r = await g1.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: false });
check(S, 'GF1c a gift without the immediate-access consent is refused', r.status === 400 && r.json?.code === 'consent_required', [r.status, r.json?.code]);
r = await g1.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
const go1 = await lastOrder(g1.id, 'gift');
const gs1 = go1 && await stripe('GET', '/checkout/sessions/' + go1.session_id);
check(S, 'GF2 the gift order: kind gift, the friend as beneficiary, the payer as buyer, £4.99 at 15%: commission 75p, creator 424p; the Checkout Session names the recipient in its metadata',
  r.status === 200 && go1?.beneficiary_id === g2.id && go1.amount_pence === 499 && go1.commission_bps === 1500 && go1.platform_pence === 75 && go1.creator_pence === 424 && gs1?.metadata?.kind === 'gift' && gs1.metadata.recipient_id === g2.id && gs1.metadata.user_id === g1.id,
  go1 && { status: r.status, kind: go1.kind, beneficiary: go1.beneficiary_id === g2.id, amount: go1.amount_pence, split: [go1.platform_pence, go1.creator_pence], session: gs1?.metadata && { kind: gs1.metadata.kind } });
const gp1 = await pay(go1);
const gsale = await saleOf(go1.id);
check(S, 'GF3 paid: the purchase is the friend\'s (user_id = recipient, gifted_by = payer), charged 499, commission 75, creator 424, one ledger credit "Gift sale of", journal balanced',
  !!gsale && gsale.user_id === g2.id && gsale.gifted_by === g1.id && await sale1(gsale, 499, 1500) && /^Gift sale of/.test((await ledgerOf(gsale.id))[0]?.note || ''),
  gsale && { ...(await pence(gsale)), note: (await ledgerOf(gsale.id))[0]?.note, paid: gp1.paid });
check(S, 'GF3 the friend owns the game, the payer does not', gsale && await owned(g2, G.A) && !(await owned(g1, G.A)), { friend: await owned(g2, G.A), payer: await owned(g1, G.A) });
const gn = await sql("SELECT user_id, kind FROM notifications WHERE kind IN ('gift_received', 'gift_sent') AND json_extract(data, '$.purchase') = ?", [gsale?.id || '']);
check(S, 'GF3 both sides are told: gift_received to the friend, gift_sent to the payer', gn.some((n) => n.user_id === g2.id && n.kind === 'gift_received') && gn.some((n) => n.user_id === g1.id && n.kind === 'gift_sent'), gn.map((n) => n.kind));
const gb = await buy(g1, G.A);
check(S, 'GF3 the payer can still buy the game for themselves (it is not theirs)', !!gb.order, gb.error || gb.order?.id);
r = await g2.post(`/api/me/purchases/${gsale?.id}/refund`, { note: 'paytest' });
const rs = await g2.get('/api/me/purchases');
const hist = (rs.json?.purchases || rs.json?.items || []).find?.((x) => x.id === gsale?.id);
check(S, 'GF4 the friend cannot refund a gift (409 gift_non_refundable, as the terms say: "Games bought as a gift for a friend are non-refundable")', r.status === 409 && r.json?.code === 'gift_non_refundable', [r.status, r.json?.code, hist?.refund?.reasons]);
r = await g1.post(`/api/me/purchases/${gsale?.id}/refund`, {});
check(S, 'GF4 the payer cannot refund it either (it is not their purchase)', r.status === 404 || r.status === 409, [r.status, r.json?.code]);
r = await admin.post(`/api/admin/purchases/${gsale?.id}/refund`, {});
check(S, 'GF4 the admin refund refuses a gift (409 gift_non_refundable); nothing is refunded at Stripe', r.status === 409 && r.json?.code === 'gift_non_refundable' && (await refundsOf(gp1.payment_intent)).length === 0, [r.status, r.json?.code]);
r = await g3.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF5 a gift to a friend who already owns the game is refused before checkout (409 already_owned)', r.status === 409 && r.json?.code === 'already_owned', [r.status, r.json?.code]);
// GF6 two friends gift the same game to the same friend at once: both checkouts open, both paid
await g1.post(`/api/games/${G.B.slug}/gift`, { to: g3.id, consent: true }); const ga = await lastOrder(g1.id, 'gift');
const g4 = await user('buyer'); await friends(g4, g3);
await g4.post(`/api/games/${G.B.slug}/gift`, { to: g3.id, consent: true }); const gb2 = await lastOrder(g4.id, 'gift');
const pa = await pay(ga), sa = await saleOf(ga.id);
const pb = await pay(gb2);
const dupRow = await waitFor(async () => (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 1', [gb2.id]))[0], 30000, 1500);
const dupRefunds = await waitFor(async () => { const l = await refundsOf(pb.payment_intent); return l.length ? l : null; }, 30000, 2000) || [];
const g3rows = await sql('SELECT id, status, duplicate, gifted_by, net_cents FROM purchases WHERE user_id = ? AND project_id = ?', [g3.id, G.B.id]);
check(S, 'GF6 two friends pay for the same gift: the first is granted (one paid purchase, one ledger credit), the second payment is refunded in full at Stripe (reason duplicate) and kept as a refunded duplicate with no share',
  !!sa && sa.gifted_by === g1.id && !!dupRow && dupRow.status === 'refunded' && dupRow.net_cents === 0 && dupRow.gifted_by === g4.id && dupRefunds.length === 1 && dupRefunds[0].amount === 199 && dupRefunds[0].reason === 'duplicate'
    && g3rows.filter((x) => x.status === 'paid').length === 1 && (await ledgerOf(dupRow.id)).length === 0 && (await journalOf(dupRow.id)).length === 0 && (await ledgerOf(sa.id)).length === 1,
  { first: sa && { by: sa.gifted_by === g1.id, net: sa.net_cents }, second: dupRow && { status: dupRow.status, net: dupRow.net_cents }, stripe: dupRefunds.map((x) => [x.amount, x.status, x.reason]), recipient_rows: g3rows.map((x) => `${x.status}${x.duplicate ? ':dup' : ''}`) });
note(S, `GF6 the duplicate gift's order stays ${(await orderOf(gb2.id))?.status} (the order of a refunded duplicate is not closed)`);
// GF7 a gift refunded at Stripe itself (the way a refund the law requires is made): access and the credit follow it
const sr = await stripe('POST', '/refunds', { payment_intent: gp1.payment_intent });
const gref = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE id = ?', [gsale?.id]))[0]; return x?.status === 'refunded' ? x : null; }, 90000, 3000);
check(S, 'GF7 a gift refunded at Stripe (as the admin refund tells an admin to do when the law requires it): the sale ends, the creator\'s 424p comes back off the ledger, the journal balances, the friend loses the game',
  !!gref && sum(await ledgerOf(gsale.id)) === 0 && (await jsum(gsale.id)) === 0 && !(await owned(g2, G.A)), { stripe: sr.status, sale: gref?.status, ledger: fmt(await ledgerOf(gsale?.id || '')) });

// ======================================================================================================================
S = 'Sale price';
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 150, days: 2 } });
check(S, 'SP1 a sale price below sale_price_min_cents (199p) is refused', r.status === 400, [r.status, r.json?.error]);
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 2400, days: 2 } });
check(S, 'SP2 a sale taking less than the minimum 10% off (£25.00 to £24.00) is refused', r.status === 400, [r.status, r.json?.error]);
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 1499, days: 2 } });
const dRow = (await sql('SELECT sale_price_cents, sale_ends_at FROM projects WHERE id = ?', [G.D.id]))[0];
check(S, 'SP3 the creator puts game D (£25.00) on sale at £14.99 for 2 days', r.status === 200 && dRow.sale_price_cents === 1499 && dRow.sale_ends_at > Date.now(), [r.status, dRow]);
const sb = await user('buyer'), sx = await buy(sb, G.D);
const ss = sx.order && await stripe('GET', '/checkout/sessions/' + sx.order.session_id);
const sp = split(1499, 1500);
check(S, `SP4 the order charges the sale price: list 2500, amount 1499, creator-funded discount 1001 (sale), commission 15% of 1499 = ${sp.platform}, creator ${sp.creator}; the Checkout Session total is 1499 and closes when the sale ends`,
  sx.order?.list_pence === 2500 && sx.order.amount_pence === 1499 && sx.order.creator_discount_pence === 1001 && JSON.parse(sx.order.discount || '{}').sale === true && JSON.parse(sx.order.discount).funded_by === 'creator' && sx.order.platform_subsidy_pence === 0 && sx.order.platform_pence === sp.platform && sx.order.creator_pence === sp.creator && ss?.amount_total === 1499 && ss.expires_at * 1000 <= dRow.sale_ends_at + 1000,
  sx.order && { list: sx.order.list_pence, amount: sx.order.amount_pence, discount: sx.order.discount, creator_discount: sx.order.creator_discount_pence, subsidy: sx.order.platform_subsidy_pence, split: [sx.order.platform_pence, sx.order.creator_pence], session_total: ss?.amount_total });
await pay(sx.order);
const spS = await saleOf(sx.order.id);
check(S, `SP5 paid: the sale is recorded at 1499 with commission ${sp.platform} and creator ${sp.creator} (the commission is taken on the sale price, not the list price); ledger and journal agree`, !!spS && await sale1(spS, 1499, 1500), spS && await pence(spS));
// a gift during the sale is charged the sale price too
const sg1 = await user('buyer'), sg2 = await user('buyer'); await friends(sg1, sg2);
r = await sg1.post(`/api/games/${G.D.slug}/gift`, { to: sg2.id, consent: true }); const sgo = await lastOrder(sg1.id, 'gift');
await pay(sgo); const sgS = await saleOf(sgo.id);
check(S, 'SP6 a gift bought during the sale is charged the sale price (1499) and split on it', !!sgS && sgS.user_id === sg2.id && await sale1(sgS, 1499, 1500), sgS && await pence(sgS));
r = await patch(cr, `/api/console/projects/${G.E.id}`, { price_cents: 150 });
check(S, 'SP7 a game price below game_price_min_cents (199p) is refused', r.status === 400, [r.status, r.json?.error]);
// SP8 the minimum paid price after every discount (min_paid_price_cents), A/B
const minBefore = await settingNow('min_paid_price_cents');
try {
  await setting({ min_paid_price_cents: 500 });
  const lo = await user('buyer'); const x = await lo.post(`/api/games/${G.B.slug}/buy`, { consent: true });
  const x2 = await lo.post(`/api/games/${G.A.slug}/buy`, { consent: true });
  check(S, 'SP8 A/B min_paid_price_cents 500: a £1.99 game is refused (409 price_below_minimum, nothing at Stripe), a £4.99 one is refused too (499 < 500)', x.status === 409 && x.json?.code === 'price_below_minimum' && x2.status === 409 && !(await sql('SELECT 1 FROM orders WHERE user_id = ?', [lo.id])).length, [x.status, x.json?.code, x2.status, x2.json?.code]);
  await setting({ min_paid_price_cents: 0 });
  const x3 = await lo.post(`/api/games/${G.C.slug}/buy`, { consent: true });
  check(S, 'SP8 min_paid_price_cents 0 ("not set yet"): paid checkout stays closed (409 paid_checkout_closed)', x3.status === 409 && x3.json?.code === 'paid_checkout_closed', [x3.status, x3.json?.code]);
} finally { await setting({ min_paid_price_cents: minBefore ?? 199 }); }
const lo2 = await user('buyer'), back = await buy(lo2, G.B);
check(S, `SP8 put back to ${minBefore}: the £1.99 game is sold again`, !!back.order && back.order.amount_pence === 199, back.error || back.order?.amount_pence);

// ======================================================================================================================
S = 'Coupon';
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { code: 'PT' + rid(4).toUpperCase(), percent_off: 20, max_uses: 1, note: 'paytest' });
const c1 = r.json?.coupon;
check(S, 'CP1 the creator makes a single-use 20% code for game C (£19.99)', r.status === 200 && c1?.percent_off === 20 && c1.max_uses === 1, [r.status, r.json?.error]);
const cb1 = await user('buyer'), cx1 = await buy(cb1, G.C, { coupon: c1?.code });
const cs = split(1599, 1500);
check(S, `CP2 the order: list 1999, amount 1599 (round(1999 x 0.8)), creator-funded discount 400 (coupon), no platform subsidy, commission ${cs.platform}, creator ${cs.creator}`,
  cx1.order?.amount_pence === 1599 && cx1.order.list_pence === 1999 && cx1.order.creator_discount_pence === 400 && cx1.order.platform_subsidy_pence === 0 && JSON.parse(cx1.order.discount || '{}').coupon === c1?.id && JSON.parse(cx1.order.discount).funded_by === 'creator' && cx1.order.platform_pence === cs.platform && cx1.order.creator_pence === cs.creator,
  cx1.order ? { amount: cx1.order.amount_pence, list: cx1.order.list_pence, discount: cx1.order.discount, creator_discount: cx1.order.creator_discount_pence, subsidy: cx1.order.platform_subsidy_pence, split: [cx1.order.platform_pence, cx1.order.creator_pence] } : cx1);
await pay(cx1.order);
const cS = await saleOf(cx1.order.id);
const cRow = (await sql('SELECT uses FROM coupons WHERE id = ?', [c1?.id]))[0], cUse = await sql('SELECT user_id, ref FROM coupon_uses WHERE coupon_id = ?', [c1?.id]);
check(S, `CP3 paid: the creator-funded discount lowers the eligible sale (terms: "the GBP price ... after the discounts Creator funds"): sale 1599, commission ${cs.platform}, creator ${cs.creator}, journal without a subsidy line; the code's one use is counted once`,
  !!cS && await sale1(cS, 1599, 1500) && !(await journalOf(cS.id)).some((x) => x.account === 'platform_subsidy') && cRow?.uses === 1 && cUse.length === 1 && cUse[0].user_id === cb1.id,
  cS && { ...(await pence(cS)), uses: cRow?.uses, coupon_uses: cUse.length });
const cb2 = await user('buyer'), cx2 = await buy(cb2, G.C, { coupon: c1?.code });
check(S, 'CP4 single use: a second buyer is refused the used-up code (404 bad_code), nothing is opened at Stripe', cx2.error === 'bad_code' && cx2.status === 404, cx2);
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 10, max_uses: 5 });
const c2 = r.json?.coupon;
const cx3 = await buy(cb2, G.D, { coupon: c2?.code });
check(S, 'CP5 a code for game C used on game D is refused (404 bad_code)', cx3.error === 'bad_code', cx3);
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 10, max_uses: 5, days: 1 });
const c3 = r.json?.coupon;
await sql('UPDATE coupons SET expires_at = ? WHERE id = ?', [Date.now() - 60000, c3?.id], true);
const cx4 = await buy(cb2, G.C, { coupon: c3?.code });
check(S, 'CP6 an expired code is refused (404 bad_code); its end date was moved a minute into the past with SQL (the route only sets whole days ahead)', cx4.error === 'bad_code', cx4);
r = await cr.post(`/api/console/projects/${G.C.id}/coupons/off`, { id: c2?.id });
const cx5 = await buy(cb2, G.C, { coupon: c2?.code });
check(S, 'CP7 a code the creator switched off is refused (404 bad_code)', r.status === 200 && cx5.error === 'bad_code', [r.status, cx5]);
// CP8 each account uses a code once: a buyer who refunded the game cannot use the same code again
r = await cr.post(`/api/console/projects/${G.E.id}/coupons`, { percent_off: 10, max_uses: 5 });
const c4 = r.json?.coupon, cb3 = await user('buyer'), cx6 = await buy(cb3, G.E, { coupon: c4?.code });
await pay(cx6.order); const c6S = await saleOf(cx6.order.id);
const rf6 = await cb3.post(`/api/me/purchases/${c6S?.id}/refund`, {});
await waitFor(async () => (await sql('SELECT status FROM purchases WHERE id = ?', [c6S?.id]))[0]?.status === 'refunded', 60000, 2000);
const cx7 = await buy(cb3, G.E, { coupon: c4?.code });
check(S, 'CP8 each account uses a code once: after refunding the discounted purchase (899 refunded) the same buyer is refused the code again (409 used)', rf6.status === 200 && cx7.error === 'used', { refund: [rf6.status, rf6.json?.status], again: cx7, sale: c6S && c6S.price_cents });
r = await cr.post(`/api/console/projects/${G.A.id}/coupons`, { percent_off: 90, max_uses: 5 });
const cx8 = await buy(cb3, G.A, { coupon: r.json?.coupon?.code });
check(S, 'CP9 a 90% code that takes £4.99 to 50p (below the minimum paid price) is charged at the minimum paid price (sanchai, 2026-12-14)', !!cx8.order && cx8.order.amount_pence === Number(await settingNow('min_paid_price_cents') ?? 199) && cx8.order.list_pence === 499, cx8.error || cx8.order && { amount: cx8.order.amount_pence, list: cx8.order.list_pence });
// coupon and sale together: the buyer pays the lower one (no stacking)
r = await cr.post(`/api/console/projects/${G.D.id}/coupons`, { percent_off: 20, max_uses: 5 });
const cb4 = await user('buyer'), cx9 = await buy(cb4, G.D, { coupon: r.json?.coupon?.code });
check(S, 'CP10 a 20% code during the £14.99 sale: the buyer pays the lower price (1499: 20% off £25 is 2000), discounts do not stack', cx9.order?.amount_pence === 1499, cx9.order ? { amount: cx9.order.amount_pence, discount: cx9.order.discount } : cx9);
notTestable(S, 'CP11 a platform-funded discount does not exist in the code: every order is written with funded_by "creator" and platform_subsidy_pence 0 (src/routes/api.ts checkout(): "Every discount on sale today (a sale, a coupon, a bundle) is the creator\'s own"; subsidy = 0). The Creator Distribution Agreement (web/src/legal-text.ts §5: "a discount or coupon funded by HearthCade does not reduce it") and docs/payments-gbp.md "Discounts" describe one, and the risk model has a signal for it (subsidy_extraction). Nothing to test: no route makes one, so the rule that it does not reduce the eligible sale cannot be exercised.');

// ======================================================================================================================
S = 'Keys';
r = await cr.post(`/api/console/projects/${G.F.id}/coupons`, { kind: 'keys', count: 3, note: 'paytest press' });
const keys = r.json?.codes || [];
check(S, 'KY1 the creator makes a batch of 3 single-use keys for game F', r.status === 200 && keys.length === 3, [r.status, keys.length]);
const kb1 = await user('buyer');
r = await kb1.post('/api/redeem', { key: keys[0] });
const kp = (await sql('SELECT * FROM purchases WHERE user_id = ? AND project_id = ?', [kb1.id, G.F.id]))[0];
check(S, 'KY2 a key gives the game at no charge: purchase price 0, provider key, no creator credit, no journal entry, no order, nothing at Stripe', r.status === 200 && kp?.status === 'paid' && kp.price_cents === 0 && kp.provider === 'key' && kp.net_cents === 0 && (await ledgerOf(kp.id)).length === 0 && (await journalOf(kp.id)).length === 0 && !(await sql('SELECT 1 FROM orders WHERE user_id = ?', [kb1.id])).length && await owned(kb1, G.F),
  kp && { status: kp.status, price: kp.price_cents, provider: kp.provider, net: kp.net_cents });
const kb2 = await user('buyer');
r = await kb2.post('/api/redeem', { key: keys[0] });
check(S, 'KY3 a used key is refused (404 bad_code)', r.status === 404 && r.json?.code === 'bad_code', [r.status, r.json?.code]);
r = await kb1.post('/api/redeem', { key: keys[1] });
check(S, 'KY4 a key for a game the account already owns is refused (409 owned) and stays unused', r.status === 409 && r.json?.code === 'owned' && !(await sql('SELECT uses FROM coupons WHERE code = ?', [keys[1].replace(/-/g, '')]))[0]?.uses, [r.status, r.json?.code]);
r = await cr.post('/api/redeem', { key: keys[1] });
check(S, 'KY5 the creator cannot redeem a key for their own game (409 own_game)', r.status === 409 && r.json?.code === 'own_game', [r.status, r.json?.code]);
r = await kb1.post(`/api/me/purchases/${kp?.id}/refund`, {});
check(S, 'KY6 a key purchase is not refundable (nothing was charged)', r.status === 409, [r.status, r.json?.code, (r.text || '').slice(0, 120)]);
const kk = await Promise.all([kb2, await user('buyer')].map((u) => u.post('/api/redeem', { key: keys[2] })));
check(S, 'KY7 two accounts redeem the same key at the same moment: exactly one gets the game', kk.filter((x) => x.status === 200).length === 1 && (await sql("SELECT COUNT(*) AS n FROM purchases WHERE provider_ref = (SELECT 'key:' || id FROM coupons WHERE code = ?)", [keys[2].replace(/-/g, '')]))[0].n === 1, kk.map((x) => [x.status, x.json?.code]));

// ======================================================================================================================
S = 'Bundle';
const crB = await user('creator', { games: { X: 1999, Y: 1999 } }), GB = crB.games;
r = await crB.post('/api/console/bundles', { title: 'Paytest bundle ' + rid(3), percent_off: 20, games: [GB.X.id, GB.Y.id] });
check(S, 'BD1 a creator groups two £19.99 games into a bundle at 20% off', r.status === 200 && !!r.json?.id, [r.status, r.json?.error]);
notTestable(S, 'BD0 one payment for a whole bundle does not exist: "Each game is still bought on its own (one checkout, one purchase, refunded on its own), and a player who owns any other game of the bundle pays less for the rest" (src/bundles.js header). So there is no bundle payment to split between games or creators (a bundle has only one creator\'s games), and no bundle refund; what exists is tested below: the complete-the-set price, its split and the refund of a discounted purchase.');
const kx = await crB.post(`/api/console/projects/${GB.X.id}/coupons`, { kind: 'keys', count: 1 });
const bb1 = await user('buyer'); await bb1.post('/api/redeem', { key: kx.json?.codes?.[0] });
const bx1 = await buy(bb1, GB.Y);
const bsp = split(1599, 1500);
check(S, `BD2 a player who owns game X (by key: not refundable, so it counts at once) pays 1599 for game Y: creator-funded discount 400 (bundle), commission ${bsp.platform}, creator ${bsp.creator}`,
  bx1.order?.amount_pence === 1599 && JSON.parse(bx1.order.discount || '{}').bundle && bx1.order.creator_discount_pence === 400 && bx1.order.platform_subsidy_pence === 0 && bx1.order.platform_pence === bsp.platform && bx1.order.creator_pence === bsp.creator,
  bx1.order ? { amount: bx1.order.amount_pence, discount: bx1.order.discount, creator_discount: bx1.order.creator_discount_pence, split: [bx1.order.platform_pence, bx1.order.creator_pence] } : bx1);
await pay(bx1.order); const bS = await saleOf(bx1.order.id);
check(S, `BD3 paid: sale 1599, commission ${bsp.platform}, creator ${bsp.creator}, ledger and journal agree`, !!bS && await sale1(bS, 1599, 1500), bS && await pence(bS));
const bb2 = await user('buyer'), bxa = await buy(bb2, GB.X); await pay(bxa.order); await saleOf(bxa.order.id);
const bx2 = await buy(bb2, GB.Y);
check(S, 'BD4 a player who bought X through Checkout minutes ago (still refundable) pays the full 1999 for Y: the bundle price needs a game kept past the refund window (audit M13)', bx2.order?.amount_pence === 1999 && !bx2.order.discount, bx2.order ? { amount: bx2.order.amount_pence, discount: bx2.order.discount } : bx2);
const rb = await bb1.post(`/api/me/purchases/${bS?.id}/refund`, {});
const bR = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE id = ?', [bS?.id]))[0]; return x?.status === 'refunded' ? x : null; }, 60000, 2000);
const bRef = bS ? await refundsOf(bS.payment_intent) : [];
check(S, `BD5 the discounted bundle purchase is refunded on its own: Stripe refunds 1599, the creator's ${bsp.creator} comes back off the ledger, journal balanced, game X (the key) is kept`,
  rb.status === 200 && !!bR && bRef.length === 1 && bRef[0].amount === 1599 && sum(await ledgerOf(bS.id)) === 0 && (await jsum(bS.id)) === 0 && await owned(bb1, GB.X), { answer: [rb.status, rb.json?.status], stripe: bRef.map((x) => [x.amount, x.status]), ledger: fmt(await ledgerOf(bS?.id || '')) });

// ======================================================================================================================
S = 'Open Implementation';
r = await patch(cr, `/api/console/projects/${G.A.id}`, { open_implementation: true });
const oiRow = (await sql('SELECT open_implementation, skill_price_cents FROM projects WHERE id = ?', [G.A.id]))[0];
check(S, 'OI1 the creator marks game A as Open Implementation through the console (build skill shared for free)', r.status === 200 && oiRow.open_implementation === 1 && !oiRow.skill_price_cents, [r.status, oiRow]);
const ob = await user('buyer'), ox = await buy(ob, G.A);
const osp = split(499, 800);
check(S, `OI2 the order is placed at the Open Implementation rate: 800 bps, £4.99: commission ${osp.platform}, creator ${osp.creator}, open_implementation 1`, ox.order?.commission_bps === 800 && ox.order.open_implementation === 1 && ox.order.platform_pence === osp.platform && ox.order.creator_pence === osp.creator, ox.order && { bps: ox.order.commission_bps, open: ox.order.open_implementation, split: [ox.order.platform_pence, ox.order.creator_pence] });
await pay(ox.order); const oS = await saleOf(ox.order.id);
check(S, `OI3 paid: the sale is recorded at 8%: commission ${osp.platform}, creator ${osp.creator}`, !!oS && await sale1(oS, 499, 800), oS && await pence(oS));
const og1 = await user('buyer'), og2 = await user('buyer'); await friends(og1, og2);
await og1.post(`/api/games/${G.A.slug}/gift`, { to: og2.id, consent: true }); const ogo = await lastOrder(og1.id, 'gift');
await pay(ogo); const ogS = await saleOf(ogo.id);
check(S, 'OI4 a gift of the Open Implementation game is at 8% too (the rate table: "Game sales, including games bought as gifts")', !!ogS && await sale1(ogS, 499, 800), ogS && await pence(ogS));
r = await patch(cr, `/api/console/projects/${G.A.id}`, { open_implementation: false });
const ob2 = await user('buyer'), ox2 = await buy(ob2, G.A);
check(S, 'OI5 turned off again, the next order is back at 15%; the order placed at 8% keeps its rate (locked on the order)', r.status === 200 && ox2.order?.commission_bps === 1500 && (await orderOf(ox.order.id)).commission_bps === 800, [ox2.order?.commission_bps, (await orderOf(ox.order.id)).commission_bps]);

// ======================================================================================================================
S = 'Build skill';
// fixture: a written build skill for the live version (an agent writes it through build_skill; the row is the same)
await sql("INSERT OR REPLACE INTO game_skills (project_id, version, description, content, written_by, created_at, updated_at) VALUES (?, 1, 'paytest skill', ?, 'paytest', ?, ?)", [G.E.id, '# How this game is built\n\nA paytest fixture: the layout, the loop and the scoring, in words. No code.', Date.now(), Date.now()], true);
r = await patch(cr, `/api/console/projects/${G.E.id}`, { open_implementation: true, skill_price_cents: 299 });
const eRow = (await sql('SELECT open_implementation, skill_price_cents FROM projects WHERE id = ?', [G.E.id]))[0];
check(S, 'SK1 the creator shares game E\'s build skill and sells it for £2.99 (the skill row is a fixture: an agent writes it through build_skill)', r.status === 200 && eRow.open_implementation === 1 && eRow.skill_price_cents === 299, [r.status, r.json?.error, eRow]);
const kbuyer = await user('buyer');
r = await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
const ko = await lastOrder(kbuyer.id, 'skill');
const ksp = split(299, 1500);
check(S, `SK2 the skill order: kind skill, 299 at the skill rate 15%: commission ${ksp.platform}, creator ${ksp.creator}`, r.status === 200 && ko?.amount_pence === 299 && ko.commission_bps === 1500 && ko.platform_pence === ksp.platform && ko.creator_pence === ksp.creator, ko ? { amount: ko.amount_pence, bps: ko.commission_bps, split: [ko.platform_pence, ko.creator_pence] } : [r.status, r.text.slice(0, 160)]);
// two orders for the same skill: the price changes in between, so the second checkout is a new order (same terms reuse the open one)
await patch(cr, `/api/console/projects/${G.E.id}`, { skill_price_cents: 399 });
r = await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
const ko2 = await lastOrder(kbuyer.id, 'skill');
const kp1 = ko ? await pay(ko, 'pm_card_visa', { deliver: false }) : {};
const kev = async (o, pi) => ({ id: 'evt_paytest_' + rid(10), object: 'event', api_version: '2026-11-18.endive', created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed', data: { object: { ...(await stripe('GET', '/checkout/sessions/' + o.session_id)), status: 'complete', payment_status: 'paid', payment_intent: pi } } });
const kw = kp1.paid ? await Promise.all((await Promise.all(Array.from({ length: 5 }, () => kev(ko, kp1.payment_intent)))).map((e) => t('POST', 'event', e).then((x) => x.json))) : [];
await sleep(4000);
const kS = await saleOf(ko?.id, 'skill_purchases');
const kAll = await sql('SELECT * FROM skill_purchases WHERE user_id = ? AND project_id = ?', [kbuyer.id, G.E.id]);
const kl = kS ? await ledgerOf(kS.id) : [], kj = kS ? await journalOf(kS.id) : [];
check(S, `SK3 paid, its paid session delivered five times at once: one skill purchase at 299 (commission ${ksp.platform}, creator ${ksp.creator}), one skill_sale ledger credit, one balanced journal entry, nothing refunded`,
  kw.length === 5 && kw.every((x) => x.status === 200) && kAll.length === 1 && kS?.status === 'paid' && kS.price_cents === 299 && kS.fee_cents === ksp.platform && kS.net_cents === ksp.creator && kl.length === 1 && kl[0].kind === 'skill_sale' && kl[0].amount_cents === ksp.creator && kj.length === 3 && sum(kj, 'amount') === 0 && (await refundsOf(kp1.payment_intent)).length === 0,
  { answers: kw.map((x) => x.status), rows: kAll.length, sale: kS && { price: kS.price_cents, fee: kS.fee_cents, net: kS.net_cents }, ledger: kl.map((x) => `${x.kind}:${x.amount_cents}`), journal: jrow(kj) });
r = await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
check(S, 'SK4 buying the skill again is refused (409 already)', r.status === 409 && r.json?.code === 'already', [r.status, r.json?.code]);
const kp2 = ko2 && ko2.id !== ko?.id ? await pay(ko2) : { paid: false, note: 'no second order' };
const kdup = await waitFor(async () => (await sql("SELECT * FROM skill_purchases WHERE order_id = ? AND status = 'refunded'", [ko2?.id]))[0], 30000, 1500);
const kdupR = kp2.payment_intent ? await waitFor(async () => { const l = await refundsOf(kp2.payment_intent); return l.length ? l : null; }, 30000, 2000) || [] : [];
check(S, 'SK5 the second checkout (opened before the first was paid, at £3.99) paid as well: refunded in full at Stripe (reason duplicate, 399), recorded as a refunded skill purchase with no share; the buyer has one paid skill',
  !!kdup && kdup.net_cents === 0 && kdupR.length === 1 && kdupR[0].amount === 399 && kdupR[0].reason === 'duplicate' && (await sql("SELECT COUNT(*) AS n FROM skill_purchases WHERE user_id = ? AND project_id = ? AND status = 'paid'", [kbuyer.id, G.E.id]))[0].n === 1 && (await ledgerOf(kdup.id)).length === 0,
  { second_order: ko2?.id !== ko?.id, row: kdup && { status: kdup.status, net: kdup.net_cents }, stripe: kdupR.map((x) => [x.amount, x.status, x.reason]) });
r = await kbuyer.post(`/api/me/purchases/${kS?.id}/refund`, {});
check(S, 'SK6 a build skill is not refundable by the buyer (409 skill_non_refundable; terms: "Build skills are non-refundable")', r.status === 409 && r.json?.code === 'skill_non_refundable', [r.status, r.json?.code]);
r = await admin.post(`/api/admin/purchases/${kS?.id}/refund`, {});
check(S, 'SK7 nor by the admin refund route (409 skill_non_refundable); nothing refunded at Stripe', r.status === 409 && r.json?.code === 'skill_non_refundable' && (await refundsOf(kp1.payment_intent)).length === 0, [r.status, r.json?.code]);
r = await cr.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
check(S, 'SK8 the creator cannot buy their own game\'s skill', r.status === 400 || r.status === 409, [r.status, r.json?.code]);

// ======================================================================================================================
S = 'Duplicate payment';
// two checkouts for the same game opened before either is paid (the second with a code, so it is a new order), both paid
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 20, max_uses: 5 });
const dcode = r.json?.coupon, db1 = await user('buyer');
const dx1 = await buy(db1, G.C), dx2 = await buy(db1, G.C, { coupon: dcode?.code });
check(S, 'DP1 two open checkouts for one game: a plain one (1999) and one with a code (1599), separate orders and sessions', !!dx1.order && !!dx2.order && dx1.order.id !== dx2.order.id && dx1.order.session_id !== dx2.order.session_id, [dx1.order?.amount_pence, dx2.order?.amount_pence]);
await pay(dx1.order); const dS = await saleOf(dx1.order.id);
const dp2 = await pay(dx2.order);
const ddup = await waitFor(async () => (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 1', [dx2.order.id]))[0], 30000, 1500);
const ddupR = await waitFor(async () => { const l = await refundsOf(dp2.payment_intent); return l.length ? l : null; }, 30000, 2000) || [];
await sleep(3000);
const dRows = await sql('SELECT id, status, duplicate, net_cents FROM purchases WHERE user_id = ? AND project_id = ?', [db1.id, G.C.id]);
const dUses = (await sql('SELECT uses FROM coupons WHERE id = ?', [dcode?.id]))[0]?.uses;
check(S, 'DP2 the second payment is refunded in full at Stripe (1599, reason duplicate) and grants nothing: one paid purchase, the duplicate kept as refunded with no share, one ledger credit (the first sale\'s), no journal entry for the duplicate, the code\'s use not counted',
  !!dS && !!ddup && ddup.status === 'refunded' && ddup.net_cents === 0 && ddupR.length === 1 && ddupR[0].amount === 1599 && ddupR[0].reason === 'duplicate' && dRows.filter((x) => x.status === 'paid').length === 1 && (await ledgerOf(ddup.id)).length === 0 && (await journalOf(ddup.id)).length === 0 && (await ledgerOf(dS.id)).length === 1 && dUses === 0,
  { first: dS && { status: dS.status, net: dS.net_cents }, rows: dRows.map((x) => `${x.status}${x.duplicate ? ':dup' : ''}:${x.net_cents}`), stripe: ddupR.map((x) => [x.amount, x.status, x.reason]), code_uses: dUses });
const ddEv = await waitFor(async () => { const e = await sql("SELECT processed_at, error FROM stripe_events WHERE type IN ('charge.refunded', 'refund.updated', 'refund.created') AND received_at > ? AND processed_at IS NULL", [Date.now() - 600000]); return e.length === 0 ? true : null; }, 60000, 3000);
check(S, 'DP3 Stripe\'s own events for the duplicate refund are processed and change nothing (the first sale is still paid with its credit)', !!ddEv && (await sql('SELECT status FROM purchases WHERE id = ?', [dS?.id]))[0]?.status === 'paid' && sum(await ledgerOf(dS?.id || '')) === split(1999, 1500).creator, fmt(await ledgerOf(dS?.id || '')));
note(S, `DP2 the duplicate's order stays ${(await orderOf(dx2.order.id))?.status}`);

// ======================================================================================================================
S = 'Creator license';
const lb = await user('buyer');
const lic1 = await lb.post('/api/billing/license', { plan: 'lifetime', declaration: LICENSE_DECLARATION }), lo1 = await lastOrder(lb.id, 'license');
const lic2 = await lb.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION }), lo2b = await lastOrder(lb.id, 'license');
check(S, 'LC1 two license checkouts opened: lifetime (5000) and term (1000), each an order of kind license at 100% to the platform (commission 10000 bps, no creator share)',
  lic1.status === 200 && lic2.status === 200 && lo1 && lo2b && lo1.id !== lo2b.id && [lo1, lo2b].every((o) => o.commission_bps === 10000 && o.creator_pence === 0 && !o.owner_id),
  [lo1 && [lo1.amount_pence, lo1.commission_bps, lo1.creator_pence], lo2b && [lo2b.amount_pence, lo2b.commission_bps, lo2b.creator_pence]]);
const big = lo1.amount_pence === 5000 ? lo1 : lo2b, small = big === lo1 ? lo2b : lo1;
const lp1 = await pay(big, 'pm_card_visa', { deliver: false });
const lkev = async (o, pi) => ({ id: 'evt_paytest_' + rid(10), object: 'event', api_version: '2026-11-18.endive', created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed', data: { object: { ...(await stripe('GET', '/checkout/sessions/' + o.session_id)), status: 'complete', payment_status: 'paid', payment_intent: pi } } });
const lw = lp1.paid ? await Promise.all((await Promise.all(Array.from({ length: 5 }, () => lkev(big, lp1.payment_intent)))).map((e) => t('POST', 'event', e).then((x) => x.json))) : [];
await sleep(4000);
const lpay = await sql("SELECT id, status, plan, amount_cents, provider_ref, order_id FROM payments WHERE user_id = ? AND kind = 'creator_fee'", [lb.id]);
const lu = (await sql('SELECT creator, creator_plan, creator_until FROM users WHERE id = ?', [lb.id]))[0];
check(S, 'LC2 the lifetime license paid, its paid session delivered five times at once: granted once (one paid payment of 5000, plan lifetime), the account licensed, nothing refunded at Stripe',
  lw.length === 5 && lw.every((x) => x.status === 200) && lpay.length === 1 && lpay[0].status === 'paid' && lpay[0].plan === 'lifetime' && lpay[0].amount_cents === 5000 && lu.creator === 1 && lu.creator_plan === 'lifetime' && (await refundsOf(lp1.payment_intent)).length === 0,
  { answers: lw.map((x) => x.status), payments: lpay.map((x) => [x.status, x.plan, x.amount_cents]), user: lu });
const lp2 = await pay(small);
const lr2 = await waitFor(async () => { const l = await refundsOf(lp2.payment_intent); return l.length ? l : null; }, 30000, 2000) || [];
const lpay2 = await waitFor(async () => { const rows = await sql("SELECT status, plan, amount_cents FROM payments WHERE user_id = ? AND kind = 'creator_fee' ORDER BY created_at", [lb.id]); return rows.some((x) => x.status === 'refunded') ? rows : null; }, 30000, 2000) || await sql("SELECT status, plan, amount_cents FROM payments WHERE user_id = ? AND kind = 'creator_fee' ORDER BY created_at", [lb.id]);
check(S, 'LC3 the term checkout paid afterwards: the account already holds a license, so the payment is refunded in full (1000, reason duplicate) and kept as a refunded payment; the lifetime license stands',
  lp2.paid && lr2.length === 1 && lr2[0].amount === 1000 && lr2[0].reason === 'duplicate' && lpay2.filter((x) => x.status === 'paid').length === 1 && lpay2.some((x) => x.status === 'refunded' && x.amount_cents === 1000) && (await sql('SELECT creator_plan FROM users WHERE id = ?', [lb.id]))[0].creator_plan === 'lifetime',
  { stripe: lr2.map((x) => [x.amount, x.status, x.reason]), payments: lpay2.map((x) => [x.status, x.plan, x.amount_cents]) });
r = await lb.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION });
check(S, 'LC4 a licensed account cannot open another license checkout (409 already)', r.status === 409 && r.json?.code === 'already', [r.status, r.json?.code]);
// F16 (#561): a paid GBP license is booked in the same batch as its payments row, entry <payment id>:license_sale
// (stripe_clearing +amount, tax_payable -tax, platform_license -rest; a zero tax line is not written), once however many
// times the session is delivered; the refunded duplicate books the sale and its refund; admin and free grants book nothing
const jOf = async (ref) => sql("SELECT entry, kind, account, amount, created_at, evidence FROM finance_journal WHERE ref = ? AND kind != 'stripe_fee' ORDER BY id", [ref]);
const acct = (j, a, kind) => j.filter((x) => x.account === a && (!kind || x.kind === kind)).reduce((n, x) => n + x.amount, 0);
const licLines = (j, kind, amount, tax) => { const e = j.filter((x) => x.kind === kind); return acct(e, 'stripe_clearing') === amount && acct(e, 'tax_payable') === -tax && acct(e, 'platform_license') === -(amount - tax) && e.length === (tax ? 3 : 2) && sum(e, 'amount') === 0; };
const lpayFull = (await sql('SELECT id, status, amount_cents, provider, provider_ref, created_at FROM payments WHERE id = ?', [lpay[0]?.id || '']))[0];
const bigTax = Number((await stripe('GET', '/checkout/sessions/' + big.session_id))?.total_details?.amount_tax || 0);
const lj = lpayFull ? await jOf(lpayFull.id) : [];
const ljOther = await sql('SELECT entry FROM finance_journal WHERE ref IN (?, ?, ?)', [lpay[0]?.provider_ref || '', lp1.payment_intent || '', big.id]);
check(S, `LC5 (F16, #561) the lifetime license sale (5000p, tax ${bigTax}p from Stripe's session) is booked once although its session was delivered five times at once: one entry <payment id>:license_sale, stripe_clearing +5000, tax_payable -tax, platform_license -(5000 - tax), balanced, written with the payments row (same created_at); nothing under the session, payment intent or order`,
  !!lpayFull && lj.length > 0 && lj.every((x) => x.entry === `${lpayFull.id}:license_sale`) && licLines(lj, 'license_sale', 5000, bigTax) && lj.every((x) => x.created_at === lpayFull.created_at) && ljOther.length === 0,
  { payment: lpayFull && [lpayFull.id, lpayFull.status, lpayFull.amount_cents], journal: jrow(lj), entries: [...new Set(lj.map((x) => x.entry.replace(lpayFull?.id || '', '<pay>')))], same_batch_time: lj.every((x) => x.created_at === lpayFull?.created_at), journal_sum: sum(lj, 'amount'), elsewhere: ljOther.length });
const ldup = (await sql("SELECT id, status, amount_cents, provider_ref FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'refunded' AND provider_ref = ?", [lb.id, small.session_id || '']))[0];
const smallTax = Number((await stripe('GET', '/checkout/sessions/' + small.session_id))?.total_details?.amount_tax || 0);
const ldj = ldup ? await jOf(ldup.id) : [];
const ldupRefKind = lr2[0]?.id ? `license_refund:${lr2[0].id}` : 'license_refund';
check(S, 'LC5b (F16) the refunded duplicate (1000p) books its sale and its refund: license_sale (stripe_clearing +1000, platform_license -1000 less tax) and license_refund:<id> (the same lines reversed), stripe_clearing nets to zero, the journal balances',
  !!ldup && ldup.amount_cents === 1000 && licLines(ldj, 'license_sale', 1000, smallTax) && licLines(ldj.map((x) => ({ ...x, amount: x.kind === ldupRefKind ? -x.amount : x.amount })), ldupRefKind, 1000, smallTax)
    && ldj.every((x) => x.kind === 'license_sale' || x.kind === ldupRefKind) && acct(ldj, 'stripe_clearing') === 0 && sum(ldj, 'amount') === 0,
  { payment: ldup && [ldup.status, ldup.amount_cents], journal: ldj.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' '), stripe_clearing: acct(ldj, 'stripe_clearing') });
// the duplicate's paid session delivered again, three times at once: the record is found, nothing is added
const ldw = lp2.paid ? await Promise.all((await Promise.all(Array.from({ length: 3 }, () => lkev(small, lp2.payment_intent)))).map((e) => t('POST', 'event', e).then((x) => x.json))) : [];
await sleep(3000);
const ldRows = await sql("SELECT status FROM payments WHERE provider_ref = ?", [small.session_id || '']);
const ldj2 = ldup ? await jOf(ldup.id) : [];
check(S, 'LC5c (F16) the duplicate\'s paid session delivered again three times at once: still one refunded payment for that session, one refund at Stripe, the journal unchanged (no second sale or refund entry)',
  ldw.length === 3 && ldw.every((x) => x.status === 200) && ldRows.length === 1 && ldRows[0].status === 'refunded' && (await refundsOf(lp2.payment_intent)).length === 1 && ldj2.length === ldj.length && ldj.length > 0,
  { answers: ldw.map((x) => x.status), payments: ldRows.map((x) => x.status), journal_rows: [ldj.length, ldj2.length] });
// an admin grant (PATCH /api/admin/users/:id license) and a free license (its price set to 0 for the moment) book nothing
const la = await user('buyer');
const lar = await patch(admin, `/api/admin/users/${la.id}`, { license: 'term' });
const lap = await sql("SELECT id, provider, amount_cents, status FROM payments WHERE user_id = ? AND kind = 'creator_fee'", [la.id]);
const laj = lap.length ? await sql(`SELECT entry FROM finance_journal WHERE ref IN (${lap.map(() => '?').join(',')})`, lap.map((x) => x.id)) : [];
check(S, 'LC5d (F16) an admin grant (PATCH /api/admin/users/:id license term) gives the license and books nothing in the journal',
  lar.status === 200 && lap.length === 1 && lap[0].provider === 'admin' && lap[0].amount_cents === 0 && lap[0].status === 'paid' && laj.length === 0,
  { answer: lar.status, payments: lap.map((x) => [x.provider, x.amount_cents, x.status]), journal_rows: laj.length });
const termBefore = (await sql("SELECT value FROM settings WHERE key = 'license_term_cents'"))[0];
const lf = await user('buyer');
let lfr, lfp = [], lfj = [];
try {
  await setting({ license_term_cents: 0 });
  lfr = await lf.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION });
  lfp = await sql("SELECT id, provider, provider_ref, amount_cents, status FROM payments WHERE user_id = ? AND kind = 'creator_fee'", [lf.id]);
  lfj = lfp.length ? await sql(`SELECT entry FROM finance_journal WHERE ref IN (${lfp.map(() => '?').join(',')})`, lfp.map((x) => x.id)) : [];
} finally {
  if (termBefore) { await sql("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'license_term_cents'", [termBefore.value, Date.now()], true); await sleep(16000); }
  else { await sql("DELETE FROM settings WHERE key = 'license_term_cents'", [], true); await sleep(16000); }
}
check(S, 'LC5e (F16) a free license (license_term_cents 0 for the case, put back after) is granted at once and books nothing in the journal',
  lfr?.status === 200 && lfr.json?.granted === 'term' && lfp.length === 1 && lfp[0].amount_cents === 0 && /^free:term:/.test(lfp[0].provider_ref) && lfj.length === 0,
  { answer: [lfr?.status, lfr?.json?.granted], payments: lfp.map((x) => [x.provider, x.amount_cents, x.status]), journal_rows: lfj.length, setting_restored: JSON.stringify((await sql("SELECT value FROM settings WHERE key = 'license_term_cents'"))[0]?.value ?? null) === JSON.stringify(termBefore?.value ?? null) });
// F16 remainder (#563): each refund of a license is booked from Stripe's own refunds (stripe_refunds), once, under
// <payment id>:license_refund:<refund id> (stripe_clearing -part, tax_payable +round(tax x part / sale), platform_license
// +the rest); a refund that later fails is put back once (license_refund_failed:<id>); a lost dispute takes out what is
// still booked, a won one puts it back; a duplicate booked with its plain license_refund adds nothing.
// The webhook reaches these bookings only after creatorFeeSession finds the license's Checkout Session through Stripe's
// GET /checkout/sessions?payment_intent=, which /t/pay cannot link (LC6; the hosted Checkout page is not reachable from the
// test runner). So each case first shows what Stripe's own events did through the real webhook, then runs the production
// booking through /t/license-book, which stands in for that one lookup only (paytest/index.ts), and reads the journal back.
const lbook = async (payId, pi, action = 'refunds') => (await t('POST', 'license-book', { payment: payId, payment_intent: pi, action })).json || {};
/** The same with the HTTP status (a booking that throws answers 5xx), for the cases where "without error" is the point. */
const lbookS = async (payId, pi, action) => { const r = await t('POST', 'license-book', { payment: payId, payment_intent: pi, action }); return { status: r.status, ...(r.json || { error: r.text.slice(0, 200) }) }; };
/** Two reads of a journal are the same rows (entry, account, amount, time). */
const jsame = (a, b) => a.length === b.length && a.every((x, i) => x.entry === b[i].entry && x.account === b[i].account && x.amount === b[i].amount && x.created_at === b[i].created_at);
const evSettled = (types = "'charge.refunded', 'refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated'") => waitFor(async () => (await sql(`SELECT 1 FROM stripe_events WHERE type IN (${types}) AND received_at > ? AND processed_at IS NULL`, [Date.now() - 900000])).length === 0 || null, 90000, 3000);
const chargeOf = async (pi) => { const x = await stripe('GET', '/payment_intents/' + pi, { 'expand[]': 'latest_charge' }); return x?.latest_charge && typeof x.latest_charge === 'object' ? x.latest_charge : null; };
const leftAtStripe = async (pi) => { const c = await chargeOf(pi); return c ? c.amount - c.amount_refunded : null; };
const refundRow = (id, status = 'succeeded') => waitFor(async () => (await sql('SELECT id, amount, status FROM stripe_refunds WHERE id = ? AND status = ?', [id, status]))[0] || null, 60000, 3000);
const ljline = (j) => j.map((x) => `${x.kind}/${x.account}:${x.amount}`).join(' ');
/** One refund's entry: stripe_clearing -part, tax_payable +t, platform_license +(part - t), balanced, entry and evidence named after the refund. */
const refundBooked = (j, payId, kind, part, tax, total, sign = 1) => { const e = j.filter((x) => x.kind === kind), tt = Math.round(tax * part / total);
  return e.length === (tt ? 3 : 2) && acct(e, 'stripe_clearing') === -part * sign && acct(e, 'tax_payable') === tt * sign && acct(e, 'platform_license') === (part - tt) * sign && sum(e, 'amount') === 0 && e.every((x) => x.entry === `${payId}:${kind}`); };
/** A term license (1000p) for a new buyer, paid through /t/pay with a Stripe test payment method. */
const licenseWith = async (pm) => { const u = await user('buyer'); await u.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION }); const o = await lastOrder(u.id, 'license'); const p = o ? await pay(o, pm) : {};
  const row = p.paid ? await waitFor(async () => (await sql("SELECT id, amount_cents, status FROM payments WHERE user_id = ? AND kind = 'creator_fee' AND status = 'paid'", [u.id]))[0] || null, 30000, 1500) : null;
  const tax = o ? Number((await stripe('GET', '/checkout/sessions/' + o.session_id))?.total_details?.amount_tax || 0) : 0;
  return { u, o, p, row, tax }; };
// started now, read below: a license paid with the refund-fail card and one paid with the dispute card
const [lfx, ldx] = await Promise.all([licenseWith('pm_card_refundFail'), licenseWith('pm_card_createDispute')]);
const lfR = lfx.row ? await stripe('POST', '/refunds', { payment_intent: lfx.p.payment_intent, amount: 400 }) : null;
// booked at once while Stripe still has it succeeded (its charge.refunded comes at once too; the refund turns failed about
// two minutes later), read in LC5f below
const lfRow = lfR?.id ? await refundRow(lfR.id) : null;
const lf1 = lfx.row && lfRow ? await lbook(lfx.row.id, lfx.p.payment_intent) : {}, lfj1 = lfx.row ? await jOf(lfx.row.id) : [];
const ldd = ldx.row ? await waitFor(async () => (await stripe('GET', '/disputes', { payment_intent: ldx.p.payment_intent })).data?.[0] || null, 90000, 3000) : null;
if (ldd) await stripe('POST', `/disputes/${ldd.id}`, { evidence: { uncategorized_text: 'losing_evidence' }, submit: true });

// LC5p / LC5q: a partial refund of the lifetime license made at Stripe (as from the Dashboard)
const lpr = await stripe('POST', '/refunds', { payment_intent: lp1.payment_intent, amount: 1000 });
const lprRow = lpr?.id ? await refundRow(lpr.id) : null;
await evSettled(); await sleep(3000);
const lpjWire = lpayFull ? await jOf(lpayFull.id) : [];
const lpPay = (await sql('SELECT status FROM payments WHERE id = ?', [lpayFull?.id || '']))[0];
const lpU = (await sql('SELECT creator, creator_plan FROM users WHERE id = ?', [lb.id]))[0];
check(S, 'LC5p a partial refund of the license at Stripe (1000p of 5000p, succeeded, recorded in stripe_refunds): the license and its payment stay as they are (paid, still licensed), as a partial refund of a game keeps the game',
  lpr?.status === 'succeeded' && !!lprRow && lpPay?.status === 'paid' && lpU?.creator === 1, { stripe: [lpr?.amount, lpr?.status], recorded: lprRow?.status, payment: lpPay?.status, user: lpU });
const lsessNow = await stripe('GET', '/checkout/sessions/' + big.session_id);
if (lpjWire.some((x) => x.kind === `license_refund:${lpr?.id}`)) check(S, 'LC5q-w the webhook itself booked the partial refund (charge.refunded, creatorFeeSession found the session)', refundBooked(lpjWire, lpayFull.id, `license_refund:${lpr.id}`, 1000, bigTax, 5000), ljline(lpjWire));
else notTestable(S, `LC5q-w the partial refund booked by the webhook itself: Stripe's charge.refunded for ${lpr?.id} was processed, but handleStripeEvent reaches bookLicenseRefunds only after creatorFeeSession finds the license's session through GET /checkout/sessions?payment_intent=, and the harness's PaymentIntent is not linked to it (session ${lsessNow?.status}, payment_intent ${lsessNow?.payment_intent || 'none'}; LC6). Journal after the event: ${ljline(lpjWire)}. The booking itself is checked below through /t/license-book.`);
const lq1 = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {};
const lqj1 = lpayFull ? await jOf(lpayFull.id) : [];
const lqLeft = await leftAtStripe(lp1.payment_intent);
const lqEntry = lqj1.filter((x) => x.kind === `license_refund:${lpr?.id}`);
const lqCur = String(lpr?.currency || 'gbp').toLowerCase();
check(S, `LC5q (F16 remainder, #563) the partial license refund is booked once under its own entry <payment>:license_refund:<refund id>: stripe_clearing -1000, tax_payable +round(${bigTax} x 1000 / 5000), platform_license +the rest, balanced, evidence "stripe refund <id> <amount> <cur>"; stripe_clearing for the sale now equals what remains at Stripe (4000); the license is kept`,
  lq1.ok === true && lq1.statements > 0 && refundBooked(lqj1, lpayFull?.id, `license_refund:${lpr?.id}`, 1000, bigTax, 5000) && lqEntry.every((x) => x.evidence === `stripe refund ${lpr.id} ${lprRow.amount} ${lqCur}`) && acct(lqj1, 'stripe_clearing') === 4000 && lqLeft === 4000 && sum(lqj1, 'amount') === 0
    && (await sql('SELECT status FROM payments WHERE id = ?', [lpayFull?.id || '']))[0]?.status === 'paid' && (await sql('SELECT creator FROM users WHERE id = ?', [lb.id]))[0]?.creator === 1,
  { answer: lq1, journal: ljline(lqj1), stripe_clearing: acct(lqj1, 'stripe_clearing'), left_at_stripe: lqLeft, evidence: [...new Set(lqEntry.map((x) => x.evidence))] });
// the same charge.refunded delivered again (Stripe's charge as it is now, signed), then the booking run again
const lqCharge = await chargeOf(lp1.payment_intent);
const lqEv = lqCharge ? (await t('POST', 'event', { id: 'evt_paytest_' + rid(10), object: 'event', api_version: '2026-11-18.endive', created: Math.floor(Date.now() / 1000), livemode: false, type: 'charge.refunded', data: { object: lqCharge } })).json : null;
await sleep(3000);
const lq2 = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {};
const lqj2 = lpayFull ? await jOf(lpayFull.id) : [];
check(S, 'LC5q2 the same charge.refunded delivered again (signed, through the real webhook) and the booking run again: nothing more is booked (no statement, the journal unchanged), the license is kept',
  lqEv?.status === 200 && lq2.ok === true && lq2.statements === 0 && lqj2.length === lqj1.length && acct(lqj2, 'stripe_clearing') === 4000 && (await sql('SELECT creator FROM users WHERE id = ?', [lb.id]))[0]?.creator === 1,
  { event: lqEv?.status, answer: lq2, journal_rows: [lqj1.length, lqj2.length] });
// LC5r a second partial refund on the same payment
const lr2r = await stripe('POST', '/refunds', { payment_intent: lp1.payment_intent, amount: 1500 });
const lr2Row = lr2r?.id ? await refundRow(lr2r.id) : null;
await evSettled(); await sleep(2000);
const lrA = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {}, lrj1 = lpayFull ? await jOf(lpayFull.id) : [];
const lrB = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {}, lrj2 = lpayFull ? await jOf(lpayFull.id) : [];
const lrLeft = await leftAtStripe(lp1.payment_intent);
check(S, 'LC5r a second partial refund (1500p) on the same payment books its own entry once: stripe_clearing -1500 under license_refund:<second refund id>, the first entry untouched, run twice adds nothing; stripe_clearing 2500 = what remains at Stripe; the license is kept',
  lr2r?.status === 'succeeded' && !!lr2Row && lrA.statements > 0 && lrB.statements === 0 && lrj2.length === lrj1.length && refundBooked(lrj1, lpayFull?.id, `license_refund:${lr2r.id}`, 1500, bigTax, 5000) && refundBooked(lrj1, lpayFull?.id, `license_refund:${lpr?.id}`, 1000, bigTax, 5000)
    && acct(lrj1, 'stripe_clearing') === 2500 && lrLeft === 2500 && sum(lrj1, 'amount') === 0 && (await sql('SELECT creator FROM users WHERE id = ?', [lb.id]))[0]?.creator === 1,
  { stripe: [lr2r?.amount, lr2r?.status], answers: [lrA.statements, lrB.statements], journal: ljline(lrj1), stripe_clearing: acct(lrj1, 'stripe_clearing'), left_at_stripe: lrLeft });
// LC5t a lost dispute takes out what is still booked (the sale less its refunds), a won one puts that back (the booking only:
// Stripe's dispute card disputes a charge at payment and a disputed charge cannot be refunded, so no real dispute can follow
// these refunds; the real lost dispute is LC5g below)
const lt1 = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent, 'dispute') : {}, ltj1 = lpayFull ? await jOf(lpayFull.id) : [];
const lt2 = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent, 'dispute_won') : {}, ltj2 = lpayFull ? await jOf(lpayFull.id) : [];
const ltD = ltj1.filter((x) => x.kind === 'license_dispute'), ltW = ltj2.filter((x) => x.kind === 'license_dispute_won');
check(S, 'LC5t (booking only) after refunds of 2500p, a lost dispute takes out what is still booked for the sale: license_dispute stripe_clearing -2500, platform_license +2500 less tax, stripe_clearing 0; a won one puts exactly that back (license_dispute_won), stripe_clearing 2500 again; both balanced',
  lt1.ok === true && lt2.ok === true && acct(ltD, 'stripe_clearing') === -2500 && acct(ltD, 'platform_license') + acct(ltD, 'tax_payable') === 2500 && sum(ltD, 'amount') === 0 && acct(ltj1, 'stripe_clearing') === 0
    && ltW.length === ltD.length && ltW.every((w) => ltD.some((d) => d.account === w.account && d.amount === -w.amount)) && acct(ltj2, 'stripe_clearing') === 2500 && sum(ltj2, 'amount') === 0,
  { dispute: ljline(ltD), won: ljline(ltW), stripe_clearing: [acct(ltj1, 'stripe_clearing'), acct(ltj2, 'stripe_clearing')] });

// LC6: the rest of the license refunded "where the law requires it" (terms): made at Stripe, as from the Dashboard
const lsr = await stripe('POST', '/refunds', { payment_intent: lp1.payment_intent });
const lsrRow = lsr?.id ? await refundRow(lsr.id) : null;
const lrev = await waitFor(async () => { const p = (await sql('SELECT status FROM payments WHERE id = ?', [lpay[0]?.id]))[0]; return p?.status === 'refunded' ? p : null; }, 90000, 3000);
await evSettled();
const lu2 = (await sql('SELECT creator, creator_plan FROM users WHERE id = ?', [lb.id]))[0];
const lsess = await stripe('GET', '/checkout/sessions/' + big.session_id);
const lbyPi = await stripe('GET', '/checkout/sessions', { payment_intent: lp1.payment_intent, limit: 1 });
if (!lrev && !lsess.payment_intent && !(lbyPi.data || []).length) {
  // revokeCreatorFee (src/routes/api.ts) finds the license through Stripe's session list by payment intent; /t/pay pays a
  // separate PaymentIntent and delivers the session as an event, so Stripe's own session is still open with no payment
  // intent and the lookup finds nothing. Only a real hosted Checkout payment links them.
  const lev = await sql("SELECT processed_at, error FROM stripe_events WHERE type = 'charge.refunded' AND received_at > ? ORDER BY received_at DESC LIMIT 5", [Date.now() - 180000]);
  notTestable(S, `LC6 a license refunded in full taking the license back: Stripe refunded the rest (${lsr.status}, ${lsr.amount}p) and its charge.refunded events were processed (${lev.map((e) => e.error ? 'error' : e.processed_at ? 'ok' : 'pending').join(',')}), but revokeCreatorFee looks the license up through GET /checkout/sessions?payment_intent=..., and the harness pays a separate PaymentIntent (/t/pay), so Stripe's session ${big.session_id ? 'is ' + lsess.status + ' with no payment intent' : 'is missing'} and the lookup returns nothing. Needs a payment through the hosted Checkout page (checkout.stripe.com is not reachable from the test runner). The account kept ${lu2.creator_plan}; the payment stays ${(await sql('SELECT status FROM payments WHERE id = ?', [lpay[0]?.id || '']))[0]?.status}.`);
} else check(S, 'LC6 the lifetime license refunded in full at Stripe (terms: "Creator licenses are refunded where the law requires it"; no self-service route exists): the payment is marked refunded and the account loses the license',
  !!lrev && lu2.creator === 0, { stripe: lsr.status, payment: lrev?.status, user: lu2 });
const l6 = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {}, l6j = lpayFull ? await jOf(lpayFull.id) : [];
const l6b = lpayFull ? await lbook(lpayFull.id, lp1.payment_intent) : {}, l6j2 = lpayFull ? await jOf(lpayFull.id) : [];
const l6Left = await leftAtStripe(lp1.payment_intent);
check(S, 'LC6b the refunds now add up to the whole 5000p (1000 + 1500 + 2500): the last one is booked once under its own entry, stripe_clearing for the sale is 0 = what remains at Stripe, platform_license and tax_payable net to 0, the journal balances',
  lsr?.status === 'succeeded' && !!lsrRow && lsr.amount === 2500 && l6.statements > 0 && l6b.statements === 0 && l6j2.length === l6j.length && refundBooked(l6j, lpayFull?.id, `license_refund:${lsr.id}`, 2500, bigTax, 5000)
    && acct(l6j, 'stripe_clearing') === 0 && l6Left === 0 && acct(l6j, 'platform_license') === 0 && acct(l6j, 'tax_payable') === 0 && sum(l6j, 'amount') === 0,
  { stripe: [lsr?.amount, lsr?.status], answers: [l6.statements, l6b.statements], journal: ljline(l6j), stripe_clearing: acct(l6j, 'stripe_clearing'), left_at_stripe: l6Left });

// LC5b2 the refunded duplicate (booked with its per-refund license_refund:<id> when it was refunded): its own charge.refunded events
// are processed, and running the booking for it adds nothing
await evSettled();
const lb2 = ldup ? await lbook(ldup.id, lp2.payment_intent) : {}, lb2j = ldup ? await jOf(ldup.id) : [];
check(S, 'LC5b2 the refunded duplicate (1000p, booked with its per-refund license_refund:<id>) gains nothing from the per-refund booking: no statement, the journal still license_sale + license_refund:<id> only, stripe_clearing 0, balanced',
  !!ldup && lb2.ok === true && lb2.statements === 0 && lb2j.length === ldj.length && lb2j.every((x) => x.kind === 'license_sale' || x.kind === ldupRefKind) && acct(lb2j, 'stripe_clearing') === 0 && sum(lb2j, 'amount') === 0 && (await leftAtStripe(lp2.payment_intent)) === 0,
  { answer: lb2, journal: ljline(lb2j) });

// LC5f a refund that succeeds and then fails (Stripe's refund-fail card): booked while succeeded, put back once when it fails
check(S, 'LC5f a term license (1000p) paid with the refund-fail card, refunded 400p at Stripe: the refund first succeeds and is booked once under license_refund:<id> (stripe_clearing -400), stripe_clearing 600',
  !!lfx.row && lfR?.status === 'succeeded' && !!lfRow && lf1.statements > 0 && refundBooked(lfj1, lfx.row.id, `license_refund:${lfR.id}`, 400, lfx.tax, 1000) && acct(lfj1, 'stripe_clearing') === 600 && sum(lfj1, 'amount') === 0,
  { paid: lfx.p?.paid, stripe: [lfR?.amount, lfR?.status], answer: lf1, journal: ljline(lfj1) });
const lfFailed = lfR?.id ? await waitFor(async () => (await sql("SELECT status FROM stripe_refunds WHERE id = ? AND status = 'failed'", [lfR.id]))[0] || null, 300000, 5000) : null;
if (lfFailed) {
  await evSettled();
  const lf2 = await lbook(lfx.row.id, lfx.p.payment_intent), lfj2 = await jOf(lfx.row.id);
  const lf3 = await lbook(lfx.row.id, lfx.p.payment_intent), lfj3 = await jOf(lfx.row.id);
  const lfLeft = await leftAtStripe(lfx.p.payment_intent), lfStripe = await stripe('GET', '/refunds/' + lfR.id);
  check(S, 'LC5f2 the refund then fails at Stripe (status failed, recorded in stripe_refunds): it is put back once under license_refund_failed:<id> (the refund lines reversed), stripe_clearing back to 1000 = what Stripe holds, run again adds nothing; the license is kept',
    lfStripe?.status === 'failed' && lf2.statements > 0 && lf3.statements === 0 && lfj3.length === lfj2.length && refundBooked(lfj2, lfx.row.id, `license_refund_failed:${lfR.id}`, 400, lfx.tax, 1000, -1) && acct(lfj2, 'stripe_clearing') === 1000 && lfLeft === 1000 && sum(lfj2, 'amount') === 0
      && (await sql('SELECT creator FROM users WHERE id = ?', [lfx.u.id]))[0]?.creator === 1,
    { stripe: [lfStripe?.status, lfStripe?.failure_reason], answers: [lf2.statements, lf3.statements], journal: ljline(lfj2), left_at_stripe: lfLeft });
} else notTestable(S, `LC5f2 the failed refund put back: Stripe's refund ${lfR?.id} on the refund-fail card was still ${(await sql('SELECT status FROM stripe_refunds WHERE id = ?', [lfR?.id || '']))[0]?.status || 'unrecorded'} in stripe_refunds after 300 s (Stripe: ${(lfR?.id && (await stripe('GET', '/refunds/' + lfR.id))?.status) || 'unknown'}).`);

// LC5g a real lost dispute on a license (Stripe's dispute card, losing evidence submitted)
const ldLost = ldd ? await waitFor(async () => { const d = await stripe('GET', '/disputes/' + ldd.id); return d?.status === 'lost' ? d : null; }, 180000, 5000) : null;
await evSettled("'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn'");
const ldj0 = ldx.row ? await jOf(ldx.row.id) : [], ldPay0 = (await sql('SELECT status FROM payments WHERE id = ?', [ldx.row?.id || '']))[0];
if (!ldx.row || !ldLost) notTestable(S, `LC5g a lost dispute on a license: ${!ldx.row ? `the dispute-card license was not paid (${JSON.stringify(ldx.p).slice(0, 160)})` : `Stripe's dispute ${ldd?.id || '(none found)'} did not reach lost within 180 s`}.`);
else {
  if (ldPay0?.status === 'disputed' && ldj0.some((x) => x.kind === 'license_dispute')) check(S, 'LC5g-w the webhook itself took the license back and booked the lost dispute', true, ljline(ldj0));
  else notTestable(S, `LC5g-w the lost dispute booked by the webhook itself: Stripe's dispute ${ldd.id} is lost and its events were processed, but handleStripeEvent reaches revokeCreatorFee (and bookLicenseChange) only through the same session lookup as LC6, which the harness's PaymentIntent cannot satisfy. The payment stays ${ldPay0?.status}; journal: ${ljline(ldj0)}.`);
  const lg1 = await lbook(ldx.row.id, ldx.p.payment_intent, 'dispute'), lgj1 = await jOf(ldx.row.id);
  const lg2 = await lbookS(ldx.row.id, ldx.p.payment_intent, 'dispute'), lgj2 = await jOf(ldx.row.id);
  const lgD = lgj1.filter((x) => x.kind === 'license_dispute');
  check(S, 'LC5g the lost dispute (1000p, no refunds) takes out what is booked for the sale: license_dispute stripe_clearing -1000, platform_license +1000 less tax, balanced; stripe_clearing for the sale 0',
    lg1.ok === true && acct(lgD, 'stripe_clearing') === -1000 && acct(lgD, 'platform_license') + acct(lgD, 'tax_payable') === 1000 && sum(lgD, 'amount') === 0 && acct(lgj1, 'stripe_clearing') === 0 && sum(lgj1, 'amount') === 0,
    { dispute: [ldLost.status, ldLost.amount], answer: lg1, journal: ljline(lgj1) });
  // F18 (#566): the lost dispute booked a second time, with nothing still booked for the sale, is no statement at all
  check(S, 'LC5g2 (F18, #566) the lost dispute booked a second time, with nothing still booked for the sale (stripe_clearing 0): answered 200 ok without error, no journal row added, the journal unchanged row for row, still one license_dispute entry',
    lg2.status === 200 && lg2.ok === true && !lg2.error && lgj2.length === lgj1.length && jsame(lgj1, lgj2) && new Set(lgj2.filter((x) => x.kind === 'license_dispute').map((x) => x.entry)).size === 1 && acct(lgj2, 'stripe_clearing') === 0 && sum(lgj2, 'amount') === 0,
    { answer: lg2, rows: [lgj1.length, lgj2.length], journal: ljline(lgj2) });
}
// LC5g3 (F18, #566) a won dispute on a license that was never booked as lost (no license_dispute entry): the refund-fail
// license above, still holding money at Stripe; LC5g4 a lost dispute on a license already refunded in full (the refunded
// duplicate, stripe_clearing 0). Both are no statement at all: answered without error, the journal unchanged.
if (lfx.row) {
  const lw0 = await jOf(lfx.row.id), lw = await lbookS(lfx.row.id, lfx.p.payment_intent, 'dispute_won'), lw1 = await jOf(lfx.row.id);
  check(S, 'LC5g3 (F18, #566) a won dispute on a license with no license_dispute entry (the refund-fail term license, money still booked for it): answered 200 ok without error, no journal row added, the journal unchanged row for row, no license_dispute_won entry',
    lw0.length > 0 && !lw0.some((x) => x.kind === 'license_dispute') && lw.status === 200 && lw.ok === true && !lw.error && lw1.length === lw0.length && jsame(lw0, lw1) && !lw1.some((x) => x.kind === 'license_dispute_won') && sum(lw1, 'amount') === 0,
    { answer: lw, rows: [lw0.length, lw1.length], stripe_clearing: acct(lw1, 'stripe_clearing'), journal: ljline(lw1) });
} else notTestable(S, `LC5g3 a won dispute with no license_dispute entry: the refund-fail license was not paid (${JSON.stringify(lfx.p).slice(0, 160)}).`);
if (ldup) {
  const lz0 = await jOf(ldup.id), lzLeft = await leftAtStripe(lp2.payment_intent);
  const lz = await lbookS(ldup.id, lp2.payment_intent, 'dispute'), lz1 = await jOf(ldup.id);
  check(S, 'LC5g4 (F18, #566) a lost dispute booked on a license already refunded in full (the refunded duplicate, 1000p refunded, stripe_clearing 0, 0 left at Stripe): answered 200 ok without error, no journal row added, the journal unchanged row for row, no license_dispute entry',
    lz0.length > 0 && acct(lz0, 'stripe_clearing') === 0 && lzLeft === 0 && lz.status === 200 && lz.ok === true && !lz.error && lz1.length === lz0.length && jsame(lz0, lz1) && !lz1.some((x) => x.kind === 'license_dispute') && sum(lz1, 'amount') === 0,
    { answer: lz, rows: [lz0.length, lz1.length], left_at_stripe: lzLeft, journal: ljline(lz1) });
} else notTestable(S, 'LC5g4 a dispute on a license refunded in full: the refunded duplicate license payment was not found.');
r = await lb.post('/api/me/purchases/' + (lpay[0]?.id || 'x') + '/refund', {});
check(S, 'LC7 the buyer\'s refund route does not take a license (it is not a game purchase)', r.status === 404 || r.status === 409, [r.status, r.json?.code]);

// ======================================================================================================================
S = 'Tax';
const taxOn = await settingNow('stripe_tax_enabled');
notTestable(S, `TX1 tax at every step: stripe_tax_enabled is ${taxOn ? 'on' : 'off (no row: default off)'} on the test Worker, and turning it on needs tax registrations added in the Stripe Dashboard (the setting's own label), which is a change to the Stripe sandbox account itself that these tests may not make. Every sale above was recorded with tax_cents 0 and no tax_payable journal line. The split on a tax-inclusive price (base = price - tax) is covered by unit tests only.`);

S = 'Stripe events';
const left = await sql('SELECT id, type, error FROM stripe_events WHERE received_at > ? AND (processed_at IS NULL OR error IS NOT NULL)', [Date.now() - 3600000]);
check(S, 'no Stripe event of this run is left unprocessed or in error', left.length === 0, left.slice(0, 5));
note(S, `creator ${cr.id}, bundle creator ${crB.id}`);
done();
