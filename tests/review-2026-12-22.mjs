// Review 2026-12-22, finding 2: a takedown withdrawn as wrong stops its refunds and gives back what it took.
// Over the real modules and every migration (tests/audit-harness.mjs); no network: fetch throws, Stripe is a local stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { load, d1 } from './audit-harness.mjs';

globalThis.fetch = async (u) => { throw new Error('no network in tests: ' + String(u?.url || u).slice(0, 80)); };
console.warn = () => {}; console.error = () => {};
const say = console.log; console.log = (...a) => { if (!/^\[dev mail\]|^money alert/.test(String(a[0]))) say(...a); };

const E = await load('src/earnings.ts'), R = await load('src/refunds.ts');
const RA = await load('src/risk-admin.ts'), TD = await load('src/takedown.ts');
const { admin } = await load('src/routes/admin.ts');
const { SETTING_DEFS, putSettings } = await load('src/settings.ts');
const { Hono } = await import('hono');
const S = { ...Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v])), usd_prices_confirmed: true, min_paid_price_cents: 100, paid_games_enabled: true };
const DAY = 86400000, T = Date.now();

async function world() {
  const DB = d1();
  DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES
    ('u_maker','m@x.test','Maker','','user','active',0,NULL),('u_admin','a@x.test','Admin','','admin','active',0,1);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, next_version, created_at, updated_at) VALUES ('g1','u_maker','g1','Game One','live',1000,3,4,0,0);`);
  const env = { DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test', SESSION_SECRET: 'sec_review_1222_123456', DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' };
  await putSettings(env, S);
  return { env, sql: DB.sql };
}
async function buy(env, pi, ageDays, o = {}) {
  const sql = env.DB.sql, user = 'u_' + pi, project = o.project || 'g1', owner = o.owner || 'u_maker';
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 0)").run(user, user + '@x.test');
  await E.recordPurchase(env, S, { userId: user, projectId: project, ownerId: owner, title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_' + pi, paymentIntent: pi });
  const { id } = sql.prepare('SELECT id FROM purchases WHERE payment_intent = ?').get(pi), t = T - ageDays * DAY;
  sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(t, id);
  return id;
}
const pay = { async refund(pi, pid) { return { id: 're_' + pid, status: 'succeeded', amount: 1000, currency: 'usd' }; } };
const noPay = { async refund() { throw new Error('nothing should be refunded'); } };
const game = (sql) => sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
const sale = (sql, id) => sql.prepare('SELECT * FROM purchases WHERE id = ?').get(id);
const act = (env, b, who = 'u_maker') => RA.riskAction(env, S, 'u_admin', who, b);
const finding = async (env, category, g = 'g1', who = 'u_maker') => (await act(env, { action: 'finding', finding: 'content_first', game: g, category, note: 'does not match' }, who), env.DB.sql.prepare('SELECT id FROM risk_findings WHERE game_id = ? ORDER BY rowid DESC').get(g).id);
const withdraw = (env, ref, who) => act(env, { action: 'withdraw_finding', finding: ref, note: 'the wrong game' }, who);
const drain = async (env, p = pay) => { for (let i = 0; i < 4; i++) await R.removalRefunds(env, p); };

async function adminPatch(env, body) {
  env.DB.sql.prepare("INSERT OR IGNORE INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_admin', ?, ?, ?, ?, 'admin')").run(createHash('sha256').update('tok').digest('hex'), Date.now(), Date.now() + DAY, Date.now(), Date.now());
  const o = 'https://admin.hearthcade.com', app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: 'u_admin', name: 'A', role: 'admin', totp_enabled_at: 1 }); c.set('sites', { admin: o, play: o, creator: o, split: true }); c.set('site', 'admin'); c.set('origin', o); c.set('reqOrigin', o); await next(); });
  app.route('/api/admin', admin); app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  const r = await app.request(o + '/api/admin/games/g1', { method: 'PATCH', body: JSON.stringify(body), headers: { cookie: '__Host-gcp_admin=tok', 'content-type': 'application/json' } }, env);
  return { status: r.status, body: await r.json() };
}

// ---- 2: a takedown that was wrong ----------------------------------------------------------------------------------

for (const category of ['misleading', 'infringing']) {
  test(`a withdrawn finding (${category}) undoes its takedown: no buyer is refunded, the version may go live again`, async () => {
    const { env, sql } = await world();
    const ids = [await buy(env, 'pi_old', 90), await buy(env, 'pi_a', 20), await buy(env, 'pi_b', 10)];
    const ref = await finding(env, category);
    assert.equal(game(sql).removal_refunds, 1);
    await withdraw(env, ref);
    const g = game(sql);
    assert.deepEqual([g.status, g.removal_refunds, g.takedown_category, g.takedown_finding_ref, g.violation_version, g.removed_reason], ['offline', 0, null, null, null, null]);
    await drain(env, noPay);
    for (const id of ids) assert.equal(sale(sql, id).status, 'paid');
    await withdraw(env, ref);   // sent again: nothing more
    assert.equal(game(sql).status, 'offline');
  });
}

test('a finding withdrawn while its refunds are being sent stops them at once', async () => {
  const { env, sql } = await world(), ids = [];
  for (let i = 0; i < 5; i++) ids.push(await buy(env, 'pi_' + i, 10 + i));
  const ref = await finding(env, 'infringing');
  let sent = 0;
  await R.removalRefunds(env, { async refund(pi, pid) { if (++sent === 1) await withdraw(env, ref); return pay.refund(pi, pid); } });
  assert.equal(sent, 1);
  assert.equal(ids.filter((id) => sale(sql, id).status === 'paid').length, 4);
});

test('withdrawing a finding leaves the decisions it did not cause: an earlier blocked version, a later takedown, a separate removal', async () => {
  { const { env, sql } = await world();
    sql.exec("UPDATE projects SET violation_version = 2 WHERE id = 'g1'");
    await withdraw(env, await finding(env, 'broken'));
    assert.equal(game(sql).violation_version, 2, 'the version blocked before stays blocked'); }
  { const { env, sql } = await world();
    const ref = await finding(env, 'misleading');
    await TD.takedownGame(env, game(sql), 'fraud', 'does not boot', 'admin');
    await withdraw(env, ref);
    assert.deepEqual([game(sql).status, game(sql).takedown_category, game(sql).removal_refunds], ['removed', 'fraud', 1]); }
  { const { env, sql } = await world();
    const ref = await finding(env, 'misleading');
    await TD.markRemoved(env, 'g1', 'Removed at its creator\'s request', 0);
    await withdraw(env, ref);
    assert.equal(game(sql).status, 'removed'); }
  { const { env, sql } = await world();   // a category corrected on the same version, then found wrong
    await TD.takedownGame(env, game(sql), 'broken', 'x', 'admin');
    await TD.takedownGame(env, game(sql), 'misleading', 'x', 'admin');
    assert.equal((await adminPatch(env, { action: 'restore' })).status, 200);
    assert.equal(game(sql).violation_version, null); }
});

test('the admin restore works on a game taken offline, and refuses a state it does nothing for', async () => {
  const { env, sql } = await world();
  const id = await buy(env, 'pi_a', 20);
  let r = await adminPatch(env, { action: 'restore' });
  assert.deepEqual([r.status, r.body.code], [409, 'conflict'], 'a live game');
  await TD.takedownGame(env, game(sql), 'misleading', 'the wrong game', 'admin');
  r = await adminPatch(env, { action: 'restore', reason: 'wrong game' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([game(sql).status, game(sql).takedown_category, game(sql).violation_version], ['offline', null, null]);
  await drain(env, noPay);
  assert.equal(sale(sql, id).status, 'paid');
  await finding(env, 'misleading');
  r = await adminPatch(env, { action: 'restore' });
  assert.equal(r.status, 409, 'the finding stands: a fixed version is needed');
  assert.equal(game(sql).removal_refunds, 1, 'and its refunds go on');
  r = await adminPatch(env, { action: 'restore', finding_wrong: true, reason: 'the wrong game' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([game(sql).status, game(sql).removal_refunds, game(sql).violation_version], ['offline', 0, null]);
});

test('Game Jam prizes a wrong takedown took come back; prizes revoked for another reason do not', async () => {
  const { env, sql } = await world();
  sql.exec(`INSERT INTO jams (id, slug, title, theme, starts_at, ends_at, voting_ends_at, host_id, created_at) VALUES ('j1','j1','J','',0,1,2,'u_admin',0);`);
  const cols = sql.prepare("SELECT name, type, dflt_value AS d FROM pragma_table_info('jam_awards') WHERE \"notnull\" = 1").all().filter((c) => c.d == null).map((c) => c.name);
  const award = (id, slot, status, extra = {}) => {
    const v = { id, jam_id: 'j1', project_id: 'g1', user_id: 'u_maker', prize_id: 'p_' + slot, slot_key: slot, rank: 1, kind: 'license_term', status, amount_cents: 0, created_at: 1, updated_at: 1, ...extra };
    for (const c of cols) if (!(c in v)) v[c] = 0;
    const known = new Set(sql.prepare("SELECT name FROM pragma_table_info('jam_awards')").all().map((c) => c.name)), ks = Object.keys(v).filter((k) => known.has(k));
    sql.exec('PRAGMA foreign_keys = OFF');
    sql.prepare(`INSERT INTO jam_awards (${ks.join(',')}) VALUES (${ks.map(() => '?').join(',')})`).run(...ks.map((k) => v[k]));
  };
  award('aw_pending', 'a', 'pending'); award('aw_done', 'b', 'fulfilled', { fulfilled_at: 5 }); award('aw_other', 'c', 'revoked', { revoked_at: 7, revoked_reason: 'pass_unused' });
  const status = () => Object.fromEntries(sql.prepare('SELECT id, status FROM jam_awards').all().map((r) => [r.id, r.status]));
  const ref = await finding(env, 'fraud');
  assert.deepEqual(status(), { aw_pending: 'revoked', aw_done: 'revoked', aw_other: 'revoked' });
  // a prize the takedown took was given to the next entry since: it stays there
  award('aw_cash', 'd', 'revoked', { kind: 'cash', amount_cents: 20000, revoked_at: game(sql).takedown_at, revoked_reason: 'x' });
  award('aw_next', 'd', 'awaiting_claim', { kind: 'cash', amount_cents: 20000, project_id: 'g2', user_id: 'u_next', passed_from: 'aw_cash' });
  await withdraw(env, ref);
  assert.deepEqual(status(), { aw_pending: 'pending', aw_done: 'pending', aw_other: 'revoked', aw_cash: 'revoked', aw_next: 'awaiting_claim' }, 'the awards job grants them again');
});
