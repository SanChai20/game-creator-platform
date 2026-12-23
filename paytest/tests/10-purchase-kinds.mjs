// Every kind of purchase besides a plain game on Stripe Connect (direct charges, USD): gifts, build skills, creator
// licenses (platform account), sale prices and the minimum price, discount codes and keys, bundles, Open Implementation
// (5%), and duplicate payments refunded on the right account.
import { t, user, buy, pay, sql, stripe, refundsOf, applicationFeeOf, split, waitFor, sleep, rid, check, note, notTestable, done, LICENSE_DECLARATION } from './lib.mjs';

const admin = await user('admin');
const cr = await user('creator', { games: { A: 499, B: 199, C: 1999, D: 2500, E: 999, F: 499 } }), G = cr.games;
const ACCT = cr.seller?.account || null;
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && cr.seller?.ready === true, cr.seller);

const patch = (u, path, body) => t('PATCH', `as/${u.id}${path}`, body);
const owned = async (b, g) => /"owned":true/.test((await b.get(`/api/games/${g.slug}`)).text);
const orderOf = async (id) => (await sql('SELECT * FROM orders WHERE id = ?', [id]))[0];
const lastOrder = async (uid, kind) => (await sql('SELECT * FROM orders WHERE user_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1', [uid, kind]))[0];
const saleOf = (orderId, table = 'purchases') => waitFor(async () => {
  const p = (await sql(`SELECT * FROM ${table} WHERE order_id = ?${table === 'purchases' ? ' AND duplicate = 0' : ''} ORDER BY created_at LIMIT 1`, [orderId]))[0];
  return p && p.risk_checked_at != null ? p : null;
}, 30000, 1000);
const setting = async (patchObj) => {
  const r = await admin.put('/api/admin/settings', patchObj);
  if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200));
  await sleep(16000);
};
const settingNow = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
const friends = async (a, b) => {
  await a.post('/api/social/requests', { to: b.id });
  return (await b.post(`/api/social/requests/${a.id}/accept`, {})).status === 200;
};
const saleMatches = (p, price, bps, acct) => {
  const s = split(price, bps);
  return p.status === 'paid' && p.price_cents === price && p.fee_cents === s.platform && p.net_cents === s.creator
    && p.commission_bps === bps && p.currency === 'usd' && p.stripe_account === acct;
};
const cents = (p) => ({ charged: p.price_cents, fee: p.fee_cents, creator: p.net_cents, bps: p.commission_bps, currency: p.currency, account: p.stripe_account });

// ======================================================================================================================
let S = 'Gift';
const g1 = await user('buyer'), g2 = await user('buyer'), g3 = await user('buyer'), stranger = await user('buyer');
check(S, 'GF0 the payer and recipients become friends', await friends(g1, g2) && await friends(g1, g3) && await friends(g3, g2));
let r = await stranger.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF1 a gift to someone who is not a friend is refused (403 not_friends)', r.status === 403 && r.json?.code === 'not_friends', [r.status, r.json?.code]);
r = await cr.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF1b the creator cannot gift their own game', r.status >= 400 && r.status < 500 && !(await sql("SELECT 1 FROM orders WHERE user_id = ? AND kind = 'gift'", [cr.id])).length, [r.status, r.json?.code]);
r = await g1.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: false });
check(S, 'GF1c a gift without consent is refused', r.status === 400 && r.json?.code === 'consent_required', [r.status, r.json?.code]);
r = await g1.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
const go1 = await lastOrder(g1.id, 'gift');
const gs1 = go1 && await stripe('GET', '/checkout/sessions/' + go1.session_id, undefined, ACCT);
const exp499 = split(499, 1000);
check(S, `GF2 gift order: $4.99 at 10% (fee ${exp499.platform}¢, creator ${exp499.creator}¢) on connected account`,
  r.status === 200 && go1?.beneficiary_id === g2.id && go1.amount_cents === 499 && go1.commission_bps === 1000
    && go1.platform_cents === exp499.platform && go1.creator_cents === exp499.creator && go1.stripe_account === ACCT
    && gs1?.metadata?.kind === 'gift' && gs1.metadata.recipient_id === g2.id && gs1.metadata.user_id === g1.id,
  go1 && { status: r.status, amount: go1.amount_cents, split: [go1.platform_cents, go1.creator_cents], account: go1.stripe_account });
const gp1 = await pay(go1);
const gsale = await saleOf(go1.id);
check(S, 'GF3 paid: purchase is the friend\'s (user_id = recipient, gifted_by = payer) in USD on connected account',
  !!gsale && gsale.user_id === g2.id && gsale.gifted_by === g1.id && saleMatches(gsale, 499, 1000, ACCT),
  gsale && { ...cents(gsale), paid: gp1.paid });
check(S, 'GF3 the friend owns the game, the payer does not', gsale && await owned(g2, G.A) && !(await owned(g1, G.A)));
const gn = await sql("SELECT user_id, kind FROM notifications WHERE kind IN ('gift_received', 'gift_sent') AND json_extract(data, '$.purchase') = ?", [gsale?.id || '']);
check(S, 'GF3 both sides notified (gift_received, gift_sent)', gn.some((n) => n.user_id === g2.id && n.kind === 'gift_received') && gn.some((n) => n.user_id === g1.id && n.kind === 'gift_sent'), gn.map((n) => n.kind));
const gb = await buy(g1, G.A);
check(S, 'GF3 payer can still buy the game for themselves', !!gb.order, gb.error || gb.order?.id);
r = await g2.post(`/api/me/purchases/${gsale?.id}/refund`, { note: 'paytest' });
check(S, 'GF4 friend cannot refund a gift (409 gift_non_refundable)', r.status === 409 && r.json?.code === 'gift_non_refundable', [r.status, r.json?.code]);
r = await g1.post(`/api/me/purchases/${gsale?.id}/refund`, {});
check(S, 'GF4 payer cannot refund a gift either', r.status === 404 || r.status === 409, [r.status, r.json?.code]);
r = await admin.post(`/api/admin/purchases/${gsale?.id}/refund`, {});
check(S, 'GF4 admin refund refuses a gift (409 gift_non_refundable); nothing refunded', r.status === 409 && r.json?.code === 'gift_non_refundable' && (await refundsOf(gp1.payment_intent, ACCT)).length === 0, [r.status, r.json?.code]);
r = await g3.post(`/api/games/${G.A.slug}/gift`, { to: g2.id, consent: true });
check(S, 'GF5 gifting a friend who owns the game is refused (409 already_owned)', r.status === 409 && r.json?.code === 'already_owned', [r.status, r.json?.code]);

// GF6 two friends gift the same game to the same friend
await g1.post(`/api/games/${G.B.slug}/gift`, { to: g3.id, consent: true }); const ga = await lastOrder(g1.id, 'gift');
const g4 = await user('buyer'); await friends(g4, g3);
await g4.post(`/api/games/${G.B.slug}/gift`, { to: g3.id, consent: true }); const gb2 = await lastOrder(g4.id, 'gift');
await pay(ga); const sa = await saleOf(ga.id);
const pb = await pay(gb2);
const dupRow = await waitFor(async () => (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 1', [gb2.id]))[0], 30000, 1500);
const dupRefunds = await waitFor(async () => { const l = await refundsOf(pb.payment_intent, ACCT); return l.length ? l : null; }, 30000, 2000) || [];
const g3rows = await sql('SELECT id, status, duplicate, gifted_by, net_cents FROM purchases WHERE user_id = ? AND project_id = ?', [g3.id, G.B.id]);
check(S, 'GF6 two friends pay for same gift: first granted, second refunded in full on connected account (duplicate)',
  !!sa && sa.gifted_by === g1.id && !!dupRow && dupRow.status === 'refunded' && dupRow.net_cents === 0 && dupRow.gifted_by === g4.id
    && dupRefunds.length === 1 && dupRefunds[0].amount === 199 && dupRefunds[0].reason === 'duplicate'
    && g3rows.filter((x) => x.status === 'paid').length === 1,
  { first: sa && { net: sa.net_cents }, second: dupRow && { status: dupRow.status, net: dupRow.net_cents }, stripe: dupRefunds.map((x) => [x.amount, x.status, x.reason]) });

// GF7 gift refunded on connected account: access ends and fee returned
const sr = await stripe('POST', '/refunds', { payment_intent: gp1.payment_intent }, ACCT);
const gref = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE id = ?', [gsale?.id]))[0]; return x?.status === 'refunded' ? x : null; }, 90000, 3000);
const gfee = await waitFor(async () => { const f = await applicationFeeOf(gp1.payment_intent, ACCT); return f && f.amount_refunded === f.amount ? f : null; }, 60000, 3000);
check(S, 'GF7 a gift refunded on the connected account ends access and returns the application fee',
  !!gref && !!gfee && gfee.amount_refunded === exp499.platform && !(await owned(g2, G.A)),
  { stripe: sr?.status, sale: gref?.status, fee_refunded: gfee?.amount_refunded });

// ======================================================================================================================
S = 'Sale price';
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 50, days: 2 } });
check(S, 'SP1 a sale price below sale_price_min_cents (99¢) is refused', r.status === 400, [r.status, r.json?.error]);
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 2400, days: 2 } });
check(S, 'SP2 a sale taking less than 10% off ($25.00 to $24.00) is refused', r.status === 400, [r.status, r.json?.error]);
r = await patch(cr, `/api/console/projects/${G.D.id}`, { sale: { price_cents: 1499, days: 2 } });
const dRow = (await sql('SELECT sale_price_cents, sale_ends_at FROM projects WHERE id = ?', [G.D.id]))[0];
check(S, 'SP3 game D ($25.00) put on sale at $14.99 for 2 days', r.status === 200 && dRow.sale_price_cents === 1499 && dRow.sale_ends_at > Date.now(), [r.status, dRow]);
const sb = await user('buyer'), sx = await buy(sb, G.D);
const ss = sx.order && await stripe('GET', '/checkout/sessions/' + sx.order.session_id, undefined, ACCT);
const sp = split(1499, 1000);
check(S, `SP4 order charges sale price: list 2500, amount 1499, fee ${sp.platform}¢, creator ${sp.creator}¢`,
  sx.order?.list_cents === 2500 && sx.order.amount_cents === 1499 && sx.order.creator_discount_cents === 1001
    && JSON.parse(sx.order.discount || '{}').sale === true && JSON.parse(sx.order.discount).funded_by === 'creator'
    && sx.order.platform_subsidy_cents === 0 && sx.order.platform_cents === sp.platform && sx.order.creator_cents === sp.creator
    && ss?.amount_total === 1499 && ss.expires_at * 1000 <= dRow.sale_ends_at + 1000,
  sx.order && { list: sx.order.list_cents, amount: sx.order.amount_cents, split: [sx.order.platform_cents, sx.order.creator_cents] });
await pay(sx.order);
const spS = await saleOf(sx.order.id);
check(S, 'SP5 paid at sale price 1499 with commission on the sale price', !!spS && saleMatches(spS, 1499, 1000, ACCT), spS && cents(spS));

const sg1 = await user('buyer'), sg2 = await user('buyer'); await friends(sg1, sg2);
r = await sg1.post(`/api/games/${G.D.slug}/gift`, { to: sg2.id, consent: true }); const sgo = await lastOrder(sg1.id, 'gift');
await pay(sgo); const sgS = await saleOf(sgo.id);
check(S, 'SP6 gift during sale is charged sale price (1499) and split on it', !!sgS && sgS.user_id === sg2.id && saleMatches(sgS, 1499, 1000, ACCT), sgS && cents(sgS));
r = await patch(cr, `/api/console/projects/${G.E.id}`, { price_cents: 150 });
check(S, 'SP7 game price below game_price_min_cents (199¢) is refused', r.status === 400, [r.status, r.json?.error]);

// SP8 min_paid_price_cents A/B
const minBefore = await settingNow('min_paid_price_cents');
try {
  await setting({ min_paid_price_cents: 500 });
  const lo = await user('buyer');
  const x = await lo.post(`/api/games/${G.B.slug}/buy`, { consent: true });
  const x2 = await lo.post(`/api/games/${G.A.slug}/buy`, { consent: true });
  check(S, 'SP8 A/B min_paid_price_cents 500: $1.99 and $4.99 refused (409 price_below_minimum)',
    x.status === 409 && x.json?.code === 'price_below_minimum' && x2.status === 409 && !(await sql('SELECT 1 FROM orders WHERE user_id = ?', [lo.id])).length,
    [x.status, x.json?.code, x2.status, x2.json?.code]);
} finally { await setting({ min_paid_price_cents: minBefore ?? 99 }); }
const lo2 = await user('buyer'), back = await buy(lo2, G.B);
check(S, `SP8 put back to ${minBefore ?? 99}¢: $1.99 game is sold again`, !!back.order && back.order.amount_cents === 199, back.error || back.order?.amount_cents);

// ======================================================================================================================
S = 'Coupon';
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { code: 'PT' + rid(4).toUpperCase(), percent_off: 20, max_uses: 1, note: 'paytest' });
const c1 = r.json?.coupon;
check(S, 'CP1 single-use 20% code created for game C ($19.99)', r.status === 200 && c1?.percent_off === 20 && c1.max_uses === 1, [r.status, r.json?.error]);
const cb1 = await user('buyer'), cx1 = await buy(cb1, G.C, { coupon: c1?.code });
const cs = split(1599, 1000);
check(S, `CP2 order: list 1999, amount 1599, creator discount 400, fee ${cs.platform}¢, creator ${cs.creator}¢`,
  cx1.order?.amount_cents === 1599 && cx1.order.list_cents === 1999 && cx1.order.creator_discount_cents === 400
    && cx1.order.platform_subsidy_cents === 0 && cx1.order.platform_cents === cs.platform && cx1.order.creator_cents === cs.creator,
  cx1.order ? { amount: cx1.order.amount_cents, split: [cx1.order.platform_cents, cx1.order.creator_cents] } : cx1);
await pay(cx1.order);
const cS = await saleOf(cx1.order.id);
const cRow = (await sql('SELECT uses FROM coupons WHERE id = ?', [c1?.id]))[0], cUse = await sql('SELECT user_id, ref FROM coupon_uses WHERE coupon_id = ?', [c1?.id]);
check(S, 'CP3 paid: creator-funded discount lowers the sale; single use counted once', !!cS && saleMatches(cS, 1599, 1000, ACCT) && cRow?.uses === 1 && cUse.length === 1 && cUse[0].user_id === cb1.id, cS && cents(cS));
const cb2 = await user('buyer'), cx2 = await buy(cb2, G.C, { coupon: c1?.code });
check(S, 'CP4 single use: second buyer refused (404 bad_code)', cx2.error === 'bad_code' && cx2.status === 404, cx2);
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 10, max_uses: 5 });
const c2 = r.json?.coupon;
check(S, 'CP5 code for game C refused on game D (404 bad_code)', (await buy(cb2, G.D, { coupon: c2?.code })).error === 'bad_code');
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 10, max_uses: 5, days: 1 });
const c3 = r.json?.coupon;
await sql('UPDATE coupons SET expires_at = ? WHERE id = ?', [Date.now() - 60000, c3?.id], true);
check(S, 'CP6 expired code refused (404 bad_code)', (await buy(cb2, G.C, { coupon: c3?.code })).error === 'bad_code');
r = await cr.post(`/api/console/projects/${G.C.id}/coupons/off`, { id: c2?.id });
check(S, 'CP7 switched-off code refused (404 bad_code)', r.status === 200 && (await buy(cb2, G.C, { coupon: c2?.code })).error === 'bad_code');

r = await cr.post(`/api/console/projects/${G.E.id}/coupons`, { percent_off: 10, max_uses: 5 });
const c4 = r.json?.coupon, cb3 = await user('buyer'), cx6 = await buy(cb3, G.E, { coupon: c4?.code });
await pay(cx6.order); const c6S = await saleOf(cx6.order.id);
const rf6 = await cb3.post(`/api/me/purchases/${c6S?.id}/refund`, {});
await waitFor(async () => (await sql('SELECT status FROM purchases WHERE id = ?', [c6S?.id]))[0]?.status === 'refunded', 60000, 2000);
const cx7 = await buy(cb3, G.E, { coupon: c4?.code });
check(S, 'CP8 each account uses a code once (even after refunding)', rf6.status === 200 && cx7.error === 'used', { refund: rf6.status, again: cx7 });

r = await cr.post(`/api/console/projects/${G.A.id}/coupons`, { percent_off: 90, max_uses: 5 });
const cx8 = await buy(cb3, G.A, { coupon: r.json?.coupon?.code });
const floorNow = Number(await settingNow('min_paid_price_cents') ?? 99);
check(S, `CP9 a 90% code below min_paid_price_cents clamps to ${floorNow}¢`, !!cx8.order && cx8.order.amount_cents === floorNow && cx8.order.list_cents === 499, cx8.error || cx8.order && { amount: cx8.order.amount_cents, floor: floorNow });

r = await cr.post(`/api/console/projects/${G.D.id}/coupons`, { percent_off: 20, max_uses: 5 });
const cb4 = await user('buyer'), cx9 = await buy(cb4, G.D, { coupon: r.json?.coupon?.code });
check(S, 'CP10 code and sale do not stack (buyer pays lower $14.99)', cx9.order?.amount_cents === 1499, cx9.order ? { amount: cx9.order.amount_cents } : cx9);

// ======================================================================================================================
S = 'Keys';
r = await cr.post(`/api/console/projects/${G.F.id}/coupons`, { kind: 'keys', count: 3, note: 'paytest press' });
const keys = r.json?.codes || [];
check(S, 'KY1 batch of 3 single-use keys made for game F', r.status === 200 && keys.length === 3, [r.status, keys.length]);
const kb1 = await user('buyer');
r = await kb1.post('/api/redeem', { key: keys[0] });
const kp = (await sql('SELECT * FROM purchases WHERE user_id = ? AND project_id = ?', [kb1.id, G.F.id]))[0];
check(S, 'KY2 key grants game at $0 with provider key, no order, nothing at Stripe', r.status === 200 && kp?.status === 'paid' && kp.price_cents === 0 && kp.provider === 'key' && kp.net_cents === 0 && await owned(kb1, G.F));
const kb2 = await user('buyer');
check(S, 'KY3 used key refused (404 bad_code)', (await kb2.post('/api/redeem', { key: keys[0] })).json?.code === 'bad_code');
check(S, 'KY4 key for owned game refused and stays unused', (await kb1.post('/api/redeem', { key: keys[1] })).json?.code === 'owned' && !(await sql('SELECT uses FROM coupons WHERE code = ?', [keys[1].replace(/-/g, '')]))[0]?.uses);
check(S, 'KY5 creator cannot redeem own game key', (await cr.post('/api/redeem', { key: keys[1] })).json?.code === 'own_game');
check(S, 'KY6 key purchase is not refundable', (await kb1.post(`/api/me/purchases/${kp?.id}/refund`, {})).status === 409);
const kk = await Promise.all([kb2, await user('buyer')].map((u) => u.post('/api/redeem', { key: keys[2] })));
check(S, 'KY7 two accounts redeeming same key at once: exactly one succeeds', kk.filter((x) => x.status === 200).length === 1, kk.map((x) => [x.status, x.json?.code]));

// ======================================================================================================================
S = 'Bundle';
const crB = await user('creator', { games: { X: 1999, Y: 1999 } }), GB = crB.games;
const ACCTB = crB.seller?.account || ACCT;
r = await crB.post('/api/console/bundles', { title: 'Paytest bundle ' + rid(3), percent_off: 20, games: [GB.X.id, GB.Y.id] });
check(S, 'BD1 creator groups two $19.99 games into a bundle at 20% off', r.status === 200 && !!r.json?.id, [r.status, r.json?.error]);
notTestable(S, 'BD0 one payment for a whole bundle does not exist: each game is bought on its own with complete-the-set pricing.');
const kx = await crB.post(`/api/console/projects/${GB.X.id}/coupons`, { kind: 'keys', count: 1 });
const bb1 = await user('buyer'); await bb1.post('/api/redeem', { key: kx.json?.codes?.[0] });
const bx1 = await buy(bb1, GB.Y);
const bsp = split(1599, 1000);
check(S, `BD2 player owning X by key pays 1599 for Y (fee ${bsp.platform}¢, creator ${bsp.creator}¢)`,
  bx1.order?.amount_cents === 1599 && JSON.parse(bx1.order.discount || '{}').bundle && bx1.order.creator_discount_cents === 400
    && bx1.order.platform_cents === bsp.platform && bx1.order.creator_cents === bsp.creator,
  bx1.order ? { amount: bx1.order.amount_cents, split: [bx1.order.platform_cents, bx1.order.creator_cents] } : bx1);
await pay(bx1.order); const bS = await saleOf(bx1.order.id);
check(S, 'BD3 paid: bundle sale recorded in USD on creator B account', !!bS && saleMatches(bS, 1599, 1000, ACCTB), bS && cents(bS));
const bb2 = await user('buyer'), bxa = await buy(bb2, GB.X); await pay(bxa.order); await saleOf(bxa.order.id);
const bx2 = await buy(bb2, GB.Y);
check(S, 'BD4 recently bought (still refundable) X does not unlock bundle discount yet', bx2.order?.amount_cents === 1999 && !bx2.order.discount);
const rb = await bb1.post(`/api/me/purchases/${bS?.id}/refund`, {});
const bR = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE id = ?', [bS?.id]))[0]; return x?.status === 'refunded' ? x : null; }, 60000, 2000);
const bRef = bS ? await refundsOf(bS.payment_intent, ACCTB) : [];
check(S, 'BD5 bundle purchase refunded on its own: Stripe refunds 1599, X kept',
  rb.status === 200 && !!bR && bRef.length === 1 && bRef[0].amount === 1599 && await owned(bb1, GB.X));

// ======================================================================================================================
S = 'Open Implementation';
r = await patch(cr, `/api/console/projects/${G.A.id}`, { open_implementation: true });
const oiRow = (await sql('SELECT open_implementation, skill_price_cents FROM projects WHERE id = ?', [G.A.id]))[0];
check(S, 'OI1 game A marked Open Implementation (free skill)', r.status === 200 && oiRow.open_implementation === 1 && !oiRow.skill_price_cents, [r.status, oiRow]);
const ob = await user('buyer'), ox = await buy(ob, G.A);
const osp = split(499, 500);
check(S, `OI2 order placed at Open Implementation rate: 5% (500 bps), fee ${osp.platform}¢, creator ${osp.creator}¢`,
  ox.order?.commission_bps === 500 && ox.order.open_implementation === 1 && ox.order.platform_cents === osp.platform && ox.order.creator_cents === osp.creator,
  ox.order && { bps: ox.order.commission_bps, split: [ox.order.platform_cents, ox.order.creator_cents] });
await pay(ox.order); const oS = await saleOf(ox.order.id);
check(S, 'OI3 paid at 5%', !!oS && saleMatches(oS, 499, 500, ACCT), oS && cents(oS));
const og1 = await user('buyer'), og2 = await user('buyer'); await friends(og1, og2);
await og1.post(`/api/games/${G.A.slug}/gift`, { to: og2.id, consent: true }); const ogo = await lastOrder(og1.id, 'gift');
await pay(ogo); const ogS = await saleOf(ogo.id);
check(S, 'OI4 gift of Open Implementation game is at 5% too', !!ogS && saleMatches(ogS, 499, 500, ACCT), ogS && cents(ogS));
r = await patch(cr, `/api/console/projects/${G.A.id}`, { open_implementation: false });
const ob2 = await user('buyer'), ox2 = await buy(ob2, G.A);
check(S, 'OI5 turned off: next order back at 10%, earlier order keeps 5%', r.status === 200 && ox2.order?.commission_bps === 1000 && (await orderOf(ox.order.id)).commission_bps === 500);

// ======================================================================================================================
S = 'Build skill';
await sql("INSERT OR REPLACE INTO game_skills (project_id, version, description, content, written_by, created_at, updated_at) VALUES (?, 1, 'paytest skill', ?, 'paytest', ?, ?)", [G.E.id, '# How this game is built\n\nA paytest fixture.', Date.now(), Date.now()], true);
r = await patch(cr, `/api/console/projects/${G.E.id}`, { open_implementation: true, skill_price_cents: 299 });
const eRow = (await sql('SELECT open_implementation, skill_price_cents FROM projects WHERE id = ?', [G.E.id]))[0];
check(S, "SK1 game E's build skill priced at $2.99", r.status === 200 && eRow.open_implementation === 1 && eRow.skill_price_cents === 299, [r.status, r.json?.error, eRow]);
const kbuyer = await user('buyer');
r = await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
const ko = await lastOrder(kbuyer.id, 'skill');
const ksp = split(299, 500);
check(S, `SK2 skill order: 299¢ at 5% (fee ${ksp.platform}¢, creator ${ksp.creator}¢) on connected account`,
  r.status === 200 && ko?.amount_cents === 299 && ko.commission_bps === 500 && ko.platform_cents === ksp.platform && ko.creator_cents === ksp.creator && ko.stripe_account === ACCT,
  ko ? { amount: ko.amount_cents, bps: ko.commission_bps, split: [ko.platform_cents, ko.creator_cents] } : [r.status, r.text.slice(0, 160)]);
await patch(cr, `/api/console/projects/${G.E.id}`, { skill_price_cents: 399 });
r = await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true });
const ko2 = await lastOrder(kbuyer.id, 'skill');
const kp1 = ko ? await pay(ko, 'pm_card_visa', { deliver: false }) : {};
const kev = async (o, pi) => ({
  id: 'evt_paytest_' + rid(10), object: 'event', account: ACCT, api_version: '2026-11-18.endive',
  created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed',
  data: { object: { ...(await stripe('GET', '/checkout/sessions/' + o.session_id, undefined, ACCT)), status: 'complete', payment_status: 'paid', payment_intent: pi } },
});
const kw = kp1.paid ? await Promise.all((await Promise.all(Array.from({ length: 5 }, () => kev(ko, kp1.payment_intent)))).map((e) => t('POST', 'event', e).then((x) => x.json))) : [];
await sleep(4000);
const kS = await saleOf(ko?.id, 'skill_purchases');
const kAll = await sql('SELECT * FROM skill_purchases WHERE user_id = ? AND project_id = ?', [kbuyer.id, G.E.id]);
check(S, 'SK3 paid session delivered five times at once: one skill_purchases row in USD on connected account, nothing refunded',
  kw.length === 5 && kw.every((x) => x.status === 200) && kAll.length === 1 && kS && saleMatches(kS, 299, 500, ACCT) && (await refundsOf(kp1.payment_intent, ACCT)).length === 0,
  { rows: kAll.length, sale: kS && cents(kS) });
check(S, 'SK4 buying skill again refused (409 already)', (await kbuyer.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true })).json?.code === 'already');
const kp2 = ko2 && ko2.id !== ko?.id ? await pay(ko2) : { paid: false };
const kdup = await waitFor(async () => (await sql("SELECT * FROM skill_purchases WHERE order_id = ? AND status = 'refunded'", [ko2?.id]))[0], 30000, 1500);
const kdupR = kp2.payment_intent ? await waitFor(async () => { const l = await refundsOf(kp2.payment_intent, ACCT); return l.length ? l : null; }, 30000, 2000) || [] : [];
check(S, 'SK5 second skill checkout paid: refunded in full on connected account (duplicate)',
  !!kdup && kdup.net_cents === 0 && kdupR.length === 1 && kdupR[0].amount === 399 && kdupR[0].reason === 'duplicate');
check(S, 'SK6 build skill not refundable by buyer', (await kbuyer.post(`/api/me/purchases/${kS?.id}/refund`, {})).json?.code === 'skill_non_refundable');
check(S, 'SK7 build skill not refundable by admin', (await admin.post(`/api/admin/purchases/${kS?.id}/refund`, {})).json?.code === 'skill_non_refundable');
check(S, 'SK8 creator cannot buy own skill', (await cr.post(`/api/creator-store/${G.E.slug}/buy`, { consent: true })).status >= 400);

// ======================================================================================================================
S = 'Duplicate payment';
r = await cr.post(`/api/console/projects/${G.C.id}/coupons`, { percent_off: 20, max_uses: 5 });
const dcode = r.json?.coupon, db1 = await user('buyer');
const dx1 = await buy(db1, G.C), dx2 = await buy(db1, G.C, { coupon: dcode?.code });
check(S, 'DP1 two open checkouts for same game (1999 and 1599)', !!dx1.order && !!dx2.order && dx1.order.id !== dx2.order.id);
await pay(dx1.order); const dS = await saleOf(dx1.order.id);
const dp2 = await pay(dx2.order);
const ddup = await waitFor(async () => (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 1', [dx2.order.id]))[0], 30000, 1500);
const ddupR = await waitFor(async () => { const l = await refundsOf(dp2.payment_intent, ACCT); return l.length ? l : null; }, 30000, 2000) || [];
const dUses = (await sql('SELECT uses FROM coupons WHERE id = ?', [dcode?.id]))[0]?.uses;
check(S, 'DP2 second payment refunded in full on connected account (duplicate), code use not counted',
  !!dS && !!ddup && ddup.status === 'refunded' && ddup.net_cents === 0 && ddupR.length === 1 && ddupR[0].amount === 1599 && ddupR[0].reason === 'duplicate' && dUses === 0);

// ======================================================================================================================
S = 'Creator license';
const lb = await user('buyer');
const lic1 = await lb.post('/api/billing/license', { plan: 'lifetime', declaration: LICENSE_DECLARATION }), lo1 = await lastOrder(lb.id, 'license');
const lic2 = await lb.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION }), lo2b = await lastOrder(lb.id, 'license');
check(S, 'LC1 two license checkouts opened on platform account (no stripe_account, 100% platform): lifetime $50 and term $10',
  lic1.status === 200 && lic2.status === 200 && lo1 && lo2b && lo1.id !== lo2b.id
    && [lo1, lo2b].every((o) => o.commission_bps === 10000 && o.creator_cents === 0 && !o.owner_id && !o.stripe_account),
  [lo1 && [lo1.amount_cents, lo1.commission_bps, lo1.stripe_account], lo2b && [lo2b.amount_cents, lo2b.commission_bps, lo2b.stripe_account]]);
const big = lo1.amount_cents === 5000 ? lo1 : lo2b, small = big === lo1 ? lo2b : lo1;
const lp1 = await pay(big, 'pm_card_visa', { deliver: false });
const lkev = async (o, pi) => ({
  id: 'evt_paytest_' + rid(10), object: 'event', api_version: '2026-11-18.endive',
  created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed',
  data: { object: { ...(await stripe('GET', '/checkout/sessions/' + o.session_id, undefined, null)), status: 'complete', payment_status: 'paid', payment_intent: pi } },
});
const lw = lp1.paid ? await Promise.all((await Promise.all(Array.from({ length: 5 }, () => lkev(big, lp1.payment_intent)))).map((e) => t('POST', 'event', e).then((x) => x.json))) : [];
await sleep(4000);
const lpay = await sql("SELECT id, status, plan, amount_cents FROM payments WHERE user_id = ? AND kind = 'creator_fee'", [lb.id]);
const lu = (await sql('SELECT creator, creator_plan FROM users WHERE id = ?', [lb.id]))[0];
check(S, 'LC2 lifetime license ($50) delivered five times at once: granted once, nothing refunded',
  lw.length === 5 && lw.every((x) => x.status === 200) && lpay.length === 1 && lpay[0].status === 'paid' && lpay[0].plan === 'lifetime' && lpay[0].amount_cents === 5000 && lu.creator === 1 && lu.creator_plan === 'lifetime' && (await refundsOf(lp1.payment_intent, null)).length === 0);
const lp2 = await pay(small);
const lr2 = await waitFor(async () => { const l = await refundsOf(lp2.payment_intent, null); return l.length ? l : null; }, 30000, 2000) || [];
const lpay2 = await waitFor(async () => { const rows = await sql("SELECT status, plan, amount_cents FROM payments WHERE user_id = ? AND kind = 'creator_fee' ORDER BY created_at", [lb.id]); return rows.some((x) => x.status === 'refunded') ? rows : null; }, 30000, 2000) || [];
check(S, 'LC3 term checkout paid afterwards refunded in full on platform account (duplicate)',
  lp2.paid && lr2.length === 1 && lr2[0].amount === 1000 && lr2[0].reason === 'duplicate' && lpay2.filter((x) => x.status === 'paid').length === 1 && (await sql('SELECT creator_plan FROM users WHERE id = ?', [lb.id]))[0].creator_plan === 'lifetime');
check(S, 'LC4 licensed account cannot buy another term license (409 already)', (await lb.post('/api/billing/license', { plan: 'term', declaration: LICENSE_DECLARATION })).json?.code === 'already');
check(S, 'LC5 buyer refund route refuses a license', [404, 409].includes((await lb.post('/api/me/purchases/' + (lpay[0]?.id || 'x') + '/refund', {})).status));

S = 'Stripe events';
const left = await sql('SELECT id, type, error FROM stripe_events WHERE received_at > ? AND (processed_at IS NULL OR error IS NOT NULL)', [Date.now() - 3600000]);
check(S, 'no Stripe event of this run is left unprocessed or in error', left.length === 0, left.slice(0, 5));
note(S, `creator ${cr.id} (${ACCT}), bundle creator ${crB.id} (${ACCTB})`);
done();
