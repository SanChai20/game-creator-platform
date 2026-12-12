// External audit at main acd110b (2026-12-12, documents 00–08): its regression cases E01–E15 (06-HearthCade-Evidence)
// as automated assertions, each next to the work order it belongs to (07, R01–R23). Real migrations, in-memory SQLite,
// a racy D1 for the concurrent cases (every statement first yields for a random moment, a batch is one transaction),
// no network: Stripe and Wise are never called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const { grantLicense } = await import('../src/license.ts');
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
