// Regression tests for Milestone 2 fixes (A-01, A-02, A-04, A-05, A-07, A-13).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } ' +
  'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
);
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { default: worker } = await import('../src/index.ts');
const { enforceSandboxEntryGate, sandboxAccessUserFromRequest, resetCfAccessJwksCache } = await import('../src/sandbox/access.ts');
const { getConsoleOverviewData, getConsoleProjectDetailData } = await import('../src/services/games.ts');
const { getEarningsSummary } = await import('../src/services/earnings.ts');
const { OWNER_ACCESS } = await import('../src/collab-core.ts');
const { putSettings } = await import('../src/settings.ts');
const { sha256 } = await import('../src/util.ts');
const { activeLoginId, loginIdOf, userFromRequest } = await import('../src/auth.ts');
const { SocialHub } = await import('../src/social.ts');
const { PROFILE_TEXT, textLength, validDisplayName } = await import('../src/public-text.js');
const { playKey } = await import('../src/deploy.ts');
const { handle: handleGame, matchKey, signPlayToken } = await import('../src/runtime/game-worker.js');

const SBX_CONTROL_TOKEN = 'sbx-m2-ctrl-token-0123456789abcdef';
const SBX_PAYTEST_KEY = 'sbx-m2-paytest-key-0123456789abcdef';
const CTX = { waitUntil() {}, passThroughOnException() {} };

afterEach(() => {
  delete globalThis.__HC_STAGE__;
  resetCfAccessJwksCache();
});

function makeD1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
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

function makeKv() {
  const map = new Map();
  return {
    get: async (k) => map.get(k) ?? null,
    put: async (k, v) => { map.set(k, String(v)); },
    delete: async (k) => { map.delete(k); },
    list: async ({ prefix = '', limit = 1000 } = {}) => ({
      keys: [...map.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

function makeR2() {
  const objs = new Map();
  return {
    get: async (k) => objs.has(k) ? { text: async () => objs.get(k), arrayBuffer: async () => new TextEncoder().encode(objs.get(k)).buffer } : null,
    put: async (k, v) => { objs.set(k, typeof v === 'string' ? v : ''); },
    delete: async (ks) => { for (const k of Array.isArray(ks) ? ks : [ks]) objs.delete(k); },
    list: async ({ prefix = '' } = {}) => ({ objects: [...objs.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
  };
}

function makeSandboxEnv(over = {}) {
  const DB = makeD1();
  const OAUTH_KV = makeKv();
  const FILES = makeR2();
  const html = '<!doctype html><html><head><title>HearthCade</title></head><body><div id="root"></div></body></html>';
  return {
    DB,
    OAUTH_KV,
    FILES,
    ASSETS: { fetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) },
    ASSISTANT: { fetch: async () => new Response(JSON.stringify({ error: 'No account.' }), { status: 401 }) },
    AI: { run: async () => ({ response: 'mock' }) },
    AI_GATEWAY_ID: 'hearthcade-sandbox',
    DEPLOY_DRIVER: 'shared',
    LOADER: { get: () => ({ fetch: async () => new Response('ok') }) },
    PUBLIC_ORIGIN: 'https://sandbox.hearthcade.com',
    CREATOR_ORIGIN: 'https://creator-sandbox.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin-sandbox.hearthcade.com',
    GAME_HOST: 'hearthcade.app',
    GAME_HOST_SUFFIX: '--sandbox',
    GAME_ZONE_ID: '696f63e1c098bfd778b39bf941ae69c4',
    GAMES_BUCKET: 'gcp-sandbox-games',
    STRIPE_API_BASE: 'https://api.stripe.com',
    STRIPE_SECRET_KEY: 'sk_test_sandbox_dummy_key',
    STRIPE_WEBHOOK_SECRET: 'whsec_sandbox_platform_secret',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_sandbox_connect_secret',
    STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'whsec_sandbox_accounts_secret',
    PAYTEST_ACCOUNTS: 'acct_SandboxPool0001',
    SESSION_SECRET: 'sandbox-m2-session-secret-0123456789abcdef',
    SANDBOX_CONTROL_TOKEN: SBX_CONTROL_TOKEN,
    PAYTEST_KEY: SBX_PAYTEST_KEY,
    ...over,
  };
}

// ---- A-01 / hc-d1-sandbox-game-host-gate-bypass: enforceSandboxEntryGate verifies HMAC play tokens & match tickets ----
test('A-01: enforceSandboxEntryGate requires cryptographic play credentials/tickets & plugin-ui iframe, blocks forged/anonymous game/health/API requests', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();
  const pk = await playKey(env, 'abc123', 'live');
  const mk = await matchKey(pk);
  const nowS = Math.floor(Date.now() / 1000);
  const validTok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u_p1', n: 'Player1', k: 'player', s: 's_a01', x: nowS + 600 }, pk);
  const staleExpiredTok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u_p1', n: 'Player1', k: 'player', s: 's_old', x: nowS - 100_000 }, pk);
  const wrongGameTok = await signPlayToken({ g: 'other1', e: 'live', u: 'u_p1', n: 'Player1', k: 'player', s: 's_wg', x: nowS + 600 }, await playKey(env, 'other1', 'live'));
  const wrongEnvTok = await signPlayToken({ g: 'abc123', e: 'preview', u: 'u_p1', n: 'Player1', k: 'player', s: 's_we', x: nowS + 600 }, await playKey(env, 'abc123', 'preview'));
  const wrongKeyTok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u_p1', n: 'Player1', k: 'player', s: 's_wk', x: nowS + 600 }, 'wrong-key'.repeat(8));
  const validTicket = await signPlayToken(
    { typ: 'match', g: 'abc123', e: 'live', m: 'aaaaaaaaaaaaaaaa', u: 'u_p1', r: [{ id: 'u_p1', name: 'P1' }], seed: 1, q: 'default', o: {}, min: 1, s: 's_m1', k: 'player', x: nowS + 300 },
    mk,
  );
  const forgedTok = 'play_tok_0123456789abcdef';

  // Allowed *--sandbox.hearthcade.app cryptographically signed play credentials & match tickets
  for (const [label, req] of [
    ['?gcp_t= valid query', new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(validTok)}`)],
    ['/~t/<token>/ valid path', new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/~t/${validTok}/index.html`)],
    ['__Host-gcp_t valid cookie', new Request('https://gcp-abc123-live--sandbox.hearthcade.app/index.html', { headers: { cookie: `__Host-gcp_t=${validTok}` } })],
    ['x-gcp-token valid header', new Request('https://gcp-abc123-live--sandbox.hearthcade.app/api/ping', { headers: { 'x-gcp-token': validTok } })],
    ['/__gcp/health with valid token', new Request('https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/health', { headers: { 'x-gcp-token': validTok } })],
    ['/__gcp/match/health with valid cookie', new Request('https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/match/health', { headers: { cookie: `__Host-gcp_t=${validTok}` } })],
    ['/__gcp/match?t= valid ticket', new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/match?t=${encodeURIComponent(validTicket)}`)],
  ]) {
    assert.equal(await enforceSandboxEntryGate(req, env), null, `${label} must pass entry gate`);
  }

  // Allowed plugin-ui--sandbox.hearthcade.app/plugin-ui/frame when Sec-Fetch-Dest: iframe (GET / HEAD)
  for (const method of ['GET', 'HEAD']) {
    const req = new Request('https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame', {
      method,
      headers: { 'sec-fetch-dest': 'iframe' },
    });
    assert.equal(await enforceSandboxEntryGate(req, env), null, `${method} plugin-ui iframe must pass entry gate`);
  }
  const puiRes = await worker.fetch(new Request('https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame', {
    headers: { 'sec-fetch-dest': 'iframe' },
  }), env, CTX);
  assert.equal(puiRes.status, 200);
  assert.equal(puiRes.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Blocked unsigned, forged, wrong-game/env/key, expired, and anonymous requests -> 403 sandbox_admin_only
  for (const badReq of [
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/'),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/~t/short/'),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t='),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${forgedTok}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/~t/${forgedTok}/index.html`),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/index.html', { headers: { cookie: `__Host-gcp_t=${forgedTok}` } }),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/api/ping', { headers: { 'x-gcp-token': forgedTok } }),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/match?t=${forgedTok}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/match?t=${encodeURIComponent(validTok)}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(validTicket)}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(staleExpiredTok)}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(wrongGameTok)}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(wrongEnvTok)}`),
    new Request(`https://gcp-abc123-live--sandbox.hearthcade.app/?gcp_t=${encodeURIComponent(wrongKeyTok)}`),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/health'),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/__gcp/match/health'),
    new Request('https://gcp-abc123-live--sandbox.hearthcade.app/api/ping'),
    // Direct non-iframe GET /plugin-ui/frame -> 403
    new Request('https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame'),
    new Request('https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame', { headers: { 'sec-fetch-dest': 'document' } }),
    new Request('https://plugin-ui--sandbox.hearthcade.app/plugin-ui/frame', { method: 'POST', headers: { 'sec-fetch-dest': 'iframe' } }),
    new Request('https://plugin-ui--sandbox.hearthcade.app/other', { headers: { 'sec-fetch-dest': 'iframe' } }),
  ]) {
    const gateRes = await enforceSandboxEntryGate(badReq, env);
    assert.ok(gateRes instanceof Response, `expected 403 gate response for ${badReq.method} ${badReq.url}`);
    assert.equal(gateRes.status, 403);
    const body = await gateRes.json();
    assert.equal(body.code, 'sandbox_admin_only');

    const workerRes = await worker.fetch(badReq, env, CTX);
    assert.equal(workerRes.status, 403);
    assert.equal(workerRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
});

// ---- A-02: POST /api/plays/:sid/seen authenticates x-gcp-clock cleanly on D1 fallback when play_clock_do is false ----
test('A-02: POST /api/plays/:sid/seen authenticates x-gcp-clock cleanly when play_clock_do is false', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  let doCalled = false;
  const env = makeSandboxEnv({
    PLAY_CLOCK: {
      idFromName: () => ({ toString: () => 'clock-do-unused' }),
      get: () => ({
        open: async () => { doCalled = true; return true; },
        checkIn: async () => { doCalled = true; return { ok: true, counted: false, seconds: 0 }; },
      }),
    },
  });
  await putSettings(env, { play_clock_do: false, play_min_seconds: 10 });

  const t = Date.now();
  const tok = 'sbx_play_clock_sess_tok_0123456789';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_owner_a02', 'own@example.com', 'Owner', '', 'user', 'active', ?), ('u_play_a02', 'play@example.com', 'Player', '', 'user', 'active', ?)").run(t, t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, site) VALUES (?, 'u_play_a02', ?, ?, ?, 'app')").run(await sha256(tok), t, t + 3600_000, t);
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at, published_at) VALUES ('p_a02', 'u_owner_a02', 'clock-game', 'Clock Game', 'live', 0, 1, ?, ?, ?)").run(t, t, t);
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, published_at) VALUES ('p_a02', 1, 'live', ?, ?)").run(t, t);

  const playRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/games/clock-game/play', {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      cookie: `__Host-gcp_session=${tok}`,
      'x-sandbox-control-token': SBX_CONTROL_TOKEN,
      'content-type': 'application/json',
    },
    body: '{}',
  }), env, CTX);
  assert.equal(playRes.status, 200);
  const { session: sid, clock: ticket } = await playRes.json();
  assert.ok(sid && ticket);
  assert.equal(doCalled, false, 'play_clock_do=false must bypass PLAY_CLOCK DO on startPlay');

  // Rewind started_at by 15s so creditSeconds(prev, now, 15000) credits 15s on check-in
  env.DB.sql.prepare('UPDATE plays SET started_at = ? WHERE id = ?').run(Date.now() - 15_000, sid);

  // Check in via POST /api/plays/:sid/seen using x-gcp-clock + __Host-gcp_session (sandbox split site -> rootDomain: null)
  const seenRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/plays/${sid}/seen`, {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      cookie: `__Host-gcp_session=${tok}`,
      'x-gcp-clock': ticket,
      'x-sandbox-control-token': SBX_CONTROL_TOKEN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ visible_ms: 15_000 }),
  }), env, CTX);
  assert.equal(seenRes.status, 200);
  const seenJson = await seenRes.json();
  assert.equal(seenJson.ok, true);
  assert.equal(seenJson.counted, true);
  assert.ok(seenJson.seconds >= 14 && seenJson.seconds <= 16, `expected ~15s credited, got ${seenJson.seconds}`);
  assert.equal(doCalled, false, 'play_clock_do=false must stay on D1 fallback path');

  const row = env.DB.sql.prepare('SELECT seconds, counted, seen_at FROM plays WHERE id = ?').get(sid);
  assert.ok(row.seen_at > 0);
  assert.equal(row.counted, 1);
  assert.equal(row.seconds, seenJson.seconds);

  // Without matching session cookie, x-gcp-clock ticket fails authentication with 401
  const noCookieRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/plays/${sid}/seen`, {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      'x-gcp-clock': ticket,
      'x-sandbox-control-token': SBX_CONTROL_TOKEN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ visible_ms: 5_000 }),
  }), env, CTX);
  assert.equal(noCookieRes.status, 401);
  assert.equal((await noCookieRes.json()).code, 'unauthenticated');

  // Versioned /api/v1/plays/:sid/seen also succeeds on D1 fallback
  env.DB.sql.prepare('UPDATE plays SET seen_at = ? WHERE id = ?').run(Date.now() - 10_000, sid);
  env.DB.sql.prepare('UPDATE player_games SET clock_at = ? WHERE user_id = ?').run(Date.now() - 10_000, 'u_play_a02');
  const v1SeenRes = await worker.fetch(new Request(`https://sandbox.hearthcade.com/api/v1/plays/${sid}/seen`, {
    method: 'POST',
    headers: {
      origin: 'https://sandbox.hearthcade.com',
      cookie: `__Host-gcp_session=${tok}`,
      'x-gcp-clock': ticket,
      'x-sandbox-control-token': SBX_CONTROL_TOKEN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ visible_ms: 10_000 }),
  }), env, CTX);
  assert.equal(v1SeenRes.status, 200);
  const v1Body = await v1SeenRes.json();
  assert.equal(v1Body.ok, true);
  assert.equal(v1Body.data.ok, true);
  assert.ok(v1Body.data.seconds >= seenJson.seconds + 9);
});

// ---- A-04: Console overview & project detail match getEarningsSummary on partial refunds and chargeback_kept ----
test('A-04: getConsoleOverviewData & getConsoleProjectDetailData match getEarningsSummary on partial refunds and exclude chargeback_kept', async () => {
  const env = makeSandboxEnv();
  const t = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, created_at) VALUES ('u_c_a04', 'creator@example.com', 'CreatorA04', '', 'user', 'active', 1, 'lifetime', ?), ('u_b_a04', 'buyer@example.com', 'BuyerA04', '', 'user', 'active', 0, NULL, ?), ('u_b2_a04', 'buyer2@example.com', 'Buyer2A04', '', 'user', 'active', 0, NULL, ?), ('u_b3_a04', 'buyer3@example.com', 'Buyer3A04', '', 'user', 'active', 0, NULL, ?)",
  ).run(t, t, t, t);
  env.DB.sql.prepare(
    "INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('p_a04', 'u_c_a04', 'partial-refund-game', 'Partial Refund Game', 'live', 499, ?, ?)",
  ).run(t, t);

  // Partially refunded paid USD order: 499 gross, 50 fee, 449 net, 249 refunded -> kept gross 250, kept fee 25, kept net 225
  env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, refunded_cents, provider, provider_ref, status, currency, created_at) VALUES ('pur_part_a04', 'u_b_a04', 'p_a04', 'u_c_a04', 499, 50, 449, 249, 'stripe', 'cs_part_a04', 'paid', 'usd', ?)",
  ).run(t);
  // Disputed/kept rows that MUST be excluded from all three summaries
  env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, refunded_cents, provider, provider_ref, status, currency, created_at) VALUES ('pur_cb_a04', 'u_b2_a04', 'p_a04', 'u_c_a04', 1000, 100, 900, 0, 'chargeback_kept', 'cs_cb_a04', 'paid', 'usd', ?), ('pur_kept_a04', 'u_b3_a04', 'p_a04', 'u_c_a04', 800, 80, 720, 0, 'kept', 'cs_kept_a04', 'paid', 'usd', ?)",
  ).run(t, t);

  const creatorUser = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind('u_c_a04').first();
  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind('p_a04').first();

  const [overview, detail, earnings] = await Promise.all([
    getConsoleOverviewData(env, creatorUser, 'https://sandbox.hearthcade.com', true),
    getConsoleProjectDetailData(env, creatorUser, project, OWNER_ACCESS, 'https://sandbox.hearthcade.com'),
    getEarningsSummary(env, creatorUser, false),
  ]);

  assert.equal(earnings.game_sales.n, 1);
  assert.equal(earnings.game_sales.gross, 250);
  assert.equal(earnings.game_sales.fees, 25);
  assert.equal(earnings.game_sales.net, 225);
  assert.equal(earnings.summary.total_net_cents, 225);

  assert.equal(overview.sales.n, 1, 'overview excludes chargeback_kept & kept');
  assert.equal(overview.sales.net, 225, 'overview partial-refund net must be 225 (not 224)');
  assert.equal(detail.sales.n, 1, 'project detail excludes chargeback_kept & kept');
  assert.equal(detail.sales.gross, 250);
  assert.equal(detail.sales.net, 225, 'project detail partial-refund net must be 225 (not 224)');
});

// ---- A-05: ADMIN_ALLOWED_API allows /api/me/prefs on admin while keeping /api/me/queue-seen 404 ----
test('A-05: ADMIN_ALLOWED_API allows /api/me/prefs on admin host while /api/me/queue-seen remains 404', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv();
  const t = Date.now();
  const adminTok = 'sbx_admin_a05_tok_0123456789abcdef';
  env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_a05', 'adma05@example.com', 'AdmA05', '', 'admin', 'active', ?, ?)").run(t, t);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_a05', ?, ?, ?, 'admin')").run(await sha256(adminTok), t, t + 600_000, t);

  const putPrefs = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/me/prefs', {
    method: 'PUT',
    headers: {
      origin: 'https://admin-sandbox.hearthcade.com',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `__Host-gcp_admin=${adminTok}`,
    },
    body: JSON.stringify({ theme: 'night' }),
  }), env, CTX);
  assert.equal(putPrefs.status, 200);
  assert.deepEqual(await putPrefs.json(), { prefs: { lang: null, theme: 'night' } });

  const putV1Prefs = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/v1/me/prefs', {
    method: 'PUT',
    headers: {
      origin: 'https://admin-sandbox.hearthcade.com',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: `__Host-gcp_admin=${adminTok}`,
    },
    body: JSON.stringify({ theme: 'day' }),
  }), env, CTX);
  assert.equal(putV1Prefs.status, 200);
  const v1PrefsJson = await putV1Prefs.json();
  assert.equal(v1PrefsJson.ok, true);
  assert.deepEqual(v1PrefsJson.data, { prefs: { lang: null, theme: 'day' } });

  for (const [method, path] of [
    ['GET', '/api/me/queue-seen'],
    ['POST', '/api/me/queue-seen'],
    ['DELETE', '/api/me/queue-seen'],
    ['GET', '/api/v1/me/queue-seen'],
    ['POST', '/api/v1/me/queue-seen'],
  ]) {
    const res = await worker.fetch(new Request(`https://admin-sandbox.hearthcade.com${path}`, {
      method,
      headers: {
        origin: 'https://admin-sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        cookie: `__Host-gcp_admin=${adminTok}`,
      },
      ...(method === 'POST' ? { body: JSON.stringify({ slugs: ['x'] }) } : {}),
    }), env, CTX);
    assert.equal(res.status, 404, `${method} ${path} on admin must return 404`);
  }
});

// ---- A-07: sandboxAccessUserFromRequest clamps >16-char email local parts to <= 16 chars ----
test('A-07: sandboxAccessUserFromRequest clamps >16-char email local parts to PROFILE_TEXT.nameMax (16)', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'a07-key-1', use: 'sig', alg: 'RS256' };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const signJwt = async (payload) => {
    const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'a07-key-1', typ: 'JWT' }));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const env = makeSandboxEnv({
    CF_ACCESS_TEAM_DOMAIN: 'proud-meadow-e01c.cloudflareaccess.com',
    CF_ACCESS_AUD: 'aud-a07-test',
    SANDBOX_ADMIN_EMAILS: 'danuberiverferryman@gmail.com,a@gmail.com',
  });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'https://proud-meadow-e01c.cloudflareaccess.com/cdn-cgi/access/certs') {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    const longJwt = await signJwt({
      iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
      aud: ['aud-a07-test'],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'danuberiverferryman@gmail.com',
    });
    const longUser = await sandboxAccessUserFromRequest(
      env,
      new Request('https://admin-sandbox.hearthcade.com/api/me', { headers: { 'cf-access-jwt-assertion': longJwt } }),
      'admin',
    );
    assert.ok(longUser, 'long-local-part Access email should provision admin user');
    assert.equal(longUser.name, 'danuberiverferry');
    assert.ok(textLength(longUser.name) <= PROFILE_TEXT.nameMax, `name length ${textLength(longUser.name)} > ${PROFILE_TEXT.nameMax}`);
    assert.equal(validDisplayName(longUser.name), true);

    const shortJwt = await signJwt({
      iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
      aud: ['aud-a07-test'],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'a@gmail.com',
    });
    const shortUser = await sandboxAccessUserFromRequest(
      env,
      new Request('https://admin-sandbox.hearthcade.com/api/me', { headers: { 'cf-access-jwt-assertion': shortJwt } }),
      'admin',
    );
    assert.ok(shortUser, 'short-local-part Access email should fall back to valid display name');
    assert.equal(shortUser.name, 'admin');
    assert.equal(validDisplayName(shortUser.name), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- A-13: health.deploy is true when DEPLOY_DRIVER === 'shared' even when CF_API_TOKEN/CF_ACCOUNT_ID are unset ----
test('A-13: GET /api/admin/overview reports health.deploy === true when DEPLOY_DRIVER === "shared" without CF_API_TOKEN/CF_ACCOUNT_ID', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const t = Date.now();
  const adminTok = 'sbx_admin_a13_tok_0123456789abcdef';
  const seedAdmin = async (env) => {
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, totp_enabled_at, created_at) VALUES ('u_adm_a13', 'adma13@example.com', 'AdmA13', '', 'admin', 'active', ?, ?)").run(t, t);
    env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, site) VALUES (?, 'u_adm_a13', ?, ?, ?, 'admin')").run(await sha256(adminTok), t, t + 600_000, t);
  };

  // Shared driver ready with LOADER + GAME_HOST + GAME_ZONE_ID, CF_API_TOKEN & CF_ACCOUNT_ID unset -> deploy: true
  const sharedEnv = makeSandboxEnv();
  delete sharedEnv.CF_API_TOKEN;
  delete sharedEnv.CF_ACCOUNT_ID;
  await seedAdmin(sharedEnv);
  const sharedRes = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/overview', {
    headers: { cookie: `__Host-gcp_admin=${adminTok}` },
  }), sharedEnv, CTX);
  assert.equal(sharedRes.status, 200);
  const sharedOverview = await sharedRes.json();
  assert.equal(sharedOverview.health.driver, 'shared');
  assert.deepEqual(sharedOverview.health.hosting_problems, []);
  assert.equal(sharedOverview.health.deploy, true);

  // Shared driver missing LOADER -> hosting_problems non-empty -> deploy: false
  const brokenSharedEnv = makeSandboxEnv({ LOADER: undefined });
  await seedAdmin(brokenSharedEnv);
  const brokenRes = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/overview', {
    headers: { cookie: `__Host-gcp_admin=${adminTok}` },
  }), brokenSharedEnv, CTX);
  assert.equal(brokenRes.status, 200);
  const brokenOverview = await brokenRes.json();
  assert.ok(brokenOverview.health.hosting_problems.length > 0);
  assert.equal(brokenOverview.health.deploy, false);

  // Cloudflare driver without CF_API_TOKEN / CF_ACCOUNT_ID -> deploy: false
  const cfEnv = makeSandboxEnv({ DEPLOY_DRIVER: 'cloudflare' });
  await seedAdmin(cfEnv);
  const cfRes = await worker.fetch(new Request('https://admin-sandbox.hearthcade.com/api/admin/overview', {
    headers: { cookie: `__Host-gcp_admin=${adminTok}` },
  }), cfEnv, CTX);
  assert.equal(cfRes.status, 200);
  const cfOverview = await cfRes.json();
  assert.equal(cfOverview.health.driver, 'cloudflare');
  assert.equal(cfOverview.health.deploy, false);
});

// ---- M3-B2: Sandbox same-origin SDK/kits/vendor/rt injection & routing ----
test('M3-B2: game-worker injects same-origin cfg.api, SDK/adapters, and rehomed importmap when PLATFORM_SAME_ORIGIN === "1"', async () => {
  const FILES = makeR2();
  await FILES.put('v/index.html', '<!doctype html><html><head><title>Game</title></head><body></body></html>');
  const PLAY_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const baseEnv = {
    FILES,
    PREFIX: 'v/',
    PLATFORM: 'https://sandbox.hearthcade.com',
    GAME_ID: 'g_m3b2',
    SLUG: 'm3b2-game',
    TITLE: 'M3B2 Game',
    VERSION: '1',
    ENV: 'live',
    PLAY_KEY,
    MANIFEST: JSON.stringify({
      engine: { id: 'unity', autoAdapt: true },
      imports: {
        '@gcp/core': 'https://sandbox.hearthcade.com/kits/v1/@gcp/core.js',
        three: 'https://sandbox.hearthcade.com/vendor/three.module.js?v=1',
        legacy: 'https://game-creator-platform.acct.workers.dev/vendor/legacy.js',
        external: 'https://cdn.example.com/vendor/lib.js',
      },
    }),
  };
  const tok = await signPlayToken({ g: 'g_m3b2', e: 'live', u: 'u_p1', n: 'Player1', k: 'verify', s: 's_m3b2', x: Math.floor(Date.now() / 1000) + 600 }, PLAY_KEY);
  const gameOrigin = 'https://gcp-abc123-live--sandbox.hearthcade.app';
  const reqUrl = `${gameOrigin}/~t/${tok}/index.html`;

  const sbxRes = await handleGame(new Request(reqUrl), { ...baseEnv, PLATFORM_SAME_ORIGIN: '1' }, CTX);
  assert.equal(sbxRes.status, 200);
  const sbxHtml = await sbxRes.text();
  const cfgMatch = sbxHtml.match(/window\.__GCP_CONFIG=([^;]+?)(?:;window\.__GCP_V=|<\/script>)/);
  assert.ok(cfgMatch, 'expected __GCP_CONFIG in HTML');
  const cfg = JSON.parse(cfgMatch[1].replace(/\\u003c/g, '<'));
  assert.equal(cfg.api, gameOrigin);
  assert.ok(sbxHtml.includes(`<script src="${gameOrigin}/sdk/gcp.js"`));
  assert.ok(sbxHtml.includes(`<script src="${gameOrigin}/sdk/adapters/generic-webgl.js"></script>`));
  assert.ok(sbxHtml.includes(`<script src="${gameOrigin}/sdk/adapters/unity.js"></script>`));
  const mapMatch = sbxHtml.match(/<script type="importmap">([^<]+)<\/script>/);
  assert.ok(mapMatch, 'expected importmap in HTML');
  const map = JSON.parse(mapMatch[1].replace(/\\u003c/g, '<'));
  assert.equal(map.imports['@gcp/core'], `${gameOrigin}/kits/v1/@gcp/core.js`);
  assert.equal(map.imports.three, `${gameOrigin}/vendor/three.module.js?v=1`);
  assert.equal(map.imports.legacy, `${gameOrigin}/vendor/legacy.js`);
  assert.equal(map.imports.external, 'https://cdn.example.com/vendor/lib.js');

  // Without PLATFORM_SAME_ORIGIN, legacy cross-origin platform URLs remain unchanged
  const prodRes = await handleGame(new Request(reqUrl), baseEnv, CTX);
  assert.equal(prodRes.status, 200);
  const prodHtml = await prodRes.text();
  assert.ok(prodHtml.includes('"api":"https://sandbox.hearthcade.com"'));
  assert.ok(prodHtml.includes('<script src="https://sandbox.hearthcade.com/sdk/gcp.js"'));
  assert.ok(prodHtml.includes('https://sandbox.hearthcade.com/kits/v1/@gcp/core.js'));
  assert.ok(prodHtml.includes('https://sandbox.hearthcade.com/vendor/three.module.js?v=1'));
  assert.ok(prodHtml.includes('https://sandbox.hearthcade.com/vendor/legacy.js'));
});

test('M3-B2: *--sandbox.hearthcade.app serves same-origin /sdk/*, /kits/*, /vendor/*, and /api/rt/* in sandbox without breaking prod or gates', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  const env = makeSandboxEnv({
    ASSETS: {
      fetch: async (req) => {
        const p = new URL(req.url).pathname;
        if (p === '/sdk/gcp.js' || p === '/kits/v1/@gcp/core.js' || p === '/vendor/three.module.js') {
          return new Response(`// asset ${p}`, { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
        }
        return new Response('Not found', { status: 404 });
      },
    },
  });

  // Same-origin SDK, kits, vendor work without play cookie (e.g. third-party cookies blocked)
  for (const p of ['/sdk/gcp.js', '/kits/v1/@gcp/core.js', '/vendor/three.module.js']) {
    const res = await worker.fetch(new Request(`https://gcp-abc123-live--sandbox.hearthcade.app${p}`), env, CTX);
    assert.equal(res.status, 200, `${p} should return 200`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(await res.text(), `// asset ${p}`);
  }

  // Same-origin /api/rt/* and /api/v1/rt/* reach rt handler (token-checked -> 401 on invalid token, not 403 gate or 404)
  for (const p of ['/api/rt/beat', '/api/v1/rt/beat']) {
    const res = await worker.fetch(new Request(`https://gcp-abc123-live--sandbox.hearthcade.app${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ t: 'invalid.token' }),
    }), env, CTX);
    assert.equal(res.status, 401, `${p} should reach rt auth handler`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // Bare root / on valid game host and /sdk/gcp.js on invalid game host stay 403 sandbox_admin_only
  for (const blockedUrl of [
    'https://gcp-abc123-live--sandbox.hearthcade.app/',
    'https://bogus--sandbox.hearthcade.app/sdk/gcp.js',
  ]) {
    const res = await worker.fetch(new Request(blockedUrl), env, CTX);
    assert.equal(res.status, 403, `${blockedUrl} must stay 403`);
    assert.equal((await res.json()).code, 'sandbox_admin_only');
  }

  // Production stage leaves *.hearthcade.app untouched (goes to serveSharedGame -> 404 unseeded game, NOT 200 ASSETS)
  globalThis.__HC_STAGE__ = 'production';
  const prodEnv = makeSandboxEnv({
    GAME_HOST_SUFFIX: '',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    ASSETS: env.ASSETS,
  });
  const prodRes = await worker.fetch(new Request('https://gcp-abc123-live.hearthcade.app/sdk/gcp.js'), prodEnv, CTX);
  assert.equal(prodRes.status, 404);
});

// ---- M3-B4: activeLoginId returns null on stale cookie + CF Access SSO, and sessions.id on active session ----
test('M3-B4: activeLoginId ignores stale session cookies under CF Access SSO so plays.login_id stays NULL and /api/rt/beat succeeds', async () => {
  globalThis.__HC_STAGE__ = 'sandbox';
  resetCfAccessJwksCache();
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'm3b4-key-1', use: 'sig', alg: 'RS256' };
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  const signJwt = async (payload) => {
    const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'm3b4-key-1', typ: 'JWT' }));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const t = Date.now();
  const env = makeSandboxEnv({
    CF_ACCESS_TEAM_DOMAIN: 'proud-meadow-e01c.cloudflareaccess.com',
    CF_ACCESS_AUD: 'aud-m3b4-test',
    SANDBOX_ADMIN_EMAILS: 'm3b4@example.com',
    PLAY_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  });
  await putSettings(env, { play_clock_do: false });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url) === 'https://proud-meadow-e01c.cloudflareaccess.com/cdn-cgi/access/certs') {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };

    const jwt = await signJwt({
      iss: 'https://proud-meadow-e01c.cloudflareaccess.com',
      aud: ['aud-m3b4-test'],
      exp: nowSec + 300,
      iat: nowSec,
      email: 'm3b4@example.com',
    });
    const staleCookie = '36c58308deadbeefdeadbeefdeadbeef';

    // 1. Stale cookie + CF Access SSO -> userFromRequest succeeds, activeLoginId === null, loginIdOf still returns sha256(staleCookie)
    const staleReq = new Request('https://sandbox.hearthcade.com/api/me', {
      headers: {
        cookie: `__Host-gcp_session=${staleCookie}`,
        'cf-access-jwt-assertion': jwt,
      },
    });
    const accessUser = await userFromRequest(env, staleReq, 'play');
    assert.ok(accessUser, 'CF Access SSO should authenticate user even with stale cookie');
    assert.equal(await activeLoginId(env, staleReq, 'play', null), null);
    assert.equal(await loginIdOf(staleReq, 'play', null), await sha256(staleCookie));

    // 2. End-to-end: POST /api/games/:slug/play with stale cookie + CF Access SSO writes login_id = NULL and /api/rt/beat succeeds
    env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_owner_b4', 'ownerb4@example.com', 'OwnerB4', '', 'user', 'active', ?)").run(t);
    env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, created_at, updated_at, published_at) VALUES ('pm3b4001', 'u_owner_b4', 'm3b4-game', 'M3B4 Game', 'live', 0, 1, ?, ?, ?)").run(t, t, t);
    env.DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, published_at) VALUES ('pm3b4001', 1, 'live', ?, ?)").run(t, t);

    const playRes = await worker.fetch(new Request('https://sandbox.hearthcade.com/api/games/m3b4-game/play', {
      method: 'POST',
      headers: {
        origin: 'https://sandbox.hearthcade.com',
        'sec-fetch-site': 'same-origin',
        cookie: `__Host-gcp_session=${staleCookie}`,
        'cf-access-jwt-assertion': jwt,
      },
    }), env, CTX);
    assert.equal(playRes.status, 200);
    const playBody = await playRes.json();
    const row = env.DB.sql.prepare('SELECT login_id FROM plays WHERE id = ?').get(playBody.session);
    assert.equal(row.login_id, null, 'plays.login_id must be NULL instead of stale cookie hash');

    const playUrl = new URL(playBody.url);
    const playTok = playUrl.searchParams.get('gcp_t');
    assert.ok(playTok, 'expected gcp_t play token in playBody.url');
    const beatRes = await worker.fetch(new Request(`${playUrl.origin}/api/rt/beat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ t: playTok, frames: 10, errors: [] }),
    }), env, CTX);
    assert.equal(beatRes.status, 200, 'heartbeat must not fail with 401 session_ended');
    assert.equal((await beatRes.json()).ok, true);

    // 3. Valid active session returns sessions.id (cached via userFromRequest and DB-checked on a fresh Request); expired returns null
    const liveTok = 'valid_session_m3b4_0123456789abcdef';
    const liveSid = await sha256(liveTok);
    env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, ?, ?, ?, 'app')").run(liveSid, accessUser.id, t, t + 600_000);

    const cachedReq = new Request('https://sandbox.hearthcade.com/api/me', { headers: { cookie: `__Host-gcp_session=${liveTok}` } });
    assert.ok(await userFromRequest(env, cachedReq, 'play'));
    assert.equal(await activeLoginId(env, cachedReq, 'play', null), liveSid);

    const directReq = new Request('https://sandbox.hearthcade.com/api/plays/ps_1/seen', { headers: { cookie: `__Host-gcp_session=${liveTok}` } });
    assert.equal(await activeLoginId(env, directReq, 'play', null), liveSid);

    const expTok = 'expired_session_m3b4_0123456789abcdef';
    const expSid = await sha256(expTok);
    env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, ?, ?, ?, 'app')").run(expSid, accessUser.id, t - 10_000, t - 1_000);
    const expReq = new Request('https://sandbox.hearthcade.com/api/plays/ps_1/seen', { headers: { cookie: `__Host-gcp_session=${expTok}` } });
    assert.equal(await activeLoginId(env, expReq, 'play', null), null);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- Gate 2 Repair: SocialHub.alarm() keeps p.login === '' alive while user is active, closes 4001 on suspended/ended ----
test('SocialHub.alarm() keeps CF Access SSO (p.login === "") open when user is active, closes 4001 when suspended or session ended', async () => {
  const DB = makeD1();
  const t = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_sso_active', 'a@example.com', 'ActiveSSO', '', 'admin', 'active', ?), ('u_sso_susp', 's@example.com', 'SuspSSO', '', 'admin', 'suspended', ?)").run(t, t);
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES ('sess_expired', 'u_sso_active', ?, ?, 'app')").run(t - 10_000, t - 1_000);

  const makeMockWs = (uid, login) => {
    let att = { uid, login, vis: true, hidAt: null, at: t, act: null, actAt: 0 };
    const ws = {
      closed: null,
      sent: [],
      deserializeAttachment: () => att,
      serializeAttachment: (v) => { att = v; },
      send: (m) => { ws.sent.push(m); },
      close: (code, reason) => { ws.closed = { code, reason }; },
    };
    return ws;
  };

  const runAlarm = async (sockets) => {
    const store = new Map([['checked', t - 400_000], ['uid', 'u_sso_active']]);
    let alarmAt = null;
    const ctx = {
      getWebSockets: () => sockets.filter((w) => w.closed === null),
      storage: {
        get: async (k) => store.get(k),
        put: async (k, v) => { store.set(k, v); },
        getAlarm: async () => alarmAt,
        setAlarm: async (at) => { alarmAt = at; },
      },
    };
    const hub = new SocialHub(ctx, { DB });
    await hub.alarm();
  };

  // 1. p.login === '' with active user -> stays open (not closed 4001)
  const wsActiveSso = makeMockWs('u_sso_active', '');
  await runAlarm([wsActiveSso]);
  assert.equal(wsActiveSso.closed, null, 'active CF Access SSO user with empty login must stay connected');
  assert.ok(wsActiveSso.deserializeAttachment(), 'attachment must stay intact');

  // 2. p.login === '' with suspended user -> closed 4001
  const wsSuspSso = makeMockWs('u_sso_susp', '');
  await runAlarm([wsSuspSso]);
  assert.deepEqual(wsSuspSso.closed, { code: 4001, reason: 'Signed out' });

  // 3. p.login === real expired session ID -> closed 4001
  const wsExpired = makeMockWs('u_sso_active', 'sess_expired');
  await runAlarm([wsExpired]);
  assert.deepEqual(wsExpired.closed, { code: 4001, reason: 'Signed out' });
});
