// PR-1D Player/Social/UX/Legal Closures acceptance & regression tests:
// - 0142_legal_reviews_playtests.sql schema (signup_links.age_confirmed_at, users.age_confirmed_at) & playtests_one_open index
// - /auth/signup enforces age_confirmed: true (400 age_confirmed_required), stores signup_links.age_confirmed_at,
//   and copies it to users.age_confirmed_at on /auth/signup/confirm
// - trials.ts: beginTrial flushes unclosed prior trial session before checking balance, enforces deleted_abuse_hashes
//   (403 abuse_blocked, 409 deleted_account_cooldown), and src/index.ts runs daily trial_launches cleanup
// - playtests.js & /playtests/:code(/play): byCode/inviteView/GET return age/mature, 18+ requires confirm_mature: true (428),
//   duplicate open playtest fails 409 playtest_open_exists
// - bundles.js: gifted_by unlocks immediately (settled_owned), <24h self-purchase exposes unlocks_at until window closes
// - gifts.ts: askForGift rejects creator (400 own_game), giftDelivered honors requestId, giftOverview surfaces order_id,
//   dispute_open_at, 'disputed' status, and game.age/mature
// - jams.js: listJams passes who?.id ?? null, vote rejects project_members & requires counted = 1, entriesOf filters
//   inactive owners / hidden_at / age >= 18 and active voters
// - social-rules.js: deleteAccountStmts deletes blocks in both directions & lists filter deleted/blocked users
// - challenges.js: ensureDaily & ensureWeekly idempotency
// - routes/api.ts: coupon_holds not leaked when openCheckout / Stripe fails or on concurrent checkout_opening
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { api } = await import('../src/routes/api.ts');
const { abuseHash } = await import('../src/account.ts');
const { beginTrial } = await import('../src/trials.ts');
const { getSettings, putSettings, SETTING_DEFS } = await import('../src/settings.ts');
const { byCode, inviteView, openPlaytest, join, closePlaytest } = await import('../src/playtests.js');
const { bundleDiscount, bundlesOf, bundleView } = await import('../src/bundles.js');
const { askForGift, giftDelivered, giftOverview } = await import('../src/gifts.ts');
const { bySlug, entriesOf, hostJam, listJams, submit, vote } = await import('../src/jams.js');
const R = await import('../src/social-rules.js');
const { dayOf, ensureDaily, ensureWeekly } = await import('../src/challenges.js');
const { createDiscount } = await import('../src/coupons.js');
const { recordPurchase } = await import('../src/earnings.ts');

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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };
const EXEC_CTX = { waitUntil() {}, passThroughOnException() {} };
const DAY = 86400_000;

function mountApi(env, user = null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', user);
    c.set('sites', SITES);
    c.set('site', 'play');
    c.set('origin', SITES.play);
    c.set('reqOrigin', SITES.play);
    await next();
  });
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (method, path, body, headers = {}) => {
    const res = await app.request(
      SITES.play + '/api' + path,
      {
        method,
        headers: { 'cf-connecting-ip': '198.51.100.77', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      env,
      EXEC_CTX,
    );
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };
}

test('0142_legal_reviews_playtests.sql schema & playtests_one_open unique index', () => {
  const DB = d1();
  const cols = (t) => DB.sql.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name);
  assert.ok(cols('signup_links').includes('age_confirmed_at'));
  assert.ok(cols('users').includes('age_confirmed_at'));

  const idx = DB.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'playtests_one_open'").get();
  assert.ok(idx, 'playtests_one_open unique index exists');

  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u1', 'u1@x.test', 'U1', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('p1', 'u1', 'p1', 'P1', 'draft', 1, 1)").run();
  DB.sql.prepare("INSERT INTO playtests (id, project_id, version, code, title, questions, seats, status, created_at, closes_at) VALUES ('pt1', 'p1', 1, 'code000001', 'R1', '[]', 5, 'open', 1, 9e15)").run();
  assert.throws(
    () => DB.sql.prepare("INSERT INTO playtests (id, project_id, version, code, title, questions, seats, status, created_at, closes_at) VALUES ('pt2', 'p1', 1, 'code000002', 'R2', '[]', 5, 'open', 2, 9e15)").run(),
    /UNIQUE/,
  );
  // Closed playtest + open playtest is permitted by partial index
  DB.sql.prepare("INSERT INTO playtests (id, project_id, version, code, title, questions, seats, status, created_at, closes_at) VALUES ('pt3', 'p1', 1, 'code000003', 'R3', '[]', 5, 'closed', 2, 9e15)").run();
});

test('/auth/signup requires age_confirmed: true, stores signup_links.age_confirmed_at, and copies to users.age_confirmed_at on confirm', async () => {
  const DB = d1();
  const secret = 'x'.repeat(40);
  const env = { DB, SESSION_SECRET: 'sec-signup', PUBLIC_ORIGIN: SITES.play, TEST_MAIL_TOKEN: secret };
  const call = mountApi(env);

  for (const bad of [undefined, false, 'true', 1]) {
    const r = await call('POST', '/auth/signup', { email: 'kid@example.com', name: 'PlayerOne', ...(bad !== undefined ? { age_confirmed: bad } : {}) }, { 'x-test-mail': secret });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'age_confirmed_required');
  }

  const ok = await call('POST', '/auth/signup', { email: 'adult-check@example.com', name: 'PlayerOne', age_confirmed: true }, { 'x-test-mail': secret });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.test_token);

  const linkRow = DB.sql.prepare("SELECT age_confirmed_at FROM signup_links WHERE email = 'adult-check@example.com'").get();
  assert.ok(typeof linkRow.age_confirmed_at === 'number' && linkRow.age_confirmed_at > 0);

  const confirm = await call('POST', '/auth/signup/confirm', { token: ok.body.test_token });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.created, true);

  const userRow = DB.sql.prepare("SELECT age_confirmed_at FROM users WHERE email = 'adult-check@example.com'").get();
  assert.equal(userRow.age_confirmed_at, linkRow.age_confirmed_at);
});

test('trials.ts: beginTrial flushes unclosed prior session, enforces deleted_abuse_hashes, and daily trial_launches cleanup works', async () => {
  const DB = d1();
  const T = Date.now();
  const env = { DB, SESSION_SECRET: 'sec-trials' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES ('u_t1', 'trial1@gmail.com', 'T1', '', 'active', 1, 1), ('u_ban', 'banned@gmail.com', 'Ban', '', 'active', 1, 1), ('u_cool', 'cool@gmail.com', 'Cool', '', 'active', 1, 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, trial_minutes, created_at, updated_at) VALUES ('g_t', 'u_ban', 'g-t', 'GT', 'live', 1, 500, 1, 1, 1)").run();
  const proj = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_t'").get();

  // 1) Unclosed prior trial play session that ran out its trial_until must be flushed before checking remaining balance
  const st1 = await beginTrial(env, proj, S, 'u_t1', { launchKey: 'lk_first_11', playId: 'ps_first_1', now: T });
  assert.equal(st1.over, false);
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, closed) VALUES ('ps_first_1', 'g_t', 1, 'live', 'u_t1', 'player', ?, ?, 1, ?, 0)").run(T, T, T + 60_000);

  // Even after trial_until expired, before PR-1D an unclosed play hadn't settled remaining seconds into trials
  await assert.rejects(
    beginTrial(env, proj, S, 'u_t1', { launchKey: 'lk_second_2', playId: 'ps_second_2', now: T + 120_000 }),
    (e) => e.status === 402 && e.code === 'trial_over',
  );
  assert.equal(DB.sql.prepare("SELECT closed FROM plays WHERE id = 'ps_first_1'").get().closed, 1);

  // 2) deleted_abuse_hashes: ban_flag => 403 abuse_blocked; recent deletion => 409 deleted_account_cooldown; >30d => allowed
  const hBan = await abuseHash(env, 'email', 'banned@gmail.com');
  const hCool = await abuseHash(env, 'email', 'cool@gmail.com');
  DB.sql.prepare("INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES ('email', ?, ?, 0, 1)").run(hBan, T - 90 * DAY);
  DB.sql.prepare("INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, refunds_30d, ban_flag) VALUES ('email', ?, ?, 0, 0)").run(hCool, T - 5 * DAY);

  await assert.rejects(beginTrial(env, proj, S, 'u_ban', { now: T }), (e) => e.status === 403 && e.code === 'abuse_blocked');
  await assert.rejects(beginTrial(env, proj, S, 'u_cool', { now: T }), (e) => e.status === 409 && e.code === 'deleted_account_cooldown');

  DB.sql.prepare("UPDATE deleted_abuse_hashes SET deleted_at = ? WHERE hash = ?").run(T - 31 * DAY, hCool);
  const allowed = await beginTrial(env, proj, S, 'u_cool', { now: T });
  assert.equal(allowed.over, false);

  // 3) Daily trial_launches cleanup removes rows older than 7 days & expired, keeping recent rows
  const idxSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idxSrc, /DELETE FROM trial_launches WHERE started_at < \? AND trial_until < \?/);
  DB.sql.prepare("INSERT INTO trial_launches (project_id, user_id, launch_key, play_id, version, remaining_seconds, started_at, trial_until) VALUES ('g_t', 'u_cool', 'lk_old_11111', 'pl_old', 1, 30, ?, ?), ('g_t', 'u_cool', 'lk_new_11111', 'pl_new', 1, 30, ?, ?)").run(
    T - 8 * DAY, T - 8 * DAY + 30_000,
    T - 2 * DAY, T - 2 * DAY + 30_000,
  );
  await DB.prepare('DELETE FROM trial_launches WHERE started_at < ? AND trial_until < ?').bind(T - 7 * DAY, T).run();
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM trial_launches WHERE launch_key = 'lk_old_11111'").get().n, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM trial_launches WHERE launch_key = 'lk_new_11111'").get().n, 1);
});

test('playtests.js & /playtests/:code/play: age/mature exposure, 18+ confirm_mature gate (428), and 409 playtest_open_exists', async () => {
  const DB = d1();
  const T = Date.now();
  const env = { DB, DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: SITES.play, SESSION_SECRET: 'sec-pt' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_own', 'o@x.test', 'Owner', '', 'active', 1), ('u_tst', 't@x.test', 'Tester', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, preview_version, age, mature, created_at, updated_at) VALUES ('gpt12345', 'u_own', 'adult-pt', 'Adult PT', 'draft', 1, 18, 'violence', 1, 1)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, created_at) VALUES ('gpt12345', 1, 'verified', ?, 1)").run(
    JSON.stringify({ meta: { rating: { age: 18 }, meta: { content: { violence: 'graphic', blood: true, sexual: 'none', adult_themes: false } } } }),
  );
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'gpt12345'").get();

  const opened = await openPlaytest(DB, p, { title: 'Beta 1', seats: 5, days: 3 }, T);
  // Duplicate open playtest fails 409 playtest_open_exists
  await assert.rejects(openPlaytest(DB, p, { title: 'Beta 2' }, T), (e) => e.status === 409 && e.code === 'playtest_open_exists');

  // Even if pre-check is bypassed concurrently, DB unique index playtests_one_open maps to 409 playtest_open_exists
  const realPrepare = DB.prepare;
  let skippedPrecheck = false;
  DB.prepare = (q) => {
    if (!skippedPrecheck && q.includes("SELECT 1 AS x FROM playtests WHERE project_id = ? AND status = 'open'")) {
      skippedPrecheck = true;
      return { bind: () => ({ first: async () => null }) };
    }
    return realPrepare(q);
  };
  await assert.rejects(openPlaytest(DB, p, { title: 'Race' }, T), (e) => e.status === 409 && e.code === 'playtest_open_exists');
  DB.prepare = realPrepare;

  const pt = await byCode(DB, opened.code);
  assert.equal(pt.age, 18);
  assert.deepEqual(pt.mature, ['violence']);
  const iv = await inviteView(DB, pt, 'u_tst', T);
  assert.equal(iv.game.age, 18);
  assert.deepEqual(iv.game.mature, ['violence']);

  await join(DB, pt, 'u_tst', T);

  const testerUser = DB.sql.prepare("SELECT * FROM users WHERE id = 'u_tst'").get();
  const call = mountApi(env, testerUser);

  const getRes = await call('GET', `/playtests/${opened.code}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.game.age, 18);
  assert.deepEqual(getRes.body.game.mature, ['violence']);

  const unconfirmed = await call('POST', `/playtests/${opened.code}/play`, {});
  assert.equal(unconfirmed.status, 428);
  assert.equal(unconfirmed.body.code, 'mature_confirm');

  const confirmed = await call('POST', `/playtests/${opened.code}/play`, { confirm_mature: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.match(confirmed.body.url, /gcp_t=/);

  await closePlaytest(DB, 'gpt12345', opened.id, T + 10);
});

test('bundles.js: gifted_by unlocks immediately (settled_owned) while <24h self-purchase exposes unlocks_at', async () => {
  const DB = d1();
  const T = 2_000_000_000_000;
  const WINDOW = 24 * 3600_000;
  const settledBefore = T - WINDOW;
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_c', 'c@x.test', 'Creator', '', 'active', 1), ('u_self', 's@x.test', 'Self', '', 'active', 1), ('u_gift', 'g@x.test', 'Gifted', '', 'active', 1), ('u_giver', 'gv@x.test', 'Giver', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('ga', 'u_c', 'ga', 'Game A', 'live', 1, 1000, 1, 1), ('gb', 'u_c', 'gb', 'Game B', 'live', 1, 800, 1, 1)").run();
  DB.sql.prepare("INSERT INTO bundles (id, owner_id, slug, title, description, percent_off, created_at, updated_at) VALUES ('b1', 'u_c', 'duo', 'Duo', '', 25, 1, 1)").run();
  DB.sql.prepare("INSERT INTO bundle_games (bundle_id, project_id, position) VALUES ('b1', 'ga', 0), ('b1', 'gb', 1)").run();

  const boughtAt = T - 2 * 3600_000; // 2 hours ago (< 24h)
  DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('p_self', 'u_self', 'ga', 'u_c', 1000, 100, 900, 'stripe', 'cs_s', 'paid', ?)").run(boughtAt);
  DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, gifted_by, status, created_at) VALUES ('p_gift', 'u_gift', 'ga', 'u_c', 1000, 100, 900, 'stripe', 'cs_g', 'u_giver', 'paid', ?)").run(boughtAt);

  // Self-purchase within 24h: not settled yet, exposes unlocks_at = boughtAt + WINDOW
  assert.equal(await bundleDiscount(DB, 'gb', 'u_self', settledBefore), null);
  const selfBundles = await bundlesOf(DB, 'gb', 'u_self', settledBefore, T);
  assert.equal(selfBundles[0].owned, 1);
  assert.equal(selfBundles[0].settled_owned, 0);
  assert.equal(selfBundles[0].applies, false);
  assert.equal(selfBundles[0].unlocks_at, boughtAt + WINDOW);

  const plain = (p, pct) => (pct ? Math.round(p.price_cents * (100 - pct) / 100) : p.price_cents);
  const selfView = await bundleView(DB, 'duo', 'u_self', plain, settledBefore, T);
  assert.equal(selfView.owned, 1);
  assert.equal(selfView.settled_owned, 0);
  assert.equal(selfView.unlocks_at, boughtAt + WINDOW);

  // Gifted copy: settles immediately with no 24h wait
  assert.equal((await bundleDiscount(DB, 'gb', 'u_gift', settledBefore)).percent_off, 25);
  const giftBundles = await bundlesOf(DB, 'gb', 'u_gift', settledBefore, T);
  assert.equal(giftBundles[0].owned, 1);
  assert.equal(giftBundles[0].settled_owned, 1);
  assert.equal(giftBundles[0].applies, true);
  assert.equal(giftBundles[0].unlocks_at, null);

  const giftView = await bundleView(DB, 'duo', 'u_gift', plain, settledBefore, T);
  assert.equal(giftView.settled_owned, 1);
  assert.equal(giftView.unlocks_at, null);
});

test('gifts.ts: askForGift rejects creator (400 own_game), giftDelivered honors requestId, giftOverview surfaces order_id/dispute/age/mature', async () => {
  const DB = d1();
  const T = Date.now();
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: SITES.play };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'active', 1), ('u_ana', 'a@x.test', 'Ana', '', 'active', 1), ('u_ben', 'b@x.test', 'Ben', '', 'active', 1), ('u_cy', 'c@x.test', 'Cy', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, age, mature, created_at, updated_at) VALUES ('g1', 'u_maker', 'star', 'Star', 'live', 1000, 18, 'sexual,violence', 1, 1)").run();
  for (const [a, b] of [['u_ana', 'u_maker'], ['u_ana', 'u_ben'], ['u_ana', 'u_cy']]) {
    DB.sql.prepare('INSERT INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, 0), (?, ?, 0)').run(a, b, b, a);
  }
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();

  await assert.rejects(askForGift(env, S, 'u_ana', 'u_maker', p), (e) => e.status === 400 && e.code === 'own_game');

  const rBen = await askForGift(env, S, 'u_ana', 'u_ben', p, 'please');
  const rCy = await askForGift(env, S, 'u_ana', 'u_cy', p, 'or cy');

  const ovBefore = await giftOverview(env, 'u_ben', T);
  assert.equal(ovBefore.incoming[0].game.age, 18);
  assert.deepEqual(ovBefore.incoming[0].game.mature, ['sexual', 'violence']);

  await recordPurchase(env, S, {
    userId: 'u_ana', projectId: 'g1', ownerId: 'u_maker', title: 'Star',
    priceCents: 1000, provider: 'stripe', providerRef: 'cs_g1', paymentIntent: 'pi_g1',
    giftedBy: 'u_ben', orderId: 'ord_gift_123',
  });
  const pur = DB.sql.prepare("SELECT id FROM purchases WHERE provider_ref = 'cs_g1'").get();
  await giftDelivered(env, { purchaseId: pur.id, giver: 'u_ben', recipient: 'u_ana', project: p, requestId: rBen.request.id });

  assert.equal(DB.sql.prepare('SELECT status, purchase_id FROM gift_requests WHERE id = ?').get(rBen.request.id).status, 'gifted');
  assert.equal(DB.sql.prepare('SELECT status FROM gift_requests WHERE id = ?').get(rCy.request.id).status, 'closed');

  // Dispute opened while purchase.status is still 'paid' -> giftOverview surfaces status: 'disputed', dispute_open_at, order_id
  DB.sql.prepare("UPDATE purchases SET dispute_open_at = ? WHERE id = ?").run(T, pur.id);
  const ovRec = await giftOverview(env, 'u_ana', T);
  const ovSent = await giftOverview(env, 'u_ben', T);
  assert.equal(ovRec.received[0].order_id, 'ord_gift_123');
  assert.equal(ovRec.received[0].status, 'disputed');
  assert.equal(ovRec.received[0].dispute_open_at, T);
  assert.equal(ovSent.sent[0].order_id, 'ord_gift_123');
  assert.equal(ovSent.sent[0].status, 'disputed');
  assert.equal(ovSent.sent[0].dispute_open_at, T);
});

test('jams.js: listJams passes who?.id ?? null, vote rejects project_members & uncounted plays, entriesOf enforces active/visible/<18', async () => {
  const DB = d1();
  const T = 1_800_000_000_000, H = 3600_000, D = 86400_000;
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at, email_verified_at) VALUES ('u_host', 'h@x', 'Host', '', 'active', 1, 1, 1), ('u_c1', 'c1@x', 'C1', '', 'active', 1, 1, 1), ('u_c2', 'c2@x', 'C2', '', 'active', 1, 1, 1), ('u_mem', 'm@x', 'Mem', '', 'active', 0, 1, 1), ('u_v1', 'v1@x', 'V1', '', 'active', 0, 1, 1), ('u_v2', 'v2@x', 'V2', '', 'suspended', 0, 1, 1)").run();
  const addGame = (id, owner, extra = {}) => DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, age, hidden_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'live', 1, ?, ?, ?, ?, ?)").run(id, owner, id, id, T + H, extra.age ?? null, extra.hidden_at ?? null, T + H, T + H);
  addGame('g_ok', 'u_c1');
  addGame('g_hidden', 'u_c1');
  addGame('g_adult', 'u_c1');
  addGame('g_delowner', 'u_c2');
  DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g_ok', 'u_mem', 'write', 'u_c1', 1, 1)").run();

  const created = await hostJam(DB, 'u_host', { title: 'Spring Jam', theme: 'Secret Theme', starts_at: T, ends_at: T + 2 * D, voting_ends_at: T + 4 * D, criteria: ['Fun'], non_monetary_pledge: true }, T - D);
  const j = await bySlug(DB, created.slug);

  // listJams passes who?.id ?? null so host sees hidden theme before starts_at, others see null
  const hostList = await listJams(DB, T - H, { id: 'u_host', role: 'user', lang: 'en' });
  const otherList = await listJams(DB, T - H, { id: 'u_v1', role: 'user', lang: 'en' });
  assert.equal(hostList.current[0].theme, 'Secret Theme');
  assert.equal(otherList.current[0].theme, null);

  for (const gid of ['g_ok', 'g_hidden', 'g_adult']) await submit(DB, j, 'u_c1', DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get(gid), T + H);
  await submit(DB, j, 'u_c2', DB.sql.prepare('SELECT * FROM projects WHERE id = ?').get('g_delowner'), T + H);

  // Post-entry moderation/suspension
  DB.sql.prepare("UPDATE projects SET hidden_at = ? WHERE id = 'g_hidden'").run(T + H);
  DB.sql.prepare("UPDATE projects SET age = 18 WHERE id = 'g_adult'").run();
  DB.sql.prepare("UPDATE users SET status = 'suspended' WHERE id = 'u_c2'").run();

  const V = T + 3 * D;
  // Member with counted = 1 is blocked as own_entry
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, counted) VALUES ('pm', 'g_ok', 1, 'live', 'u_mem', 'player', ?, ?, 1)").run(V, V);
  await assert.rejects(vote(DB, j, 'u_mem', 'g_ok', { Fun: 5 }, V), (e) => e.status === 403 && e.code === 'own_entry');

  // Uncounted play (counted = 0) cannot vote; counted = 1 succeeds
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, counted) VALUES ('pv1', 'g_ok', 1, 'live', 'u_v1', 'player', ?, ?, 0)").run(V, V);
  await assert.rejects(vote(DB, j, 'u_v1', 'g_ok', { Fun: 5 }, V), (e) => e.status === 403 && e.code === 'not_played');
  DB.sql.prepare("UPDATE plays SET counted = 1 WHERE id = 'pv1'").run();
  await vote(DB, j, 'u_v1', 'g_ok', { Fun: 5 }, V);

  // Suspended voter excluded from entriesOf voters count; hidden/18+/suspended-owner entries excluded
  DB.sql.prepare("INSERT INTO jam_votes (jam_id, project_id, voter_id, criterion, score, at) VALUES (?, 'g_ok', 'u_v2', 'Fun', 1, ?)").run(j.id, V);
  const entries = await entriesOf(DB, j, 'u_v1', V);
  assert.deepEqual(entries.map((e) => e.game.id), ['g_ok']);
  assert.equal(entries[0].voters, 1);

  // Frozen results phase also excludes suspended voter from AVG(score) (scores & overall), matching active voters = 1
  DB.sql.prepare("UPDATE jams SET results_status = 'frozen', results_frozen_at = ? WHERE id = ?").run(T + 4 * D, j.id);
  const jFrozen = await bySlug(DB, created.slug);
  const results = await entriesOf(DB, jFrozen, null, T + 5 * D);
  assert.equal(results.length, 1);
  assert.equal(results[0].voters, 1);
  assert.deepEqual(results[0].scores, { Fun: 5 });
  assert.equal(results[0].overall, 5);
});

test('social-rules.js: deleteAccountStmts deletes blocks in both directions & lists filter deleted/blocked users', async () => {
  const DB = d1();
  for (const id of ['u_a', 'u_b', 'u_c']) {
    DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES (?, ?, ?, '', 'active', 0)").run(id, id + '@x.test', id);
    await R.ensureProfile(DB, { id, name: id });
  }
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G1', 'live', 0, 0, 0)").run();

  await R.sendRequest(DB, 'u_a', 'u_b');
  await R.acceptRequest(DB, 'u_b', 'u_a');
  await R.createInvite(DB, { from: 'u_a', to: 'u_b', project: 'g1', online: 'online' });

  // Block in both directions: u_a blocks u_c, and u_b blocks u_a
  await R.block(DB, 'u_a', 'u_c');
  await R.block(DB, 'u_b', 'u_a');

  // If u_c is marked deleted before listBlocked, listBlocked/listBlockedPage omit deleted users
  DB.sql.prepare("UPDATE users SET status = 'deleted' WHERE id = 'u_c'").run();
  assert.deepEqual(await R.listBlocked(DB, 'u_a'), []);
  assert.deepEqual(await R.listBlockedPage(DB, 'u_a'), { blocked: [], total: 0 });

  // Deleting u_a removes blocks where u_a is user_id OR blocked_id
  for (const s of R.deleteAccountStmts(DB, 'u_a')) await s.run();
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM blocks WHERE user_id = 'u_a' OR blocked_id = 'u_a'").get().n, 0);
});

test('challenges.js: ensureDaily & ensureWeekly idempotency (and scheduled in src/index.ts)', async () => {
  const DB = d1();
  const T = Date.parse('2027-03-10T12:00:00Z'), D = 86400_000;
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_c', 'c@x', 'Maker', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, plays, created_at, updated_at) VALUES ('g1', 'u_c', 'g1', 'G1', 'live', 1, 0, 100, 1, 1), ('g2', 'u_c', 'g2', 'G2', 'live', 1, 0, 50, 1, 1)").run();
  DB.sql.prepare("INSERT INTO boards (project_id, board, asc, created_at, server_only) VALUES ('g1', 'default', 0, 1, 1)").run();
  for (let i = 0; i < 5; i++) DB.sql.prepare("INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES ('g1', 'default', ?, 'p', ?, ?)").run('u' + i, i, T - D);
  DB.sql.prepare("INSERT INTO game_daily (project_id, day, seconds) VALUES ('g2', ?, 60000)").run(dayOf(T - 7 * D));

  const w1 = await ensureWeekly(DB, T);
  const w2 = await ensureWeekly(DB, T + 3600_000);
  assert.deepEqual(w1, w2);

  const d1_ = await ensureDaily(DB, T);
  const d2_ = await ensureDaily(DB, T + 3600_000);
  assert.deepEqual(d1_, d2_);

  const idxSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idxSrc, /ensureWeeklyChallenge\(env\.DB\);\s*await ensureDailyChallenge\(env\.DB\)/);
});

test('routes/api.ts: coupon_holds released on openCheckout/Stripe failure and preserved on concurrent checkout_opening', async () => {
  const DB = d1();
  const T = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at) VALUES ('u_own', 'o@x.test', 'Owner', '', 'active', 1), ('u_buy', 'b@x.test', 'Buyer', '', 'active', 1)").run();
  DB.sql.prepare("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, tax_form_ref, tax_status, currency, submitted_at, updated_at) VALUES ('u_own', 'Owner Name', 'individual', 'GB', 'W-8BEN', 'tf_1', 'received', 'GBP', 1, 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at) VALUES ('g_cp', 'u_own', 'cp-game', 'CP Game', 'live', 1, 1000, 1, 1)").run();
  const game = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_cp'").get();
  const cp = await createDiscount(DB, game, { code: 'SAVE25', percent_off: 25, max_uses: 5, days: 7 }, T);

  const buyer = DB.sql.prepare("SELECT * FROM users WHERE id = 'u_buy'").get();

  // 1) Stripe failure (payments_unavailable / 503 or Stripe 500) must release the coupon hold immediately
  const failEnv = { DB, PUBLIC_ORIGIN: SITES.play, SESSION_SECRET: 'sec-cp' };
  await putSettings(failEnv, { gbp_prices_confirmed: true, min_paid_price_cents: 50 });
  await getSettings(failEnv, true);
  const callFail = mountApi(failEnv, buyer);
  const rFail = await callFail('POST', '/games/cp-game/buy', { coupon: 'SAVE25', consent: true });
  assert.equal(rFail.status, 503, JSON.stringify(rFail.body));
  assert.equal(rFail.body.code, 'payments_unavailable');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ? AND user_id = 'u_buy'").get(cp.id).n, 0);

  // 2) Concurrent checkout_opening (409) must NOT delete the in-flight buyer's hold
  DB.sql.prepare("INSERT INTO coupon_holds (coupon_id, user_id, expires_at, session_id) VALUES (?, 'u_buy', ?, NULL)").run(cp.id, T + 3600_000);
  DB.sql.prepare("INSERT INTO job_locks (name, holder, expires_at) VALUES ('checkout:u_buy:game:g_cp:u_buy', 'other_req', ?)").run(T + 60_000);
  const rBusy = await callFail('POST', '/games/cp-game/buy', { coupon: 'SAVE25', consent: true });
  assert.equal(rBusy.status, 409);
  assert.equal(rBusy.body.code, 'checkout_opening');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ? AND user_id = 'u_buy' AND session_id IS NULL").get(cp.id).n, 1);

  // 3) Concurrent pre-slot failure (e.g. consent: false -> 400 consent_required before acquire) must NOT delete the in-flight buyer's hold
  const rNoConsent = await callFail('POST', '/games/cp-game/buy', { coupon: 'SAVE25', consent: false });
  assert.equal(rNoConsent.status, 400);
  assert.equal(rNoConsent.body.code, 'consent_required');
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM coupon_holds WHERE coupon_id = ? AND user_id = 'u_buy' AND session_id IS NULL").get(cp.id).n, 1);
});

test('trials.ts: retrying a closed launchKey after trial is exhausted fails 402 trial_over', async () => {
  const DB = d1();
  const T = Date.now();
  const env = { DB, SESSION_SECRET: 'sec-tr-retry' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES ('u_own', 'o@x', 'O', '', 'active', 1, 1), ('u_tr', 'tr@x', 'TR', '', 'active', 1, 1)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, trial_minutes, created_at, updated_at) VALUES ('g_tr', 'u_own', 'g-tr', 'GTR', 'live', 1, 500, 1, 1, 1)").run();
  const proj = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_tr'").get();

  const s1 = await beginTrial(env, proj, S, 'u_tr', { launchKey: 'lk_tab1_1111', playId: 'ps_tab1', now: T });
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, closed) VALUES ('ps_tab1', 'g_tr', 1, 'live', 'u_tr', 'player', ?, ?, 1, ?, 0)").run(T, T, s1.trial_until);

  const s2 = await beginTrial(env, proj, S, 'u_tr', { launchKey: 'lk_tab2_2222', playId: 'ps_tab2', now: T + 10_000 });
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, trial, trial_until, closed) VALUES ('ps_tab2', 'g_tr', 1, 'live', 'u_tr', 'player', ?, ?, 1, ?, 0)").run(T + 10_000, T + 10_000, s2.trial_until);

  await assert.rejects(
    beginTrial(env, proj, S, 'u_tr', { launchKey: 'lk_tab1_1111', now: T + 45_000 }),
    (e) => e.status === 402 && e.code === 'trial_over',
  );
});
