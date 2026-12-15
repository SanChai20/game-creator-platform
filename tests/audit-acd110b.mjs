// External audit at main acd110b (2026-12-12, documents 00–08): its regression cases E01–E15 (06-HearthCade-Evidence)
// as automated assertions, each next to the work order it belongs to (07, R01–R23). Real migrations, in-memory SQLite,
// a racy D1 for the concurrent cases (every statement first yields for a random moment, a batch is one transaction),
// no network: Stripe and Wise are never called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const { grantLicense } = await import('../src/license.ts');
const R = await import('../src/refunds.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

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
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const user = (DB, id) => DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, ?, '', 'user', 'active', 0)").run(id, id + '@x.test', 'N' + id);
const game = (DB, id, owner, price = 1000) => DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES (?, ?, ?, ?, 'live', 1, ?, 0, 0)").run(id, owner, id, 'Game ' + id, price);
const sale = (ref, pi, extra = {}) => ({ userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: ref, paymentIntent: pi, ...extra });
function world(opts) {
  const DB = d1(opts), env = { DB };
  user(DB, 'u_maker'); user(DB, 'u_buyer'); game(DB, 'g1', 'u_maker');
  return { DB, env };
}

// ---- R03: the same payment applied twice --------------------------------------------------------------------------------
test('E01 (R03): one license payment applied at once by the webhook and the return page is never sent for a refund', async () => {
  for (let i = 0; i < 30; i++) {
    const { DB, env } = world({ racy: true });
    const out = await Promise.all([1, 2].map(() => grantLicense(env, S, 'u_maker', 'term', 'stripe', 'cs_same', 1000)));
    assert.deepEqual(out.sort(), ['exists', 'granted']);
    assert.equal(await grantLicense(env, S, 'u_maker', 'term', 'stripe', 'cs_same', 1000), 'exists');
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'paid'").get().n, 1);
  }
});

test('E01 (R03): two different paid license checkouts: one granted, only the other is a duplicate', async () => {
  const { env } = world({ racy: true });
  const out = await Promise.all(['cs_a', 'cs_b'].map((ref) => grantLicense(env, S, 'u_maker', 'term', 'stripe', ref, 1000)));
  assert.deepEqual(out.sort(), ['already_licensed', 'granted']);
});

test('E02 (R03): one game payment recorded twice at once is one sale, one ledger line and never an error', async () => {
  for (let i = 0; i < 20; i++) {
    const { DB, env } = world({ racy: true });
    const out = await Promise.all([1, 2].map(() => E.recordPurchase(env, S, sale('cs_1', 'pi_1'))));
    assert.deepEqual(out.sort(), [false, true]);
    assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 1);
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'sale'").get().n, 1);
    assert.equal(DB.sql.prepare("SELECT sales FROM projects WHERE id = 'g1'").get().sales, 1);
  }
});

test('E03 (R03): a refund that fails after the buyer bought again keeps one copy and both sales as they are', async () => {
  const { DB, env } = world();
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1'));
  const first = DB.sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_1'").get().id;
  assert.equal(await E.refundPurchase(env, { id: first }), true);
  await E.recordPurchase(env, S, sale('cs_2', 'pi_2'));
  // the first refund fails afterwards: restoring it would make two paid copies
  assert.equal(await E.restoreRefund(env, first), false);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM purchases WHERE status = 'paid'").get().n, 1);
  assert.equal(DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(first).status, 'refunded');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'refund_failed'").get().n, 0);
  // without a second purchase the failed refund still restores the sale
  const w = world();
  await E.recordPurchase(w.env, S, sale('cs_1', 'pi_1'));
  const id = w.DB.sql.prepare('SELECT id FROM purchases').get().id;
  await E.refundPurchase(w.env, { id });
  assert.equal(await E.restoreRefund(w.env, id), true);
});

// ---- R14: refunds move both ways -----------------------------------------------------------------------------------------
const creatorSum = (DB) => DB.sql.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = 'u_maker'").get().n;
const journalBalanced = (DB) => assert.equal(DB.sql.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal').get().n, 0);

test('E04 (R14): a £4 partial refund that succeeded and then failed gives the creator their £3.40 back', async () => {
  const { DB, env } = world();
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1'));
  assert.equal(creatorSum(DB), 850);
  await R.recordStripeRefund(env, { id: 're_1', status: 'succeeded', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_1'), 'partial');
  assert.equal(creatorSum(DB), 510);
  await R.recordStripeRefund(env, { id: 're_1', status: 'failed', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_1'), 'partial');
  assert.equal(creatorSum(DB), 850);
  assert.equal(DB.sql.prepare('SELECT refunded_cents FROM purchases').get().refunded_cents, 0);
  // replayed: nothing more moves
  assert.equal(await R.settleStripeRefunds(env, 'pi_1'), 'none');
  assert.equal(creatorSum(DB), 850);
  journalBalanced(DB);
});

test('E04 (R14): two partial refunds, one fails: only the one that stood is taken; a new refund afterwards counts again', async () => {
  const { DB, env } = world();
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1'));
  await R.recordStripeRefund(env, { id: 're_a', status: 'succeeded', amount: 200, currency: 'gbp', payment_intent: 'pi_1' });
  await R.recordStripeRefund(env, { id: 're_b', status: 'succeeded', amount: 200, currency: 'gbp', payment_intent: 'pi_1' });
  await R.settleStripeRefunds(env, 'pi_1');
  assert.equal(creatorSum(DB), 510);
  await R.recordStripeRefund(env, { id: 're_b', status: 'canceled', amount: 200, currency: 'gbp', payment_intent: 'pi_1' });
  await R.settleStripeRefunds(env, 'pi_1');
  assert.equal(creatorSum(DB), 680);
  await R.recordStripeRefund(env, { id: 're_c', status: 'succeeded', amount: 200, currency: 'gbp', payment_intent: 'pi_1' });
  await R.settleStripeRefunds(env, 'pi_1');
  assert.equal(creatorSum(DB), 510, 'the same total reached again is booked again');
  // the rest refunded in full, then that refund fails: the sale is restored to the partial refund that stood
  await R.recordStripeRefund(env, { id: 're_d', status: 'succeeded', amount: 600, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_1'), 'refunded');
  assert.equal(creatorSum(DB), 0);
  await R.recordStripeRefund(env, { id: 're_d', status: 'failed', amount: 600, currency: 'gbp', payment_intent: 'pi_1' });
  assert.equal(await R.settleStripeRefunds(env, 'pi_1'), 'restored');
  assert.equal(creatorSum(DB), 510);
  journalBalanced(DB);
});

test('E04 (R14): concurrent settles of the same failure move the share back once', async () => {
  const { DB, env } = world({ racy: true });
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1'));
  await R.recordStripeRefund(env, { id: 're_1', status: 'succeeded', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  await R.settleStripeRefunds(env, 'pi_1');
  await R.recordStripeRefund(env, { id: 're_1', status: 'failed', amount: 400, currency: 'gbp', payment_intent: 'pi_1' });
  await Promise.all(Array.from({ length: 8 }, () => R.settleStripeRefunds(env, 'pi_1')));
  assert.equal(creatorSum(DB), 850);
  journalBalanced(DB);
});

// ---- R14 / 03 P0-06: a sale's holds are written with the sale ------------------------------------------------------------
/** Makes every statement matching `re` throw while `on.fail` is true. */
function faulty(DB, re) {
  const on = { fail: true }, prepare = DB.prepare;
  DB.prepare = (q) => {
    const st = prepare(q);
    if (!re.test(q)) return st;
    const wrap = (s) => ({ ...s, bind: (...a) => wrap(s.bind(...a)), run: async () => { if (on.fail) throw new Error('injected D1 error'); return s.run(); }, first: async () => { if (on.fail) throw new Error('injected D1 error'); return s.first(); } });
    return wrap(st);
  };
  return on;
}
const saleRow = (DB) => DB.sql.prepare('SELECT risk_hold FROM purchases').get();
const ledgerHold = (DB) => DB.sql.prepare("SELECT evidence_hold FROM creator_ledger WHERE kind = 'sale'").get().evidence_hold;

test('E06 (R14): a risk check that fails leaves the sale held, and the next delivery of the payment finishes it', async () => {
  const { DB, env } = world();
  const on = faulty(DB, /buyer_account_age_h/);
  assert.equal(await E.recordPurchase(env, S, sale('cs_1', 'pi_1')), true);
  assert.equal(saleRow(DB).risk_hold, E.RISK_PENDING);
  assert.equal(ledgerHold(DB), 1, 'not payable while unchecked');
  on.fail = false;
  assert.equal(await E.recordPurchase(env, S, sale('cs_1', 'pi_1')), false, 'the same payment, not a new sale');
  assert.equal(saleRow(DB).risk_hold, null);
  assert.equal(ledgerHold(DB), 0);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 1);
});

test('E06 (R14): an amount that differs from the order is held in the sale\'s own transaction and stays held after replays', async () => {
  const { DB, env } = world();
  const on = faulty(DB, /buyer_account_age_h/);
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1', { amountMismatch: 'checkout amount 900 differs from order o1 (1000)' }));
  assert.match(saleRow(DB).risk_hold, /differs from order/);
  assert.equal(ledgerHold(DB), 1);
  on.fail = false;
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1', { amountMismatch: 'checkout amount 900 differs from order o1 (1000)' }));
  assert.match(saleRow(DB).risk_hold, /differs from order/, 'only an admin releases it');
  assert.equal(ledgerHold(DB), 1);
});

test('E06 (R14): a clean sale is payable at once after its check, as before', async () => {
  const { DB, env } = world();
  await E.recordPurchase(env, S, sale('cs_1', 'pi_1'));
  assert.equal(saleRow(DB).risk_hold, null);
  assert.equal(ledgerHold(DB), 0);
});

// ---- R19: the AI layer never treats a fault as a pass --------------------------------------------------------------------
const AI = await import('../src/ai.ts');
const { contentCheck } = await import('../src/content-check.js');
const Q = { verdict: { type: 'choice', instructions: 'x', criteria: { fine: 'ok', money: 'real-money gambling' } }, risky: { type: 'noul', instructions: 'y' } };

test('E14 (R19): a decision answer without its probabilities is not usable', () => {
  const full = { verdict: { type: 'choice', choice: 'fine', probabilities: { fine: 0.9, money: 0.1 }, confidence: 0.9 }, risky: { type: 'noul', noul: 0.1 } };
  assert.ok(AI.validAnswers(Q, full));
  assert.equal(AI.validAnswers(Q, { ...full, verdict: { type: 'choice', choice: 'money', confidence: 0.9 } }), null);
  assert.equal(AI.validAnswers(Q, { ...full, verdict: { type: 'choice', choice: 'fine', probabilities: { fine: 0.9 }, confidence: 0.9 } }), null, 'one category missing');
  assert.equal(AI.validAnswers(Q, { ...full, verdict: { type: 'choice', choice: 'fine', probabilities: { fine: 0.9, money: 1.7 }, confidence: 0.9 } }), null);
});

test('E14 (R19): when the budget table fails, no model is called', async () => {
  const { DB } = world();
  faulty(DB, /ai_usage/);
  let calls = 0;
  const env = { DB, DEPLOY_DRIVER: 'shared', AI: { run: async () => { calls++; return { answers: {} }; } } };
  assert.equal(await AI.decide(env, 'report_triage', { text: 'x' }, Q), null);
  assert.equal(calls, 0);
});

test('E14 (R19): a content review that was asked and gave no usable answer is a retry, never a pass', async () => {
  const listing = { title: 'Dice Puzzle', tagline: 'Roll and match', description: 'A puzzle with dice.' };
  const down = await contentCheck({ listing, ai: async () => null, aiRequired: true });
  assert.deepEqual([down.ok, down.category, down.retry], [false, 'review_unavailable', true]);
  // without a model at all (local runs, AI switched off) the rules decide as before
  const rules = await contentCheck({ listing, ai: null });
  assert.equal(rules.ok, true);
  // a usable answer still decides
  const fine = { verdict: { type: 'choice', choice: 'fine', probabilities: { fine: 0.95 } } };
  assert.equal((await contentCheck({ listing, ai: async () => fine, aiRequired: true })).ok, true);
});

// ---- R18: prices are GBP pence everywhere an agent or a creator reads them; migrations keep unique numbers ------------
test('R18: no agent-facing text, error or export calls a price US cents or dollars', () => {
  const files = ['src/mcp/tools.ts', 'src/projects.ts', 'src/sales.ts', 'src/error-catalog.js', 'web/src/errors.ts', 'web/src/pages/Revenue.tsx'];
  for (const f of files) {
    const src = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /US cents|美分|_usd'|= \$\d/, f);
  }
  const tools = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8');
  assert.match(tools, /price in GBP pence \(e\.g\. 499 = £4\.99\)/);
  const rev = readFileSync(new URL('../web/src/pages/Revenue.tsx', import.meta.url), 'utf8');
  assert.match(rev, /'currency', 'price', 'platform_fee', 'to_you'/, 'each order row says its own currency');
});

test('R18: migration numbers are unique from 0102 on (the three historic pairs stay as applied)', () => {
  const names = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql'));
  const by = new Map();
  for (const f of names) { const n = f.slice(0, 4); by.set(n, [...(by.get(n) || []), f]); }
  const dup = [...by].filter(([, v]) => v.length > 1).map(([n]) => n);
  assert.deepEqual(dup, ['0099', '0100', '0101'], 'wrangler records each applied file by its full name, so the old pairs are not renamed');
  assert.ok(names.every((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)));
});

test('R22: the refused admin sign-in log masks the address', () => {
  const api = readApiSources();
  const line = api.split('\n').find((l) => l.includes("event: 'admin_login_refused'"));
  assert.match(line, /email: email\.replace\(\/\^\(\.\)\[\^@\]\*\/, '\$1\*\*\*'\)/);
  assert.equal('alice@example.com'.replace(/^(.)[^@]*/, '$1***'), 'a***@example.com');
});
