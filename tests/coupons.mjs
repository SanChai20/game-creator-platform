// Coupons and keys (src/coupons.js): discount codes for a paid game (limits, ends, uses, once per account, the price
// with a sale), single-use keys (a batch, redeeming, never twice, never your own or an owned game), and switching off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { batchKeys, checkDiscount, cleanCode, countDiscountUse, createDiscount, createKeys, disable, discounted, holdForSlowPayment, HOLD_MS, listCoupons, lookup, redeemKey, releaseHold } from '../src/coupons.js';

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; }, sql };
}
const T = Date.parse('2027-03-10T12:00:00Z'), D = 86400_000;
function world() {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  for (const u of ['u_c', 'u_a', 'u_b']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 1)", u, u + '@x', u);
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g', 'u_c', 'g', 'Paid', 'live', 1, 1000, 1, 1)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('f', 'u_c', 'f', 'Free', 'live', 1, 0, 1, 1)");
  const game = (id) => db.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  return { db, q, game };
}
const code = (e) => (err) => err.code === e;

test('discount codes: only for paid games, within limits, a code is taken once', async () => {
  const { db, game } = world();
  await assert.rejects(createDiscount(db, game('f'), { percent_off: 20 }), code('free'));
  await assert.rejects(createDiscount(db, game('g'), { percent_off: 95 }), code('bad_request'));
  await assert.rejects(createDiscount(db, game('g'), { percent_off: 20, max_uses: 0 }), code('bad_request'));
  const c = await createDiscount(db, game('g'), { code: 'press-2027', percent_off: 25, max_uses: 2, days: 7, note: 'Press' }, T);
  assert.equal(c.code, 'PRESS2027');
  assert.equal(c.expires_at, T + 7 * D);
  await assert.rejects(createDiscount(db, game('g'), { code: 'Press 2027', percent_off: 10 }, T), code('taken'));
  const auto = await createDiscount(db, game('g'), { percent_off: 10 }, T);
  assert.match(auto.code, /^[A-Z2-9]{8}$/);
  assert.equal(cleanCode(' ab-cd 12 '), 'ABCD12');
});

test('the price with a discount: off the regular price, the sale when lower, never below the 50-cent card minimum', () => {
  assert.equal(discounted(1000, 25), 750);
  assert.equal(discounted(1000, 25, 600), 600);
  assert.equal(discounted(1000, 25, 900), 750);
  assert.equal(discounted(100, 90), 50);
  assert.equal(discounted(60, 50), 50);
  assert.equal(discounted(40, 50), 40);
});

test('a discount code works for its game, once per account, until it runs out or ends', async () => {
  const { db, game } = world();
  const c = await createDiscount(db, game('g'), { code: 'TWICE', percent_off: 50, max_uses: 2, days: 3 }, T);
  const p = game('g');
  assert.equal((await checkDiscount(db, 'twice', p, 'u_a', T)).id, c.id);
  await assert.rejects(checkDiscount(db, 'twice', game('f'), 'u_a', T), code('bad_code'));
  assert.equal(await countDiscountUse(db, c.id, 'u_a', 'cs_1', T), true);
  assert.equal(await countDiscountUse(db, c.id, 'u_a', 'cs_1', T), false);   // the webhook and the return both apply it
  await assert.rejects(checkDiscount(db, 'TWICE', p, 'u_a', T), code('used'));
  await countDiscountUse(db, c.id, 'u_b', 'cs_2', T);
  await assert.rejects(checkDiscount(db, 'TWICE', p, 'u_c', T), code('bad_code'));   // used up
  const later = await createDiscount(db, game('g'), { code: 'SOON', percent_off: 10, days: 1 }, T);
  assert.ok(await lookup(db, 'SOON', T + D - 1));
  assert.equal(await lookup(db, 'SOON', T + D), null);
  await disable(db, 'g', { id: later.id }, T);
  assert.equal(await lookup(db, 'SOON', T), null);
  await assert.rejects(disable(db, 'g', { id: later.id }, T), code('not_found'));
  const { discounts } = await listCoupons(db, 'g', T);
  assert.deepEqual(discounts.map((d) => [d.code, d.working]).sort(), [['SOON', false], ['TWICE', false]]);
});

test('keys: a batch of single-use keys gives the game at no charge, once', async () => {
  const { db, game } = world();
  await assert.rejects(createKeys(db, game('g'), { count: 101 }), code('bad_request'));
  const { batch, codes } = await createKeys(db, game('g'), { count: 3, note: 'Streamers' }, T);
  assert.equal(codes.length, 3);
  assert.match(codes[0], /^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  await assert.rejects(redeemKey(db, codes[0], null, T), code('unauthenticated'));
  await assert.rejects(redeemKey(db, codes[0], 'u_c', T), code('own_game'));
  const r = await redeemKey(db, codes[0].toLowerCase(), 'u_a', T);
  assert.equal(r.slug, 'g');
  const pur = db.sql.prepare("SELECT * FROM purchases WHERE user_id = 'u_a'").get();
  assert.equal(pur.provider, 'key'); assert.equal(pur.price_cents, 0); assert.equal(pur.net_cents, 0); assert.equal(pur.status, 'paid');
  await assert.rejects(redeemKey(db, codes[0], 'u_b', T), code('bad_code'));   // used
  await assert.rejects(redeemKey(db, codes[1], 'u_a', T), code('owned'));
  assert.equal(db.sql.prepare('SELECT uses FROM coupons WHERE code = ?').get(codes[1].replace(/-/g, '')).uses, 0);
  // a key is not a discount code
  await assert.rejects(checkDiscount(db, codes[1], game('g'), 'u_b', T), code('bad_code'));
  const keys = await batchKeys(db, 'g', batch);
  assert.deepEqual(keys.map((k) => k.used), [true, false, false]);
  assert.deepEqual(await disable(db, 'g', { batch }, T), { ok: true, switched_off: 2 });
  await assert.rejects(redeemKey(db, codes[2], 'u_b', T), code('bad_code'));
  const { batches } = await listCoupons(db, 'g', T);
  assert.deepEqual(batches.map((b) => [b.note, b.count, b.used, b.off]), [['Streamers', 3, 1, 2]]);
});

test('a key bought at the same moment goes back unused', async () => {
  const { db, game, q } = world();
  const { codes } = await createKeys(db, game('g'), { count: 1 }, T);
  // the purchase lands between the owned check and the insert
  const real = db.prepare;
  db.prepare = (s) => { if (s.startsWith('INSERT INTO purchases')) { q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('p1', 'u_a', 'g', 'u_c', 1000, 100, 900, 'stripe', 'cs_x', 'paid', 1)"); db.prepare = real; } return real(s); };
  await assert.rejects(redeemKey(db, codes[0], 'u_a', T), code('owned'));
  assert.ok(await lookup(db, codes[0], T));
});

// ---- audit R15 re-review (54b6312): slow payments and an interrupted count --------------------------------------------
test('R15: a checkout whose payment is still on its way keeps the last use held past the hour; a failure frees it', async () => {
  const { db, game } = world();
  const c = await createDiscount(db, game('g'), { code: 'ONCE', percent_off: 50, max_uses: 1, days: 30 }, T);
  await checkDiscount(db, 'once', game('g'), 'u_a', T);
  await holdForSlowPayment(db, c.id, 'u_a', T + 30 * 60_000);          // checkout completed, payment pending
  const later = T + HOLD_MS + 6 * 60_000;                              // minute 66: the checkout's own hold is over
  await assert.rejects(checkDiscount(db, 'once', game('g'), 'u_b', later), code('bad_code'), 'the second buyer cannot take it');
  await countDiscountUse(db, c.id, 'u_a', 'cs_a', later + 3 * D);      // the payment arrives days later
  assert.equal(db.sql.prepare('SELECT uses FROM coupons WHERE id = ?').get(c.id).uses, 1, 'used once, never 2 of 1');
  // a failed slow payment frees the use at once
  const c2 = await createDiscount(db, game('g'), { code: 'ONCE2', percent_off: 50, max_uses: 1, days: 30 }, T);
  await checkDiscount(db, 'once2', game('g'), 'u_a', T);
  await holdForSlowPayment(db, c2.id, 'u_a', T, 'cs_2');
  await releaseHold(db, c2.id, 'u_a', 'cs_2');
  assert.equal((await checkDiscount(db, 'once2', game('g'), 'u_b', T + 1)).id, c2.id);
});

test('retest 2026-12-14: the same buyer reopening checkout while their slow payment is on its way cannot cut its hold; the code is used once', async () => {
  const { db, game } = world();
  const c = await createDiscount(db, game('g'), { code: 'ONLY', percent_off: 50, max_uses: 1, days: 30 }, T);
  await checkDiscount(db, 'only', game('g'), 'u_a', T);
  await holdForSlowPayment(db, c.id, 'u_a', T + 10 * 60_000, 'cs_slow');
  await assert.rejects(checkDiscount(db, 'only', game('g'), 'u_a', T + 20 * 60_000), code('used'), 'the code waits for the payment on its way');
  assert.ok(db.sql.prepare('SELECT expires_at FROM coupon_holds WHERE coupon_id = ? AND user_id = ?').get(c.id, 'u_a').expires_at > T + 86400000, 'the 14-day hold stands');
  await assert.rejects(checkDiscount(db, 'only', game('g'), 'u_b', T + HOLD_MS + 6 * 60_000), code('bad_code'), 'nobody else takes it an hour later');
});

test('R15: the use and its count are one batch, and a replay repairs a count left behind', async () => {
  const { db, game } = world();
  const c = await createDiscount(db, game('g'), { code: 'COUNT', percent_off: 50, max_uses: 5, days: 30 }, T);
  // an old interruption: the use recorded, the count never raised
  db.sql.prepare("INSERT INTO coupon_uses (coupon_id, user_id, ref, at) VALUES (?, 'u_a', 'cs_a', ?)").run(c.id, T);
  assert.equal(await countDiscountUse(db, c.id, 'u_a', 'cs_a', T), false, 'the same checkout again');
  assert.equal(db.sql.prepare('SELECT uses FROM coupons WHERE id = ?').get(c.id).uses, 1, 'repaired');
  // a batch that fails leaves neither the use nor the count
  const batch = db.batch;
  db.batch = async (list) => { db.sql.exec('BEGIN'); try { await list[0].run(); throw new Error('worker stopped'); } catch (e) { db.sql.exec('ROLLBACK'); throw e; } };
  await assert.rejects(countDiscountUse(db, c.id, 'u_b', 'cs_b', T));
  db.batch = batch;
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM coupon_uses WHERE coupon_id = ?').get(c.id).n, 1);
});

test('PR-1B: deleted_abuse_hashes blocks delete-recreate coupon and key abuse', async () => {
  const { db, game } = world();
  db.sql.exec(`CREATE TABLE IF NOT EXISTS deleted_abuse_hashes (kind TEXT NOT NULL, hash TEXT NOT NULL, deleted_at INTEGER NOT NULL, refunds_30d INTEGER NOT NULL DEFAULT 0, ban_flag INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, hash))`);
  const c = await createDiscount(db, game('g'), { code: 'FRESH50', percent_off: 50, max_uses: 5, days: 30 }, T);
  const { codes } = await createKeys(db, game('g'), { count: 1 }, T);

  // Hash u_a@x using the same HMAC helper
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode('sec_coupon'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const h = [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('deleted-abuse:email:u_a@x')))].map((b) => b.toString(16).padStart(2, '0')).join('');
  db.sql.prepare('INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES (?, ?, ?, 0, 0)').run('email', h, T - 86400000);

  await assert.rejects(checkDiscount(db, 'FRESH50', game('g'), 'u_a', T, true, { secret: 'sec_coupon' }), code('deleted_account_cooldown'));
  await assert.rejects(redeemKey(db, codes[0], 'u_a', T, { secret: 'sec_coupon' }), code('deleted_account_cooldown'));

  db.sql.prepare('UPDATE deleted_abuse_hashes SET ban_flag = 1 WHERE hash = ?').run(h);
  await assert.rejects(checkDiscount(db, 'FRESH50', game('g'), 'u_a', T, true, { secret: 'sec_coupon' }), code('abuse_blocked'));
  await assert.rejects(redeemKey(db, codes[0], 'u_a', T, { secret: 'sec_coupon' }), code('abuse_blocked'));
});
