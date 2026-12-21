// Final settlement when a creator's account or agreement ends (src/settlement.ts; owner's decisions 2026-12-13): each sale
// split into payable now / due later / held; the new-creator reserve is not paid early; the creator confirms by a one-time
// link emailed to the account's address; money goes only to the payout account locked when the settlement started.
// Real migrations, in-memory SQLite, the in-memory Wise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const F = await import('../src/settlement.ts');
const P = await import('../src/payouts.ts');
const { recordPurchase } = await import('../src/earnings.ts');
const { mockWise } = await import('../src/wise.ts');
const { SETTING_DEFS, getSettings } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');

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
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DAY = 86400000;
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
// what the settings table holds (src/settlement.ts reads them itself): the owner's reserve, 10% for 30 days, 90 days new
const OWNER = { payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true, new_creator_reserve_percent: 10, new_creator_days: 90, new_creator_reserve_days: 30, payout_countries: '' };
const S = { ...DEFAULTS, ...OWNER };
function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0), ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game', 'live', 1000, 0, 0)");
  for (const [k, v] of Object.entries(OWNER)) DB.sql.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)').run(k, JSON.stringify(v));
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
}
let n = 0;
/** A sale made `ago` days ago, its review period ending `clears` days after it. */
async function sell(env, ago, clears = 14) {
  ++n;
  env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run('u_b' + n, 'b' + n + '@gmail.com');
  await recordPurchase(env, S, { userId: 'u_b' + n, projectId: 'g1', ownerId: 'u_maker', title: 'Game', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_' + n, paymentIntent: 'pi_' + n });
  const row = env.DB.sql.prepare("SELECT id, ref, amount_cents FROM creator_ledger WHERE user_id = 'u_maker' AND kind = 'sale' ORDER BY id DESC LIMIT 1").get();
  const at = Date.now() - ago * DAY;
  env.DB.sql.prepare('UPDATE creator_ledger SET created_at = ?, available_at = ? WHERE ref = ?').run(at, at + clears * DAY, row.ref);
  return row;
}
const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } };
async function creator(env, wise) {
  await P.seedFixtureCreator(env, 'u_admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  env.DB.sql.exec('UPDATE payout_profiles SET recipient_usable_at = 0');
}
const linkOf = (from) => { const m = devOutbox.slice(from).reverse().find((x) => /\/settle\//.test(x.text)); return m && { to: m.to, token: m.text.match(/\/settle\/([A-Za-z0-9_-]+)/)[1] }; };

test('each sale is split into payable now, reserve due later and clearing; the total payable is what a withdrawal allows', async () => {
  const env = world(), wise = mockWise(true);
  await creator(env, wise);
  const old = await sell(env, 80);        // first sale: cleared, out of the reserve window
  const mid = await sell(env, 20);        // cleared, still in its 30-day reserve
  const fresh = await sell(env, 3);       // still in its review period
  const a = await F.allocation(env, S, 'u_maker');
  const by = Object.fromEntries(a.sales.map((s) => [s.ref, s]));
  const share = Math.round(mid.amount_cents * 0.1);
  assert.equal(by[old.ref].now, old.amount_cents);
  // the sale still clearing has its own share kept too (from the cleared balance, as a withdrawal does)
  const freshShare = Math.round(fresh.amount_cents * 0.1);
  assert.equal(by[mid.ref].reserve, share + freshShare, 'the new-creator reserve is kept back');
  assert.equal(by[mid.ref].now, mid.amount_cents - share - freshShare);
  // due at the earlier of the sale's 30 days and the creator's 90 days as new (first sale 80 days ago: 10 days from now)
  const due = Math.max(Math.min(Date.now() - 20 * DAY + 30 * DAY, Date.now() - 80 * DAY + 90 * DAY), Math.min(Date.now() - 3 * DAY + 30 * DAY, Date.now() - 80 * DAY + 90 * DAY));
  assert.ok(Math.abs(by[mid.ref].reserve_due - due) < 5000, 'reserve released at its normal date, not early');
  assert.ok(by[mid.ref].reserve_due > Date.now() + 9 * DAY);
  assert.equal(by[fresh.ref].now, 0);
  assert.ok(by[fresh.ref].clearing > 0 && by[fresh.ref].clearing_due > Date.now());
  const w = await P.withdrawable(env, S, 'u_maker');
  assert.equal(a.payable_now, w.available, 'never more than a withdrawal may take');
  assert.equal(a.totals.now + a.totals.reserve + a.totals.clearing + a.totals.held, (await P.balanceOf(env, 'u_maker')).total);
  assert.equal(a.hold, null);
});

test('what was already withdrawn comes off the oldest sales first', async () => {
  const env = world(), wise = mockWise(true);
  await creator(env, wise);
  const a1 = await sell(env, 200), a2 = await sell(env, 150);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', ?, 'po_x', 'Withdrawal', 0, 0, 'gbp', 'payout:po_x')").run(-(a1.amount_cents + 100));
  const al = await F.allocation(env, S, 'u_maker');
  const by = Object.fromEntries(al.sales.map((s) => [s.ref, s]));
  assert.equal(by[a1.ref].paid, a1.amount_cents);
  assert.equal(by[a2.ref].paid, 100);
  assert.equal(al.payable_now, a2.amount_cents - 100);
});

test('an identity, tax or legal check holds everything payable now, and the link refuses to quote', async () => {
  const env = world(), wise = mockWise(true);
  await creator(env, wise);
  await sell(env, 60);
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'review'");
  const a = await F.allocation(env, S, 'u_maker');
  assert.equal(a.hold, 'sanctions_review');
  assert.equal(a.payable_now, 0);
  assert.ok(a.totals.held > 0 && a.sales[0].held_reason === 'sanctions_review');
  const from = devOutbox.length;
  await F.startSettlement(env, 'u_admin', 'u_maker', 'Agreement ended');
  await assert.rejects(F.linkQuote(env, linkOf(from).token, wise), (e) => e.code === 'payout_amount');
});

test('a settlement locks the payout account, emails a one-time link, and pays the ended account only to that account', async () => {
  const env = world(), wise = mockWise(true);
  await creator(env, wise);
  const s1 = await sell(env, 120);
  await assert.rejects(F.startSettlement(env, 'u_admin', 'u_maker', ' '), (e) => e.code === 'settlement_reason');
  const from = devOutbox.length;
  const row = await F.startSettlement(env, 'u_admin', 'u_maker', 'Account closed for terms breach');
  await assert.rejects(F.startSettlement(env, 'u_admin', 'u_maker', 'again'), (e) => e.code === 'settlement_open');
  // the account cannot sign in any more; the link went to the address it had
  env.DB.sql.exec("UPDATE users SET status = 'suspended', email = 'new@else.test' WHERE id = 'u_maker'");
  const link = linkOf(from);
  assert.equal(link.to, 'm@studio.test');
  assert.ok(!/wise|stripe/i.test(devOutbox.slice(from).map((m) => m.text).join(' ')), 'no vendor names in creator mail');
  assert.equal(env.DB.sql.prepare('SELECT link_hash FROM final_settlements WHERE id = ?').get(row.id).link_hash.length, 64, 'only a hash is stored');
  // no other account during the settlement
  await assert.rejects(P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '11112222' } }, wise), (e) => e.code === 'settlement_account_locked');
  await assert.rejects(P.setProfile(env, 'u_maker', { legal_name: 'Someone Else' }), (e) => e.code === 'settlement_account_locked');
  await assert.rejects(F.linkView(env, 'x'.repeat(43)), (e) => e.code === 'settlement_link');
  const v = await F.linkView(env, link.token);
  assert.equal(v.allocation.payable_now, s1.amount_cents);
  assert.equal(v.quote, null);
  const q = await F.linkQuote(env, link.token, wise);
  const first = env.DB.sql.prepare('SELECT verified_at FROM final_settlements WHERE id = ?').get(row.id).verified_at;
  assert.ok(first > 0);
  env.DB.sql.prepare('UPDATE final_settlements SET verified_at = ? WHERE id = ?').run(first - 5000, row.id);
  assert.equal((await F.linkView(env, link.token)).quote.id, q.id, 'the quote waits on the page');
  assert.equal(env.DB.sql.prepare('SELECT verified_at FROM final_settlements WHERE id = ?').get(row.id).verified_at, first - 5000, 'review 2026-12-15: a later visit keeps when the link was first opened');
  const r = await F.linkAuthorize(env, link.token, q.id, wise);
  assert.equal(r.authorized, true);
  await assert.rejects(F.linkView(env, link.token), (e) => e.code === 'settlement_link', 'the link is spent once authorised');
  const po = env.DB.sql.prepare('SELECT final, recipient_id, status FROM payouts WHERE id = ?').get(q.id);
  assert.equal(po.final, 1);
  assert.equal(po.recipient_id, row.recipient_id);
  // the payout run pays the ended account because it is a final payment to the locked account
  await P.runPayouts(env, S, wise);
  const after = env.DB.sql.prepare('SELECT status, hold_reason FROM payouts WHERE id = ?').get(q.id);
  assert.ok(['funding', 'sent', 'unknown'].includes(after.status) && after.hold_reason !== 'account_restricted', JSON.stringify(after));
});

test('an expired link is refused; the daily round sends a new one when a part becomes payable and closes a settled one', async () => {
  const env = world(), wise = mockWise(true);
  await creator(env, wise);
  const s1 = await sell(env, 120);
  const from = devOutbox.length;
  const row = await F.startSettlement(env, 'u_admin', 'u_maker', 'Agreement ended');
  env.DB.sql.prepare('UPDATE final_settlements SET link_expires_at = 1, link_sent_at = 1 WHERE id = ?').run(row.id);
  await assert.rejects(F.linkView(env, linkOf(from).token), (e) => e.code === 'settlement_link_expired');
  const r1 = await F.settlementRounds(env, S);
  assert.equal(r1.links, 1);
  const again = await F.settlementRounds(env, S);
  assert.equal(again.links, 0, 'one live link at a time');
  // everything paid: the settlement closes
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', ?, 'po_y', 'Withdrawal', 0, 0, 'gbp', 'payout:po_y')").run(-s1.amount_cents);
  const r2 = await F.settlementRounds(env, S);
  assert.equal(r2.done, 1);
  assert.equal(env.DB.sql.prepare('SELECT status FROM final_settlements WHERE id = ?').get(row.id).status, 'done');
  // the account can be changed again once the settlement is over
  await P.bindRecipient(env, S, 'u_maker', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '11112222' } }, wise);
});

test('a final settlement pays sales earnings and contest prize money, one withdrawal per pool (regression)', async () => {
  const env = world(), wise = mockWise(true);
  env.DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('jam_cash_prizes_enabled', 'true', 0)").run();
  const SP = { ...S, jam_cash_prizes_enabled: true };
  await getSettings(env, true); // the link reads the stored settings, not a cached copy from an earlier test
  await creator(env, wise);
  const s1 = await sell(env, 120);
  const prize = 25000, old = Date.now() - 60 * DAY;
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'jam_prize', ?, 'aw_prize', 'Official event prize', ?, ?, 'gbp', 'jam_prize:aw_prize')").run(prize, old + DAY, old);
  const from = devOutbox.length;
  await F.startSettlement(env, 'u_admin', 'u_maker', 'Agreement ended');
  const a = await F.allocation(env, SP, 'u_maker');
  assert.equal(a.payable_now, s1.amount_cents + prize);
  // first the sales earnings, from their own pool
  const q1 = await F.linkQuote(env, linkOf(from).token, wise);
  const po1 = env.DB.sql.prepare('SELECT payout_kind, amount_pence, final FROM payouts WHERE id = ?').get(q1.id);
  assert.deepEqual({ ...po1 }, { payout_kind: 'royalty', amount_pence: s1.amount_cents, final: 1 });
  assert.equal((await F.linkAuthorize(env, linkOf(from).token, q1.id, wise)).authorized, true);
  // once that one is on its way the round sends a new link for the prize money, paid from the prize pool
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent' WHERE id = ?").run(q1.id);
  env.DB.sql.exec('UPDATE final_settlements SET link_sent_at = 1'); // a week later
  const mid = devOutbox.length;
  const round = await F.settlementRounds(env, SP);
  assert.equal(round.links, 1);
  const q2 = await F.linkQuote(env, linkOf(mid).token, wise);
  const po2 = env.DB.sql.prepare('SELECT payout_kind, amount_pence, final FROM payouts WHERE id = ?').get(q2.id);
  assert.deepEqual({ ...po2 }, { payout_kind: 'prize', amount_pence: prize, final: 1 });
  assert.equal((await F.linkAuthorize(env, linkOf(mid).token, q2.id, wise)).authorized, true);
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent' WHERE id = ?").run(q2.id);
  // nothing left: the settlement closes
  assert.equal((await F.settlementRounds(env, SP)).done, 1);
});

test('with contest prize payments off, the prize part waits: the sales part pays and no weekly link is sent for the prize (regression 34570a7a)', async () => {
  const env = world(), wise = mockWise(true);
  env.DB.sql.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('jam_cash_prizes_enabled', 'false', 0)").run();
  const SP = { ...S, jam_cash_prizes_enabled: false };
  await getSettings(env, true);
  await creator(env, wise);
  const s1 = await sell(env, 120);
  const prize = 25000, old = Date.now() - 60 * DAY;
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'jam_prize', ?, 'aw_prize', 'Official event prize', ?, ?, 'gbp', 'jam_prize:aw_prize')").run(prize, old + DAY, old);
  const from = devOutbox.length;
  const row = await F.startSettlement(env, 'u_admin', 'u_maker', 'Agreement ended');
  const a = await F.allocation(env, SP, 'u_maker');
  assert.deepEqual({ now: a.payable_now, parts: { ...a.payable_parts }, waiting: a.prize_waiting }, { now: s1.amount_cents, parts: { royalty: s1.amount_cents, prize: 0 }, waiting: prize });
  // the sales earnings still pay
  const q1 = await F.linkQuote(env, linkOf(from).token, wise);
  assert.equal(env.DB.sql.prepare('SELECT payout_kind FROM payouts WHERE id = ?').get(q1.id).payout_kind, 'royalty');
  assert.equal((await F.linkAuthorize(env, linkOf(from).token, q1.id, wise)).authorized, true);
  env.DB.sql.prepare("UPDATE payouts SET status = 'sent' WHERE id = ?").run(q1.id);
  // no link for the prize part, neither right after the first payment nor in the weeks after; the settlement stays open
  const mid = devOutbox.length;
  assert.equal((await F.settlementRounds(env, SP)).links, 0);
  env.DB.sql.exec('UPDATE final_settlements SET link_sent_at = 1');
  for (let i = 0; i < 3; i++) assert.equal((await F.settlementRounds(env, SP, Date.now() + i * 7 * DAY)).links, 0);
  assert.equal(devOutbox.length, mid, 'no email');
  assert.equal(env.DB.sql.prepare('SELECT status FROM final_settlements WHERE id = ?').get(row.id).status, 'open');
  // once contest prize payments open, the prize part gets its link and pays
  env.DB.sql.prepare("UPDATE settings SET value = 'true' WHERE key = 'jam_cash_prizes_enabled'").run();
  await getSettings(env, true);
  const on = { ...S, jam_cash_prizes_enabled: true };
  const later = devOutbox.length;
  assert.equal((await F.settlementRounds(env, on)).links, 1);
  const q2 = await F.linkQuote(env, linkOf(later).token, wise);
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT payout_kind, amount_pence FROM payouts WHERE id = ?').get(q2.id) }, { payout_kind: 'prize', amount_pence: prize });
});
