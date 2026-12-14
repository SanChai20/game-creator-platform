// Game refunds (src/refunds.ts): the policy (within 1 day of buying, under 10 minutes played, once per game), every
// reason listed when a purchase is not refundable, the instant self-service refund (on the platform's own Stripe
// account), the requests that go to the platform instead (an account refunding too often, play time that could not be
// confirmed, Stripe not answering), the admin's decisions, the refund lifecycle (requested, pending, succeeded or failed:
// only success reverses a sale, a failure after success gives it back and alerts an admin), and build skills that never
// refund. Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, owns, applyDispute } = await import('../src/earnings.ts');
const { refundReasons, refundStates, gameRefundState, requestRefund, decideRefund, adminRefund, purchaseHistory, setRefundReview, overRefundLimit, syncRefund, settleStripeRefunds, stripePay } = await import('../src/refunds.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { processStripeEvent } = await import('../src/routes/api.ts');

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

const defaults = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...defaults };
const SALE = { ...S };

function stubPay({ fail = false, status = 'succeeded' } = {}) {
  const calls = { refunds: [] };
  return {
    calls,
    async refund(pi, purchaseId) { if (fail) throw new Error('Stripe could not be reached'); calls.refunds.push({ pi, purchaseId }); return { id: 're_' + purchaseId, status }; },
  };
}

async function world() {
  const DB = d1(), t = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0)").run();
  for (const [id, slug] of [['g1', 'g'], ['g2', 'h'], ['g3', 'i'], ['g4', 'j'], ['g5', 'k']]) DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES (?, 'u_maker', ?, ?, 'live', 1000, 0, 0)").run(id, slug, 'Game ' + slug);
  const env = { DB };
  await buy(env, 'g1', 'pi_1');
  return { env, t };
}
async function buy(env, project, pi) {
  await recordPurchase(env, SALE, { userId: 'u_buyer', projectId: project, ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi });
  return env.DB.sql.prepare('SELECT * FROM purchases WHERE payment_intent = ?').get(pi);
}
// each session ends a little before the one recorded before it, so sessions never overlap (overlapping time counts once, R17)
let earlier = 0;
const play = (env, project, seconds, extra = 0) => {
  const t = Date.now() - (earlier++) * 1000 * 1000;
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds) VALUES (?, ?, 1, 'live', 'u_buyer', ?, ?, ?, 0)")
    .run('pl_' + Math.random().toString(36).slice(2), project, t - seconds * 1000, t + extra * 1000, t);
};
const state = async (env, project = 'g1', s = S) => gameRefundState(env, s, 'u_buyer', project);

test('the policy: within 1 day of buying and under 15 minutes played, every failing reason listed', () => {
  assert.equal(SETTING_DEFS.refund_window_hours.v, 24);
  assert.equal(SETTING_DEFS.refund_max_play_minutes.v, 15);
  assert.equal(SETTING_DEFS.refund_fee_bearer, undefined, 'no fee bearer: Stripe\'s fee on a refunded sale is the platform\'s');
  const at = Date.now(), p = { status: 'paid', provider: 'stripe', payment_intent: 'pi', price_cents: 1000, created_at: at - 3600000 };
  assert.deepEqual(refundReasons(S, p, 14 * 60 + 59, at), []);
  assert.deepEqual(refundReasons(S, p, 15 * 60, at), ['played']);
  assert.deepEqual(refundReasons(S, { ...p, created_at: at - 24 * 3600000 }, 0, at), ['window']);
  assert.deepEqual(refundReasons(S, { ...p, created_at: at - 25 * 3600000 }, 900, at, { refundedBefore: true }), ['window', 'played', 'refunded_before']);
  assert.deepEqual(refundReasons(S, { ...p, provider: 'admin', payment_intent: null }, 0, at), ['not_charged']);
  assert.deepEqual(refundReasons({ ...S, refund_window_hours: 0 }, p, 0, at), ['off']);
  assert.deepEqual(refundReasons(S, { ...p, status: 'refunded' }, 0, at), ['not_paid']);
  assert.deepEqual(refundReasons(S, p, 0, at, { request: { status: 'denied' } }), ['denied']);
  assert.equal(overRefundLimit({ refund_limit_count: 3 }, 3), true);
  assert.equal(overRefundLimit({ refund_limit_count: 3 }, 2), false);
  assert.equal(overRefundLimit({ refund_limit_count: 0 }, 99), false);
});

test('the page gets the state: enabled, or greyed out with the reasons; play time is the platform clock', async () => {
  const { env } = await world();
  let st = await state(env);
  assert.equal(st.refundable, true);
  assert.deepEqual(st.reasons, []);
  assert.equal(st.max_play_seconds, 900);
  play(env, 'g1', 14 * 60);
  assert.equal((await state(env)).refundable, true);
  play(env, 'g1', 60);   // a second session: 15 minutes in all
  st = await state(env);
  assert.equal(st.refundable, false);
  assert.deepEqual(st.reasons, ['played']);
  assert.equal(st.played_seconds, 900);
  env.DB.sql.prepare("UPDATE purchases SET created_at = ? WHERE id = ?").run(Date.now() - 30 * 3600000, st.purchase_id);
  assert.deepEqual((await state(env)).reasons, ['window', 'played']);
  assert.equal(await state(env, 'g2'), null, 'not bought: no refund state');
  // the server refuses too, whatever the page shows
  await assert.rejects(requestRefund(env, S, 'u_buyer', st.purchase_id, '', stubPay()), (e) => e.code === 'not_refundable' && /1 day|24 hours/.test(e.message) && /15 minutes/.test(e.message));
});

test('an eligible refund goes through at once, on the platform\'s account, and takes back both shares', async () => {
  const { env } = await world(), pay = stubPay();
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r = await requestRefund(env, S, 'u_buyer', p.id, 'Not my kind of game', pay);
  assert.equal(r.status, 'refunded');
  assert.deepEqual(pay.calls.refunds, [{ pi: 'pi_1', purchaseId: p.id }]);
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  const row = env.DB.sql.prepare('SELECT * FROM refund_requests WHERE id = ?').get(r.id);
  assert.equal(row.status, 'refunded');
  assert.equal(row.decided_by, 'auto');
  assert.equal(row.refund_ref, 're_' + p.id);
  assert.equal(row.platform_fee_cents, 150);
  assert.equal(row.creator_net_cents, 850);
  assert.equal(env.DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE user_id = 'u_maker'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM stripe_refunds WHERE id = ?").get('re_' + p.id).status, 'succeeded');
  assert.equal(row.stripe_refund_status, 'succeeded');
  assert.equal(row.note, 'Not my kind of game');
  // once per purchase, and once per game: bought again, the second purchase is final
  await assert.rejects(requestRefund(env, S, 'u_buyer', p.id, '', pay), /already/);
  const again = await buy(env, 'g1', 'pi_1b');
  const st = await state(env);
  assert.equal(st.purchase_id, again.id);
  assert.deepEqual(st.reasons, ['refunded_before']);
  await assert.rejects(requestRefund(env, S, 'u_buyer', again.id, '', pay), (e) => e.code === 'not_refundable');
  // the history lists both, the refunded one without a button
  const h = await purchaseHistory(env, S, 'u_buyer', 'https://x.test');
  assert.deepEqual(h.purchases.map((x) => x.status), ['paid', 'refunded']);
  assert.deepEqual(h.purchases[0].refund.reasons, ['refunded_before']);
});

test('the Stripe refund is made on the platform\'s account, keyed on the purchase', async () => {
  const env = { STRIPE_SECRET_KEY: 'rk_test_x', STRIPE_API_BASE: 'https://stripe.test' };
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ body: String(init.body), headers: init.headers }); return Response.json({ id: 're_1', status: 'pending' }); };
  try {
    assert.deepEqual(await stripePay(env).refund('pi_1', 'pur_1', 'buyer', 1), { id: 're_1', status: 'pending' });
  } finally { globalThis.fetch = real; }
  assert.doesNotMatch(calls[0].body, /refund_application_fee/);
  assert.equal(calls[0].headers['stripe-account'], undefined);
  assert.equal(calls[0].headers['idempotency-key'], 'refund:pur_1:1', 'each attempt has its own key');
});

test('a pending refund changes nothing until it succeeds; one that fails leaves access and earnings and goes to an admin', async () => {
  const { env } = await world();
  const credit = () => env.DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = 'u_maker'").get().n;
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r = await requestRefund(env, S, 'u_buyer', p.id, '', stubPay({ status: 'pending' }));
  const req = () => env.DB.sql.prepare('SELECT status, stripe_refund_status, failure_reason, review_reason FROM refund_requests WHERE id = ?').get(r.id);
  assert.equal(req().status, 'refunding');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'access stays while the refund is pending');
  assert.equal(credit(), 850, 'and so does the creator\'s share (held, not reversed)');
  assert.equal(await syncRefund(env, { id: 're_' + p.id, status: 'failed', failure_reason: 'insufficient_funds', payment_intent: 'pi_1', amount: 1000 }), true);
  assert.deepEqual({ ...req() }, { status: 'pending', stripe_refund_status: 'failed', failure_reason: 'insufficient_funds', review_reason: 'refund_failed' });
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(credit(), 850);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM stripe_refunds WHERE failed_at IS NOT NULL AND resolved_at IS NULL').get().n, 1, 'listed for an admin');
  // a late "pending" for the same refund cannot move it back
  await syncRefund(env, { id: 're_' + p.id, status: 'pending', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(env.DB.sql.prepare('SELECT status FROM stripe_refunds WHERE id = ?').get('re_' + p.id).status, 'failed');
  assert.equal(await syncRefund(env, { id: 're_unknown', status: 'succeeded' }), false);
});

test('a pending refund that succeeds later ends access and reverses the sale once', async () => {
  const { env } = await world();
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r = await requestRefund(env, S, 'u_buyer', p.id, '', stubPay({ status: 'pending' }));
  await syncRefund(env, { id: 're_' + p.id, status: 'succeeded', payment_intent: 'pi_1', amount: 1000 });
  await syncRefund(env, { id: 're_' + p.id, status: 'succeeded', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(env.DB.sql.prepare('SELECT status FROM refund_requests WHERE id = ?').get(r.id).status, 'refunded');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.deepEqual(env.DB.sql.prepare("SELECT kind, amount_cents FROM creator_ledger ORDER BY id").all().map((x) => [x.kind, x.amount_cents]), [['sale', 850], ['refund', -850]]);
});

test('a refund that fails after it had succeeded gives the sale back once: access, the creator\'s share and the books', async () => {
  const { env } = await world();
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  await requestRefund(env, S, 'u_buyer', p.id, '', stubPay());
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
  assert.equal(await syncRefund(env, { id: 're_' + p.id, status: 'failed', failure_reason: 'expired_or_canceled_card', payment_intent: 'pi_1', amount: 1000 }), true);
  await syncRefund(env, { id: 're_' + p.id, status: 'failed', failure_reason: 'expired_or_canceled_card', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'the money stayed with the platform, so the buyer has the game again');
  assert.deepEqual(env.DB.sql.prepare("SELECT kind, amount_cents FROM creator_ledger ORDER BY id").all().map((x) => [x.kind, x.amount_cents]), [['sale', 850], ['refund', -850], ['refund_failed', 850]]);
  for (const x of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(x.s, 0, x.entry);
  assert.equal(env.DB.sql.prepare("SELECT SUM(amount) AS s FROM finance_journal WHERE account = 'creator_payable'").get().s, -850);
  const q = env.DB.sql.prepare('SELECT status, review_reason FROM refund_requests WHERE purchase_id = ?').get(p.id);
  assert.deepEqual([q.status, q.review_reason], ['pending', 'refund_failed']);
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1);
});

test('an account that refunds too often loses self-service: its refunds become requests the platform decides', async () => {
  const { env } = await world(), pay = stubPay(), lim = { ...S, refund_limit_count: 2, refund_limit_days: 30 };
  const a = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  const b = await buy(env, 'g2', 'pi_2'), c = await buy(env, 'g3', 'pi_3'), d = await buy(env, 'g4', 'pi_4');
  assert.equal((await requestRefund(env, lim, 'u_buyer', a.id, '', pay)).status, 'refunded');
  assert.equal((await requestRefund(env, lim, 'u_buyer', b.id, '', pay)).status, 'refunded');
  assert.equal((await state(env, 'g3', lim)).review, true, 'the page says it will be a request');
  const r = await requestRefund(env, lim, 'u_buyer', c.id, '', pay);
  assert.deepEqual([r.status, r.review_reason], ['pending', 'frequent']);
  assert.equal(pay.calls.refunds.length, 2, 'no money moved for the third');
  assert.ok(env.DB.sql.prepare("SELECT refund_review_at FROM users WHERE id = 'u_buyer'").get().refund_review_at, 'self-service is off from now on');
  // even a limit switched off later keeps it off until an admin gives it back
  assert.equal((await requestRefund(env, { ...lim, refund_limit_count: 0 }, 'u_buyer', d.id, '', pay)).review_reason, 'account');
  await assert.rejects(requestRefund(env, lim, 'u_buyer', c.id, '', pay), /already asked/);
  // the admin decides: refund one, decline the other with a reason the buyer reads
  const reqC = env.DB.sql.prepare('SELECT id FROM refund_requests WHERE purchase_id = ?').get(c.id).id;
  const reqD = env.DB.sql.prepare('SELECT id FROM refund_requests WHERE purchase_id = ?').get(d.id).id;
  assert.equal(await decideRefund(env, lim, 'u_admin', reqC, 'approve', '', pay), 'refunded');
  assert.equal(await decideRefund(env, lim, 'u_admin', reqD, 'deny', 'Too many refunds this month.', pay), 'denied');
  assert.equal(await owns(env, 'u_buyer', 'g3'), false);
  assert.equal(await owns(env, 'u_buyer', 'g4'), true);
  const st = await state(env, 'g4', lim);
  assert.deepEqual(st.reasons, ['denied']);
  assert.equal(st.request.decision_note, 'Too many refunds this month.');
  await assert.rejects(decideRefund(env, lim, 'u_admin', reqC, 'approve', '', pay), /No open refund request/);
  await setRefundReview(env, 'u_buyer', false);
  const e = await buy(env, 'g5', 'pi_5');
  assert.equal((await state(env, 'g5', { ...lim, refund_limit_count: 0 })).review, false);
  assert.equal((await requestRefund(env, { ...lim, refund_limit_count: 0 }, 'u_buyer', e.id, '', pay)).status, 'refunded');
});

test('play time the platform could not confirm, or Stripe not answering, sends the refund to the platform', async () => {
  const { env } = await world();
  const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  play(env, 'g1', 60, 600);   // the game's heartbeats ran ten minutes past the page's last check-in
  const r = await requestRefund(env, S, 'u_buyer', p.id, '', stubPay());
  assert.deepEqual([r.status, r.review_reason], ['pending', 'play_unconfirmed']);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  const { env: env2 } = await world();
  const p2 = env2.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r2 = await requestRefund(env2, S, 'u_buyer', p2.id, '', stubPay({ fail: true }));
  assert.deepEqual([r2.status, r2.review_reason], ['pending', 'refund_failed']);
  assert.equal(await owns(env2, 'u_buyer', 'g1'), true, 'nothing changed hands');
  // the admin tries again
  assert.equal(await decideRefund(env2, S, 'u_admin', r2.id, 'approve', '', stubPay()), 'refunded');
  assert.equal(await owns(env2, 'u_buyer', 'g1'), false);
});

test('an admin refund goes through on the platform\'s account and only once', async () => {
  const { env } = await world(), pay = stubPay();
  const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  await adminRefund(env, S, 'u_admin', p.id, pay);
  assert.deepEqual(pay.calls.refunds, [{ pi: 'pi_1', purchaseId: p.id }]);
  const row = env.DB.sql.prepare('SELECT * FROM refund_requests WHERE purchase_id = ?').get(p.id);
  assert.deepEqual([row.status, row.decided_by], ['refunded', 'admin:u_admin']);
  await assert.rejects(adminRefund(env, S, 'u_admin', p.id, pay), /Already refunded/);
});

test('build skills never refund: no state, no request, the admin refund refuses them', async () => {
  const { env } = await world();
  await recordPurchase(env, SALE, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'G', priceCents: 1500, provider: 'stripe', providerRef: 'cs_skill', paymentIntent: 'pi_skill', item: 'skill' });
  const sk = env.DB.sql.prepare('SELECT id FROM skill_purchases').get();
  assert.equal(await state(env, 'g2'), null);
  await assert.rejects(requestRefund(env, S, 'u_buyer', sk.id, '', stubPay()), (e) => e.code === 'skill_non_refundable');
  await assert.rejects(adminRefund(env, S, 'u_admin', sk.id, stubPay()), (e) => e.code === 'skill_non_refundable');
  const h = await purchaseHistory(env, S, 'u_buyer', 'https://x.test');
  const skill = h.purchases.find((x) => x.item === 'skill');
  assert.equal(skill.refund, null);
});

test('a refund from the Stripe Dashboard settles an open request too', async () => {
  const { env } = await world();
  const { refundPurchase } = await import('../src/earnings.ts');
  const p = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r = await requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p.id, '', stubPay());
  assert.deepEqual([r.status, r.review_reason], ['pending', 'manual']);
  await refundPurchase(env, { paymentIntent: 'pi_1' });
  const row = env.DB.sql.prepare('SELECT status, decided_by FROM refund_requests WHERE id = ?').get(r.id);
  assert.deepEqual([row.status, row.decided_by], ['refunded', 'payment']);
});

// ---- external audit acd110b, E05: a refund the platform made on its own is not the buyer's ----------------------------
test('E05: an admin or removal refund neither counts towards the refund limit nor makes buying the game again final', async () => {
  const { env } = await world(), pay = stubPay(), lim = { ...S, refund_limit_count: 1, refund_limit_days: 30 };
  const a = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get();
  const b = await buy(env, 'g2', 'pi_2');
  await adminRefund(env, lim, 'u_admin', a.id, pay);   // an admin's correction
  await adminRefund(env, lim, 'removal', b.id, pay);   // a game taken down
  const again = await buy(env, 'g1', 'pi_1b');
  const st = await state(env, 'g1', lim);
  assert.equal(st.purchase_id, again.id);
  assert.deepEqual(st.reasons, [], 'buying it again after the platform refunded it is not final');
  assert.equal(st.review, false, 'the platform\'s refunds do not reach the limit');
  assert.equal((await requestRefund(env, lim, 'u_buyer', again.id, '', pay)).status, 'refunded');
  assert.deepEqual(env.DB.sql.prepare('SELECT origin FROM refund_requests ORDER BY created_at, rowid').all().map((r) => r.origin), ['admin', 'removal', 'buyer']);
  // the buyer's own refund does count
  const c = await buy(env, 'g3', 'pi_3');
  assert.equal((await state(env, 'g3', lim)).review, true);
  assert.deepEqual((await requestRefund(env, lim, 'u_buyer', c.id, '', pay)).review_reason, 'frequent');
});

// ---- external audit acd110b, R17: the self-service limits are strictly less than, at the exact boundaries --------------
test('R17: 14:59 of play and 23:59:59 after buying are inside; 15:00 and 24:00:00 are not', () => {
  const s = { ...S, refund_window_hours: 24, refund_max_play_minutes: 15 }, at = 1_000_000_000_000;
  const p = { status: 'paid', provider: 'stripe', payment_intent: 'pi_x', price_cents: 500, created_at: at };
  assert.deepEqual(refundReasons(s, p, 15 * 60 - 1, at), []);
  assert.deepEqual(refundReasons(s, p, 15 * 60, at), ['played']);
  assert.deepEqual(refundReasons(s, p, 0, at + 24 * 3600000 - 1000), []);
  assert.deepEqual(refundReasons(s, p, 0, at + 24 * 3600000), ['window']);
  assert.deepEqual(refundReasons(s, p, 15 * 60, at + 24 * 3600000), ['window', 'played']);
});

// Daily payment check 2026-12-13 / audit R17 re-review: held-back check-ins and lost tails cannot buy an automatic refund.
const { CLOSED_SINCE } = await import('../src/refunds.ts');
async function stateAt(env, rows, at) {
  env.DB.sql.prepare("DELETE FROM plays").run();
  for (const [i, r] of rows.entries()) env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, started_at, last_beat_at, seen_at, seconds, gap_ms, closed) VALUES (?, 'g1', 1, 'live', 'u_buyer', ?, ?, ?, 0, ?, ?)")
    .run('pl_r17_' + i, r.start, r.beat ?? r.start, r.seen, r.gap || 0, r.closed ?? 1);
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g1'").get();
  return (await refundStates(env, S, 'u_buyer', [p], at)).get(p.id);
}
const MIN = 60_000;

test('R17: 60 minutes played with a check-in let through every 10 minutes is not refunded automatically', async () => {
  const { env } = await world();
  const T = Math.max(Date.now(), CLOSED_SINCE) + MIN;
  // six check-ins 10 minutes apart: each gap past the 60 s grace is 9 minutes, so 6 minutes measure as vouched for
  const st = await stateAt(env, [{ start: T, seen: T + 60 * MIN, gap: 6 * 9 * MIN }], T + 61 * MIN);
  assert.equal(st.played_seconds, 6 * 60);
  assert.equal(st.unconfirmed, true, 'the gaps could carry it over 15 minutes: a person decides');
  assert.equal(st.refundable, true, 'still under the limit by what is vouched for, so it is not denied');
  // the same buyer's refund request is held for a person, not sent
  assert.equal(st.reasons.length, 0);
});

test('R17: a session that stopped reporting without the page\'s last check-in has an unknown tail', async () => {
  const { env } = await world();
  const T = Math.max(Date.now(), CLOSED_SINCE) + MIN;
  const lost = await stateAt(env, [{ start: T, seen: T + 2 * MIN, closed: 0 }], T + 30 * MIN);
  assert.equal(lost.played_seconds, 120);
  assert.equal(lost.unconfirmed, true);
  // closed properly: 2 minutes, automatic
  const closed = await stateAt(env, [{ start: T, seen: T + 2 * MIN, closed: 1 }], T + 30 * MIN);
  assert.equal(closed.unconfirmed, false);
  // still running (a check-in within the grace): measured as it is
  const live = await stateAt(env, [{ start: T, seen: T + 29 * MIN + 30_000, closed: 0 }], T + 30 * MIN);
  assert.equal(live.unconfirmed, false);
  // a session from before the page sent its last check-in is not questioned
  const old = await stateAt(env, [{ start: CLOSED_SINCE - 10 * MIN, seen: CLOSED_SINCE - 8 * MIN, closed: 0 }], T + 30 * MIN);
  assert.equal(old.unconfirmed, false);
});

test('R17: a laptop that slept is not refunded automatically when the sleep could cross the limit, and two tabs sharing a gap count once', async () => {
  const { env } = await world();
  const T = Math.max(Date.now(), CLOSED_SINCE) + MIN;
  const slept = await stateAt(env, [{ start: T, seen: T + 8 * 60 * MIN, gap: 8 * 60 * MIN - 5 * MIN }], T + 8 * 60 * MIN + MIN);
  assert.equal(slept.played_seconds, 5 * 60);
  assert.equal(slept.unconfirmed, true);
  // a short gap that cannot reach the limit leaves it automatic
  const short = await stateAt(env, [{ start: T, seen: T + 6 * MIN, gap: 2 * MIN }], T + 7 * MIN);
  assert.equal(short.played_seconds, 4 * 60);
  assert.equal(short.unconfirmed, false);
  // two fully overlapping 20-minute tabs with the same 12-minute gap: 8 minutes vouched for, not 16
  const tabs = await stateAt(env, [{ start: T, seen: T + 20 * MIN, gap: 12 * MIN }, { start: T, seen: T + 20 * MIN, gap: 12 * MIN }], T + 21 * MIN);
  assert.equal(tabs.played_seconds, 8 * 60);
  // 899.6 seconds is under 15 minutes
  const edge = await stateAt(env, [{ start: T, seen: T + 899_600 }], T + 16 * MIN);
  assert.equal(edge.played_seconds, 899);
  assert.deepEqual(edge.reasons, []);
});

test('re-review §8: refund mails are sent from the committed outcome, once, even when the Worker stopped before mailing', async () => {
  const { devOutbox } = await import('../src/mail.ts');
  const { refundNoticesDue } = await import('../src/refunds.ts');
  const { env } = await world();
  Object.assign(env, { DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' });
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  const r = await requestRefund(env, S, 'u_buyer', p.id, '', stubPay({ status: 'pending' }));
  const sent = () => devOutbox.filter((m) => /on its way back|was refunded/.test(m.subject)).length;
  const base = sent();
  await syncRefund(env, { id: 're_' + p.id, status: 'succeeded', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(sent() - base, 2, 'buyer and creator');
  // the settlement committed but the Worker stopped before its mails: the same event delivered again sends them
  env.DB.sql.prepare('UPDATE refund_requests SET notified_at = NULL WHERE id = ?').run(r.id);
  await syncRefund(env, { id: 're_' + p.id, status: 'succeeded', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(sent() - base, 4, 'a replay after a lost send tells both people');
  await syncRefund(env, { id: 're_' + p.id, status: 'succeeded', payment_intent: 'pi_1', amount: 1000 });
  assert.equal(sent() - base, 4, 'and only once');
  // with no replay at all, the scheduled sweep sends them
  env.DB.sql.prepare('UPDATE refund_requests SET notified_at = NULL, decided_at = ? WHERE id = ?').run(Date.now() - 3600_000, r.id);
  assert.equal(await refundNoticesDue(env), 1);
  assert.equal(sent() - base, 6);
  assert.equal(await refundNoticesDue(env), 0, 'nothing left');
});

test('List 3: a first check-in sent as the last one, then a renewed token, is not the end of the session', async () => {
  const { env } = await world();
  const T = Math.max(Date.now(), CLOSED_SINCE) + MIN;
  // the page said it left after one minute; the session renewed its token 40 minutes in: it went on
  const rows = [{ start: T, seen: T + MIN, closed: 1 }];
  const before = await stateAt(env, rows, T + 61 * MIN);
  assert.equal(before.unconfirmed, false, 'a real early exit stays automatic');
  env.DB.sql.prepare('UPDATE plays SET renewed_at = ?').run(T + 40 * MIN);
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g1'").get();
  const after = (await refundStates(env, S, 'u_buyer', [p], T + 61 * MIN)).get(p.id);
  assert.equal(after.unconfirmed, true, 'a person decides');
});

// ---- PR-0A [PAY-P0-2]: settleOnce & adminRefund support dispute_lost and won_duplicate -------------------------------

test('PR-0A: settleOnce handles a partial refund on a dispute_lost sale without changing its status', async () => {
  const { env } = await world();
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  // Partial chargeback lost (£2 of £10): creator keeps 680p (80% of 850p), buyer keeps a chargeback_kept copy
  await applyDispute(env, { id: 'dp_part', status: 'needs_response', amount: 200, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [{ id: 'txn_w', amount: -200, currency: 'gbp' }] });
  assert.equal(await applyDispute(env, { id: 'dp_part', status: 'lost', amount: 200, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [{ id: 'txn_w', amount: -200, currency: 'gbp' }] }), 'lost');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'dispute_lost');

  // A £5 partial refund succeeds at Stripe (e.g. made before the dispute or settled late)
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_part', 'pi_1', ?, 500, 'gbp', 'succeeded', 'stripe', 1, 1)").run(p.id);
  assert.equal(await settleStripeRefunds(env, 'pi_1'), 'partial');

  const after = env.DB.sql.prepare('SELECT status, refunded_cents FROM purchases WHERE id = ?').get(p.id);
  assert.equal(after.status, 'dispute_lost', 'stays dispute_lost, never overwritten with refunded');
  assert.equal(after.refunded_cents, 500);
  // Creator share reduced proportionally: 680 - 425 = 255p
  assert.equal(env.DB.sql.prepare('SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ?').get(p.id).n, 255);
  for (const x of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(x.s, 0, x.entry);
});

async function setupWonDuplicate(env) {
  const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, tax_pence, commission_bps, fee_policy, platform_pence, creator_pence, status, created_at) VALUES ('ord_1', 'u_buyer', 'game', 'g1', 'u_buyer', 'u_maker', 'gbp', 1000, 1000, 0, 1500, 'v7.3', 150, 850, 'paid', 0)").run();
  env.DB.sql.prepare("UPDATE purchases SET order_id = 'ord_1' WHERE id = ?").run(p1.id);
  // 1) First purchase loses dispute -> sales = 0
  await applyDispute(env, { id: 'dp_dup', status: 'needs_response', amount: 1000, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [{ id: 'txn_w', amount: -1000, currency: 'gbp' }] });
  await applyDispute(env, { id: 'dp_dup', status: 'lost', amount: 1000, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [{ id: 'txn_w', amount: -1000, currency: 'gbp' }] });
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 0);
  // 2) Buyer buys the game again -> sales = 1
  const p2 = await buy(env, 'g1', 'pi_2');
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1);
  // 3) First purchase wins late -> won_duplicate, sales stays 1
  assert.equal(await applyDispute(env, { id: 'dp_dup', status: 'won', amount: 1000, currency: 'gbp', payment_intent: 'pi_1', balance_transactions: [{ id: 'txn_w', amount: -1000, currency: 'gbp' }, { id: 'txn_r', amount: 1000, currency: 'gbp' }] }), 'won');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p1.id).status, 'won_duplicate');
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1);
  return { p1, p2 };
}

test('PR-0A: settleOnce handles a full refund on a won_duplicate sale without decrementing sales or revoking the newer paid copy', async () => {
  const { env } = await world();
  const { p1, p2 } = await setupWonDuplicate(env);
  env.DB.sql.prepare("INSERT INTO stripe_refunds (id, payment_intent, purchase_id, amount, currency, status, requested_by, created_at, updated_at) VALUES ('re_dup', 'pi_1', ?, 1000, 'gbp', 'succeeded', 'stripe', 1, 1)").run(p1.id);

  assert.equal(await settleStripeRefunds(env, 'pi_1'), 'refunded');

  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p1.id).status, 'refunded');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p2.id).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'buyer keeps the newer paid copy');
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1, 'projects.sales not decremented');
  assert.equal(env.DB.sql.prepare('SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ?').get(p1.id).n, 0);
  assert.equal(env.DB.sql.prepare("SELECT status FROM orders WHERE id = 'ord_1'").get().status, 'refunded');
  for (const x of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(x.s, 0, x.entry);
});

test('PR-0A: adminRefund succeeds on won_duplicate without decrementing projects.sales or revoking the newer paid copy', async () => {
  const { env } = await world();
  const { p1, p2 } = await setupWonDuplicate(env);
  const t = Date.now();
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, login_id, started_at, last_beat_at, seen_at, seconds) VALUES ('pl_active', 'g1', 1, 'live', 'u_buyer', 'sess_keep', ?, ?, ?, 0)").run(t, t, t);
  const pay = { calls: { refunds: [] }, async refund(pi, purchaseId) { this.calls.refunds.push({ pi, purchaseId }); return { id: 're_' + purchaseId, status: 'succeeded', amount: 1000, currency: 'gbp' }; } };

  await adminRefund(env, S, 'u_admin', p1.id, pay);

  assert.deepEqual(pay.calls.refunds, [{ pi: 'pi_1', purchaseId: p1.id }]);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p1.id).status, 'refunded');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p2.id).status, 'paid');
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);
  assert.equal(env.DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1, 'projects.sales preserved');
  assert.equal(env.DB.sql.prepare("SELECT login_id FROM plays WHERE id = 'pl_active'").get().login_id, 'sess_keep', 'active play session not revoked');
  assert.equal(env.DB.sql.prepare('SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ?').get(p1.id).n, 0);
  for (const x of env.DB.sql.prepare('SELECT entry, SUM(amount) AS s FROM finance_journal GROUP BY entry').all()) assert.equal(x.s, 0, x.entry);
});

// ---- PR-0C: gift takedown refunds & independent payer/recipient notification delivery -------------------------------
test('PR-0C: gift takedown refunds still email the payer when recipient deleted their account, and retry missing notices independently', async () => {
  const { removalRefunds, refundNoticesDue } = await import('../src/refunds.ts');
  const { takedownGame } = await import('../src/takedown.ts');
  const VENDOR = /\b(Stripe|Wise|Radar|Didit|TaxBandits)\b/i;

  // 1) Recipient deleted account before removalRefunds: payer still gets refunded and emailed
  {
    const { env } = await world(), pay = stubPay();
    const sent = [];
    env.EMAIL = { send: async (m) => { sent.push(m); } };
    env.PUBLIC_ORIGIN = 'https://hearthcade.test';
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_payer', 'payer@x.test', 'Payer', '', 'user', 'active', 0), ('u_rcpt', 'rcpt@x.test', 'Rcpt', '', 'user', 'active', 0)").run();
    await recordPurchase(env, SALE, { userId: 'u_rcpt', projectId: 'g2', ownerId: 'u_maker', title: 'Game h', priceCents: 1000, provider: 'stripe', providerRef: 'cs_gift_del', paymentIntent: 'pi_gift_del', giftedBy: 'u_payer' });
    const pur = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_gift_del'").get();
    await assert.rejects(requestRefund(env, S, 'u_rcpt', pur.id, '', pay), (e) => e.status === 409 && e.code === 'gift_non_refundable');

    // Recipient deletes their account
    env.DB.sql.prepare("DELETE FROM users WHERE id = 'u_rcpt'").run();
    const g2 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g2'").get();
    await takedownGame(env, g2, 'fraud', 'scam', 'admin', async () => 0);
    assert.equal(await removalRefunds(env, pay, 40, 'https://hearthcade.test'), 1);
    assert.deepEqual(pay.calls.refunds, [{ pi: 'pi_gift_del', purchaseId: pur.id }]);
    assert.ok(sent.some((m) => m.to === 'payer@x.test' && /£10\.00/.test(m.subject)), 'payer still emailed when recipient deleted account');
    assert.ok(sent.some((m) => m.to === 'm@x.test'), 'creator still emailed');
    for (const m of sent) {
      assert.doesNotMatch(m.subject, VENDOR);
      assert.doesNotMatch(m.text, VENDOR);
      assert.doesNotMatch(m.html, VENDOR);
    }
  }

  // 2) Partial mail failure: recipient send fails first, payer & creator succeed -> retry sends ONLY recipient mail
  {
    const { env } = await world(), pay = stubPay();
    const sent = [];
    let failRcpt = true;
    env.EMAIL = {
      send: async (m) => {
        if (failRcpt && m.to === 'rcpt2@x.test') throw new Error('transient smtp error');
        sent.push(m);
      },
    };
    env.PUBLIC_ORIGIN = 'https://hearthcade.test';
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_payer2', 'payer2@x.test', 'Payer2', '', 'user', 'active', 0), ('u_rcpt2', 'rcpt2@x.test', 'Rcpt2', '', 'user', 'active', 0)").run();
    await recordPurchase(env, SALE, { userId: 'u_rcpt2', projectId: 'g3', ownerId: 'u_maker', title: 'Game i', priceCents: 1000, provider: 'stripe', providerRef: 'cs_gift_retry', paymentIntent: 'pi_gift_retry', giftedBy: 'u_payer2' });
    const g3 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g3'").get();
    await takedownGame(env, g3, 'broken', 'broken', 'admin', async () => 0);
    await removalRefunds(env, pay, 40, 'https://hearthcade.test');

    assert.deepEqual(sent.map((m) => m.to).sort(), ['m@x.test', 'payer2@x.test']);
    // Retry sweep after transient error clears: only rcpt2@x.test should be sent
    failRcpt = false;
    env.DB.sql.prepare('UPDATE refund_requests SET notified_at = ?').run(Date.now() - 3600_000);
    assert.equal(await refundNoticesDue(env), 1);
    assert.deepEqual(sent.map((m) => m.to).sort(), ['m@x.test', 'payer2@x.test', 'rcpt2@x.test']);
    assert.equal(await refundNoticesDue(env), 0, 'all 3 notices marked complete');
  }
});

// ---- PR-0E: Admin escalation alerts for manual/failed refunds and formal Stripe disputes ----------------------------

test('PR-0E: requestRefund sends moneyAlertMail to admins on manual, play_unconfirmed, frequent, and refund_failed', async () => {
  const { env } = await world();
  const sent = [];
  env.EMAIL = { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } };
  env.PUBLIC_ORIGIN = 'https://hearthcade.test';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_adm', 'adm@x.test', 'Admin', '', 'admin', 'active', 0)").run();

  const adminMails = () => sent.filter((m) => m.to === 'adm@x.test');

  // 1) manual (refund_auto: false)
  const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_1'").get();
  const rManual = await requestRefund(env, { ...S, refund_auto: false }, 'u_buyer', p1.id, '', stubPay());
  assert.deepEqual([rManual.status, rManual.review_reason], ['pending', 'manual']);
  assert.equal(adminMails().length, 1, 'manual refund alerts admins');

  // 2) play_unconfirmed
  const p2 = await buy(env, 'g2', 'pi_unconf');
  play(env, 'g2', 60, 600);
  const rUnconf = await requestRefund(env, S, 'u_buyer', p2.id, '', stubPay());
  assert.deepEqual([rUnconf.status, rUnconf.review_reason], ['pending', 'play_unconfirmed']);
  assert.equal(adminMails().length, 2, 'play_unconfirmed alerts admins');

  // 3) refund_failed
  const p3 = await buy(env, 'g3', 'pi_fail');
  const rFail = await requestRefund(env, S, 'u_buyer', p3.id, '', stubPay({ fail: true }));
  assert.deepEqual([rFail.status, rFail.review_reason], ['pending', 'refund_failed']);
  assert.equal(adminMails().length, 3, 'refund_failed alerts admins');

  // 4) frequent
  const lim = { ...S, refund_limit_count: 1, refund_limit_days: 30 };
  const p4 = await buy(env, 'g4', 'pi_ok1');
  assert.equal((await requestRefund(env, lim, 'u_buyer', p4.id, '', stubPay())).status, 'refunded');
  assert.equal(adminMails().length, 3, 'automatic refund does not alert admins');
  const p5 = await buy(env, 'g5', 'pi_freq');
  const rFreq = await requestRefund(env, lim, 'u_buyer', p5.id, '', stubPay());
  assert.deepEqual([rFreq.status, rFreq.review_reason], ['pending', 'frequent']);
  assert.equal(adminMails().length, 4, 'frequent refund alerts admins');
});

test('PR-0E: Stripe charge.dispute.created (needs_response) sends deduped moneyAlertMail for game/skill sales and creator_fee licenses, not unmatched', async () => {
  const { env } = await world();
  const sent = [];
  env.EMAIL = { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } };
  env.PUBLIC_ORIGIN = 'https://hearthcade.test';
  env.STRIPE_SECRET_KEY = 'sk_test_x';
  env.STRIPE_API_BASE = 'https://stripe.invalid';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_adm', 'adm@x.test', 'Admin', '', 'admin', 'active', 0)").run();

  // Seed a skill purchase and a creator_fee license payment
  await recordPurchase(env, SALE, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Skill G2', priceCents: 1500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_skill_d', paymentIntent: 'pi_skill_d', item: 'skill' });
  env.DB.sql.prepare("INSERT INTO payments (id, user_id, kind, plan, amount_cents, currency, provider, provider_ref, payment_intent, status, created_at) VALUES ('pay_lic_d', 'u_maker', 'creator_fee', 'term', 1000, 'gbp', 'stripe', 'cs_lic_d', 'pi_lic_d', 'paid', 1000)").run();

  const disputes = new Map([
    ['dp_game', { id: 'dp_game', status: 'needs_response', amount: 1000, currency: 'gbp', reason: 'fraudulent', payment_intent: 'pi_1', evidence_details: { due_by: 1790000000 }, balance_transactions: [] }],
    ['dp_skill', { id: 'dp_skill', status: 'needs_response', amount: 1500, currency: 'gbp', reason: 'unrecognized', payment_intent: 'pi_skill_d', evidence_details: { due_by: 1790000000 }, balance_transactions: [] }],
    ['dp_lic', { id: 'dp_lic', status: 'needs_response', amount: 1000, currency: 'gbp', reason: 'fraudulent', payment_intent: 'pi_lic_d', evidence_details: { due_by: 1790000000 }, balance_transactions: [] }],
    ['dp_unknown', { id: 'dp_unknown', status: 'needs_response', amount: 500, currency: 'gbp', reason: 'fraudulent', payment_intent: 'pi_unknown', evidence_details: { due_by: 1790000000 }, balance_transactions: [] }],
  ]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v1/checkout/sessions' || u.pathname === '/v1/refunds') return Response.json({ data: [] });
    if (u.pathname.startsWith('/v1/disputes/')) {
      const id = decodeURIComponent(u.pathname.slice('/v1/disputes/'.length));
      return Response.json(disputes.get(id));
    }
    return new Response('not found', { status: 404 });
  };

  const adminMails = () => sent.filter((m) => m.to === 'adm@x.test');
  try {
    // 1) Game sale dispute -> alerts once (deduped on replay)
    await processStripeEvent(env, { id: 'evt_g1', type: 'charge.dispute.created', data: { object: { id: 'dp_game', payment_intent: 'pi_1' } } });
    assert.equal(adminMails().length, 1, 'game sale dispute alerts admins');
    assert.ok(adminMails().at(-1).text.includes('dp_game'));
    await processStripeEvent(env, { id: 'evt_g2', type: 'charge.dispute.created', data: { object: { id: 'dp_game', payment_intent: 'pi_1' } } });
    assert.equal(adminMails().length, 1, 'game sale dispute alert is deduped');

    // 2) Skill sale dispute -> alerts once
    await processStripeEvent(env, { id: 'evt_s1', type: 'charge.dispute.created', data: { object: { id: 'dp_skill', payment_intent: 'pi_skill_d' } } });
    assert.equal(adminMails().length, 2, 'skill sale dispute alerts admins');
    assert.ok(adminMails().at(-1).text.includes('dp_skill'));

    // 3) Creator license dispute (r === 'none' with matching creator_fee payment) -> alerts once (deduped)
    await processStripeEvent(env, { id: 'evt_l1', type: 'charge.dispute.created', data: { object: { id: 'dp_lic', payment_intent: 'pi_lic_d' } } });
    assert.equal(adminMails().length, 3, 'creator_fee license dispute alerts admins');
    assert.ok(adminMails().at(-1).text.includes('dp_lic'));
    await processStripeEvent(env, { id: 'evt_l2', type: 'charge.dispute.created', data: { object: { id: 'dp_lic', payment_intent: 'pi_lic_d' } } });
    assert.equal(adminMails().length, 3, 'license dispute alert is deduped');

    // 4) Unmatched payment_intent (r === 'none' and no creator_fee payment) -> does NOT alert
    await processStripeEvent(env, { id: 'evt_u1', type: 'charge.dispute.created', data: { object: { id: 'dp_unknown', payment_intent: 'pi_unknown' } } });
    assert.equal(adminMails().length, 3, 'unmatched dispute does not alert admins');
  } finally {
    globalThis.fetch = realFetch;
  }
});
