// Load: 30 purchases started at once on Stripe Connect direct charges (USD), each paid with Stripe's test card and its
// paid session delivered to the real webhook (half delivered twice more at once), then every order read back: granted
// exactly once, fee_cents + net_cents === price_cents, currency usd, stripe_account set, no platform 5xx.
//   PAYTEST_LOAD_N=30   number of purchases     PAYTEST_LOAD_RPS=15   Stripe calls a second (limit is 20)
import { t, user, sql, sum, waitFor, sleep, check, note, done } from './lib.mjs';

const N = Number(process.env.PAYTEST_LOAD_N || 30), LIMIT_RPS = Math.min(20, Number(process.env.PAYTEST_LOAD_RPS || 15));
const S = 'Load';
let tokens = LIMIT_RPS, last = Date.now(), stripeCalls = 0;
const peak = new Map();
async function take(k) {
  for (;;) {
    const now = Date.now();
    tokens = Math.min(LIMIT_RPS, tokens + (now - last) / 1000 * LIMIT_RPS);
    last = now;
    if (tokens >= k) {
      tokens -= k; stripeCalls += k;
      const sec = Math.floor(now / 1000);
      peak.set(sec, (peak.get(sec) || 0) + k);
      return;
    }
    await sleep(Math.ceil((k - tokens) / LIMIT_RPS * 1000));
  }
}
const is429 = (x) => x?.status === 429 || /rate.?limit|too many requests/i.test(JSON.stringify(x?.json || x?.text || '').slice(0, 2000));

const creator = await user('creator', { games: { A: 199, B: 299, C: 499 } });
const ACCT = creator.seller?.account || null;
check('Setup', 'creator has a ready selling account from the pool', !!ACCT && creator.seller?.ready === true, creator.seller);

const games = [creator.games.A, creator.games.B, creator.games.C];
const buyers = [];
for (let i = 0; i < N; i++) buyers.push(await user('buyer'));
note(S, `${N} buyers and one creator (${ACCT}) with 3 games ($1.99, $2.99, $4.99) made; Stripe calls metered at ${LIMIT_RPS}/s`);

const t0 = Date.now();
const results = await Promise.all(buyers.map(async (b, i) => {
  const g = games[i % 3], r = { i, game: g.slug, price: g.price_cents ?? [199, 299, 499][i % 3] };
  const a = Date.now();
  await take(2);
  const by = await t('POST', `as/${b.id}/api/games/${g.slug}/buy`, { consent: true });
  r.buy = by.status; r.buy429 = is429(by); r.buyMs = Date.now() - a;
  if (by.status !== 200) { r.err = by.text.slice(0, 160); return r; }
  r.order = (await sql('SELECT id, amount_cents, platform_cents, creator_cents, stripe_account FROM orders WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1', [b.id, g.id]))[0];
  const c = Date.now();
  await take(3);
  const p = await t('POST', 'pay', { order: r.order.id, payment_method: 'pm_card_visa' });
  r.pay = p.status; r.paid = !!p.json?.paid; r.pi = p.json?.payment_intent; r.webhook = p.json?.webhook?.status; r.pay429 = is429(p) || /rate/i.test(p.json?.code || ''); r.payMs = Date.now() - c;
  if (!r.paid) { r.err = JSON.stringify(p.json).slice(0, 200); return r; }
  if (i % 2 === 0) {
    await take(2);
    const again = await Promise.all([t('POST', 'event', p.json.event), t('POST', 'event', p.json.event)]);
    r.again = again.map((x) => x.json?.status ?? x.status);
  }
  const s = await waitFor(async () => {
    const x = (await sql('SELECT id, status, risk_checked_at, price_cents, fee_cents, net_cents, currency, stripe_account FROM purchases WHERE order_id = ? AND duplicate = 0', [r.order.id]))[0];
    return x && x.risk_checked_at != null ? x : null;
  }, 90000, 2000);
  r.saleMs = Date.now() - a; r.sale = s;
  return r;
}));
const wall = Date.now() - t0;
await sleep(5000);

const rows = [];
for (const r of results) {
  if (!r.order) { rows.push({ i: r.i, bad: 'no order', buy: r.buy, err: r.err }); continue; }
  const ps = await sql('SELECT id, status, duplicate, price_cents, fee_cents, net_cents, currency, stripe_account FROM purchases WHERE order_id = ?', [r.order.id]);
  const paid = ps.filter((x) => x.status === 'paid' && !x.duplicate);
  const ord = (await sql('SELECT status FROM orders WHERE id = ?', [r.order.id]))[0];
  const ok = r.paid && ps.length === 1 && paid.length === 1
    && paid[0].price_cents === r.order.amount_cents
    && paid[0].fee_cents === r.order.platform_cents
    && paid[0].net_cents === r.order.creator_cents
    && paid[0].fee_cents + paid[0].net_cents === paid[0].price_cents
    && paid[0].currency === 'usd'
    && paid[0].stripe_account === ACCT
    && ord?.status === 'paid';
  rows.push({ i: r.i, ok, purchases: ps.length, paid: paid.length, order: ord?.status, buy: r.buy, pay: r.pay, webhook: r.webhook, again: r.again });
}
const bad = rows.filter((x) => !x.ok);
const fivexx = results.filter((r) => (r.buy >= 500 && !r.buy429) || (r.pay >= 500 && !r.pay429) || (r.webhook >= 500) || (r.again || []).some((s) => s >= 500));
const s429 = results.filter((r) => r.buy429 || r.pay429);
const paidN = results.filter((r) => r.paid).length;
const ms = (k) => { const v = results.map((r) => r[k]).filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? { min: v[0], median: v[Math.floor(v.length / 2)], p90: v[Math.floor(v.length * 0.9)], max: v[v.length - 1] } : null; };
check(S, `LD1 ${N} purchases started at once: every order paid on the connected account and recorded`, paidN === N && results.every((r) => r.sale?.status === 'paid'), { paid: paidN, recorded: results.filter((r) => r.sale).length, failed: results.filter((r) => !r.paid).map((r) => ({ i: r.i, buy: r.buy, err: r.err })) });
check(S, 'LD2 each paid order granted exactly once (one USD purchase row matching order split and stripe_account; half delivered three times)', bad.length === 0, { bad: bad.slice(0, 10), checked: rows.length });
check(S, 'LD3 no platform 5xx on the buy route, the pay webhook or the repeated deliveries', fivexx.length === 0, fivexx.map((r) => ({ i: r.i, buy: r.buy, pay: r.pay, webhook: r.webhook, again: r.again, err: r.err })));
const evErr = await sql('SELECT COUNT(*) AS n FROM stripe_events WHERE received_at > ? AND (error IS NOT NULL OR (processed_at IS NULL AND received_at < ?))', [t0, Date.now() - 60000]);
check(S, "LD4 Stripe's own events for these payments are processed without an error", evErr[0].n === 0, evErr[0]);
note(S, `Stripe 429s seen: ${s429.length}`);
note(S, `timings ms: buy ${JSON.stringify(ms('buyMs'))}; pay+webhook ${JSON.stringify(ms('payMs'))}; start to sale recorded ${JSON.stringify(ms('saleMs'))}; wall ${wall}`);
note(S, `metered Stripe calls: ${stripeCalls}, peak ${Math.max(...peak.values())} in one second (limit ${LIMIT_RPS})`);
note(S, `creator ${creator.id} (${ACCT}); total sold $${(sum(results.filter((r) => r.sale).map((r) => r.sale), 'price_cents') / 100).toFixed(2)}`);
done();
