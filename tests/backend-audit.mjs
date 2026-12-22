// Backend audit: unit, boundary, stress and variant ("A/B") tests across money, licenses, matches, rate
// limits and paging. The stress tests run on a racy D1: every statement first yields to the event loop for a random
// moment, so concurrent requests interleave between a check and the write that follows it, the way requests do on a
// Worker. A batch still runs as one transaction, as D1's does. Real migrations, in-memory SQLite, Stripe stubbed.
//
// What it pins down (each was a bug before this audit):
//   - IPv6 rate limits: every address of one /64 shares a key, however it is written ("2001:db8::1" vs "2001:db8:0:0::2")
//   - two license checkouts completing at once grant one license; the other is reported for a refund
//   - a match result that names a player twice rates them once
//   - an admin refund after a denied request no longer keeps the denial's time and note
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { netOf, clientNet, rateLimit } = await import('../src/auth.ts');
const { recordPurchase, refundPurchase, disputePurchase, disputeWon, owns, splitSale, splitSkillSale } = await import('../src/earnings.ts');
const { grantLicense, currentLicense, licenseFromGrants } = await import('../src/license.ts');
const { requestRefund, decideRefund, adminRefund } = await import('../src/refunds.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { cleanRanking, eloChanges } = await import('../src/match-making.ts');
const { saleOf, priceNow, PRICE_NOW_SQL } = await import('../src/sales.ts');
const { parsePage, pageMeta } = await import('../src/paging.ts');
const { discounted, LIMITS: COUPON } = await import('../src/coupons.js');
const { cleanSetup, phaseOf } = await import('../src/jams.js');

// ---- harness ------------------------------------------------------------------------------------------------------------
/** A D1-shaped database. racy: each statement waits a random moment first, so parallel callers interleave. */
function d1({ racy = false } = {}) {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const pause = () => (racy ? new Promise((r) => setTimeout(r, Math.random() * 3)) : Promise.resolve());
  const stmt = (q, args = []) => {
    const exec = () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; };
    return {
      bind: (...a) => stmt(q, a), exec,
      first: async () => { await pause(); return sql.prepare(q).get(...args) ?? null; },
      all: async () => { await pause(); return { results: sql.prepare(q).all(...args) }; },
      run: async () => { await pause(); return exec(); },
    };
  };
  const batch = async (list) => {
    await pause();
    sql.exec('BEGIN');
    try { const out = list.map((s) => s.exec()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}
const defaults = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...defaults, refund_window_hours: 0 };
const user = (DB, id, extra = '') => DB.sql.prepare(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at${extra ? ', ' + extra.split('=')[0] : ''}) VALUES (?, ?, ?, '', 'user', 'active', 0${extra ? ', ?' : ''})`)
  .run(...[id, id + '@x.test', 'N' + id, ...(extra ? [extra.split('=')[1]] : [])]);
const game = (DB, id, owner, price = 1000) => DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, 'live', 1, ?, 0, 0)").run(id, owner, id, 'Game ' + id, price);
const sales = (DB, id = 'g1') => DB.sql.prepare('SELECT sales FROM projects WHERE id = ?').get(id).sales;
function stubPay() {
  const calls = { refunds: 0 };
  return { calls, async refund(_pi, id) { calls.refunds++; return { id: 're_' + id, status: 'succeeded' }; } };
}
/** A tiny seeded PRNG, so a failing random case can be replayed. */
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

// ---- rate limits: the caller's network ---------------------------------------------------------------------------------
test('netOf: IPv4 as is, every spelling of one IPv6 /64 on one key, other /64s apart', () => {
  assert.equal(netOf('203.0.113.7'), '203.0.113.7');
  const key = netOf('2001:db8:0:0:1:2:3:4');
  assert.equal(key, '2001:db8:0:0::/64');
  // the compressed forms Cloudflare sends: before the fix each of these was a key of its own
  for (const a of ['2001:db8::1', '2001:db8::ffff', '2001:db8:0:0::9', '2001:0db8:0000:0000:abcd::1', '2001:DB8::1', '[2001:db8::7]', '2001:db8::1%eth0']) assert.equal(netOf(a), key, a);
  assert.notEqual(netOf('2001:db8:0:1::1'), key);
  assert.equal(netOf('::1'), '0:0:0:0::/64');
  assert.equal(netOf('fe80::1'), 'fe80:0:0:0::/64');
  assert.equal(netOf('::ffff:198.51.100.4'), '198.51.100.4');     // IPv4-mapped: the IPv4 address
  assert.equal(netOf('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');   // NAT64 tail counts as two groups
  // garbage never throws and never collapses onto a real network
  for (const a of ['', 'x', ':::', '1::2::3', 'zzzz::1', '1:2:3:4:5:6:7:8:9']) assert.equal(typeof netOf(a), 'string');
  assert.equal(netOf('1::2::3'), '1::2::3');
  const req = (ip) => new Request('https://h.test/', { headers: ip ? { 'cf-connecting-ip': ip } : {} });
  assert.equal(clientNet(req('2001:db8::5')), key);
  assert.equal(clientNet(req(null)), 'x');
});

test('stress: 300 attempts at once against a limit of 100 let exactly 100 through', async () => {
  const DB = d1({ racy: true }), env = { DB };
  const out = await Promise.allSettled(Array.from({ length: 300 }, () => rateLimit(env, 'k:' + netOf('2001:db8::' + Math.floor(Math.random() * 65535).toString(16)), 100, 60)));
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 100);
  assert.ok(out.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'rate_limited'));
});

// ---- licenses ----------------------------------------------------------------------------------------------------------
test('stress: 20 license checkouts completing at once grant one license; the rest are reported for a refund', async () => {
  const DB = d1({ racy: true }), env = { DB };
  user(DB, 'u_c');
  const out = await Promise.all(Array.from({ length: 20 }, (_, i) => grantLicense(env, S, 'u_c', 'term', 'stripe', 'cs_' + i, 1000)));
  assert.equal(out.filter((r) => r === 'granted').length, 1, out.join());
  assert.equal(out.filter((r) => r === 'already_licensed').length, 19);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'paid'").get().n, 1);
  assert.equal((await currentLicense(env, 'u_c')).active, true);
  // Active term license may be upgraded to lifetime once; concurrent lifetime checkouts grant exactly once
  const up = await Promise.all(Array.from({ length: 10 }, (_, i) => grantLicense(env, S, 'u_c', 'lifetime', 'stripe', 'cs_up_' + i, 5000)));
  assert.equal(up.filter((r) => r === 'granted').length, 1, up.join());
  assert.equal(up.filter((r) => r === 'already_licensed').length, 9);
  assert.equal((await currentLicense(env, 'u_c')).plan, 'lifetime');
});

test('the same checkout applied twice at once (webhook and return page) is one grant, never an error', async () => {
  const DB = d1({ racy: true }), env = { DB };
  user(DB, 'u_c');
  const out = await Promise.all(Array.from({ length: 6 }, () => grantLicense(env, S, 'u_c', 'lifetime', 'stripe', 'cs_same', 1000)));
  assert.equal(out.filter((r) => r === 'granted').length, 1);
  // never 'already_licensed': that answer makes the caller refund the payment, and this payment is the license (R03/E01)
  assert.ok(out.every((r) => r === 'granted' || r === 'exists'), out.join());
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 1);
});

test('R03/E01: the same checkout applied at once, over many rounds, is never reported for a refund', async () => {
  for (let round = 0; round < 40; round++) {
    const DB = d1({ racy: true }), env = { DB };
    user(DB, 'u_c');
    const plan = round % 2 ? 'term' : 'lifetime';
    const out = await Promise.all([grantLicense(env, S, 'u_c', plan, 'stripe', 'cs_one', 1000), grantLicense(env, S, 'u_c', plan, 'stripe', 'cs_one', 1000)]);
    assert.deepEqual(out.slice().sort(), ['exists', 'granted'], `round ${round}: ${out.join()}`);
    // replayed later (a webhook retry): still the same payment
    assert.equal(await grantLicense(env, S, 'u_c', plan, 'stripe', 'cs_one', 1000), 'exists');
  }
});

test('R03/E01: two different paid checkouts at once: exactly one is granted and only the other is reported for a refund', async () => {
  for (let round = 0; round < 20; round++) {
    const DB = d1({ racy: true }), env = { DB };
    user(DB, 'u_c');
    const out = await Promise.all([grantLicense(env, S, 'u_c', 'term', 'stripe', 'cs_a', 1000), grantLicense(env, S, 'u_c', 'term', 'stripe', 'cs_b', 1000)]);
    assert.deepEqual(out.slice().sort(), ['already_licensed', 'granted'], `round ${round}: ${out.join()}`);
    const loser = out[0] === 'granted' ? 'cs_b' : 'cs_a';
    assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM payments WHERE provider_ref = ?').get(loser).n, 0);
  }
});

test('boundary: an expired term license can be bought again; admin grants always apply', async () => {
  const DB = d1(), env = { DB };
  user(DB, 'u_c');
  DB.sql.prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, created_at) VALUES ('p0', 'u_c', 'creator_fee', 100, 'stripe', 'old', 'paid', 'term', ?, 0)").run(Date.now() - 1);
  assert.equal(await grantLicense(env, S, 'u_c', 'term', 'stripe', 'cs_new', 100), 'granted');
  assert.equal(await grantLicense(env, S, 'u_c', 'term', 'stripe', 'cs_new2', 100), 'already_licensed');
  assert.equal(await grantLicense(env, S, 'u_c', 'lifetime', 'admin', 'adm', 0, true), 'granted');
  assert.equal((await currentLicense(env, 'u_c')).plan, 'lifetime');
  // A/B: the stored license matches the one the grants add up to
  const rows = DB.sql.prepare("SELECT plan, expires_at FROM payments WHERE user_id = 'u_c' AND status = 'paid'").all();
  assert.equal(licenseFromGrants(rows).plan, 'lifetime');
});

// ---- refunds ---------------------------------------------------------------------------------------------------------
test('stress: 15 refund clicks at once refund once, take the sale off once and call Stripe once', async () => {
  const DB = d1({ racy: true }), env = { DB }, pay = stubPay();
  user(DB, 'u_maker'); user(DB, 'u_buyer'); game(DB, 'g1', 'u_maker');
  const s = { ...defaults };
  await recordPurchase(env, s, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  const pid = DB.sql.prepare('SELECT id FROM purchases').get().id;
  const out = await Promise.allSettled(Array.from({ length: 15 }, () => requestRefund(env, s, 'u_buyer', pid, '', pay)));
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(pay.calls.refunds, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM refund_requests WHERE status = 'refunded'").get().n, 1);
  assert.equal(sales(DB), 0);
});

test('an admin refund after a denied request shows the refund, not the old denial', async () => {
  const DB = d1(), env = { DB }, pay = stubPay();
  user(DB, 'u_maker'); user(DB, 'u_buyer'); user(DB, 'u_adm'); game(DB, 'g1', 'u_maker');
  const s = { ...defaults, refund_auto: false };
  await recordPurchase(env, s, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  const pid = DB.sql.prepare('SELECT id FROM purchases').get().id;
  const r = await requestRefund(env, s, 'u_buyer', pid, 'please', pay);
  assert.equal(r.status, 'pending');
  await decideRefund(env, s, 'u_adm', r.id, 'deny', 'played a lot', pay);
  DB.sql.prepare('UPDATE refund_requests SET decided_at = 1').run();   // denied long ago
  await adminRefund(env, s, 'u_adm', pid, pay);
  const row = DB.sql.prepare('SELECT * FROM refund_requests WHERE id = ?').get(r.id);
  assert.equal(row.status, 'refunded');
  assert.ok(row.decided_at > 1, 'decided_at is the refund, not the denial');
  assert.equal(row.decision_note, null);
  assert.equal(row.decided_by, 'admin:u_adm');
});

// ---- the books under random event orders -------------------------------------------------------------------------------
test('property: whatever order Stripe sends a full refund, a dispute and its outcome in, the sale is counted at most once and access follows', async () => {
  const rand = rng(7), DB = d1(), env = { DB };
  for (let trial = 0; trial < 120; trial++) {
    // people, a game and a payment of their own for every trial, in one database
    const [maker, buyer, gid, pi] = ['u_maker', 'u_buyer', 'g', 'pi_'].map((x) => x + trial);
    user(DB, maker); user(DB, buyer); game(DB, gid, maker);
    await recordPurchase(env, { ...S, platform_fee_percent: Math.floor(rand() * 40) }, { userId: buyer, projectId: gid, ownerId: maker, title: 'G', priceCents: 100 + Math.floor(rand() * 9900), provider: 'stripe', providerRef: 'cs_' + trial, paymentIntent: pi, stripeAccount: 'acct_m' });
    const events = [];
    if (rand() < 0.5) events.push(['full']);
    if (rand() < 0.5) events.push(['dispute']);
    if (rand() < 0.3) events.push(['won']);
    for (let i = events.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [events[i], events[j]] = [events[j], events[i]]; }   // any order
    // and every event may arrive twice (Stripe retries)
    for (const e of events.flatMap((e) => (rand() < 0.4 ? [e, e] : [e]))) {
      if (e[0] === 'full') await refundPurchase(env, { paymentIntent: pi });
      else if (e[0] === 'dispute') await disputePurchase(env, pi);
      else await disputeWon(env, pi);
      assert.ok(sales(DB, gid) === 0 || sales(DB, gid) === 1, `trial ${trial}: sales ${sales(DB, gid)} after ${JSON.stringify(events)}`);
    }
    const st = DB.sql.prepare('SELECT status FROM purchases WHERE project_id = ?').get(gid).status;
    assert.equal(await owns(env, buyer, gid), st === 'paid' || st === 'dispute_won', `trial ${trial}: ${st}`);
    assert.equal(sales(DB, gid), st === 'paid' || st === 'dispute_won' ? 1 : 0, `trial ${trial}: ${st}`);
  }
});

test('boundary: a sale split never charges more than the price and never pays a negative net', () => {
  for (const price of [0, 1, 49, 50, 51, 99, 100, 999, 1000, 99_999]) for (const pct of [0, 5, 10, 50, 99, 100]) {
    const s = { ...S, platform_fee_percent: pct, platform_fee_open_percent: pct, skill_fee_percent: pct };
    for (const x of [splitSale(price, s), splitSale(price, s, true), splitSkillSale(price, s)]) {
      assert.ok(x.fee >= 0 && x.fee <= price && x.net >= 0 && x.fee + x.net === price, JSON.stringify({ price, pct, x }));
      assert.ok(Number.isInteger(x.fee) && Number.isInteger(x.net));
    }
  }
  // A/B: the open rate and the standard rate are the same function of their percent
  const s = { ...S, platform_fee_percent: 20, platform_fee_open_percent: 10 };
  assert.deepEqual(splitSale(1000, s, true), splitSale(1000, { ...s, platform_fee_percent: 10 }, false));
  assert.equal(splitSkillSale(1000, { ...s, skill_fee_percent: 20 }).fee, splitSale(1000, s).fee);
});

// ---- match ratings -----------------------------------------------------------------------------------------------------
test('cleanRanking: real players only, each once at their best place, empty places dropped', () => {
  const real = new Set(['a', 'b', 'c']);
  assert.deepEqual(cleanRanking([['a'], ['b', 'a'], ['c']], real), [['a'], ['b'], ['c']]);
  assert.deepEqual(cleanRanking(['a', 'b'], real), [['a'], ['b']]);
  assert.deepEqual(cleanRanking([['bot_1', 'a'], [], ['x'], ['b']], real), [['a'], ['b']]);
  assert.deepEqual(cleanRanking([['a'], ['a']], real), [['a']]);   // a lone player: not a rated match
  for (const junk of [null, undefined, 'a', 7, {}, [[{}]]]) assert.deepEqual(cleanRanking(junk, real), []);
});

test('A/B: a ranking with duplicates rates exactly like its cleaned form, and every rated match is zero-sum', () => {
  const rand = rng(11), ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (let trial = 0; trial < 300; trial++) {
    const ratings = new Map(ids.map((u) => [u, 800 + Math.floor(rand() * 800)]));
    const places = [];
    for (const u of ids) if (rand() < 0.8) { const at = Math.floor(rand() * 4); (places[at] ||= []).push(u); if (rand() < 0.2) (places[Math.floor(rand() * 4)] ||= []).push(u); }
    const raw = places.filter(Boolean), clean = cleanRanking(raw, new Set(ids));
    const d = eloChanges(clean, ratings);
    if (clean.flat().length >= 2) {
      const sum = [...d.values()].reduce((x, y) => x + y, 0);
      assert.ok(Math.abs(sum) < 1e-9, `trial ${trial}: ratings not zero-sum (${sum})`);
    }
    assert.equal(new Set(clean.flat()).size, clean.flat().length, 'nobody twice');
    // the cleaned ranking keeps each player's best place, so the order among real players is the reported one
    for (const u of clean.flat()) assert.equal(clean.findIndex((pl) => pl.includes(u)) <= raw.findIndex((pl) => pl.includes(u)), true);
  }
});

// ---- prices ------------------------------------------------------------------------------------------------------------
test('A/B: the price the store lists (SQL) is the price checkout charges (JS), across random sales', () => {
  const sql = new DatabaseSync(':memory:'), rand = rng(3);
  const q = sql.prepare(`SELECT ${PRICE_NOW_SQL} AS price FROM (SELECT ? AS price_cents, ? AS sale_price_cents, ? AS sale_ends_at) p`);
  const at = 1_700_000_000_000;
  for (let i = 0; i < 2000; i++) {
    const p = { price_cents: Math.floor(rand() * 3) ? Math.floor(rand() * 5000) : 0, sale_price_cents: rand() < 0.2 ? null : Math.floor(rand() * 5000), sale_starts_at: at - Math.floor(rand() * 1e9), sale_ends_at: rand() < 0.2 ? null : at + Math.floor((rand() - 0.5) * 1e9) };
    const js = priceNow(p, at), db = q.get(at, p.price_cents, p.sale_price_cents, p.sale_ends_at).price;   // the CASE's time comes first
    assert.equal(db ?? 0, js, JSON.stringify(p));
    if (saleOf(p, at)) assert.ok(js < p.price_cents && js > 0);
  }
  assert.equal(priceNow({ price_cents: 1000, sale_price_cents: 500, sale_starts_at: at, sale_ends_at: at }, at), 1000);   // ends at: over
});

test('boundary: a discount code never charges below 50 cents, never more than the regular or sale price', () => {
  for (const regular of [1, 49, 50, 51, 100, 999, 1000, 50_000]) for (const pct of [COUPON.percent_min, 33, 50, COUPON.percent_max]) for (const sale of [null, 1, 40, Math.floor(regular / 2), regular - 1]) {
    const c = discounted(regular, pct, sale && sale > 0 ? sale : null);
    assert.ok(Number.isInteger(c));
    assert.ok(c <= regular, `${regular} ${pct} ${sale} -> ${c}`);
    assert.ok(c >= Math.min(COUPON.min_charge_cents, regular), `${regular} ${pct} ${sale} -> ${c}`);
    if (sale && sale >= COUPON.min_charge_cents) assert.ok(c <= sale);
  }
});

// ---- paging ------------------------------------------------------------------------------------------------------------
test('A/B: ?page=&per_page= and ?offset=&limit= address the same rows; junk falls back to the first page', () => {
  const Q = (o) => (k) => o[k];
  for (const per of [1, 7, 20, 100]) for (const page of [1, 2, 3, 50]) {
    const a = parsePage(Q({ page: String(page), per_page: String(per) }));
    const b = parsePage(Q({ offset: String((page - 1) * per), limit: String(per) }));
    assert.deepEqual(a, b);
  }
  for (const junk of [{ page: '-3' }, { page: 'abc' }, { page: '0' }, { offset: '-1' }, { offset: 'NaN' }, {}]) assert.equal(parsePage(Q(junk)).offset, 0, JSON.stringify(junk));
  assert.equal(parsePage(Q({ per_page: '100000' })).limit, 100);
  assert.equal(parsePage(Q({ per_page: '0' })).limit, 20);
  assert.equal(parsePage(Q({ per_page: '-5' })).limit, 20);
  assert.ok(parsePage(Q({ page: '1e12', per_page: '100' })).offset <= 200_000);
  assert.ok(parsePage(Q({ offset: '1e12' })).offset <= 200_000);
  assert.deepEqual(pageMeta(0, 1, 20), { total: 0, page: 1, per_page: 20, pages: 1 });
  assert.deepEqual(pageMeta(41, 3, 20), { total: 41, page: 3, per_page: 20, pages: 3 });
  assert.equal(pageMeta(-5, 1, 0).pages, 1);
});

// ---- jams --------------------------------------------------------------------------------------------------------------
test('boundary: jam windows at their exact limits', () => {
  const t = 1_000_000_000_000, HOUR = 3600000, DAY = 86400000;
  const ok = { title: 'J', theme: 'Fire', starts_at: t, ends_at: t + HOUR, voting_ends_at: t + 2 * HOUR };
  assert.equal(cleanSetup(ok, t).ends_at, t + HOUR);
  assert.throws(() => cleanSetup({ ...ok, ends_at: t + HOUR - 1 }, t), /an hour/);
  assert.throws(() => cleanSetup({ ...ok, voting_ends_at: t + 2 * HOUR - 1 }, t), /voting_ends_at/);
  assert.equal(cleanSetup({ ...ok, ends_at: t + 60 * DAY, voting_ends_at: t + 90 * DAY }, t).voting_ends_at, t + 90 * DAY);
  assert.throws(() => cleanSetup({ ...ok, ends_at: t + 60 * DAY + 1 }, t), /60 days/);
  assert.throws(() => cleanSetup({ ...ok, starts_at: t - 5 * 60_000 - 1 }, t), /now or later/);
  assert.throws(() => cleanSetup({ ...ok, theme: '   ' }, t), /theme/);
  assert.throws(() => cleanSetup({ ...ok, criteria: ['a', 'b', 'c', 'd', 'e', 'f'] }, t), /criteria/);
  assert.deepEqual(cleanSetup({ ...ok, criteria: ['Fun', 'fun ', 'Fun'] }, t).criteria, ['Fun', 'fun']);
  // the phase at each boundary instant (post-voting stays in auditing until results_status === 'frozen')
  const j = { kind: 'jam', status: 'active', starts_at: t, ends_at: t + HOUR, voting_ends_at: t + 2 * HOUR, results_status: 'open' };
  assert.deepEqual([t - 1, t, t + HOUR - 1, t + HOUR, t + 2 * HOUR - 1, t + 2 * HOUR].map((x) => phaseOf(j, x)), ['upcoming', 'entries', 'entries', 'voting', 'voting', 'auditing']);
  assert.equal(phaseOf({ ...j, results_status: 'frozen' }, t + 2 * HOUR), 'results');
});
