// Integration tests for Wave 2 Jam Prizes API routes (src/routes/api.ts, src/routes/admin.ts),
// Phase 1B promo_holds checkout/slow-pay/expiry/blocked-refund lifecycle, term->lifetime license checkout,
// /api/me has_earnings, dual-pool payouts, admin official jam/judge/jury/freeze/award routes, and Cron wiring.
// Real migrations, in-memory SQLite, stubbed Stripe/Wise HTTP fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

const { Hono } = await import('hono');
const { api, processStripeEvent } = await import('../src/routes/api.ts');
const { admin } = await import('../src/routes/admin.ts');
const { withLicense } = await import('../src/license.ts');
const { runJamJudgeTick, runJamAwardsTick, bindPassToProject } = await import('../src/jam-prizes.ts');
const { SLOW_PAY_HOLD_MS } = await import('../src/coupons.js');
const { seedFixtureCreator, bindRecipient } = await import('../src/payouts.ts');
const { mockWise } = await import('../src/wise.ts');
const { getSettings, putSettings } = await import('../src/settings.ts');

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

const SITES = { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: 'hearthcade.com' };

function makeStripeMock() {
  let seq = 0;
  const sessions = new Map();
  const createdPayloads = [];
  const refunds = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname === 'api.stripe.com') {
      const method = (init.method || 'GET').toUpperCase();
      const rawBody = typeof init.body === 'string' ? init.body : '';
      const params = Object.fromEntries(new URLSearchParams(rawBody));
      if (method === 'POST' && u.pathname === '/v1/checkout/sessions') {
        const id = `cs_test_${++seq}`;
        const unitAmount = Number(params['line_items[0][price_data][unit_amount]'] || 0);
        const expiresAt = params.expires_at ? Number(params.expires_at) : null;
        const metadata = {};
        for (const [k, v] of Object.entries(params)) {
          const m = /^metadata\[([^\]]+)\]$/.exec(k);
          if (m) metadata[m[1]] = v;
        }
        const sess = { id, url: `https://checkout.stripe.test/${id}`, status: 'open', payment_status: 'unpaid', amount_subtotal: unitAmount, amount_total: unitAmount, currency: 'gbp', expires_at: expiresAt, metadata };
        sessions.set(id, sess);
        createdPayloads.push({ id, unitAmount, expiresAt, metadata, params });
        return Response.json(sess);
      }
      const getMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(u.pathname);
      if (method === 'GET' && getMatch) {
        const s = sessions.get(decodeURIComponent(getMatch[1]));
        if (!s) return Response.json({ error: { message: 'not found' } }, { status: 404 });
        return Response.json(s);
      }
      if (method === 'POST' && u.pathname === '/v1/refunds') {
        const ref = { id: `re_test_${refunds.length + 1}`, payment_intent: params.payment_intent, amount: Number(params.amount || 0) || 1000, currency: 'gbp', status: 'succeeded' };
        refunds.push(ref);
        return Response.json(ref);
      }
    }
    if (u.hostname === 'api.sandbox.transferwise.tech') {
      if (u.pathname.includes('/quotes')) {
        const body = JSON.parse(String(init.body || '{}'));
        const amt = Number(body.sourceAmount || 150);
        return Response.json({
          id: `qt_${++seq}`,
          sourceCurrency: 'GBP',
          targetCurrency: body.targetCurrency || 'GBP',
          sourceAmount: amt,
          rate: 1,
          expirationTime: new Date(Date.now() + 30 * 60_000).toISOString(),
          paymentOptions: [{ payIn: 'BALANCE', payOut: 'BANK_TRANSFER', disabled: false, fee: { total: 0.5 }, sourceAmount: amt, targetAmount: amt - 0.5 }],
        });
      }
      return Response.json({});
    }
    return Response.json({});
  };
  return { sessions, createdPayloads, refunds, fetchFn };
}

async function createHarness() {
  const DB = d1();
  const mock = makeStripeMock();
  globalThis.fetch = mock.fetchFn;
  const env = {
    DB,
    SESSION_SECRET: 'test-session-secret',
    STRIPE_API_BASE: 'https://api.stripe.com',
    STRIPE_SECRET_KEY: 'sk_test_123',
    WISE_API_BASE: 'https://api.sandbox.transferwise.tech',
    WISE_API_TOKEN: 'wise_tok',
    WISE_PROFILE_ID: '12345',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    DEPLOY_DRIVER: 'local',
    DEV_MAIL: '1',
  };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  // Reset module-level settings cache cleanly against this fresh in-memory DB
  await getSettings(env, true);
  const setSettings = (patch) => putSettings(env, patch);

  let activeUserId = null;
  let activeSite = 'play';
  const app = new Hono();
  app.use('*', async (c, next) => {
    const uid = c.req.header('x-test-user') || activeUserId;
    const site = c.req.header('x-test-site') || activeSite;
    if (uid) {
      const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
      if (row) c.set('user', withLicense(row));
    }
    c.set('sites', SITES);
    c.set('site', site);
    c.set('origin', SITES[site] || SITES.play);
    c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api/admin', admin);
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));

  const addUser = (id, opts = {}) => {
    const t = opts.created_at ?? (Date.now() - 30 * 86400_000);
    q(
      `INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, creator_until, created_at, email_verified_at, totp_enabled_at)
       VALUES (?, ?, ?, '', ?, 'active', ?, ?, ?, ?, ?, ?)`,
      id,
      opts.email ?? `${id}@test.example`,
      opts.name ?? id,
      opts.role ?? 'user',
      opts.creator ?? 0,
      opts.creator_plan ?? null,
      opts.creator_until ?? null,
      t,
      opts.email_verified_at === undefined ? t : opts.email_verified_at,
      opts.totp_enabled_at ?? null,
    );
  };

  const addSession = (userId, token, opts = {}) => {
    const t = Date.now();
    const id = createHash('sha256').update(token).digest('hex');
    const site = opts.site === 'admin' ? 'admin' : 'app';
    q(
      'INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      userId,
      t,
      t + 86400_000,
      opts.mfaAt ?? null,
      opts.confirmedAt ?? null,
      site,
    );
    return site === 'admin' ? `__Host-gcp_admin=${token}` : `__Secure-gcp_session=${token}`;
  };

  const addGame = (id, ownerId, opts = {}) => {
    const t = opts.created_at ?? Date.now();
    q(
      `INSERT INTO projects (id, owner_id, slug, title, tagline, status, shelf, price_cents, live_version, published_at, open_implementation, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Tagline', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerId,
      opts.slug ?? id,
      opts.title ?? `Game ${id}`,
      opts.status ?? 'live',
      opts.shelf ?? 'main',
      opts.price_cents ?? 0,
      opts.live_version ?? 1,
      opts.published_at ?? t,
      opts.open_implementation ?? 0,
      t,
      t,
    );
    q(
      `INSERT OR IGNORE INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, created_at)
       VALUES (?, ?, '', '{}', 1, 100, '[]', 'verified', '', ?)`,
      id,
      opts.live_version ?? 1,
      t,
    );
  };

  const execCtx = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };
  const call = async (method, path, { user = null, site = 'play', body, cookie, headers = {} } = {}) => {
    const base = site === 'admin' ? SITES.admin : SITES.play;
    const h = { ...headers };
    if (user) h['x-test-user'] = user;
    h['x-test-site'] = site;
    if (cookie) h.cookie = cookie;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await app.request(base + '/api' + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, env, execCtx);
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  return { DB, env, mock, q, setSettings, addUser, addSession, addGame, call };
}

test('GET /api/me returns has_earnings for ledger/payout/cash_gbp award & has_jam_pass for free pass', async () => {
  const h = await createHarness();
  const past = Date.now() - 86400_000;
  h.addUser('u_plain');
  h.addUser('u_expired', { creator: 1, creator_plan: 'term', creator_until: past });
  h.addUser('u_winner', { creator: 0 });
  h.addUser('u_pass', { creator: 0 });
  h.addUser('u_admin', { role: 'admin', creator: 1, creator_plan: 'lifetime' });

  // Ledger row for expired-license creator
  h.q("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_expired', 'sale', 850, 'pur_1', 'sale', 0, 1, 'gbp', 'sale:pur_1')");

  // Official jam + cash_gbp award for unlicensed winner + free pass for u_pass
  const nowMs = Date.now();
  h.q("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, allow_free_entry, judging_mode, created_at) VALUES ('j1', 'winter-jam', 'u_admin', 'jam', 'Winter', 'Ice', '[\"Fun\"]', ?, ?, ?, 1, 'active', 1, 'jury', ?)", nowMs - 1000, nowMs + 86400_000, nowMs + 2 * 86400_000, nowMs - 2000);
  h.addGame('g_win', 'u_winner');
  h.q("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('p_cash', 'j1', 'first', 'overall', 'creator', 1, 1, 'cash_gbp', '{\"en\":\"1st Place\"}', 25000, '{}', ?)", nowMs);
  h.q("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, created_at, updated_at) VALUES ('aw_1', 'j1', 'p_cash', 'g_win', 'u_winner', 'creator', 1, 'cash_gbp', 25000, 'awaiting_claim', ?, ?)", nowMs, nowMs);
  h.q("INSERT INTO jam_publish_passes (id, jam_id, user_id, status, issued_at, expires_at) VALUES ('jpp_1', 'j1', 'u_pass', 'issued', ?, ?)", nowMs, nowMs + 86400_000);

  assert.equal((await h.call('GET', '/me', { user: 'u_plain' })).body.user.has_earnings, false);
  const expMe = (await h.call('GET', '/me', { user: 'u_expired' })).body.user;
  assert.equal(expMe.creator, false);
  assert.equal(expMe.has_earnings, true);
  const winMe = (await h.call('GET', '/me', { user: 'u_winner' })).body.user;
  assert.equal(winMe.creator, false);
  assert.equal(winMe.has_earnings, true);
  const passMe = (await h.call('GET', '/me', { user: 'u_pass' })).body.user;
  assert.equal(passMe.has_jam_pass, true);
  assert.equal(passMe.makes_games, true);
  // Once submitted (status = 'consumed') on an active unfrozen official jam, has_jam_pass stays true; once frozen, false
  h.q("UPDATE jam_publish_passes SET status = 'consumed', expires_at = ? WHERE id = 'jpp_1'", nowMs - 1000);
  assert.equal((await h.call('GET', '/me', { user: 'u_pass' })).body.user.has_jam_pass, true);
  h.q("UPDATE jams SET results_status = 'frozen' WHERE id = 'j1'");
  assert.equal((await h.call('GET', '/me', { user: 'u_pass' })).body.user.has_jam_pass, false);
});

test('POST /api/console/projects/:id/online uses currentLicense (not raw users.creator) for paid games & allows free games', async () => {
  const h = await createHarness();
  const past = Date.now() - 86400_000;
  await h.setSettings({ creator_fee_required: true });
  // Owner has expired term license (raw users.creator = 1, creator_until in the past!)
  h.addUser('u_owner', { creator: 1, creator_plan: 'term', creator_until: past });
  h.addUser('u_collab', { creator: 0 });
  h.addGame('g_off_paid', 'u_owner', { status: 'offline', price_cents: 499 });
  h.addGame('g_off_free', 'u_owner', { status: 'offline', price_cents: 0 });
  h.q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_off_paid', 'u_collab', 'member', '{\"publish\":true}', 'u_owner', 1, 1)");
  h.q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_off_free', 'u_collab', 'member', '{\"publish\":true}', 'u_owner', 1, 1)");

  const r1 = await h.call('POST', '/console/projects/g_off_paid/online', { user: 'u_collab' });
  assert.equal(r1.status, 403);
  assert.equal(r1.body.code, 'license_required');
  assert.match(r1.body.error, /creator license/i);

  // Free games are open without a creator license (#658)
  const rFree = await h.call('POST', '/console/projects/g_off_free/online', { user: 'u_collab' });
  assert.notEqual(rFree.body?.code, 'license_required');
});

test('POST /api/billing/license permits active term -> lifetime upgrade while blocking duplicate term or lifetime', async () => {
  const h = await createHarness();
  const future = Date.now() + 180 * 86400_000;
  await h.setSettings({ gbp_prices_confirmed: true, license_term_cents: 1000, license_lifetime_cents: 5000 });
  h.addUser('u_term', { creator: 1, creator_plan: 'term', creator_until: future });
  h.addUser('u_life', { creator: 1, creator_plan: 'lifetime' });

  // Active term requesting term -> 409 already
  const dupTerm = await h.call('POST', '/billing/license', { user: 'u_term', body: { plan: 'term', declaration: { individual: true, country: 'GB', truthful: true } } });
  assert.equal(dupTerm.status, 409);
  assert.equal(dupTerm.body.code, 'already');

  // Active term upgrading to lifetime -> 200 Stripe checkout URL at £50 (5000p)
  const upg = await h.call('POST', '/billing/license', { user: 'u_term', body: { plan: 'lifetime', declaration: { individual: true, country: 'GB', truthful: true } } });
  assert.equal(upg.status, 200);
  assert.ok(upg.body.url.includes('checkout.stripe.test'));
  assert.equal(h.mock.createdPayloads.at(-1).unitAmount, 5000);

  // Active lifetime requesting lifetime -> 409 already
  const dupLife = await h.call('POST', '/billing/license', { user: 'u_life', body: { plan: 'lifetime', declaration: { individual: true, country: 'GB', truthful: true } } });
  assert.equal(dupLife.status, 409);
  assert.equal(dupLife.body.code, 'already');
});

test('Public Jam API: pledge, PATCH, free pass + deleted-abuse check, collab vs official-prize submit/withdraw, report, vote & badges', async () => {
  const h = await createHarness();
  const nowMs = Date.now();
  const H = 3600_000, D = 86400_000;
  h.addUser('u_admin', { role: 'admin', creator: 1, creator_plan: 'lifetime' });
  h.addUser('u_host', { creator: 1, creator_plan: 'lifetime' });
  h.addUser('u_owner', { creator: 0 });
  h.addUser('u_collab', { creator: 0 });
  h.addUser('u_abuser', { email: 'abuser@test.example', creator: 0 });
  h.addUser('u_voter', { creator: 0 });
  h.addGame('g_free', 'u_owner', { price_cents: 0, created_at: nowMs + 100 });
  h.q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_free', 'u_collab', 'member', '{\"publish\":true}', 'u_owner', 1, 1)");

  // 1) Community jam requires non_monetary_pledge: true and rejects official options
  const noPledge = await h.call('POST', '/jams', { user: 'u_host', body: { title: 'Fun Jam', theme: 'Space', starts_at: nowMs, ends_at: nowMs + 2 * D, voting_ends_at: nowMs + 4 * D } });
  assert.equal(noPledge.status, 400);
  assert.equal(noPledge.body.code, 'pledge_required');

  const commJam = await h.call('POST', '/jams', { user: 'u_host', body: { title: 'Fun Jam', theme: 'Space', starts_at: nowMs, ends_at: nowMs + 2 * D, voting_ends_at: nowMs + 4 * D, non_monetary_pledge: true } });
  assert.equal(commJam.status, 200);
  assert.ok(commJam.body.id && commJam.body.slug);

  // PATCH community jam by host succeeds, non-host gets 403
  assert.equal((await h.call('PATCH', `/jams/${commJam.body.slug}`, { user: 'u_owner', body: { title: 'Hijack' } })).status, 403);
  const patched = await h.call('PATCH', `/jams/${commJam.body.slug}`, { user: 'u_host', body: { title: 'Fun Jam Updated' } });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.jam.title, 'Fun Jam Updated');

  // Collab with publish CAN submit and withdraw in community jam
  const commEnter = await h.call('POST', `/jams/${commJam.body.slug}/entries`, { user: 'u_collab', body: { project: 'g_free' } });
  assert.equal(commEnter.status, 200);
  assert.equal(commEnter.body.entered, true);
  const commWithdraw = await h.call('DELETE', `/jams/${commJam.body.slug}/entries/g_free`, { user: 'u_collab' });
  assert.equal(commWithdraw.status, 200);
  assert.equal(commWithdraw.body.entered, false);

  // Report jam & dedupe
  const rep1 = await h.call('POST', `/jams/${commJam.body.slug}/report`, { user: 'u_voter', body: { reason: 'monetary_prize', detail: 'Promised gift card in external link' } });
  assert.equal(rep1.status, 200);
  assert.equal(rep1.body.ok, true);
  const rep2 = await h.call('POST', `/jams/${commJam.body.slug}/report`, { user: 'u_voter', body: { reason: 'monetary_prize', detail: 'dup' } });
  assert.equal(rep2.body.already, true);

  // 2) Official jam with free entry pass + player critic badge + creator badge
  const offJam = await h.call('POST', '/jams', {
    user: 'u_admin',
    body: {
      title: 'Official Spring Jam',
      theme: 'Growth',
      starts_at: nowMs - 1000,
      ends_at: nowMs + 2 * D,
      voting_ends_at: nowMs + 5 * D,
      allow_free_entry: true,
      judging_mode: 'community',
      audit_hours: 0,
      min_play_seconds: 30,
      criteria: ['Fun'],
    },
  });
  assert.equal(offJam.status, 200);
  const jid = offJam.body.id;
  const slug = offJam.body.slug;
  // Add a creator badge + a 13+ player critic badge (min 1 voted game, 30s)
  h.q("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pr_top', ?, 'top1', 'overall', 'creator', 1, 1, 'badge', '{\"en\":\"Champion\"}', 0, '{}', ?)", jid, nowMs);
  h.q("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pr_critic', ?, 'critic_1', 'player', 'player', 1, 1, 'badge', '{\"en\":\"Jam Critic\"}', 0, '{\"min_games\":1,\"min_seconds_per_game\":30}', ?)", jid, nowMs);

  // GET /jams/featured returns 0-entry official jam with prizes
  const feat = await h.call('GET', '/jams/featured');
  assert.equal(feat.status, 200);
  assert.equal(feat.body.jam.slug, slug);
  assert.equal(feat.body.prizes.length, 2);

  // Pass issuance: requires age_18_confirmed: true
  assert.equal((await h.call('POST', `/jams/${slug}/pass`, { user: 'u_owner', body: { age_18_confirmed: false } })).status, 403);

  // checkDeletedAbuse blocks recently deleted email hash
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(h.env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('deleted-abuse:email:abuser@test.example'));
  const hash = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  h.q("INSERT INTO deleted_abuse_hashes (kind, hash, deleted_at, ban_flag) VALUES ('email', ?, ?, 0)", hash, nowMs - D);
  const abused = await h.call('POST', `/jams/${slug}/pass`, { user: 'u_abuser', body: { age_18_confirmed: true } });
  assert.equal(abused.status, 409);
  assert.equal(abused.body.code, 'deleted_account_cooldown');

  // Owner gets free pass, binds to g_free
  const passRes = await h.call('POST', `/jams/${slug}/pass`, { user: 'u_owner', body: { age_18_confirmed: true } });
  assert.equal(passRes.status, 200);
  assert.equal(passRes.body.pass.status, 'issued');
  await bindPassToProject(h.env, passRes.body.pass.id, 'u_owner', 'g_free', nowMs);

  // Collab blocked with 403 owner_only on official prize jam
  const collabBlocked = await h.call('POST', `/jams/${slug}/entries`, { user: 'u_collab', body: { project: 'g_free' } });
  assert.equal(collabBlocked.status, 403);
  assert.equal(collabBlocked.body.code, 'owner_only');

  // Owner submits -> pass transitions 'bound' -> 'consumed'
  const ownerEnter = await h.call('POST', `/jams/${slug}/entries`, { user: 'u_owner', body: { project: 'g_free' } });
  assert.equal(ownerEnter.status, 200);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_publish_passes WHERE id = ?').get(passRes.body.pass.id).status, 'consumed');

  // GET /jams/:slug returns prizes, badges, frozen_snapshot (null), my_pass, owner_only, free_entry_only
  const detail = await h.call('GET', `/jams/${slug}`, { user: 'u_owner' });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.prizes.length, 2);
  assert.equal(detail.body.frozen_snapshot, null);
  assert.equal(detail.body.my_pass.status, 'consumed');
  assert.equal(detail.body.owner_only, true);
  assert.equal(detail.body.free_entry_only, true);

  // Move jam into voting phase, seed verified PlayClock play for u_voter, vote -> earns Jam Critic badge + private ip/ua hashes stored
  h.q('UPDATE jams SET starts_at = ?, ends_at = ?, voting_ends_at = ? WHERE id = ?', nowMs - 3 * D, nowMs - H, nowMs + D, jid);
  h.q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, gap_ms, seconds, counted) VALUES ('pl1', 'g_free', 1, 'live', 'u_voter', 'player', ?, ?, ?, 0, 180, 1)", nowMs - 200_000, nowMs - 20_000, nowMs - 20_000);
  const voteRes = await h.call('PUT', `/jams/${slug}/votes/g_free`, {
    user: 'u_voter',
    body: { scores: { Fun: 5 } },
    headers: { 'cf-connecting-ip': '203.0.113.42', 'user-agent': 'TestBrowser/1.0' },
  });
  assert.equal(voteRes.status, 200);
  assert.deepEqual(voteRes.body.scores, { Fun: 5 });
  assert.ok(Array.isArray(voteRes.body.badges_awarded) && voteRes.body.badges_awarded.length === 1);
  const voteRow = h.DB.sql.prepare('SELECT ip_hash, ua_hash, play_seconds FROM jam_votes WHERE jam_id = ? AND voter_id = ?').get(jid, 'u_voter');
  assert.ok(voteRow.ip_hash && voteRow.ip_hash !== '203.0.113.42');
  assert.ok(voteRow.ua_hash && voteRow.ua_hash !== 'TestBrowser/1.0');
  assert.equal(voteRow.play_seconds, 180);

  // Player badge exposed on /players/:id and /creators/:id/badges
  const profRes = await h.call('GET', '/players/u_voter', { user: 'u_voter' });
  assert.equal(profRes.status, 200);
  assert.ok(profRes.body.jam_badges.some((b) => b.badge_key === 'critic_1'));
  const crBadges = await h.call('GET', '/creators/u_voter/badges');
  assert.equal(crBadges.status, 200);
  assert.ok(crBadges.body.badges.some((b) => b.badge_key === 'critic_1'));

  // Test withdraw revokes the pass while keeping free games live under #658 (re-open entries window briefly)
  h.q('UPDATE jams SET ends_at = ? WHERE id = ?', nowMs + D, jid);
  const wd = await h.call('DELETE', `/jams/${slug}/entries/g_free`, { user: 'u_owner' });
  assert.equal(wd.status, 200);
  assert.equal(wd.body.entered, false);
  assert.equal(wd.body.unpublished, false);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_publish_passes WHERE id = ?').get(passRes.body.pass.id).status, 'revoked');
  assert.equal(h.DB.sql.prepare("SELECT status FROM projects WHERE id = 'g_free'").get().status, 'live');
});

test('Phase 1B commercial promos: voucher activation, promo_holds budget/reuse/expiry/slow-pay/blocked-refund, commission_bps, gift exclusion & 1-per-account cap', async () => {
  const h = await createHarness();
  const nowMs = Date.now();
  await h.setSettings({
    gbp_prices_confirmed: true,
    paid_games_enabled: true,
    min_paid_price_cents: 100,
    jam_commercial_promos_enabled: true,
    gifts_enabled: true,
    platform_fee_percent: 15,
  });

  h.addUser('u_creator', { creator: 1, creator_plan: 'lifetime' });
  h.addUser('u_buyer1');
  h.addUser('u_buyer2');
  h.addUser('u_friend');
  h.q("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, currency, submitted_at, updated_at) VALUES ('u_creator', 'Creator', 'GB', 'W-8BEN', 'tf_1', 'GBP', 0, 0)");
  h.addGame('g_paid', 'u_creator', { slug: 'paid-hit', title: 'Paid Hit', price_cents: 1000, status: 'live' });
  h.addGame('g_comm', 'u_creator', { slug: 'comm-hit', title: 'Comm Hit', price_cents: 1000, status: 'live' });

  // Seed pending_activation subsidy_pool (10% off £10 -> 100p subsidy, cap = 100p so only 1 order fits at a time!)
  h.q("INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_pence, spent_pence, activate_by, duration_days) VALUES ('prm_sub', 'g_paid', 'subsidy_pool', 'pending_activation', 10, 100, 0, ?, 90)", nowMs + 86400_000);
  // Seed active commission_bps promo (500 bps vs 1500 bps standard -> 100p saved commission on £10)
  h.q("INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_pence, spent_pence, starts_at, ends_at, duration_days) VALUES ('prm_bps', 'g_comm', 'commission_bps', 'active', 500, 500, 0, ?, ?, 90)", nowMs - 1000, nowMs + 86400_000);

  // List & activate via /me/promos & /console/promos
  const listRes = await h.call('GET', '/me/promos', { user: 'u_creator' });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.enabled, true);
  assert.equal(listRes.body.promos.length, 2);

  const actRes = await h.call('POST', '/console/promos/prm_sub/activate', { user: 'u_creator' });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.body.promo.status, 'active');

  // Buyer 1 opens checkout -> gets 100p platform subsidy (pays 900p), promo_holds reserved, spent_pence STILL 0, Stripe expires_at set
  const b1 = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(b1.status, 200);
  const p1 = h.mock.createdPayloads.at(-1);
  assert.equal(p1.unitAmount, 900);
  assert.ok(p1.expiresAt && p1.expiresAt <= Math.floor((nowMs + 3700_000) / 1000));
  const ord1 = h.DB.sql.prepare('SELECT * FROM orders WHERE id = ?').get(p1.metadata.order_id);
  assert.equal(ord1.promo_id, 'prm_sub');
  assert.equal(ord1.platform_subsidy_pence, 100);
  assert.equal(JSON.parse(ord1.discount).funded_by, 'platform');
  assert.equal(h.DB.sql.prepare("SELECT spent_pence FROM project_promos WHERE id = 'prm_sub'").get().spent_pence, 0);
  const hold1 = h.DB.sql.prepare('SELECT * FROM promo_holds WHERE order_id = ?').get(ord1.id);
  assert.equal(hold1.held_pence, 100);
  assert.equal(hold1.session_id, p1.id);

  // Buyer 1 repeats checkout -> reuses open session without double-holding
  const b1Again = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(b1Again.status, 200);
  assert.equal(b1Again.body.reused, true);
  assert.equal(h.DB.sql.prepare("SELECT COUNT(*) AS n FROM promo_holds WHERE promo_id = 'prm_sub'").get().n, 1);

  // Buyer 2 opens checkout while cap (100p) is fully held by Buyer 1 -> falls back cleanly to 1000p (no subsidy, no cap breach!)
  const b2 = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer2', body: { consent: true } });
  assert.equal(b2.status, 200);
  const p2 = h.mock.createdPayloads.at(-1);
  assert.equal(p2.unitAmount, 1000);
  assert.equal(h.DB.sql.prepare('SELECT promo_id FROM orders WHERE id = ?').get(p2.metadata.order_id).promo_id, null);

  // Slow payment (checkout.session.completed + unpaid) extends promo_holds.expires_at by SLOW_PAY_HOLD_MS (14d)
  const beforeExp = hold1.expires_at;
  await processStripeEvent(h.env, {
    id: 'evt_slow_1',
    type: 'checkout.session.completed',
    data: { object: { id: p1.id, status: 'complete', payment_status: 'unpaid', metadata: p1.metadata } },
  });
  const afterSlowExp = h.DB.sql.prepare('SELECT expires_at FROM promo_holds WHERE order_id = ?').get(ord1.id).expires_at;
  assert.ok(afterSlowExp >= beforeExp + SLOW_PAY_HOLD_MS - 120 * 60_000, 'slow pay extends hold by ~14d');

  // checkout.session.expired releases promo_holds immediately so budget is freed!
  await processStripeEvent(h.env, {
    id: 'evt_exp_1',
    type: 'checkout.session.expired',
    data: { object: { id: p1.id, metadata: p1.metadata } },
  });
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = ?').get(ord1.id).n, 0);
  assert.equal(h.DB.sql.prepare('SELECT status FROM orders WHERE id = ?').get(ord1.id).status, 'expired');

  // Gift checkout NEVER receives subsidy_pool (even with freed budget!)
  h.q("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_buyer1', 'u_friend', 0), ('u_friend', 'u_buyer1', 0)");
  const giftRes = await h.call('POST', '/games/paid-hit/gift', { user: 'u_buyer1', body: { to: 'u_friend', consent: true } });
  assert.equal(giftRes.status, 200);
  const pGift = h.mock.createdPayloads.at(-1);
  assert.equal(pGift.unitAmount, 1000);
  const giftOrd = h.DB.sql.prepare('SELECT promo_id, platform_subsidy_pence FROM orders WHERE id = ?').get(pGift.metadata.order_id);
  assert.equal(giftOrd.promo_id, null);
  assert.equal(giftOrd.platform_subsidy_pence, 0);

  // Blocked country payment releases promo_holds via blockedRefund
  const b1Blocked = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(b1Blocked.status, 200);
  const pBlk = h.mock.createdPayloads.at(-1);
  assert.equal(pBlk.unitAmount, 900);
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = ?').get(pBlk.metadata.order_id).n, 1);
  await processStripeEvent(h.env, {
    id: 'evt_blk_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: pBlk.id,
        status: 'complete',
        payment_status: 'paid',
        payment_intent: 'pi_blk_1',
        amount_subtotal: 900,
        amount_total: 900,
        currency: 'gbp',
        customer_details: { address: { country: 'KP' } },
        metadata: pBlk.metadata,
      },
    },
  });
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = ?').get(pBlk.metadata.order_id).n, 0);
  assert.equal(h.DB.sql.prepare('SELECT status FROM orders WHERE id = ?').get(pBlk.metadata.order_id).status, 'blocked');

  // Paid purchase commits spent_pence and clears promo_holds atomically
  h.q("UPDATE project_promos SET cap_pence = 500 WHERE id = 'prm_sub'");
  const b1Paid = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(b1Paid.status, 200);
  const pPaid = h.mock.createdPayloads.at(-1);
  assert.equal(pPaid.unitAmount, 900);
  await processStripeEvent(h.env, {
    id: 'evt_paid_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: pPaid.id,
        status: 'complete',
        payment_status: 'paid',
        payment_intent: 'pi_paid_1',
        amount_subtotal: 900,
        amount_total: 900,
        currency: 'gbp',
        customer_details: { address: { country: 'GB' } },
        metadata: pPaid.metadata,
      },
    },
  });
  assert.equal(h.DB.sql.prepare("SELECT spent_pence FROM project_promos WHERE id = 'prm_sub'").get().spent_pence, 100);
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = ?').get(pPaid.metadata.order_id).n, 0);

  // Per-account 1-subsidized-order cap: even after prior purchase is refunded (so user can buy again) with 400p budget left, no 2nd subsidy is granted
  h.q("UPDATE purchases SET status = 'refunded' WHERE user_id = 'u_buyer1' AND project_id = 'g_paid'");
  const b1Repeat = await h.call('POST', '/games/paid-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(b1Repeat.status, 200);
  const pRep = h.mock.createdPayloads.at(-1);
  assert.equal(pRep.unitAmount, 1000);
  assert.equal(h.DB.sql.prepare('SELECT promo_id FROM orders WHERE id = ?').get(pRep.metadata.order_id).promo_id, null);

  // commission_bps promo checkout locks 500 bps, holds saved 100p, commits 100p on payment
  const bc = await h.call('POST', '/games/comm-hit/buy', { user: 'u_buyer1', body: { consent: true } });
  assert.equal(bc.status, 200);
  const pc = h.mock.createdPayloads.at(-1);
  assert.equal(pc.unitAmount, 1000);
  const ordC = h.DB.sql.prepare('SELECT commission_bps, promo_id, discount FROM orders WHERE id = ?').get(pc.metadata.order_id);
  assert.equal(ordC.commission_bps, 500);
  assert.equal(ordC.promo_id, 'prm_bps');
  assert.equal(JSON.parse(ordC.discount).base_bps, 1500);
  assert.equal(h.DB.sql.prepare('SELECT held_pence FROM promo_holds WHERE order_id = ?').get(pc.metadata.order_id).held_pence, 100);
  await processStripeEvent(h.env, {
    id: 'evt_comm_paid',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: pc.id,
        status: 'complete',
        payment_status: 'paid',
        payment_intent: 'pi_comm_1',
        amount_subtotal: 1000,
        amount_total: 1000,
        currency: 'gbp',
        customer_details: { address: { country: 'GB' } },
        metadata: pc.metadata,
      },
    },
  });
  assert.equal(h.DB.sql.prepare("SELECT spent_pence FROM project_promos WHERE id = 'prm_bps'").get().spent_pence, 100);
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM promo_holds WHERE order_id = ?').get(pc.metadata.order_id).n, 0);
});

test('Phase 2 console earnings, zero vendor names, license-free cash claim/fallback, and dual-pool payout rejection of mixed', async () => {
  const h = await createHarness();
  const nowMs = Date.now();
  await h.setSettings({
    gbp_prices_confirmed: true,
    payouts_enabled: true,
    payout_first_review: false,
    payout_reserve_floor_set: true,
    payout_reserve_floor_cents: 100000,
    new_creator_reserve_set: true,
    jam_cash_prizes_enabled: true,
    jam_commercial_promos_enabled: true,
    wise_prize_purpose: 'CONTEST_PRIZE',
  });

  // Unlicensed winner (creator = 0!) with MFA enabled
  h.addUser('u_winner', { creator: 0, totp_enabled_at: nowMs - 86400_000 });
  h.addUser('u_closed', { creator: 0, totp_enabled_at: nowMs - 86400_000 });
  h.addUser('u_admin', { role: 'admin', creator: 1, creator_plan: 'lifetime' });
  h.addGame('g_w1', 'u_winner');
  h.addGame('g_w2', 'u_closed');

  const ps = await getSettings(h.env, true);
  await seedFixtureCreator(h.env, 'u_admin', 'u_winner');
  await bindRecipient(h.env, ps, 'u_winner', { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } }, mockWise(true));
  h.q("UPDATE payout_profiles SET recipient_usable_at = 0 WHERE user_id = 'u_winner'");

  h.q("INSERT INTO jams (id, slug, host_id, kind, title, theme, criteria, starts_at, ends_at, voting_ends_at, featured, status, judging_mode, results_status, results_frozen_at, created_at) VALUES ('j_cash', 'grand-jam', 'u_admin', 'jam', 'Grand Jam', 'Gold', '[\"Fun\"]', ?, ?, ?, 1, 'active', 'jury', 'frozen', ?, ?)", nowMs - 20 * 86400_000, nowMs - 16 * 86400_000, nowMs - 15 * 86400_000, nowMs - 10 * 86400_000, nowMs - 21 * 86400_000);
  h.q("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('pr_grand', 'j_cash', 'grand_1', 'overall', 'creator', 1, 2, 'cash_gbp', '{\"en\":\"Grand Prize\"}', 25000, '{}', ?)", nowMs - 20 * 86400_000);
  h.q("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, claim_due_at, created_at, updated_at) VALUES ('aw_open', 'j_cash', 'pr_grand', 'g_w1', 'u_winner', 'creator', 1, 'cash_gbp', 25000, 'awaiting_claim', ?, ?, ?)", nowMs + 30 * 86400_000, nowMs - 10 * 86400_000, nowMs - 10 * 86400_000);
  h.q("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, status, claim_due_at, created_at, updated_at) VALUES ('aw_closed', 'j_cash', 'pr_grand', 'g_w2', 'u_closed', 'creator', 2, 'cash_gbp', 25000, 'awaiting_claim', ?, ?, ?)", nowMs + 30 * 86400_000, nowMs - 10 * 86400_000, nowMs - 10 * 86400_000);

  // Earnings view exposes pools, prize_min_cents, jam_awards, promos, and ZERO vendor names in string values
  const earnRes = await h.call('GET', '/console/earnings', { user: 'u_winner' });
  assert.equal(earnRes.status, 200);
  assert.ok(earnRes.body.pools?.royalty && earnRes.body.pools?.prize);
  assert.ok(earnRes.body.prize_min_cents >= 15000);
  assert.equal(earnRes.body.jam_cash_prizes_enabled, true);
  assert.equal(earnRes.body.jam_commercial_promos_enabled, true);
  assert.equal(earnRes.body.jam_awards.length, 1);
  assert.equal(earnRes.body.jam_awards[0].label, 'Grand Prize');
  // Inspect every string value in earnings payload for vendor leaks
  const collectStrings = (v, acc = []) => {
    if (typeof v === 'string') acc.push(v);
    else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, acc));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => collectStrings(x, acc));
    return acc;
  };
  const leaked = collectStrings(earnRes.body).filter((s) => /\b(Stripe|Wise|Radar|TaxBandits|Didit)\b/i.test(s));
  assert.deepEqual(leaked, [], `Vendor names leaked in /console/earnings: ${leaked.join(', ')}`);

  // Claim requires fresh MFA (403 without fresh MFA), NEVER checks creator license!
  const staleCookie = h.addSession('u_winner', 'tok_stale', { mfaAt: nowMs - 3600_000, confirmedAt: nowMs });
  const claimNoMfa = await h.call('POST', '/console/awards/aw_open/claim', {
    user: 'u_winner',
    cookie: staleCookie,
    body: { rules_accepted: true, age_18_confirmed: true },
  });
  assert.equal(claimNoMfa.status, 403);
  assert.equal(claimNoMfa.body.code, 'mfa_required');

  const freshCookie = h.addSession('u_winner', 'tok_fresh', { mfaAt: nowMs, confirmedAt: nowMs });
  const claimOk = await h.call('POST', '/console/awards/aw_open/claim', {
    user: 'u_winner',
    cookie: freshCookie,
    body: { rules_accepted: true, age_18_confirmed: true },
  });
  assert.equal(claimOk.status, 200);
  assert.equal(claimOk.body.status, 'fulfilled');
  assert.equal(claimOk.body.award_id, 'aw_open');

  // Make ledger entry cleared so prize pool withdrawal can be requested
  h.q("UPDATE creator_ledger SET available_at = 0 WHERE user_id = 'u_winner'");

  // POST /console/payouts rejects 'mixed' with 400 payout_kind_invalid
  const mixedRes = await h.call('POST', '/console/payouts', {
    user: 'u_winner',
    cookie: freshCookie,
    body: { amount_pence: 25000, payout_kind: 'mixed' },
  });
  assert.equal(mixedRes.status, 400);
  assert.equal(mixedRes.body.code, 'payout_kind_invalid');

  // POST /console/payouts with payout_kind: 'prize' succeeds!
  const prizePayout = await h.call('POST', '/console/payouts', {
    user: 'u_winner',
    cookie: freshCookie,
    body: { amount_pence: 25000, payout_kind: 'prize', award_id: 'aw_open' },
  });
  assert.equal(prizePayout.status, 200);
  assert.equal(prizePayout.body.ok, true);
  const poRow = h.DB.sql.prepare("SELECT payout_kind, award_id, amount_pence FROM payouts WHERE user_id = 'u_winner'").get();
  assert.deepEqual({ ...poRow }, { payout_kind: 'prize', award_id: 'aw_open', amount_pence: 25000 });

  // Closed-country winner converts cash award to fallback non-cash package without license. Since review 2026-12-19
  // C1 the switch takes the country from the payout details, needs fresh two-step verification and the rules + 18+ ticks.
  h.q("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at) VALUES ('u_closed', 'Chen Closed', 'CN', 'W-8BEN', 'GBP', 'v1', ?, ?, ?)", nowMs, nowMs, nowMs);
  const closedCookie = h.addSession('u_closed', 'tok_closed', { mfaAt: nowMs, confirmedAt: nowMs });
  const fbRes = await h.call('POST', '/console/awards/aw_closed/fallback', {
    user: 'u_closed',
    cookie: closedCookie,
    body: { country: 'GB', rules_accepted: true, age_18_confirmed: true },
  });
  assert.equal(fbRes.status, 200);
  assert.equal(fbRes.body.status, 'fallback_fulfilled');
  assert.ok(Array.isArray(fbRes.body.granted) && fbRes.body.granted.length > 0);
});

test('Admin official jam CRUD, prizes, judges, jury scores/rankings, disqualify, freeze, award hold/revoke/reinstate, settings & cron ticks', async () => {
  const h = await createHarness();
  const nowMs = Date.now();
  const D = 86400_000;
  await h.setSettings({ admin_strong_auth: true });
  h.addUser('u_admin', { role: 'admin', creator: 1, creator_plan: 'lifetime', totp_enabled_at: nowMs - D });
  h.addUser('u_indep', { email: 'indep@jury.example' });
  h.addUser('u_staff', { email: 'staff@jury.example' });
  h.addUser('u_dev1', { creator: 1, creator_plan: 'lifetime' });
  h.addUser('u_dev2', { creator: 1, creator_plan: 'lifetime' });
  h.addUser('u_dev3', { creator: 1, creator_plan: 'lifetime' });
  h.addGame('g1', 'u_dev1', { slug: 'alpha', title: 'Alpha' });
  h.addGame('g2', 'u_dev2', { slug: 'beta', title: 'Beta' });
  h.addGame('g3', 'u_dev3', { slug: 'gamma', title: 'Gamma' });

  const adminCookie = h.addSession('u_admin', 'adm_tok', { site: 'admin', mfaAt: nowMs, confirmedAt: nowMs });
  const aCall = (method, path, body) => h.call(method, path, { user: 'u_admin', site: 'admin', cookie: adminCookie, body });

  // 1) Admin settings supports jam_commercial_promos_enabled, jam_cash_prizes_enabled, wise_prize_purpose
  const putSet = await aCall('PUT', '/admin/settings', {
    jam_commercial_promos_enabled: true,
    jam_cash_prizes_enabled: true,
    wise_prize_purpose: 'OFFICIAL_SKILL_CONTEST',
  });
  assert.equal(putSet.status, 200);
  assert.equal(putSet.body.values.jam_cash_prizes_enabled, true);
  assert.equal(putSet.body.values.wise_prize_purpose, 'OFFICIAL_SKILL_CONTEST');

  // 2) Create official jury jam via POST /admin/jams
  const created = await aCall('POST', '/admin/jams', {
    title: 'Flagship Jury Jam',
    theme: 'Light',
    starts_at: nowMs,
    ends_at: nowMs + 2 * D,
    voting_ends_at: nowMs + 4 * D,
    allow_free_entry: true,
    judging_mode: 'jury',
    audit_hours: 48,
    min_play_seconds: 120,
    official_rules_url: 'https://hearthcade.com/legal/rules',
    criteria: ['Fun', 'Craft'],
  });
  assert.equal(created.status, 200);
  const jid = created.body.id;
  assert.equal(created.body.jam.featured, true);
  assert.equal(created.body.jam.judging_mode, 'jury');

  // List & patch jam
  assert.ok((await aCall('GET', '/admin/jams')).body.jams.some((j) => j.id === jid));
  const patched = await aCall('PATCH', `/admin/jams/${jid}`, { audit_hours: 72 });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.jam.audit_hours, 72);

  // Add prizes (badge + £250 cash_gbp) and test delete
  const pBadge = await aCall('POST', `/admin/jams/${jid}/prizes`, {
    slot_key: 'winner_badge',
    track: 'overall',
    recipient_role: 'creator',
    rank_from: 1,
    rank_to: 1,
    kind: 'badge',
    label_i18n: { en: 'Gold Trophy' },
  });
  assert.equal(pBadge.status, 200);
  const pCash = await aCall('POST', `/admin/jams/${jid}/prizes`, {
    slot_key: 'winner_cash',
    track: 'overall',
    recipient_role: 'creator',
    rank_from: 1,
    rank_to: 1,
    kind: 'cash_gbp',
    label_i18n: { en: 'Grand Cash Prize' },
    amount_pence: 25000,
  });
  assert.equal(pCash.status, 200);
  const pTemp = await aCall('POST', `/admin/jams/${jid}/prizes`, {
    slot_key: 'temp_slot',
    rank_from: 2,
    rank_to: 2,
    kind: 'badge',
    label_i18n: { en: 'Temp' },
  });
  assert.equal((await aCall('DELETE', `/admin/jams/${jid}/prizes/${pTemp.body.prize.id}`)).status, 200);

  // Add independent judge by email + staff judge by user_id
  const j1 = await aCall('POST', `/admin/jams/${jid}/judges`, { email: 'indep@jury.example', is_independent: true });
  assert.equal(j1.status, 200);
  assert.equal(j1.body.judge.is_independent, true);
  const j2 = await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_staff', is_independent: false });
  assert.equal(j2.status, 200);

  // Seed entries + disqualify g3
  h.q("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES (?, 'g1', 'u_dev1', 1, ?), (?, 'g2', 'u_dev2', 1, ?), (?, 'g3', 'u_dev3', 1, ?)", jid, nowMs + 10, jid, nowMs + 20, jid, nowMs + 30);
  const dq = await aCall('POST', `/admin/jams/${jid}/entries/g3/disqualify`, { disqualified: true, reason: 'broken build' });
  assert.equal(dq.status, 200);
  assert.equal(dq.body.disqualified, true);

  // Submit jury rubric scores (comment -> note column) & Plackett-Luce round 2 rankings (rank_pos)
  // The judge is always the signed-in admin: scoring or ranking in another judge's name is refused (regression)
  const asOther = await aCall('POST', `/admin/jams/${jid}/jury-scores`, { judge_id: 'u_indep', project_id: 'g1', scores: { Fun: 1, Craft: 1 } });
  assert.equal(asOther.status, 403);
  assert.equal(asOther.body.code, 'not_this_judge');
  const rankOther = await aCall('POST', `/admin/jams/${jid}/jury-rankings`, { judge_id: 'u_staff', batch_id: 'b1', order: ['g1', 'g2'] });
  assert.equal(rankOther.status, 403);
  assert.equal(h.DB.sql.prepare('SELECT COUNT(*) AS n FROM jam_jury_scores WHERE jam_id = ?').get(jid).n, 0);
  // An admin who is not on the roster cannot score at all
  assert.equal((await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g1', scores: { Fun: 5, Craft: 5 } })).status, 403);
  assert.equal((await aCall('POST', `/admin/jams/${jid}/judges`, { user_id: 'u_admin', is_independent: false })).status, 200);

  const sc1 = await aCall('POST', `/admin/jams/${jid}/jury-scores`, { judge_id: 'u_admin', project_id: 'g1', scores: { Fun: 5, Craft: 5 }, comment: 'Brilliant' });
  assert.equal(sc1.status, 200);
  assert.equal(h.DB.sql.prepare("SELECT note FROM jam_jury_scores WHERE jam_id = ? AND project_id = 'g1' AND criterion = 'Fun'").get(jid).note, 'Brilliant');
  const sc2 = await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g2', scores: { Fun: 3, Craft: 3 }, comment: 'Solid' });
  assert.equal(sc2.status, 200);
  assert.deepEqual(h.DB.sql.prepare('SELECT DISTINCT judge_id FROM jam_jury_scores WHERE jam_id = ?').all(jid).map((r) => r.judge_id), ['u_admin']);
  // A cash winner needs complete scores from two judges, one independent (owner decision 2026-12-19, review C9). The
  // independent judge scores in their own session (only the signed-in judge may score), so their rows go in directly here.
  for (const [crit, val] of [['Fun', 4], ['Craft', 4]]) {
    h.q(`INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, note, at, entered_by) VALUES ('${jid}', 'g1', 'u_indep', '${crit}', ${val}, NULL, 0, 'u_indep')`);
  }
  assert.equal(h.DB.sql.prepare("SELECT entered_by FROM jam_jury_scores WHERE jam_id = ? AND project_id = 'g1' AND judge_id = 'u_admin' AND criterion = 'Fun'").get(jid).entered_by, 'u_admin');
  // only this event's own criteria count
  assert.equal((await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g2', scores: { Bogus: 4 } })).status, 400);

  // Conflict of interest is checked on the acting admin, for rankings too: a member of g2 cannot rank it (regression)
  h.q("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('g2', 'u_admin', 'member', 'u_dev2', 0, 0)");
  const rkConflict = await aCall('POST', `/admin/jams/${jid}/jury-rankings`, { batch_id: 'b1', order: ['g1', 'g2'] });
  assert.equal(rkConflict.status, 403);
  assert.equal(rkConflict.body.code, 'conflict_of_interest');
  const scConflict = await aCall('POST', `/admin/jams/${jid}/jury-scores`, { project_id: 'g2', scores: { Fun: 5, Craft: 5 } });
  assert.equal(scConflict.status, 403);
  assert.equal(scConflict.body.code, 'conflict_of_interest');
  h.q("DELETE FROM project_members WHERE project_id = 'g2' AND user_id = 'u_admin'");

  const rk = await aCall('POST', `/admin/jams/${jid}/jury-rankings`, { batch_id: 'b1', round: 2, order: ['g1', 'g2'], comment: 'Clear top pick' });
  assert.equal(rk.status, 200);
  assert.equal(rk.body.batch_id, 'r2:b1');
  const rkRows = h.DB.sql.prepare('SELECT project_id, rank_pos, note FROM jam_jury_rankings WHERE jam_id = ? ORDER BY rank_pos ASC').all(jid);
  assert.deepEqual(rkRows.map((r) => [r.project_id, r.rank_pos]), [['g1', 1], ['g2', 2]]);
  assert.equal(rkRows[0].note, 'Clear top pick');

  // Freeze results explicitly -> creates snapshot + awards for g1 (u_dev1)
  const fr = await aCall('POST', `/admin/jams/${jid}/freeze`, { force: true });
  assert.equal(fr.status, 200);
  assert.equal(fr.body.result.already_frozen, false);
  assert.equal(fr.body.result.top_ranks[0].project_id, 'g1');
  assert.equal(fr.body.result.awards_created, 2);

  // Run awards cron tick -> fulfills badge & moves cash_gbp to awaiting_claim
  const tick = await runJamAwardsTick(h.env, nowMs + 1000);
  assert.equal(tick.fulfilled, 1);

  // Badges immediately visible on /games/:slug and /games!
  const gameDetail = await h.call('GET', '/games/alpha');
  assert.equal(gameDetail.status, 200);
  assert.ok(gameDetail.body.jam_badges.some((b) => b.badge_key === 'winner_badge'));
  assert.ok(gameDetail.body.game.jam_badges.some((b) => b.badge_key === 'winner_badge'));
  const gamesList = await h.call('GET', '/games');
  const alphaCard = gamesList.body.games.find((g) => g.slug === 'alpha');
  assert.ok(alphaCard.jam_badges.some((b) => b.badge_key === 'winner_badge'));

  // Admin full jam detail + awards listing + single-award hold/revoke/reinstate isolation!
  const full = await aCall('GET', `/admin/jams/${jid}`);
  assert.equal(full.status, 200);
  assert.equal(full.body.awards.length, 2);
  assert.equal(full.body.frozen_snapshot.length, 2);
  const allAwards = await aCall('GET', `/admin/jam-awards?jam_id=${jid}`);
  assert.equal(allAwards.body.awards.length, 2);
  const badgeAward = full.body.awards.find((a) => a.kind === 'badge');
  const cashAward = full.body.awards.find((a) => a.kind === 'cash_gbp');
  assert.equal(badgeAward.status, 'fulfilled');
  assert.equal(cashAward.status, 'awaiting_claim');

  // Holding the cash award (which is awaiting_claim) must transition ONLY cashAward to 'held' (NEVER 'revoked'!) and leave sibling badgeAward untouched ('fulfilled')
  const holdCash = await aCall('POST', `/admin/jam-awards/${cashAward.id}/action`, { action: 'hold', reason: 'review_pending' });
  assert.equal(holdCash.status, 200);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(cashAward.id).status, 'held');
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(badgeAward.id).status, 'fulfilled');
  // Reinstating held pre-credit cash award returns it cleanly to 'awaiting_claim' (not prematurely 'fulfilled'!)
  const reinCash = await aCall('POST', `/admin/jam-awards/${cashAward.id}/action`, { action: 'reinstate' });
  assert.equal(reinCash.status, 200);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(cashAward.id).status, 'awaiting_claim');

  // Revoking ONLY badgeAward must NOT revoke sibling cashAward on the same project g1!
  assert.equal((await aCall('POST', `/admin/jam-awards/${badgeAward.id}/action`, { action: 'revoke', reason: 'test_revoke' })).status, 200);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(badgeAward.id).status, 'revoked');
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(cashAward.id).status, 'awaiting_claim');
  assert.equal((await aCall('POST', `/admin/jam-awards/${badgeAward.id}/action`, { action: 'reinstate' })).status, 200);
  assert.equal(h.DB.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(badgeAward.id).status, 'pending');

  // Verify src/index.ts wires both runJamJudgeTick and runJamAwardsTick in scheduled()
  const idxSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idxSrc, /runJamJudgeTick\(env\)/);
  assert.match(idxSrc, /runJamAwardsTick\(env\)/);
  // Smoke-run judge tick cleanly
  const judgeTick = await runJamJudgeTick(h.env, nowMs + 5 * D);
  assert.equal(judgeTick.locked, undefined);
});
