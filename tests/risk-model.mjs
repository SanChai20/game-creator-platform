// Creator risk model v1.0 (src/risk.ts, design §13). The pure decision (signals, levels, trust, index) from fixtures, one
// per signal at its threshold and below it, then the engine on the real migrations: signals stored as episodes, shadow
// mode changes nothing, hold mode holds only the sales a strong signal names, the queue is drained one at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const R = await import('../src/risk.ts');
const E = await import('../src/earnings.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

const DAY = 86400000, T = Date.UTC(2026, 11, 10, 12);
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const ON = Object.fromEntries(Object.keys(R.SIGNALS).map((c) => [`risk_mode_${c}`, R.SIGNALS[c].strength === 'weak' ? 'flag' : 'hold']));
const S = { ...DEFAULTS, ...ON };

let n = 0;
/** A sale fact; payers default to a fresh one each time (many different buyers). */
const sale = (o = {}) => ({ item: 'game', id: `s${++n}`, project: 'g1', recipient: o.payer || `b${n}`, payer: `b${n}`, price: 500, at: T - DAY, card: `c${n}`, net: null, fraud: false, radar: null, refunded: false, flags: [], subsidy: 0, payerAgeH: 1000, playS: 600, payerOther: true, payerCreator: false, ...o });
const facts = (o = {}) => ({ creator: 'maker', at: T, sales: [], ownCards: [], failures: [], ownPaymentFraud: [], sharedRecipient: [], sharedCard: [], closedRelink: [], closedRelinkSoft: [], paidTo: {}, earned: {}, tier2Approved: false, nameMismatches: 0, countries: { recipient: 'GB', declared: 'GB', signin: 'GB' }, sanctionedSignins: 0, content: [], platformGhostPercent: 5, lifetime: { firstSale: T - 10 * DAY, sales: 10, payers: 10, fraud: 0, delivered: 0, everRestricted: false }, prior: [], ...o });
const many = (k, o = {}) => Array.from({ length: k }, () => sale(typeof o === 'function' ? o() : o));
const codes = (f, a, st = S) => R.signalsFor(f, st, a).map((s) => s.code).sort();
const level = (f, a) => { const sg = R.signalsFor(f, S, a); return R.levelFor(sg, R.trustTier(f, S)); };

// ---- innocent suite (design §13): no visible effect -------------------------------------------------------------

test('N1: 500 sales in an hour from 500 payers is nothing', () => {
  const f = facts({ sales: many(500, () => ({ at: T - 30 * 60000 })) });
  assert.deepEqual(codes(f), []);
  assert.equal(level(f), 0);
});

test('N2: 8 first sales on the creator\'s network are a weak flag (L1)', () => {
  const f = facts({ sales: many(8, { flags: ['same_network'] }) });
  assert.deepEqual(codes(f), ['linked_weak_cluster']);
  assert.equal(level(f), 1);
});

test('N3: a fan buying 12 gifts is a weak flag (L1)', () => {
  const f = facts({ sales: [...many(12, { payer: 'fan', recipient: 'x' }), ...many(3)].map((s) => ({ ...s, at: T - DAY })) });
  assert.deepEqual(codes(f), ['payer_concentration']);
  assert.equal(level(f), 1);
});

test('N4: both together reach L2 by weak flags only; nothing strong, so nothing is held', () => {
  const f = facts({ sales: [...many(8, { flags: ['same_network'] }), ...many(8, { payer: 'fan' })] });
  const sg = R.signalsFor(f, S);
  assert.deepEqual(sg.map((s) => s.code).sort(), ['linked_weak_cluster', 'payer_concentration']);
  assert.ok(sg.every((s) => s.strength === 'weak'), 'weak only: flags, never holds');
  assert.equal(R.levelFor(sg), 2);
});

test('N5: a buyer trying three cards with two declines is nothing', () => {
  const f = facts({ sales: many(1), failures: [{ payer: 'b', at: T - 3600000 }, { payer: 'b', at: T - 3500000 }] });
  assert.deepEqual(codes(f), []);
});

test('N6: one sale paid with a card the creator used stays below linked_strong', () => {
  const f = facts({ ownCards: ['family'], sales: [sale({ card: 'family' }), ...many(5)] });
  assert.deepEqual(codes(f), []);
});

test('N7: non-fraud disputes never count', () => {
  const f = facts({ sales: [...many(3, { payer: 'grump', fraud: false, refunded: true }), ...many(20)] });
  assert.ok(!codes(f).some((c) => c.startsWith('fraud')));
});

test('N8: 15 fraud-confirmed sales from unlinked fresh accounts: fraud_cluster (strong, behaviour only) is L2, never L3', () => {
  const f = facts({ sales: [...many(15, { fraud: true }), ...many(30)] });
  const sg = R.signalsFor(f, S);
  assert.ok(sg.some((s) => s.code === 'fraud_cluster'));
  assert.equal(R.levelFor(sg), 2, 'a victim of card fraud is reviewed, not restricted');
  assert.equal(sg.find((s) => s.code === 'fraud_cluster').sales.length, 15, 'only the fraud sales and their payers are implicated');
});

test('N9: a shared payout account, allow-listed once, stops firing', () => {
  const f = facts({ sharedRecipient: ['partner'] });
  assert.deepEqual(codes(f), ['shared_recipient']);
  assert.equal(level(f), 2);
  const a = R.emptyAllow(); a.creator.add('partner');
  assert.deepEqual(codes(f, a), []);
});

test('N11: a play tracking outage (platform ghost share high) keeps ghost_share off', () => {
  const ghosts = many(12, { payerAgeH: 2, playS: 0, payerOther: false, at: T - 8 * DAY });
  assert.deepEqual(codes(facts({ sales: ghosts, platformGhostPercent: 45 })), []);
  assert.deepEqual(codes(facts({ sales: ghosts, platformGhostPercent: null })), [], 'unknown platform share: off');
  assert.deepEqual(codes(facts({ sales: ghosts, platformGhostPercent: 5 })), ['ghost_share']);
});

test('N12: an established creator with two weak families stays at L1', () => {
  const f = facts({ sales: [...many(8, { flags: ['same_network'] }), ...many(12, { payer: 'fan' })], lifetime: { firstSale: T - 200 * DAY, sales: 400, payers: 300, fraud: 0, delivered: 3, everRestricted: false } });
  assert.equal(R.trustTier(f, S), 'established');
  assert.equal(level(f), 1);
});

test('N13: one red-line refusal is nothing; N14: three are L2, and allow-listing the game ends it', () => {
  const ev = (i) => ({ id: i, project: 'poker', kind: 'refused', category: 'money', at: T - i * DAY });
  assert.deepEqual(codes(facts({ content: [ev(1)] })), []);
  const f = facts({ content: [ev(1), ev(2), ev(3)] });
  assert.deepEqual(codes(f), ['content_redline_attempts']);
  assert.equal(level(f), 2);
  const a = R.emptyAllow(); a.game.add('poker');
  assert.deepEqual(codes(f, a), []);
});

test('N15: developers buying each other\'s £5 games is nothing', () => {
  const f = facts({ sales: many(2, { payer: 'dev2', payerCreator: true }), paidTo: { dev2: 1000 } });
  assert.deepEqual(codes(f), []);
});

test('N16: a patron\'s 4 unopened £99.99 gifts is value_transfer (L2, those 4 sales only); allow-listing the payer clears it', () => {
  const f = facts({ sales: [...many(4, { payer: 'patron', price: 9999, playS: 0 }), ...many(3)] });
  const sg = R.signalsFor(f, S), v = sg.find((s) => s.code === 'value_transfer');
  assert.ok(v);
  assert.equal(v.sales.length, 4);
  assert.equal(R.levelFor(sg), 2);
  const a = R.emptyAllow(); a.payer.add('patron');
  assert.ok(!codes(f, a).includes('value_transfer'));
});

test('a mature game declared correctly, or a sexual-undeclared refusal, is never a red line', () => {
  assert.deepEqual(codes(facts({ content: [{ id: 1, project: 'g', kind: 'live_refused', category: 'sexual', at: T }] })), []);
});

// ---- malicious suite: the level is reached -----------------------------------------------------------------------

test('M1: payers using the creator\'s card, then two fraud reports: linked_strong then linked_fraud (L3)', () => {
  const linked = (o = {}) => sale({ card: 'mine', ...o });
  let f = facts({ ownCards: ['mine'], sales: [linked(), linked(), linked(), ...many(5)] });
  assert.deepEqual(codes(f), ['linked_strong']);
  assert.equal(level(f), 2);
  f = facts({ ownCards: ['mine', 'mine2'], sales: [linked({ fraud: true }), linked({ fraud: true, card: 'mine2' }), linked(), ...many(5)] });
  assert.ok(codes(f).includes('linked_fraud'));
  assert.equal(level(f), 3);
});

test('M2: mule accounts on the creator\'s network with stolen cards: fraud_cluster and linked_weak_cluster (L2), all implicated', () => {
  const f = facts({ sales: [...many(4, { fraud: true, flags: ['same_network'] }), ...many(4, { flags: ['same_network'] }), ...many(2)] });
  const sg = R.signalsFor(f, S);
  assert.deepEqual(sg.map((s) => s.code).sort(), ['fraud_cluster', 'linked_weak_cluster']);
  assert.equal(R.levelFor(sg), 2, 'strong behaviour with only weak attribution is a review');
});

test('M3: 12 ghost buyers is ghost_share (strong)', () => {
  const f = facts({ sales: [...many(12, { payerAgeH: 1, playS: 0, payerOther: false, at: T - 8 * DAY }), ...many(2, { at: T - 8 * DAY })] });
  const g = R.signalsFor(f, S).find((s) => s.code === 'ghost_share');
  assert.equal(g.strength, 'strong');
  assert.equal(g.sales.length, 12);
});

test('M4: a platform coupon used by 4 linked payers is subsidy_extraction (L2)', () => {
  const f = facts({ sales: [...many(4, { subsidy: 300, flags: ['same_domain'] }), ...many(10)] });
  assert.ok(codes(f).includes('subsidy_extraction'));
  assert.equal(level(f), 2);
});

test('M5: a closed creator returning with the same payout account is L3', () => {
  assert.equal(level(facts({ closedRelink: ['old'] })), 3);
  assert.equal(level(facts({ closedRelinkSoft: ['old'] })), 2, 'a shared card alone is strong, not conclusive');
});

test('M6: the creator\'s own payment drew a fraud report, plus a fraud cluster: behaviour and attribution, L3', () => {
  const f = facts({ ownPaymentFraud: ['lic1'], sales: [...many(4, { fraud: true }), ...many(10)] });
  assert.deepEqual(codes(f), ['fraud_cluster', 'own_payment_fraud']);
  assert.equal(level(f), 3);
});

test('M8: a linked payer buying and refunding three times is refund_cycling, with linked_weak_cluster: L2 by flags', () => {
  const f = facts({ sales: [...many(3, { payer: 'pal', refunded: true, flags: ['same_network'] }), ...many(3, { flags: ['same_network'] })] });
  assert.deepEqual(codes(f), ['linked_weak_cluster', 'refund_cycling']);
  assert.equal(level(f), 2);
});

test('M10: £900 from two payers who never play is value_transfer; with a shared card also linked_strong: L3', () => {
  const v = (p, o = {}) => many(3, { payer: p, price: 15000, playS: 0, ...o });
  assert.equal(level(facts({ sales: [...v('p1'), ...v('p2')] })), 2);
  const f = facts({ ownCards: ['mine'], sales: [...v('p1', { card: 'mine' }), ...v('p2')] });
  assert.ok(codes(f).includes('linked_strong'));
  assert.equal(level(f), 3);
});

test('M11: linked creators together over the identity threshold while each is under it', () => {
  const st = { ...S, tier2_threshold_cents: 200000 };
  const f = facts({ sharedRecipient: ['c2', 'c3'], earned: { maker: 150000, c2: 150000, c3: 100000 } });
  assert.deepEqual(codes(f, undefined, st), ['linked_creators_threshold', 'shared_recipient']);
  assert.deepEqual(codes({ ...f, tier2Approved: true }, undefined, st), ['shared_recipient'], 'an approved identity check settles it');
});

test('M12: two payout accounts in someone else\'s name is third_party_payout', () => {
  assert.deepEqual(codes(facts({ nameMismatches: 1 })), []);
  assert.deepEqual(codes(facts({ nameMismatches: 2 })), ['third_party_payout']);
});

test('M13/M14: a live game refused or hidden in a red-line category is content_redline_live, naming that game\'s sales', () => {
  const f = facts({ sales: [...many(3, { project: 'bad' }), ...many(3, { project: 'good' })], content: [{ id: 9, project: 'bad', kind: 'live_refused', category: 'explicit', at: T }] });
  const s = R.signalsFor(f, S).find((x) => x.code === 'content_redline_live');
  assert.equal(s.sales.length, 3);
  assert.ok(s.redline && R.neverExpires(s), 'a strong red line never expires unreviewed');
  assert.equal(level(f), 2, 'content alone stays at L2 until a person confirms');
});

test('sanctioned sign-ins and countries that never agree', () => {
  assert.deepEqual(codes(facts({ sanctionedSignins: 3 })), ['sanctioned_access']);
  assert.deepEqual(codes(facts({ countries: { recipient: 'DE', declared: 'GB', signin: 'BR' } })), ['payee_conflict']);
});

test('decline storm: 20 failures and 3 times the successes', () => {
  const fails = (k) => Array.from({ length: k }, (_, i) => ({ payer: `t${i}`, at: T - 1000 }));
  assert.deepEqual(codes(facts({ failures: fails(19), sales: many(2, { at: T - 2000 }) })), []);
  assert.deepEqual(codes(facts({ failures: fails(20), sales: many(2, { at: T - 2000 }) })), ['decline_storm']);
  assert.deepEqual(codes(facts({ failures: fails(20), sales: many(8, { at: T - 2000 }) })), [], 'plenty of successful payments: a busy launch');
});

test('repeat_cluster after an earlier, resolved cluster', () => {
  const f = facts({ sales: [...many(4, { fraud: true }), ...many(10)], prior: [{ code: 'fraud_cluster', status: 'cleared', decidedAt: T - 30 * DAY, lastSeen: T - 40 * DAY, keys: ['old1'] }] });
  assert.deepEqual(codes(f), ['fraud_cluster', 'repeat_cluster']);
});

test('levels: one family is one voice; index orders only', () => {
  const w = { family: 'FRAUD', strength: 'weak' }, s = { family: 'FRAUD', strength: 'strong' };
  assert.equal(R.levelFor([w, w, w]), 1);
  assert.equal(R.levelFor([s, w]), 2);
  assert.equal(R.levelFor([s, { family: 'CONTENT', strength: 'strong' }]), 2, 'content never combines into a restriction');
  assert.equal(R.levelFor([s, { family: 'ACCOUNT', strength: 'strong' }]), 3);
  assert.equal(R.riskIndex([s, w, { family: 'LINK', strength: 'weak' }]), 45);
  assert.equal(R.riskIndex([{ family: 'ACCOUNT', strength: 'conclusive' }, s]), 100);
});

test('modes: off drops a signal, the model switch turns everything off', () => {
  assert.equal(R.modeOf({ ...S, risk_mode_fraud_watch: 'off' }, 'fraud_watch'), 'off');
  assert.equal(R.modeOf({ ...S, risk_model_enabled: false }, 'fraud_cluster'), 'off');
  assert.equal(R.modeOf(DEFAULTS, 'fraud_cluster'), 'hold', 'strong signals hold their sales by default');
  assert.equal(R.modeOf(DEFAULTS, 'fraud_watch'), 'flag', 'weak signals only flag');
  assert.equal(R.modeOf(DEFAULTS, 'ghost_share'), 'shadow', 'the ghost share watches before it counts');
});

test('business hours skip weekends', () => {
  const fri = Date.UTC(2026, 11, 11, 20);   // a Friday evening
  assert.equal(R.businessHours(fri, 24), (4 + 20) * 3600000 + 2 * DAY, '4 hours on Friday, then Monday 00:00 + 20 hours');
});

// ---- the engine on the real schema --------------------------------------------------------------------------------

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
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
const PAY = { ...DEFAULTS, platform_fee_percent: 15, refund_window_hours: 0, earnings_hold_days: 14 };

async function world(buyers = 6) {
  const DB = d1(), env = { DB };
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, creator, created_at) VALUES ('maker', 'm@x.test', 'Maker', '', 'user', 'active', 1, 0)");
  for (let i = 0; i < buyers; i++) DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('b${i}', 'b${i}@gmail.com', 'B', '', 'user', 'active', 0)`);
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'maker', 'g', 'G', 'live', 1000, 0, 0)");
  return env;
}
const buy = (env, i, s = PAY) => E.recordPurchase(env, s, { userId: `b${i}`, projectId: 'g1', ownerId: 'maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: `cs_${i}_${Math.random()}`, paymentIntent: `pi_${i}` });
const held = (env) => env.DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE risk_hold IS NOT NULL AND risk_hold NOT LIKE 'resolved:%'").get().n;

test('engine: a sale queues its creator; the queue is drained once; facts are recorded on the sale', async () => {
  const env = await world();
  await buy(env, 0);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM risk_jobs').get().n, 1);
  assert.notEqual(env.DB.sql.prepare('SELECT buyer_account_age_h FROM purchases').get().buyer_account_age_h, null);
  assert.equal(await R.runRiskQueue(env, PAY), 1);
  assert.equal(await R.runRiskQueue(env, PAY), 0);
});

test('engine: in shadow a fraud cluster is stored for admins and holds nothing, and the case stays L0', async () => {
  const env = await world(20);
  for (let i = 0; i < 20; i++) await buy(env, i);
  for (let i = 0; i < 4; i++) { await E.earlyFraudWarning(env, `pi_${i}`, `efw_${i}`); env.DB.sql.exec(`UPDATE purchases SET card_fp = 'card${i}' WHERE payment_intent = 'pi_${i}'`); }
  const before = held(env);
  const SH = { ...PAY, ...Object.fromEntries(Object.keys(R.SIGNALS).map((c) => [`risk_mode_${c}`, 'shadow'])) };
  const r = await R.evaluateCreator(env, SH, 'maker');
  assert.equal(r.level, 0);
  assert.equal(r.shadowLevel, 2, 'what it would be is kept for admins');
  const sig = env.DB.sql.prepare("SELECT * FROM risk_signals WHERE code = 'fraud_cluster'").get();
  assert.equal(sig.shadow, 1);
  assert.equal(held(env), before, 'shadow holds nothing beyond what the existing checks held');
  // idempotent
  await R.evaluateCreator(env, SH, 'maker');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM risk_signals').get().n, 1);
  assert.equal(env.DB.sql.prepare('SELECT level, shadow_level FROM risk_cases').get().shadow_level, 2);
});

test('engine: in hold mode a strong signal holds exactly the sales it names; the creator\'s other earnings flow', async () => {
  const env = await world(20);
  for (let i = 0; i < 20; i++) await buy(env, i);
  for (let i = 0; i < 4; i++) { env.DB.sql.exec(`UPDATE purchases SET efw_ref = 'efw${i}', card_fp = 'card${i}' WHERE payment_intent = 'pi_${i}'`); }
  const st = { ...PAY, ...ON };
  const r = await R.evaluateCreator(env, st, 'maker');
  assert.equal(r.level, 2);
  const heldIds = env.DB.sql.prepare("SELECT payment_intent FROM purchases WHERE risk_hold LIKE 'risk model:%' ORDER BY payment_intent").all().map((x) => x.payment_intent);
  assert.deepEqual(heldIds, ['pi_0', 'pi_1', 'pi_2', 'pi_3']);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM creator_ledger WHERE evidence_hold = 0 AND amount_cents > 0').get().n, 16, 'the other 16 sales keep their normal review period');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM risk_signal_sales').get().n, 4);
  assert.ok(env.DB.sql.prepare("SELECT review_due_at FROM risk_cases").get().review_due_at > 0);
});

test('engine: a cleared episode does not fire again on the same evidence, but new evidence opens a new episode', async () => {
  const env = await world(20);
  for (let i = 0; i < 20; i++) await buy(env, i);
  for (let i = 0; i < 4; i++) env.DB.sql.exec(`UPDATE purchases SET efw_ref = 'efw${i}', card_fp = 'card${i}' WHERE payment_intent = 'pi_${i}'`);
  const st = { ...PAY, ...ON };
  await R.evaluateCreator(env, st, 'maker');
  env.DB.sql.exec("UPDATE risk_signals SET status = 'cleared', decided_at = 1");
  assert.equal((await R.evaluateCreator(env, st, 'maker')).level, 0);
  env.DB.sql.exec("UPDATE purchases SET efw_ref = 'efw9', card_fp = 'card9' WHERE payment_intent = 'pi_9'");
  await R.evaluateCreator(env, st, 'maker');
  const eps = env.DB.sql.prepare("SELECT episode, status FROM risk_signals WHERE code = 'fraud_cluster' ORDER BY episode").all();
  assert.deepEqual(eps.map((e) => [e.episode, e.status]), [[1, 'cleared'], [2, 'active']]);
});

test('engine: weak signals expire after their period once their conditions stop holding', async () => {
  const env = await world(2);
  env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen, expires_at) VALUES ('x', 'maker', 'fraud_watch', 'FRAUD', 'weak', 'active', 0, 0, 1, 0, 0, 1)");
  env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen, expires_at) VALUES ('y', 'maker', 'content_redline_live', 'CONTENT', 'strong', 'active', 0, 1, 1, 0, 0, NULL)");
  const r = await R.evaluateCreator(env, { ...PAY, ...ON }, 'maker');
  assert.equal(env.DB.sql.prepare("SELECT status FROM risk_signals WHERE id = 'x'").get().status, 'expired');
  assert.equal(env.DB.sql.prepare("SELECT status FROM risk_signals WHERE id = 'y'").get().status, 'active', 'a strong red line waits for a person');
  assert.equal(r.level, 2);
});

test('sale facts: a buyer on the creator\'s network is flagged; by default it is only flagged; in hold mode it is held', async () => {
  const env = await world(2);
  env.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s', 'maker', ${Date.now()}, 9e15, 'net1')`);
  env.DB.sql.exec("INSERT INTO orders (id, user_id, kind, project_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at, buyer_ip_hash) VALUES ('o1', 'b0', 'game', 'g1', 'maker', 'gbp', 1000, 1000, 1500, 'v7.3', 150, 850, 'open', 0, 'net1')");
  await E.recordPurchase(env, { ...PAY, risk_mode_sale_same_network: 'hold' }, { userId: 'b0', projectId: 'g1', ownerId: 'maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_n', paymentIntent: 'pi_n', orderId: 'o1' });
  const p = env.DB.sql.prepare("SELECT risk_flags, risk_hold FROM purchases WHERE payment_intent = 'pi_n'").get();
  assert.deepEqual(JSON.parse(p.risk_flags), ['same_network']);
  assert.match(p.risk_hold, /network/);
  // the default (flag): recorded, not held
  const env2 = await world(2);
  env2.DB.sql.exec(`INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash) VALUES ('s', 'maker', ${Date.now()}, 9e15, 'net1')`);
  env2.DB.sql.exec("INSERT INTO orders (id, user_id, kind, project_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at, buyer_ip_hash) VALUES ('o1', 'b0', 'game', 'g1', 'maker', 'gbp', 1000, 1000, 1500, 'v7.3', 150, 850, 'open', 0, 'net1')");
  await E.recordPurchase(env2, PAY, { userId: 'b0', projectId: 'g1', ownerId: 'maker', title: 'G', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_n', paymentIntent: 'pi_n', orderId: 'o1' });
  assert.equal(env2.DB.sql.prepare("SELECT risk_hold FROM purchases WHERE payment_intent = 'pi_n'").get().risk_hold, null);
});

test('charge facts: rating, 3D Secure and the payer\'s card are kept', async () => {
  const env = await world(2);
  await buy(env, 0);
  const id = env.DB.sql.prepare('SELECT id FROM purchases').get().id;
  await E.chargeRiskCheck(env, { ...PAY, risk_radar_hold: 'highest' }, 'game', id, { card: 'fpA', riskLevel: 'elevated', outcome: 'authorized', threeDs: 'authenticated' });
  const p = env.DB.sql.prepare('SELECT radar_level, three_ds, card_fp, risk_hold FROM purchases').get();
  assert.deepEqual([p.radar_level, p.three_ds, p.card_fp, p.risk_hold], ['elevated', 'authenticated', 'fpA', null]);
  assert.equal(env.DB.sql.prepare("SELECT user_id FROM account_cards WHERE card_fp = 'fpA'").get().user_id, 'b0');
});

test('a dispute keeps its reason; only fraudulent ones count', async () => {
  const env = await world(2);
  await buy(env, 0);
  await E.applyDispute(env, { id: 'dp', status: 'needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_0', reason: 'product_not_received', balance_transactions: [] });
  assert.equal(env.DB.sql.prepare('SELECT dispute_reason FROM purchases').get().dispute_reason, 'product_not_received');
  assert.equal(R.isFraud({ dispute_reason: 'product_not_received' }), false);
  assert.equal(R.isFraud({ dispute_reason: 'fraudulent' }), true);
});

test('daily pass: platform ghost share is kept, due creators are queued, an overdue case does not stop it', async () => {
  const env = await world(2);
  await buy(env, 0);
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level, level_since, review_due_at, updated_at) VALUES ('maker', 2, 0, 1, 0)");
  env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, episode, first_seen, last_seen) VALUES ('z', 'maker', 'linked_strong', 'LINK', 'strong', 'active', 1, 0, 0)");
  env.DB.sql.exec('DELETE FROM risk_jobs');
  await R.dailyRisk(env, PAY);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM risk_jobs').get().n, 1);
  assert.ok(env.DB.sql.prepare("SELECT value FROM settings WHERE key = '_risk_platform_ghost'").get());
});

test('review targets: L2 within 5 business days, L3 within 3', () => {
  assert.equal(DEFAULTS.risk_review_sla_hours_l2, 120);
  assert.equal(DEFAULTS.risk_review_sla_hours_l3, 72);
  assert.equal(DEFAULTS.risk_review_sla_hours_appeal, 120);
});

// ---- P2: two weak facts on one sale, and the admin's decisions ----------------------------------------------------

test('double weak: a sale with a link to the creator and a risky rating is named; either fact alone is not', () => {
  const both = sale({ flags: ['same_network'], radar: 'elevated' });
  const link = sale({ flags: ['same_network'] }), rated = sale({ radar: 'elevated' });
  const f = facts({ sales: [both, link, rated] });
  assert.deepEqual(R.doubleWeakSales(f, S).map((r) => r.id), [both.id]);
  const old = sale({ flags: ['same_network'], radar: 'elevated', at: T - 40 * DAY }), gone = sale({ flags: ['same_network'], radar: 'elevated', refunded: true });
  assert.deepEqual(R.doubleWeakSales(facts({ sales: [old, gone] }), S), [], 'older than 30 days or refunded: nothing');
});

test('double weak: with the defaults only that sale is held; the other sales flow', async () => {
  const env = await world(6);
  for (let i = 0; i < 6; i++) await buy(env, i);
  env.DB.sql.exec(`UPDATE purchases SET risk_flags = '["same_network"]', radar_level = 'elevated' WHERE payment_intent = 'pi_2'`);
  await R.evaluateCreator(env, PAY, 'maker');
  const h = env.DB.sql.prepare('SELECT payment_intent, risk_hold FROM purchases WHERE risk_hold IS NOT NULL').all();
  assert.deepEqual(h.map((x) => [x.payment_intent, x.risk_hold]), [['pi_2', 'risk model: two weak facts on one sale']]);
});

const A = await import('../src/risk-admin.ts');

async function fraudCase() {
  const env = await world(20);
  for (let i = 0; i < 20; i++) await buy(env, i);
  for (let i = 0; i < 4; i++) env.DB.sql.exec(`UPDATE purchases SET efw_ref = 'efw${i}', card_fp = 'card${i}' WHERE payment_intent = 'pi_${i}'`);
  const st = { ...PAY, ...ON };
  await R.evaluateCreator(env, st, 'maker');
  return { env, st, sig: env.DB.sql.prepare("SELECT id FROM risk_signals WHERE code = 'fraud_cluster'").get().id };
}

test('admin: every decision needs a note, and sales must be the creator\'s', async () => {
  const { env, st } = await fraudCase();
  await assert.rejects(A.riskAction(env, st, 'admin', 'maker', { action: 'note', note: '' }), /note/);
  await assert.rejects(A.riskAction(env, st, 'admin', 'maker', { action: 'release', note: 'checked', sales: [{ item: 'game', id: 'nope' }] }), /not this creator/);
});

test('admin: clearing a signal releases the model\'s holds and the case drops back', async () => {
  const { env, st, sig } = await fraudCase();
  assert.equal(held(env), 4);
  const q = await A.riskQueue(env);
  assert.equal(q.cases.length, 1);
  const r = await A.riskAction(env, st, 'admin', 'maker', { action: 'clear', signal: sig, note: 'family cards, all genuine' });
  assert.equal(r.released, 4);
  assert.equal(held(env), 0);
  assert.equal(r.level, 0);
  await R.evaluateCreator(env, st, 'maker');
  assert.equal(held(env), 0, 'the same evidence does not hold again');
  assert.ok(JSON.stringify((await A.riskCase(env, 'maker')).events).includes('clear'), 'the decision is in the case record');
});

test('admin: clearing a payer signal allow-lists those payers', async () => {
  const env = await world(3);
  await buy(env, 1);
  const id = env.DB.sql.prepare('SELECT id FROM purchases').get().id;
  env.DB.sql.exec("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen) VALUES ('pc', 'maker', 'payer_concentration', 'SHAPE', 'weak', 'active', 0, 0, 1, 0, 0)");
  env.DB.sql.exec(`INSERT INTO risk_signal_sales (signal_id, item, sale_id) VALUES ('pc', 'game', '${id}')`);
  const r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'clear', signal: 'pc', note: 'a known fan' });
  assert.equal(r.allowed, 1);
  assert.deepEqual(env.DB.sql.prepare("SELECT kind, value FROM risk_allow WHERE creator_id = 'maker'").all().map((x) => [x.kind, x.value]), [['payer', 'b1']]);
});

test('admin: confirming makes a signal permanent; releasing named sales lets them flow', async () => {
  const { env, st, sig } = await fraudCase();
  await A.riskAction(env, st, 'admin', 'maker', { action: 'confirm', signal: sig, note: 'stolen cards confirmed' });
  const s = env.DB.sql.prepare('SELECT status, expires_at FROM risk_signals WHERE id = ?').get(sig);
  assert.deepEqual([s.status, s.expires_at], ['confirmed', null]);
  const one = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_0'").get().id;
  const r = await A.riskAction(env, st, 'admin', 'maker', { action: 'release', note: 'this one was fine', sales: [{ item: 'game', id: one }] });
  assert.equal(r.released, 1);
  assert.equal(held(env), 3);
});

// ---- P3: what the creator sees, appeals, findings, reversal --------------------------------------------------------

test('the creator is told a reason category, never which check fired', () => {
  assert.equal(R.pauseReason(['fraud_cluster']), 'unauthorised');
  assert.equal(R.pauseReason(['fraud_cluster', 'linked_strong']), 'connected');
  assert.equal(R.pauseReason(['closed_relink', 'fraud_cluster']), 'closed');
  assert.equal(R.pauseReason(['velocity_shape']), 'review');
});

test('creator status: a pause with its date; held sales show as being checked only from day 14', async () => {
  const { env } = await fraudCase();
  let st = await R.creatorRiskStatus(env, 'maker');
  assert.equal(st.paused, false);
  assert.deepEqual(st.checking, [], 'inside the normal review period nothing is shown');
  st = await R.creatorRiskStatus(env, 'maker', Date.now() + 15 * DAY);
  assert.equal(st.checking.length, 4);
  env.DB.sql.exec("UPDATE risk_cases SET level = 3, review_due_at = 123");
  st = await R.creatorRiskStatus(env, 'maker');
  assert.deepEqual([st.paused, st.reason, st.until], [true, 'unauthorised', 123]);
});

test('appeals: one open at a time, a short one is refused, the case records it', async () => {
  const { env, st } = await fraudCase();
  await assert.rejects(R.fileAppeal(env, st, 'maker', 'no'), /more/);
  const a = await R.fileAppeal(env, st, 'maker', 'These were my real customers from a game jam.');
  assert.ok(a.due > Date.now());
  await assert.rejects(R.fileAppeal(env, st, 'maker', 'And another thing about these sales.'), /still open/);
  assert.equal((await R.creatorRiskStatus(env, 'maker')).appeal.id, a.id);
  // overturned: every active signal is cleared, the model's holds come off
  const r = await A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 're-read the payments: a game jam' });
  assert.equal(r.outcome, 'overturned');
  assert.equal(held(env), 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM risk_signals WHERE code = 'fraud_cluster'").get().status, 'cleared');
  assert.equal(env.DB.sql.prepare('SELECT status, outcome FROM risk_appeals').get().outcome, 'overturned');
});

test('pause and resume: a reviewer\'s pause makes the case L3 until they take it off', async () => {
  const env = await world(2);
  let r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'pause', note: 'asked for documents' });
  assert.equal(r.level, 3);
  assert.equal(await R.withdrawalsPaused(env, PAY, 'maker'), true);
  r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'resume', note: 'documents fine' });
  assert.equal(r.level, 0);
  assert.equal(await R.withdrawalsPaused(env, PAY, 'maker'), false);
});

test('findings: a first content finding removes the game and holds its earnings; a second one restricts', async () => {
  const env = await world(4);
  for (let i = 0; i < 3; i++) await buy(env, i);
  DB2(env);
  await assert.rejects(A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_first', note: 'gambling' }), /game/);
  await assert.rejects(A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_first', game: 'g1', note: 'real-money prizes' }), /violation category/);
  let r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'illegal', note: 'real-money prizes' });
  assert.deepEqual([r.level, env.DB.sql.prepare("SELECT status FROM projects WHERE id = 'g1'").get().status], [0, 'removed']);
  assert.equal(held(env), 3, 'its earnings wait for the owner');
  r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_first', game: 'g2', category: 'minor', note: 'again' });
  assert.equal(r.level, 3, 'a second confirmed finding restricts');
});

test('findings: minors suspends the account at once and bans its payout details', async () => {
  const env = await world(2);
  env.DB.sql.exec("INSERT INTO payout_recipients (id, user_id, type, recipient_hash, holder, country, currency, last4, created_at) VALUES ('r1', 'maker', 'sort_code', 'hash1', 'M', 'GB', 'GBP', '1234', 0)");
  const r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'minors', game: 'g1', note: 'confirmed' });
  assert.equal(r.level, 4);
  assert.equal(env.DB.sql.prepare("SELECT status FROM users WHERE id = 'maker'").get().status, 'suspended');
  assert.deepEqual(env.DB.sql.prepare('SELECT kind, value FROM risk_bans').all().map((x) => [x.kind, x.value]), [['recipient', 'h:hash1']]);
});

test('R04: a reviewer resuming withdrawals or overturning an appeal keeps the level a confirmed finding set', async () => {
  const env = await world(2);
  DB2(env);
  await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_concealed', game: 'g1', category: 'misleading', note: 'hidden content' });
  let r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'pause', note: 'also asked for documents' });
  assert.equal(r.level, 3);
  r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'resume', note: 'documents fine' });
  assert.equal(r.level, 3, 'the finding still restricts after the reviewer takes their own pause off');
  assert.equal(await R.withdrawalsPaused(env, PAY, 'maker'), true);
  assert.equal(await R.withdrawalsPaused(env, { ...PAY, risk_model_enabled: false }, 'maker'), true, 'also with the model off');
  const a = await R.fileAppeal(env, PAY, 'maker', 'Please look at my case again, the documents are in.');
  r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 'signals were fine' });
  assert.equal(r.level, 3, 'an appeal about the signals does not lift a confirmed finding');
  const c = env.DB.sql.prepare("SELECT manual_level, finding_level FROM risk_cases WHERE creator_id = 'maker'").get();
  assert.deepEqual([c.manual_level, c.finding_level], [null, 3]);
});

test('R04: a reviewer pause alone still comes off with resume (no finding)', async () => {
  const env = await world(2);
  await A.riskAction(env, PAY, 'admin', 'maker', { action: 'pause', note: 'asked for documents' });
  const r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'resume', note: 'documents fine' });
  assert.equal(r.level, 0);
  assert.equal(env.DB.sql.prepare("SELECT finding_level FROM risk_cases WHERE creator_id = 'maker'").get().finding_level, null);
});

test('R04: a sale-stopping hiding or an L4 finding stops new sales; a store-list hiding does not', async () => {
  assert.equal(R.saleStopped('reports', null), false, 'hidden from the lists by reports: its page still sells');
  assert.equal(R.saleStopped('admin', 3), false);
  assert.equal(R.saleStopped(null, null), false);
  for (const h of ['risk_sanctions', 'risk_offplatform', 'owner_suspended']) assert.equal(R.saleStopped(h, null), true, h);
  assert.equal(R.saleStopped(null, 4), true, 'an L4 finding: nothing of theirs is sold');
  const env = await world(2);
  DB2(env);
  await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'sanctions', note: 'listed' });
  const g = env.DB.sql.prepare("SELECT p.hidden_reason, c.finding_level FROM projects p JOIN risk_cases c ON c.creator_id = p.owner_id WHERE p.id = 'g2'").get();
  assert.equal(R.saleStopped(g.hidden_reason, g.finding_level), true);
  // a game published after the finding is not hidden, but its creator's L4 still stops its sale
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g3', 'maker', 'g3', 'G3', 'live', 1000, 0, 0)");
  const g3 = env.DB.sql.prepare("SELECT p.hidden_reason, c.finding_level FROM projects p JOIN risk_cases c ON c.creator_id = p.owner_id WHERE p.id = 'g3'").get();
  assert.equal(R.saleStopped(g3.hidden_reason, g3.finding_level), true);
  assert.match(readApiSources(), /!saleStopped\(o\.hidden_reason, o\.finding_level\)/, 'checkout asks it through sellerOf');
});

test('D7: reversing a game\'s sales needs the game removed and its title typed', async () => {
  const env = await world(2);
  await assert.rejects(A.riskAction(env, PAY, 'admin', 'maker', { action: 'reverse_game', game: 'g1', typed: 'G', note: 'fraud ring' }), /Remove the game first/);
  env.DB.sql.exec("UPDATE projects SET status = 'removed' WHERE id = 'g1'");
  await assert.rejects(A.riskAction(env, PAY, 'admin', 'maker', { action: 'reverse_game', game: 'g1', typed: 'g', note: 'fraud ring' }), /title/);
  await A.riskAction(env, PAY, 'admin', 'maker', { action: 'reverse_game', game: 'g1', typed: 'G', note: 'fraud ring' });
  assert.equal(env.DB.sql.prepare("SELECT removal_refunds FROM projects WHERE id = 'g1'").get().removal_refunds, 1, 'the removal refund job refunds each payer');
});

function DB2(env) { env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'maker', 'g2', 'G2', 'live', 1000, 0, 0)"); }

// ---- P4: platform guard and metrics -------------------------------------------------------------------------------

test('platform guard: the count ratio of fraud reports plus disputes, kept daily; it never touches a creator', async () => {
  const env = await world(20);
  for (let i = 0; i < 20; i++) await buy(env, i);
  env.DB.sql.exec("UPDATE purchases SET efw_ref = 'efw' WHERE payment_intent IN ('pi_0', 'pi_1')");
  env.DB.sql.exec("UPDATE purchases SET dispute_ref = 'dp' WHERE payment_intent IN ('pi_1', 'pi_2')");
  const g = await R.platformGuard(env, PAY);
  assert.deepEqual([g.last30.payments, g.last30.reported, g.last30.ratio], [20, 3, 15], 'a sale with both counts once');
  assert.equal(g.level, 'alert');
  assert.ok(JSON.parse(env.DB.sql.prepare("SELECT value FROM settings WHERE key = '_risk_platform_guard'").get().value).last30);
  assert.equal(held(env), 0);
});

test('metrics: precision from decisions, a cleared creator counts as legitimate affected, review time is measured', async () => {
  const { env, st, sig } = await fraudCase();
  await A.riskAction(env, st, 'admin', 'maker', { action: 'clear', signal: sig, note: 'genuine' });
  const m = await A.riskMetrics(env, st);
  assert.equal(m.signal_precision, 0);
  assert.equal(m.hold_precision, 0);
  assert.equal(m.held_sales_decided, 4);
  assert.equal(m.legitimate_affected, 1);
  assert.equal(m.review.decided, 1);
  assert.equal(m.review.inside_percent, 100);
});

test('double weak: the held sale has a case, is in the queue and on the case page', async () => {
  const env = await world(6);
  for (let i = 0; i < 6; i++) await buy(env, i);
  env.DB.sql.exec(`UPDATE purchases SET risk_flags = '["same_network"]', radar_level = 'elevated' WHERE payment_intent = 'pi_2'`);
  await R.evaluateCreator(env, PAY, 'maker');
  assert.equal((await A.riskQueue(env)).cases.length, 1);
  const c = await A.riskCase(env, 'maker');
  assert.deepEqual(c.sales.map((s) => s.payment_intent), ['pi_2']);
});

test('signal ids follow from creator, code and episode, so racing evaluations write one row', async () => {
  const { env, st } = await fraudCase();
  await Promise.all([R.evaluateCreator(env, st, 'maker'), R.evaluateCreator(env, st, 'maker')]);
  const orphan = env.DB.sql.prepare('SELECT COUNT(*) AS n FROM risk_signal_sales l LEFT JOIN risk_signals s ON s.id = l.signal_id WHERE s.id IS NULL').get().n;
  assert.equal(orphan, 0);
});

test('re-verification F17: a case escalated from L2 to L3 is due by the L3 review time, never later than before', async () => {
  const env = await world(2);
  const at = Date.now();
  // opened at L2 an hour ago; still L2 now with nothing new: the deadline stays (a later recompute never moves it back)
  env.DB.sql.exec(`INSERT INTO risk_cases (creator_id, level, manual_level, level_since, review_due_at, updated_at) VALUES ('maker', 0, 2, 0, NULL, 0)`);
  await R.updateCase(env, 'maker', null, { ...PAY, ...ON }, at - 3600_000);
  const far = env.DB.sql.prepare('SELECT review_due_at FROM risk_cases').get().review_due_at;
  await R.updateCase(env, 'maker', null, { ...PAY, ...ON }, at);
  assert.equal(env.DB.sql.prepare('SELECT review_due_at FROM risk_cases').get().review_due_at, far);
  env.DB.sql.exec('UPDATE risk_cases SET manual_level = 3');
  await R.updateCase(env, 'maker', null, { ...PAY, ...ON }, at);
  const due = env.DB.sql.prepare('SELECT level, review_due_at FROM risk_cases').get();
  assert.equal(due.level, 3);
  assert.ok(due.review_due_at < far && due.review_due_at > at, 'moved to the L3 review time');
  // an old date that is already earlier stays
  env.DB.sql.exec(`UPDATE risk_cases SET level = 2, manual_level = 3, review_due_at = ${at + 1000}`);
  await R.updateCase(env, 'maker', null, { ...PAY, ...ON }, at);
  assert.equal(env.DB.sql.prepare('SELECT review_due_at FROM risk_cases').get().review_due_at, at + 1000);
});

test('P2-07 (sanchai, 2026-12-14): a minor content finding takes the game offline without holding its earnings, like a direct takedown', async () => {
  const env = await world(4);
  for (let i = 0; i < 3; i++) await buy(env, i);
  DB2(env);
  const r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'content_first', game: 'g1', category: 'minor', note: 'cover gap' });
  assert.equal(r.level, 0);
  assert.equal(held(env), 0, 'nothing held for a minor category');
  assert.equal(env.DB.sql.prepare("SELECT takedown_category FROM projects WHERE id = 'g1'").get().takedown_category, 'minor');
});

test('retest 2026-12-14: an overturned appeal stopped after its answer is sent again and finishes; a sale held for two weak facts is released too', async () => {
  const { env, st } = await fraudCase();
  await A.riskAction(env, st, 'admin', 'maker', { action: 'pause', note: 'asked for documents' });
  // a sale held for two weak facts (no signal of its own)
  env.DB.sql.exec("UPDATE purchases SET risk_hold = 'risk model: two weak facts on one sale' WHERE payment_intent = 'pi_10'");
  const a = await R.fileAppeal(env, st, 'maker', 'These were my real customers from a game jam.');
  // the Worker stops before the reviewer's pause comes off
  const real = env.DB.prepare.bind(env.DB);
  let n = 0;
  env.DB.prepare = (q) => { if (q.startsWith('UPDATE risk_cases SET manual_level = NULL') && n++ === 0) throw new Error('worker stopped'); return real(q); };
  await assert.rejects(A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 'a game jam' }));
  env.DB.prepare = real;
  const r = await A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 'a game jam' });
  assert.equal(r.outcome, 'overturned');
  assert.equal(await R.withdrawalsPaused(env, st, 'maker'), false);
  assert.equal(held(env), 0, 'every hold is off, the two-weak-facts one included');
  // sent again once answered: finishes nothing new, still allowed for overturned
  await A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 'again' });
  await assert.rejects(A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'upheld', note: 'changed my mind' }), /not open/);
  // review 2026-12-15: sending it again later leaves alone what came after the answer (a new signal, a new pause)
  const answeredAt = env.DB.sql.prepare('SELECT answered_at FROM risk_appeals WHERE id = ?').get(a.id).answered_at;
  env.DB.sql.prepare("INSERT INTO risk_signals (id, creator_id, code, family, strength, status, first_seen, last_seen, episode) VALUES ('sg_later', 'maker', 'later_code', 'payer', 'strong', 'active', ?, ?, 9)").run(answeredAt + 1000, answeredAt + 1000);
  await A.riskAction(env, st, 'admin', 'maker', { action: 'pause', note: 'new documents asked for' });
  await A.riskAction(env, st, 'admin', 'maker', { action: 'answer_appeal', appeal: a.id, outcome: 'overturned', note: 'again, later' });
  assert.equal(env.DB.sql.prepare("SELECT status FROM risk_signals WHERE id = 'sg_later'").get().status, 'active', 'a later signal stays');
  assert.equal(env.DB.sql.prepare("SELECT manual_level FROM risk_cases WHERE creator_id = 'maker'").get().manual_level, 3, 'a later pause stays');
});

// ---- Wave 1 PR-1B Part 2: Risk FP Reduction, Anti-Bypass & Safety Emergency --------------------------------------

test('PR-1B: REDLINE_CATEGORIES includes all 7 serious/money categories', () => {
  for (const c of ['explicit', 'minors', 'dangerous', 'scam', 'deceptive', 'hate', 'money']) {
    assert.ok(R.REDLINE_CATEGORIES.has(c), c);
  }
  assert.ok(!R.REDLINE_CATEGORIES.has('sexual'));
});

test('PR-1B: crowded requires >= 3 distinct payers AND (same UA/card OR within 7 days); subsidy_extraction never fires on crowded alone', () => {
  // CGNAT false positive: 3 payers spread over 60 days, distinct UAs & cards
  const cgnat = [
    sale({ payer: 'p1', net: 'cgnat1', ua: 'ua1', card: 'c1', at: T - 5 * DAY, subsidy: 1000 }),
    sale({ payer: 'p2', net: 'cgnat1', ua: 'ua2', card: 'c2', at: T - 35 * DAY, subsidy: 1000 }),
    sale({ payer: 'p3', net: 'cgnat1', ua: 'ua3', card: 'c3', at: T - 65 * DAY, subsidy: 1000 }),
    ...many(2),
  ];
  assert.deepEqual(codes(facts({ sales: cgnat })), []);

  // 3 payers within 7 days triggers crowded (linked_weak_cluster), but subsidy_extraction MUST NOT trigger on crowded alone
  const burst = [
    sale({ payer: 'p1', net: 'ip1', ua: 'ua1', at: T - 1 * DAY, subsidy: 1000 }),
    sale({ payer: 'p2', net: 'ip1', ua: 'ua2', at: T - 2 * DAY, subsidy: 1000 }),
    sale({ payer: 'p3', net: 'ip1', ua: 'ua3', at: T - 3 * DAY, subsidy: 1000 }),
    sale({ payer: 'p4', net: 'ip1', ua: 'ua4', at: T - 4 * DAY, subsidy: 1000 }),
    sale({ payer: 'p5', net: 'ip1', ua: 'ua5', at: T - 5 * DAY, subsidy: 1000 }),
  ];
  const burstCodes = codes(facts({ sales: burst }));
  assert.ok(burstCodes.includes('linked_weak_cluster'), 'burst triggers crowded');
  assert.ok(!burstCodes.includes('subsidy_extraction'), 'subsidy_extraction does not trigger on crowded alone');

  // 5 payers across 30 days (no 3 within 7 days) sharing the same UA triggers crowded
  const sameUa = [
    sale({ payer: 'p1', net: 'ip2', ua: 'shared_ua', at: T - 1 * DAY }),
    sale({ payer: 'p2', net: 'ip2', ua: 'shared_ua', at: T - 9 * DAY }),
    sale({ payer: 'p3', net: 'ip2', ua: 'shared_ua', at: T - 17 * DAY }),
    sale({ payer: 'p4', net: 'ip2', ua: 'shared_ua', at: T - 25 * DAY }),
    sale({ payer: 'p5', net: 'ip2', ua: 'shared_ua', at: T - 29 * DAY }),
  ];
  assert.ok(codes(facts({ sales: sameUa })).includes('linked_weak_cluster'));
});

test('PR-1B: isGhost ignores gifts, refunded, disputed, <= 7d age, and counted > 0', () => {
  const base = { payerAgeH: 1, playS: 0, payerOther: false, at: T - 8 * DAY };
  assert.equal(R.isGhost(facts(), sale(base), S), true);
  assert.equal(R.isGhost(facts(), sale({ ...base, gifted: true }), S), false);
  assert.equal(R.isGhost(facts(), sale({ ...base, recipient: 'friend1' }), S), false);
  assert.equal(R.isGhost(facts(), sale({ ...base, refunded: true }), S), false);
  assert.equal(R.isGhost(facts(), sale({ ...base, disputed: true }), S), false);
  assert.equal(R.isGhost(facts(), sale({ ...base, at: T - 7 * DAY }), S), false);
  assert.equal(R.isGhost(facts(), sale({ ...base, counted: 1 }), S), false);
});

test('PR-1B: value_transfer includes skill_purchases and enforces < 300s play grace', () => {
  // skill_purchases laundering
  const skillWash = many(4, { item: 'skill', payer: 'mule', recipient: 'mule', price: 9999, playS: 0 });
  assert.ok(codes(facts({ sales: skillWash })).includes('value_transfer'));
  // play grace: >= 300s played does not trigger value_transfer
  const played = many(4, { payer: 'fan1', price: 9999, playS: 300 });
  assert.ok(!codes(facts({ sales: played })).includes('value_transfer'));
});

test('PR-1B: third_party_payout uses stable key and excludes ACCOUNT_EXISTENCE FAILURE', async () => {
  const f = facts({ nameMismatches: 2 });
  const sg = R.signalsFor(f, S).find((s) => s.code === 'third_party_payout');
  assert.deepEqual(sg?.keys, ['third_party_payout']);

  const env = await world(2);
  env.DB.sql.exec(`INSERT INTO payout_recipients (id, user_id, type, holder, country, currency, last4, verification_type, verification_outcome, verification_status, created_at)
    VALUES ('r1', 'maker', 'iban', 'M', 'DE', 'EUR', '1111', 'ACCOUNT_EXISTENCE', 'FAILURE', 'blocked', ${Date.now()}),
           ('r2', 'maker', 'iban', 'M', 'DE', 'EUR', '2222', 'ACCOUNT_EXISTENCE', 'FAILURE', 'blocked', ${Date.now()})`);
  const loaded = await R.loadFacts(env, 'maker');
  assert.equal(loaded.nameMismatches, 0, 'ACCOUNT_EXISTENCE FAILURE is not a name mismatch');
});

test('PR-1B: loadFacts batches buyer history, computes dynamic buyer_account_age_h, matches payments disputes and dual h:/n: risk_bans', async () => {
  const env = await world(3);
  const nowMs = Date.now();
  env.DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('dyn', 'd@x.test', 'Dyn', '', 'user', 'active', ${nowMs - 5 * 3600000})`);
  env.DB.sql.exec(`INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, currency, created_at, buyer_account_age_h)
    VALUES ('p_dyn', 'dyn', 'g1', 'maker', 1000, 150, 850, 'paid', 'stripe', 'cs_dyn', 'gbp', ${nowMs}, NULL)`);
  env.DB.sql.exec(`INSERT INTO payments (id, user_id, kind, amount_cents, currency, provider, provider_ref, status, created_at)
    VALUES ('pay_disp', 'maker', 'creator_fee', 2000, 'gbp', 'stripe', 'cs_disp', 'disputed', ${nowMs - 1000})`);
  env.DB.sql.exec(`INSERT INTO payout_recipients (id, user_id, type, recipient_hash, holder, country, currency, last4, created_at, deactivated_at)
    VALUES ('r_old', 'maker', 'sort_code', 'h_new', 'Banned Person', 'GB', 'GBP', '9999', ${nowMs - 1000}, ${nowMs - 500})`);
  env.DB.sql.exec(`INSERT INTO risk_bans (kind, value, creator_id, reason, at) VALUES ('recipient', 'n:banned person|GB|GBP|9999', 'evil_old', 'fraud', ${nowMs - 5000})`);
  const loaded = await R.loadFacts(env, 'maker', nowMs);
  assert.equal(loaded.sales.find((s) => s.id === 'p_dyn')?.payerAgeH, 5);
  assert.deepEqual(loaded.ownPaymentFraud, ['pay_disp']);
  assert.deepEqual(loaded.closedRelink, ['evil_old']);
});

test('PR-1B: updateCase opens case for held sale even when !prev && !live.length, and fileAppeal rejects when no restriction', async () => {
  const env = await world(2);
  await assert.rejects(R.fileAppeal(env, PAY, 'maker', 'Please review my account even though nothing is held.'), (e) => e.status === 409 && e.code === 'appeal_not_needed');
  await buy(env, 0);
  const pid = env.DB.sql.prepare('SELECT id FROM purchases').get().id;
  await E.holdSale(env, 'game', pid, 'buyer and creator share a network or device');
  await R.updateCase(env, 'maker', null, PAY);
  const kase = env.DB.sql.prepare("SELECT * FROM risk_cases WHERE creator_id = 'maker'").get();
  assert.ok(kase, 'risk_cases row created for held sale');
  assert.ok(kase.review_due_at != null, 'SLA review_due_at set for held sale');
});

test('PR-1B: confirmFinding(offplatform) triggers takedownGame(offplatform_money) and refundAsFraud skips disputed/refunding', async () => {
  const env = await world(3);
  for (let i = 0; i < 3; i++) await buy(env, i);
  const r = await A.riskAction(env, PAY, 'admin', 'maker', { action: 'finding', finding: 'offplatform', game: 'g1', note: 'links to external checkout' });
  assert.equal(r.category, 'offplatform_money');
  const g = env.DB.sql.prepare("SELECT status, takedown_category FROM projects WHERE id = 'g1'").get();
  assert.deepEqual([g.status, g.takedown_category], ['offline', 'offplatform_money']);
  assert.equal(held(env), 3);

  const p0 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_0'").get().id;
  const p1 = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get().id;
  env.DB.sql.exec(`UPDATE purchases SET dispute_open_at = 123 WHERE id = '${p0}'`);
  env.DB.sql.exec(`UPDATE purchases SET status = 'refunding' WHERE id = '${p1}'`);
  assert.equal(await A.refundAsFraud(env, { item: 'game', id: p0 }, 'admin'), false);
  assert.equal(await A.refundAsFraud(env, { item: 'game', id: p1 }, 'admin'), false);
});

test('PR-1B: ipHash normalizes IPv6 /128, settings allows 4000 chars for ai_models, and emergencyStopSafety locks payouts', async () => {
  const { ipHash } = await import('../src/auth.ts');
  const { putSettings } = await import('../src/settings.ts');
  const { verifySafetyEmergency, emergencyStopSafety } = await import('../src/safety.ts');
  const { safetyEmergencySig } = await import('../src/mail.ts');

  const h1 = await ipHash({ SESSION_SECRET: 'sec' }, new Request('https://x.test', { headers: { 'cf-connecting-ip': '2001:db8:abcd:1::1' } }));
  const h2 = await ipHash({ SESSION_SECRET: 'sec' }, new Request('https://x.test', { headers: { 'cf-connecting-ip': '2001:db8:abcd:1::ffff' } }));
  assert.equal(h1, h2);

  const env = await world(1);
  const longModels = 'a=m1,'.repeat(200);
  assert.ok(longModels.length > 300 && longModels.length < 4000);
  const saved = await putSettings(env, { ai_models: longModels });
  assert.equal(saved.ai_models, longModels);

  env.SESSION_SECRET = 'sec_emergency_test';
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, entity, country, legal_name, tax_form, currency, submitted_at, updated_at) VALUES ('maker', 'individual', 'GB', 'Maker Name', 'W-8BEN', 'GBP', 0, 0)");
  env.DB.sql.exec("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('s_maker', 'maker', 0, 9999999999999)");
  env.DB.sql.exec("INSERT INTO safety_checks (id, user_id, created_at, status) VALUES ('sc_1', 'maker', 0, 'pending')");
  const sig = await safetyEmergencySig(env, 'sc_1', 'maker');
  assert.equal(await verifySafetyEmergency(env, 'sc_1', 'bad_sig'), null);
  assert.ok(await verifySafetyEmergency(env, 'sc_1', sig));
  const res = await emergencyStopSafety(env, 'sc_1', sig);
  assert.deepEqual(res, { ok: true, userId: 'maker', already: false });
  assert.ok(env.DB.sql.prepare("SELECT payout_locked_at FROM payout_profiles WHERE user_id = 'maker'").get().payout_locked_at != null);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'maker'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM safety_checks WHERE id = 'sc_1'").get().status, 'no');
});

test('jam promos: subsidy_extraction detects crowded-network abuse, gifted subsidized orders, and low-play (< 300s) subsidized orders without false positives on genuine players', () => {
  // 1) Crowded VPN + low play (< 300s) on subsidized orders -> triggers subsidy_extraction even within 1 hour of purchase
  const vpnLowPlay = [
    sale({ payer: 'v1', net: 'vpn_ip', ua: 'ua1', at: T - 3600_000, subsidy: 500, playS: 35 }),
    sale({ payer: 'v2', net: 'vpn_ip', ua: 'ua2', at: T - 3600_000, subsidy: 500, playS: 40 }),
    sale({ payer: 'v3', net: 'vpn_ip', ua: 'ua3', at: T - 3600_000, subsidy: 500, playS: 20 }),
    sale({ payer: 'v4', net: 'vpn_ip', ua: 'ua4', at: T - 3600_000, subsidy: 500, playS: 0 }),
  ];
  assert.ok(codes(facts({ sales: vpnLowPlay })).includes('subsidy_extraction'), 'crowded + low play fires subsidy_extraction');

  // 2) Crowded VPN + shared UA even with playS >= 300 -> triggers subsidy_extraction
  const vpnSharedUa = [
    sale({ payer: 'u1', net: 'vpn_ua', ua: 'same_bot_ua', at: T - DAY, subsidy: 500, playS: 600 }),
    sale({ payer: 'u2', net: 'vpn_ua', ua: 'same_bot_ua', at: T - 2 * DAY, subsidy: 500, playS: 600 }),
    sale({ payer: 'u3', net: 'vpn_ua', ua: 'same_bot_ua', at: T - 3 * DAY, subsidy: 500, playS: 600 }),
    sale({ payer: 'u4', net: 'vpn_ua', ua: 'same_bot_ua', at: T - 4 * DAY, subsidy: 500, playS: 600 }),
  ];
  assert.ok(codes(facts({ sales: vpnSharedUa })).includes('subsidy_extraction'), 'crowded + shared UA fires subsidy_extraction');

  // 3) Gifted subsidized orders (0s play, distinct IPs & cards) -> triggers subsidy_extraction immediately
  const gifted = many(4, { subsidy: 500, gifted: true, playS: 0, at: T - 3600_000 });
  assert.ok(codes(facts({ sales: gifted })).includes('subsidy_extraction'), 'gifted subsidized orders fire subsidy_extraction');

  // 4) Low-play (< 300s) subsidized game orders across distinct IPs/cards, 25h-old accounts, 35s play (Report §2.2.5) -> triggers subsidy_extraction
  const lowPlayWash = many(4, { subsidy: 500, payerAgeH: 25, playS: 35, at: T - DAY });
  assert.ok(codes(facts({ sales: lowPlayWash })).includes('subsidy_extraction'), 'distinct-IP low-play subsidized orders fire subsidy_extraction');

  // 5) Genuine buyers who played >= 300s OR just bought within < 24h on distinct IPs do NOT trigger subsidy_extraction
  assert.ok(!codes(facts({ sales: many(4, { subsidy: 500, playS: 300, at: T - DAY }) })).includes('subsidy_extraction'), '300s play does not trigger');
  assert.ok(!codes(facts({ sales: many(4, { subsidy: 500, playS: 0, at: T - 3600_000 }) })).includes('subsidy_extraction'), 'fresh < 24h non-crowded non-gifted launch buyers do not false-positive');
});

test('jam prizes: linked_creators_threshold includes jam_prize credits in loadFacts', async () => {
  const env = await world(1);
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('maker2', 'm2@x.test', 'Maker2', '', 'user', 'active', 0)");
  // Shared payout recipient between maker and maker2
  env.DB.sql.exec("INSERT INTO payout_recipients (id, user_id, currency, type, country, holder, last4, verification_status, recipient_hash, created_at) VALUES ('rc_1', 'maker', 'GBP', 'sort_code', 'GB', 'M', '1111', 'passed', 'hash_shared', 0), ('rc_2', 'maker2', 'GBP', 'sort_code', 'GB', 'M', '1111', 'passed', 'hash_shared', 0)");
  // Each creator is below £2,000 alone, but combined jam_prize credits (£1,500 + £1,500 = £3,000) exceed tier2_threshold_cents (£2,000)
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('maker', 'jam_prize', 150000, 'aw_l1', 'Prize', 0, 0, 'gbp', 'jam_prize:aw_l1'), ('maker2', 'jam_prize', 150000, 'aw_l2', 'Prize', 0, 0, 'gbp', 'jam_prize:aw_l2')");
  const f = await R.loadFacts(env, 'maker', T);
  assert.equal(f.earned.maker, 150000);
  assert.equal(f.earned.maker2, 150000);
  assert.ok(codes(f, undefined, { ...S, tier2_threshold_cents: 200000 }).includes('linked_creators_threshold'));
});

