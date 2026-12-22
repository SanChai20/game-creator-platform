// Ad conversion measurement (src/ads.ts, docs/ad-measurement.md): off means nothing is asked, stored or sent; a yes keeps
// the ad click and the age it was said with; the scheduled job records each conversion once from the business tables and
// sends it to Reddit in its v3 shape; 429, outages and one bad event are handled; a no or a deleted account removes it all.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const Ads = await import('../src/ads.ts');
const { putSettings } = await import('../src/settings.ts');
const { deleteAccount } = await import('../src/account.ts');
const { default: worker } = await import('../src/index.ts');

function d1() {
  const sql = new DatabaseSync(':memory:'), dir = new URL('../migrations/', import.meta.url), log = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => { assert.ok(a.length <= 100, 'D1 takes at most 100 bound values'); return stmt(q, a); },
    first: async () => { log.push(q); return sql.prepare(q).get(...args) ?? null; },
    all: async () => { log.push(q); return { results: sql.prepare(q).all(...args) }; },
    run: async () => { log.push(q); const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql, log };
}
const T = Date.now(), H = 3600_000, DAY = 24 * H, ORIGIN = 'https://hearthcade.test';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const CLICK = '7712345678901234567';

async function world({ on = true } = {}) {
  const DB = d1();
  DB.sql.exec(`INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
    ('new', 'New.Player+ad@Example.com', 'Ann', '', 'user', 'active', ${T - 2 * H}), ('old', 'old@example.com', 'Bo', '', 'user', 'active', ${T - 90 * DAY}),
    ('own', 'own@example.com', 'Cy', '', 'user', 'active', 0), ('adm', 'adm@example.com', 'Adm', '', 'admin', 'active', ${T - H})`);
  DB.sql.exec(`INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at, published_at) VALUES ('g1', 'own', 'g1', 'G1', 'live', 499, 0, 0, 1), ('g2', 'own', 'g2', 'G2', 'live', 499, 0, 0, 1)`);
  const kv = new Map();
  const env = {
    DB, SESSION_SECRET: 'test-session-secret-0123456789abcdef', PUBLIC_ORIGIN: ORIGIN, CREATOR_ORIGIN: 'https://creator.hearthcade.test', ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    DEPLOY_DRIVER: 'local', DEV_MAIL: '1', STRIPE_API_BASE: 'https://stripe.invalid', ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    FILES: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) },
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k), list: async () => ({ keys: [], list_complete: true }) },
  };
  await putSettings(env, { reddit_pixel_id: on ? 'a2_testpixel' : '' });
  if (on) env.REDDIT_CONVERSIONS_TOKEN = 'secret-token-value';
  return env;
}
const attribute = (env, user, over = {}) => Ads.saveAttribution(env, user, { click: CLICK, campaign: 'launch', source: 'reddit', landed: T - 3 * H, consent: T - 3 * H, age: 18, ...over });
const events = (env) => env.DB.sql.prepare('SELECT * FROM ad_events ORDER BY id').all().map((r) => ({ ...r }));
const buy = (env, id, over = {}) => {
  const r = { user_id: 'new', project_id: 'g1', price_cents: 499, provider: 'stripe', status: 'paid', created_at: T - H, duplicate: 0, gifted_by: null, currency: 'gbp', ...over };
  env.DB.sql.prepare('INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, duplicate, gifted_by, currency) VALUES (?, ?, ?, \'own\', ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, r.user_id, r.project_id, r.price_cents, r.provider, 'cs_' + id, r.status, r.created_at, r.duplicate, r.gifted_by, r.currency);
};
const play = (env, id, user, at, over = {}) => {
  const r = { env: 'live', kind: 'player', counted: 1, ...over };
  env.DB.sql.prepare('INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, counted) VALUES (?, \'g1\', 1, ?, ?, ?, ?, ?, ?)').run(id, r.env, user, r.kind, at, at, r.counted);
};

const realFetch = globalThis.fetch;
let calls, answer;
beforeEach(() => {
  Ads.AD_POLICY.published = true; calls = []; answer = () => new Response('{}', { status: 200 });
  globalThis.fetch = async (url, init) => { const c = { url: String(url), headers: init.headers, body: JSON.parse(init.body) }; calls.push(c); return answer(c, calls.length); };
});
afterEach(() => { globalThis.fetch = realFetch; Ads.AD_POLICY.published = false; });

const call = async (env, path, { method = 'GET', body, headers = {}, cookie, origin = ORIGIN } = {}) => {
  const res = await worker.fetch(new Request(origin + path, { method, headers: { ...(body ? { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin' } : {}), ...(cookie ? { cookie } : {}), 'cf-connecting-ip': '203.0.113.9', ...headers }, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {}, passThroughOnException() {} });
  const set = res.headers.getSetCookie();
  return { status: res.status, set, ad: set.find((c) => c.includes('gcp_ads=')), json: await res.json().catch(() => null) };
};
const jar = (setCookie) => setCookie.split(';')[0];

test('the published code ships with ad measurement off until the legal pages describe it', () => {
  const src = readFileSync(new URL('../src/ads.ts', import.meta.url), 'utf8');
  const cookies = readFileSync(new URL('../web/src/legal-text.ts', import.meta.url), 'utf8');
  const on = /AD_POLICY = \{ published: true \}/.test(src), promise = /There are no advertising, analytics or tracking cookies/.test(cookies);
  assert.notEqual(on, promise, 'AD_POLICY.published and the Cookie Policy text must change together');
});

test('off (no pixel, no token, or the policy not published): nothing is offered, stored, read or sent', async () => {
  for (const setup of ['no keys', 'no token', 'no policy']) {
    const env = await world({ on: setup !== 'no keys' });
    if (setup === 'no token') delete env.REDDIT_CONVERSIONS_TOKEN;
    if (setup === 'no policy') Ads.AD_POLICY.published = false;
    await attribute(env, 'new'); buy(env, 'p1');   // even with rows left behind from an earlier time
    env.DB.log.length = 0;
    assert.equal(await Ads.runAdEvents(env), null, setup);
    assert.ok(!env.DB.log.some((q) => /ad_|purchases|plays/.test(q)), `${setup}: no table is read`);
    const cfg = await call(env, '/api/config');
    assert.equal(cfg.json.ads_choice, false, setup);
    const yes = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: true, age_ok: true, click: CLICK } });
    assert.deepEqual([yes.json, yes.ad], [{ active: false }, undefined], setup);
    assert.deepEqual((await call(env, '/api/ads/choice')).json, { active: false });
    assert.equal(calls.length, 0, setup); assert.equal(events(env).length, 0);
    Ads.AD_POLICY.published = true;
  }
});

test('the choice: age needed, one HttpOnly cookie shared by both sites, a no keeps nothing, Global Privacy Control is a no', async () => {
  const env = await world();
  assert.deepEqual((await call(env, '/api/ads/choice')).json, { active: true, choice: null, min_age: 18 });
  const noAge = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: true, click: CLICK } });
  assert.equal(noAge.status, 400); assert.equal(noAge.ad, undefined);
  const yes = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: true, age_ok: true, click: CLICK, campaign: 'launch' } });
  assert.equal(yes.json.choice, 'yes');
  assert.match(yes.ad, /^__Secure-gcp_ads=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2419200; Secure$/);
  assert.match(Ads.adChoiceCookie({ ...env, DEPLOY_DRIVER: 'wfp' }, new Request('https://creator.hearthcade.test/'), { choice: 'no' }), /^__Secure-gcp_ads=no; Domain=\.hearthcade\.test; Path=/);
  assert.equal((await call(env, '/api/ads/choice', { cookie: jar(yes.ad) })).json.choice, 'yes');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM ad_attribution').get().n, 0, 'a visitor without an account is only in their own cookie');
  const no = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: false }, cookie: jar(yes.ad) });
  assert.match(no.ad, /gcp_ads=no;/);
  const gpc = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: true, age_ok: true, click: CLICK }, headers: { 'sec-gpc': '1' } });
  assert.match(gpc.ad, /gcp_ads=no;/);
});

test('sign-up: the agreed click travels with the emailed link to another browser, and the next account does not inherit it', async () => {
  const env = await world();
  const yes = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: true, age_ok: true, click: CLICK, campaign: 'launch' } });
  const up = await call(env, '/api/auth/signup', { method: 'POST', body: { email: 'fresh@example.org', name: 'Fresh', age_confirmed: true }, cookie: jar(yes.ad) });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  const mail = await call(env, '/api/dev/mail', {});
  const link = JSON.stringify(mail.json).match(/verify\?token=([\w-]+)/)[1];
  const done = await call(env, '/api/auth/signup/confirm', { method: 'POST', body: { token: link } });   // no ad cookie here
  assert.equal(done.json.created, true, JSON.stringify(done.json));
  const row = env.DB.sql.prepare('SELECT a.* FROM ad_attribution a JOIN users u ON u.id = a.user_id WHERE u.email = ?').get('fresh@example.org');
  assert.deepEqual([row.click_id, row.utm_campaign, row.consent_age], [CLICK, 'launch', 18]);
  // the same browser: the account takes the click, the cookie keeps only the yes
  const c = await Ads.attachAdClick(env, new Request(ORIGIN + '/', { headers: { cookie: jar(yes.ad) } }), 'new');
  assert.match(c, /gcp_ads=yes;/);
  assert.equal(await Ads.attachAdClick(env, new Request(ORIGIN + '/', { headers: { cookie: jar(c) } }), 'old'), null);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM ad_attribution WHERE user_id = 'old'").get().n, 0);
  // someone who did not agree leaves nothing
  const plain = await call(env, '/api/auth/signup', { method: 'POST', body: { email: 'plain@example.org', name: 'Plain', age_confirmed: true } });
  assert.equal(plain.status, 200);
  assert.equal(env.DB.sql.prepare("SELECT ad FROM signup_links WHERE email = 'plain@example.org'").get().ad, null);
});

test('a broken ad table never stops a sign-in', async () => {
  const env = await world();
  env.DB.sql.exec('DROP TABLE ad_attribution');
  const real = console.error; console.error = () => {};
  try {
    const ad = Ads.adChoiceCookie(env, new Request(ORIGIN), { choice: 'yes', ad: { click: CLICK, landed: T, consent: T, age: 18 } });
    assert.equal(await Ads.attachAdClick(env, new Request(ORIGIN + '/', { headers: { cookie: jar(ad) } }), 'new'), null);
  } finally { console.error = real; }
});

test('recording: only what happened after the click, once, for people who agreed', async () => {
  const env = await world();
  await attribute(env, 'new'); await attribute(env, 'old'); await attribute(env, 'adm');
  play(env, 'pl1', 'new', T - 90 * 60_000); play(env, 'pl2', 'new', T - H);
  play(env, 'pl3', 'old', T - 40 * DAY); play(env, 'pl4', 'old', T - H);              // not a first play
  play(env, 'pl5', 'own', T - H);                                                      // no ad click
  env.DB.sql.exec(`INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at, published_at) VALUES ('g3', 'new', 'g3', 'G3', 'live', 0, 0, 0, ${T - H})`);
  buy(env, 'paid'); buy(env, 'before', { project_id: 'g2', created_at: T - 4 * H });
  buy(env, 'gift', { user_id: 'own', gifted_by: 'old', price_cents: 900 });            // the friend who paid
  buy(env, 'dup', { user_id: 'old', duplicate: 1, status: 'refunded' }); buy(env, 'key', { user_id: 'old', provider: 'key', price_cents: 0 });
  env.DB.sql.exec(`INSERT INTO payments (id, user_id, kind, amount_cents, currency, provider, provider_ref, status, created_at) VALUES ('lic', 'new', 'creator_fee', 1000, 'gbp', 'stripe', 'cs_lic', 'paid', ${T - H}), ('prize', 'new', 'creator_fee', 0, 'gbp', 'jam_prize', 'j1', 'paid', ${T - H})`);
  await Ads.collectAdEvents(env, T); await Ads.collectAdEvents(env, T + 60_000);
  assert.deepEqual(events(env).map((e) => [e.id, e.user_id, e.value_pence, e.utm_campaign]), [
    ['reddit:first_play:new', 'new', null, 'launch'], ['reddit:first_publish:new', 'new', null, 'launch'],
    ['reddit:purchase:gift', 'old', 900, 'launch'], ['reddit:purchase:lic', 'new', 1000, 'launch'], ['reddit:purchase:paid', 'new', 499, 'launch'],
    ['reddit:sign_up:new', 'new', null, 'launch'],
  ]);
});

test('sending: the v3 request, value in pounds, hashed email in Reddit\'s canonical form, nothing else about the person', async () => {
  assert.equal(sha(Ads.redditEmail('Al.ice$+Apple@Example.Com')), '798730f4ebe7e5e3faadc1745101ebc181574ef65ae5127213a617d8ca209fa1', "Reddit's own published example");
  const env = await world(); await attribute(env, 'new'); buy(env, 'paid');
  assert.deepEqual(await Ads.runAdEvents(env, T), { recorded: 2, sent: 2, dead: 0, waiting: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ads-api.reddit.com/api/v3/pixels/a2_testpixel/conversion_events');
  assert.equal(calls[0].headers.authorization, 'Bearer secret-token-value');
  assert.equal(calls[0].body.data.test_id, undefined);
  const p = calls[0].body.data.events.find((e) => e.type.tracking_type === 'PURCHASE');
  assert.deepEqual(p, {
    event_at: T - H, action_source: 'WEBSITE', event_source_url: ORIGIN + '/', type: { tracking_type: 'PURCHASE' }, click_id: CLICK,
    user: { email: sha('newplayer@example.com') }, metadata: { conversion_id: sha('reddit:purchase:paid'), value: 4.99, currency: 'GBP', item_count: 1 },
  });
  assert.doesNotMatch(JSON.stringify(calls[0].body), /@example|Ann|"new"/i);
  assert.ok(events(env).every((e) => e.status === 'sent' && e.click_id === ''), 'the click ID goes once it is no longer needed');
  assert.deepEqual(await Ads.runAdEvents(env, T + 10 * 60_000), { recorded: 0, sent: 0, dead: 0, waiting: 0 });
  assert.equal(calls.length, 1, 'never sent twice');
});

test('refunded before it was sent, too old, or the account closed: skipped', async () => {
  const env = await world(); await attribute(env, 'new'); buy(env, 'paid');
  await Ads.collectAdEvents(env, T);
  env.DB.sql.exec("UPDATE purchases SET status = 'refunded' WHERE id = 'paid'");
  const keys = { pixel: 'p', token: 't' };
  assert.deepEqual(await Ads.sendAdEvents(env, keys, T), { sent: 1, dead: 0, waiting: 0 });
  assert.equal(events(env).find((e) => e.kind === 'purchase').status, 'skipped');
  buy(env, 'late', { project_id: 'g2' }); await Ads.collectAdEvents(env, T);
  await Ads.sendAdEvents(env, keys, T + 7 * DAY);
  assert.equal(events(env).find((e) => e.ref === 'late').error, 'too old to send');
  env.DB.sql.exec("UPDATE ad_events SET status = 'pending', next_at = 0 WHERE kind = 'sign_up'; UPDATE users SET status = 'suspended' WHERE id = 'new'");
  await Ads.sendAdEvents(env, keys, T);
  assert.equal(events(env).find((e) => e.kind === 'sign_up').status, 'skipped');
  assert.equal(calls.length, 1);
});

test('429 waits as long as Reddit asks, an outage backs off and ends dead, and neither throws', async () => {
  const env = await world(); await attribute(env, 'new');
  answer = () => new Response('slow down', { status: 429, headers: { 'retry-after': '1800' } });
  assert.deepEqual(await Ads.runAdEvents(env, T), { recorded: 1, sent: 0, dead: 0, waiting: 1 });
  let e = events(env)[0]; assert.deepEqual([e.status, e.attempts, e.next_at], ['pending', 0, T + 1800_000]);
  await Ads.runAdEvents(env, T + 600_000); assert.equal(calls.length, 1, 'not asked again before then');
  answer = () => { throw new Error('connection reset'); };
  let t = T + 1800_000, n = 0;
  while (events(env)[0].status === 'pending' && n++ < 20) { await Ads.runAdEvents(env, t); t = Math.max(t + 1, events(env)[0].next_at); }
  e = events(env)[0]; assert.deepEqual([e.status, n], ['dead', 8]);
});

test('a refused token puts everything back and fails the job, without the token in the error', async () => {
  const env = await world(); await attribute(env, 'new'); buy(env, 'paid');
  answer = () => new Response('bad token secret-token-value', { status: 401 });
  await assert.rejects(Ads.runAdEvents(env, T), (e) => /conversion token/.test(e.message) && !/secret-token-value/.test(e.message));
  assert.ok(events(env).every((e) => e.status === 'pending' && e.next_at === T + H && !/secret-token-value/.test(e.error)));
});

test('one bad event in a batch is set aside and the rest go', async () => {
  const env = await world(); await attribute(env, 'new');
  for (let i = 0; i < 9; i++) env.DB.sql.exec(`INSERT INTO payments (id, user_id, kind, amount_cents, currency, provider, provider_ref, status, created_at) VALUES ('l${i}', 'new', 'creator_fee', ${1000 + i}, 'gbp', 'stripe', 'c${i}', 'paid', ${T - H})`);
  answer = (c) => c.body.data.events.some((x) => x.metadata.value === 10.04) ? new Response('invalid', { status: 400 }) : new Response('{}');
  assert.deepEqual(await Ads.runAdEvents(env, T), { recorded: 10, sent: 9, dead: 1, waiting: 0 });
  assert.equal(events(env).find((e) => e.status === 'dead').ref, 'l4');
});

test('a run that died while sending is picked up again after its lease', async () => {
  const env = await world(); await attribute(env, 'new'); await Ads.collectAdEvents(env, T);
  env.DB.sql.exec(`UPDATE ad_events SET status = 'sending', next_at = ${T + 1000}`);
  assert.equal((await Ads.runAdEvents(env, T)).sent, 0);
  assert.equal((await Ads.runAdEvents(env, T + 2000)).sent, 1);
});

test('taking the yes back, deleting the account and the daily cleanup remove what was kept', async () => {
  const env = await world(); await attribute(env, 'new'); await attribute(env, 'old', { landed: T - 29 * DAY });
  await Ads.collectAdEvents(env, T);
  await env.DB.batch(Ads.adCleanupStmts(env.DB, T));
  assert.deepEqual(env.DB.sql.prepare('SELECT user_id FROM ad_attribution').all().map((r) => r.user_id), ['new']);
  const { insertedCookie } = await signedIn(env, 'new');
  const no = await call(env, '/api/ads/choice', { method: 'POST', body: { allow: false }, cookie: insertedCookie });
  assert.equal(no.json.choice, 'no');
  assert.equal(events(env).length + env.DB.sql.prepare('SELECT COUNT(*) AS n FROM ad_attribution').get().n, 0);
  await attribute(env, 'new'); await Ads.collectAdEvents(env, T);
  const real = console.error; console.error = () => {};
  try { await deleteAccount(env, 'new'); } finally { console.error = real; }
  assert.equal(events(env).length + env.DB.sql.prepare('SELECT COUNT(*) AS n FROM ad_attribution').get().n, 0);
});
async function signedIn(env, userId) {
  const { createSessionCookies } = await import('../src/auth.ts');
  const c = await createSessionCookies(env, new Request(ORIGIN + '/'), userId, 'email', 'play');
  return { insertedCookie: jar(c[0]) };
}

test('admin: the test event is made up and carries the test ID; the report takes refunds off the revenue', async () => {
  const env = await world(); Ads.AD_POLICY.published = false;   // a test needs only the keys
  assert.deepEqual(await Ads.sendTestEvent(env, 't2_abc'), { ok: true, status: 200, detail: '' });
  assert.equal(calls[0].body.data.test_id, 't2_abc'); assert.equal(calls[0].body.data.events.length, 1);
  assert.equal(calls[0].body.data.events[0].user.email, sha('test@example.com'));
  Ads.AD_POLICY.published = true;
  await attribute(env, 'new'); buy(env, 'a'); buy(env, 'b', { project_id: 'g2', price_cents: 1000 });
  await Ads.runAdEvents(env, T); env.DB.sql.exec("UPDATE purchases SET status = 'refunded' WHERE id = 'b'");
  const r = await Ads.adsReport(env, T);
  assert.deepEqual([r.on, r.pixel, r.token, r.policy], [true, true, true, true]);
  assert.deepEqual({ ...r.campaigns[0] }, { campaign: 'launch', sign_ups: 1, first_plays: 0, first_publishes: 0, purchases: 2, revenue_pence: 499 });
  assert.equal(JSON.stringify(r).includes('secret-token-value'), false);
});
