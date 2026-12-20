// Load: 30 purchases started at once through the real buy route, each paid with Stripe's test card and its paid session
// delivered to the real webhook (half of them delivered a second time, at the same moment, as Stripe may), then every
// order read back: granted exactly once, one ledger credit and one balanced journal entry per sale, no platform 5xx.
// Calls that reach Stripe are metered by a token bucket in this script (at most LIMIT_RPS calls a second, counted as the
// Stripe calls each step makes: buy 2 (customer lookup and Checkout Session), pay 3 (PaymentIntent, session read, webhook
// processing read)). No Wise call is made by a purchase. Stripe's 429s are counted apart from the platform's own errors.
//   PAYTEST_LOAD_N=30   number of purchases     PAYTEST_LOAD_RPS=15   Stripe calls a second (the limit is 20)
import { t, user, sql, ledgerOf, journalOf, sum, waitFor, sleep, check, note, done } from './lib.mjs';

const N = Number(process.env.PAYTEST_LOAD_N || 30), LIMIT_RPS = Math.min(20, Number(process.env.PAYTEST_LOAD_RPS || 15));
const S = 'Load';
// token bucket shared by every purchase: take(k) waits until k Stripe calls fit in the rate
let tokens = LIMIT_RPS, last = Date.now(), stripeCalls = 0;
const peak = new Map();
async function take(k) {
  for (;;) {
    const now = Date.now(); tokens = Math.min(LIMIT_RPS, tokens + (now - last) / 1000 * LIMIT_RPS); last = now;
    if (tokens >= k) { tokens -= k; stripeCalls += k; const sec = Math.floor(now / 1000); peak.set(sec, (peak.get(sec) || 0) + k); return; }
    await sleep(Math.ceil((k - tokens) / LIMIT_RPS * 1000));
  }
}
const is429 = (x) => x?.status === 429 || /rate.?limit|too many requests/i.test(JSON.stringify(x?.json || x?.text || '').slice(0, 2000));

const creator = await user('creator', { games: { A: 199, B: 299, C: 499 } });
const games = [creator.games.A, creator.games.B, creator.games.C];
const buyers = [];
for (let i = 0; i < N; i++) buyers.push(await user('buyer'));
note(S, `${N} buyers and one creator with 3 games (199, 299, 499) made; Stripe calls metered at ${LIMIT_RPS}/s`);

const t0 = Date.now();
const results = await Promise.all(buyers.map(async (b, i) => {
  const g = games[i % 3], r = { i, game: g.slug, price: g.price_cents ?? [199, 299, 499][i % 3] };
  const a = Date.now();
  await take(2);
  const by = await t('POST', `as/${b.id}/api/games/${g.slug}/buy`, { consent: true });
  r.buy = by.status; r.buy429 = is429(by); r.buyMs = Date.now() - a;
  if (by.status !== 200) { r.err = by.text.slice(0, 160); return r; }
  r.order = (await sql('SELECT id, amount_pence FROM orders WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1', [b.id, g.id]))[0];
  const c = Date.now();
  await take(3);
  const p = await t('POST', 'pay', { order: r.order.id, payment_method: 'pm_card_visa' });
  r.pay = p.status; r.paid = !!p.json?.paid; r.pi = p.json?.payment_intent; r.webhook = p.json?.webhook?.status; r.pay429 = is429(p) || /rate/i.test(p.json?.code || ''); r.payMs = Date.now() - c;
  if (!r.paid) { r.err = JSON.stringify(p.json).slice(0, 200); return r; }
  if (i % 2 === 0) {   // the same paid session delivered again, twice at once
    await take(2);
    const again = await Promise.all([t('POST', 'event', p.json.event), t('POST', 'event', p.json.event)]);
    r.again = again.map((x) => x.json?.status ?? x.status);
  }
  const s = await waitFor(async () => { const x = (await sql('SELECT id, status, risk_hold, price_cents, fee_cents, net_cents FROM purchases WHERE order_id = ? AND duplicate = 0', [r.order.id]))[0]; return x && x.risk_hold !== 'risk check pending' ? x : null; }, 90000, 2000);
  r.saleMs = Date.now() - a; r.sale = s;
  return r;
}));
const wall = Date.now() - t0;
await sleep(5000);

// read back every order. The "processing fees" job (every minute) may already have booked Stripe's fee as an entry of its
// own (stripe_fee): one sale entry, and every entry balanced, is what counts.
const saleEntries = (j) => new Set(j.filter((x) => x.kind === 'sale').map((x) => x.entry)).size;
const entriesBalanced = (j) => { const by = {}; for (const x of j) by[x.entry] = (by[x.entry] || 0) + x.amount; return Object.values(by).every((v) => v === 0); };
const rows = [];
for (const r of results) {
  if (!r.order) { rows.push({ i: r.i, bad: 'no order', buy: r.buy, err: r.err }); continue; }
  const ps = await sql('SELECT id, status, duplicate, price_cents, fee_cents, net_cents FROM purchases WHERE order_id = ?', [r.order.id]);
  const paid = ps.filter((x) => x.status === 'paid' && !x.duplicate);
  const l = paid[0] ? await ledgerOf(paid[0].id) : [], j = paid[0] ? await journalOf(paid[0].id) : [];
  const ord = (await sql('SELECT status FROM orders WHERE id = ?', [r.order.id]))[0];
  const ok = r.paid && ps.length === 1 && paid.length === 1 && paid[0].price_cents === r.order.amount_pence && paid[0].fee_cents + paid[0].net_cents === paid[0].price_cents && l.length === 1 && sum(l) === paid[0].net_cents && saleEntries(j) === 1 && entriesBalanced(j) && j.every((x) => x.kind === 'sale' || x.kind === 'stripe_fee') && j.filter((x) => x.kind === 'sale').length >= 3;
  rows.push({ i: r.i, ok, purchases: ps.length, paid: paid.length, ledger: l.length, journal: j.length, journal_sum: sum(j, 'amount'), order: ord?.status, buy: r.buy, pay: r.pay, webhook: r.webhook, again: r.again });
}
const bad = rows.filter((x) => !x.ok);
const fivexx = results.filter((r) => (r.buy >= 500 && !r.buy429) || (r.pay >= 500 && !r.pay429) || (r.webhook >= 500) || (r.again || []).some((s) => s >= 500));
const s429 = results.filter((r) => r.buy429 || r.pay429);
const paidN = results.filter((r) => r.paid).length;
const ms = (k) => { const v = results.map((r) => r[k]).filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? { min: v[0], median: v[Math.floor(v.length / 2)], p90: v[Math.floor(v.length * 0.9)], max: v[v.length - 1] } : null; };
check(S, `LD1 ${N} purchases started at once: every order paid at Stripe and its sale recorded`, paidN === N && results.every((r) => r.sale?.status === 'paid'), { paid: paidN, recorded: results.filter((r) => r.sale).length, failed: results.filter((r) => !r.paid).map((r) => ({ i: r.i, buy: r.buy, err: r.err })) });
check(S, 'LD2 each paid order granted exactly once (one purchase row, paid), with one ledger credit equal to the creator share and one balanced journal entry (half of the sessions delivered three times, two of them at once)', bad.length === 0, { bad: bad.slice(0, 10), checked: rows.length });
check(S, 'LD3 no platform 5xx on the buy route, the pay webhook or the repeated deliveries', fivexx.length === 0, fivexx.map((r) => ({ i: r.i, buy: r.buy, pay: r.pay, webhook: r.webhook, again: r.again, err: r.err })));
const evErr = await sql("SELECT COUNT(*) AS n FROM stripe_events WHERE received_at > ? AND (error IS NOT NULL OR (processed_at IS NULL AND received_at < ?))", [t0, Date.now() - 60000]);
check(S, 'LD4 Stripe\'s own events for these payments (delivered by Stripe to the test Worker during the run) are processed without an error', evErr[0].n === 0, evErr[0]);
note(S, `Stripe 429s seen by the platform: ${s429.length} (${JSON.stringify(s429.map((r) => ({ i: r.i, buy: r.buy, pay: r.pay })))})`);
note(S, `timings ms: buy ${JSON.stringify(ms('buyMs'))}; pay+webhook ${JSON.stringify(ms('payMs'))}; start to sale recorded ${JSON.stringify(ms('saleMs'))}; wall ${wall}`);
note(S, `metered Stripe calls by this script's estimate: ${stripeCalls}, peak ${Math.max(...peak.values())} in one second (limit ${LIMIT_RPS}); Wise calls: none (a purchase makes none)`);
note(S, `creator ${creator.id}; total sold ${sum(results.filter((r) => r.sale).map((r) => r.sale), 'price_cents')}p`);
done();
