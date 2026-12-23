// PR-2B Layer 2/3/4 Acceptance & Regression Suite:
// - /api/v1/* { ok: true, data } & { ok: false, error: { code, message, requestId } } vs legacy /api/* & 11 preserved exports
// - GET /me/purchases?status=paid|refunded authoritative server filtering
// - Streaming /orders.csv (ReadableStream + LIMIT 500 batches) & spreadsheet formula-injection escaping
// - watch_tickets minting, single-use consumption on GET /rt/room & GameRoom, rejection of unauthenticated ?watch=1
// - Explicit mfaUsed in src/auth.ts + 2FA disable revoking all other sessions, rotating current session, closing SocialHub WS
// - WEBHOOK_PATHS CSRF/Origin & userFromRequest exemptions (all 8 paths), strict signature rejection, Origin mismatch 403, admin site isolation
// - CONFIRM regexes (hosting/rollout, storage-requests/:id, copyright, social-reports/:id)
// - [ARCH-P2-1] NEEDS.community for Clips/Levels hide & review replies rid, collaborator /api/media/* access, retryPreview branch check, 4 MCP fixes
// - [ARCH-P2-6] strictly read-only GET /admin/games/:id/release, GET /api/games/:slug, GET /api/clips/:id + idempotent POST /view
// - GameTally.add() atomic rollback on db.batch throw (no double-counting)
// - SocialHub WS security, forgetGame() R2+D1 cleanup, gameAnalytics SQL aggregations, web rule consolidation
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
globalThis.WebSocketRequestResponsePair ??= class WebSocketRequestResponsePair {
  constructor(request, response) { this.request = request; this.response = response; }
};
globalThis.WebSocketPair ??= class WebSocketPair {
  constructor() {
    const make = () => ({
      sent: [], closed: null, attachment: null, readyState: 1, peer: null,
      send(m) { this.sent.push(typeof m === 'string' ? JSON.parse(m) : m); },
      close(code, reason) {
        this.closed = { code, reason };
        this.readyState = 3;
        if (this.peer) { this.peer.closed = { code, reason }; this.peer.readyState = 3; }
      },
      serializeAttachment(v) { this.attachment = v == null ? null : structuredClone(v); },
      deserializeAttachment() { return this.attachment; },
    });
    this[0] = make();
    this[1] = make();
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
};

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const { Hono } = await import('hono');
const apiMod = await import('../src/routes/api.ts');
const { api, apiV1, webhooks } = apiMod;
const { default: worker } = await import('../src/index.ts');
const { admin } = await import('../src/routes/admin.ts');
const { rt } = await import('../src/routes/rt.ts');
const { createSessionCookies } = await import('../src/auth.ts');
const tf = await import('../src/two-factor.ts');
const { adminSensitive } = await import('../src/admin-confirm.ts');
const { GameTally } = await import('../src/clock-do.ts');
const { GameRoom } = await import('../src/room.ts');
const { SocialHub } = await import('../src/social.ts');
const { forgetGame } = await import('../src/cleanup.ts');
const { gameAnalytics } = await import('../src/analytics.ts');
const { escapeCsvCell, streamOrdersCsv } = await import('../src/services/earnings.ts');
const { TOOLS } = await import('../src/mcp/tools.ts');
const { COLLAB_TOOLS } = await import('../src/mcp/collab-tools.ts');
const { NEEDS } = await import('../src/collab-core.ts');
const { addDays, dayOf, hmacHex, sha256 } = await import('../src/util.ts');
const { retentionOf } = await import('../src/events.js');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { playKey, storeKey } = await import('../src/deploy.ts');
const { signPlayToken } = await import('../src/runtime/game-worker.js');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (q) => stmt(q),
    batch: async (list) => {
      sql.exec('BEGIN');
      try {
        const out = [];
        for (const s of list) out.push(await s.run());
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    sql,
  };
}

function makeR2(initial = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(initial)) {
    const bytes = typeof v === 'string' ? new TextEncoder().encode(v) : v;
    map.set(k, { body: bytes, etag: `"e-${k}"`, contentType: k.endsWith('.png') ? 'image/png' : 'application/octet-stream' });
  }
  return {
    map,
    async put(key, val, opts = {}) {
      const bytes = val instanceof Uint8Array ? val : new TextEncoder().encode(String(val));
      map.set(key, { body: bytes, etag: `"e-${key}"`, contentType: opts?.httpMetadata?.contentType || 'application/octet-stream' });
    },
    async get(key) {
      const item = map.get(key);
      if (!item) return null;
      return {
        key,
        size: item.body.byteLength,
        httpEtag: item.etag,
        httpMetadata: { contentType: item.contentType },
        async text() { return new TextDecoder().decode(item.body); },
        async arrayBuffer() { return item.body.slice().buffer; },
        body: new ReadableStream({
          start(c) {
            c.enqueue(item.body);
            c.close();
          },
        }),
      };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) map.delete(k);
    },
    async list({ prefix = '' } = {}) {
      const objects = [...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, item]) => ({
        key,
        size: item.body.byteLength,
        uploaded: new Date(1),
      }));
      return { objects, truncated: false };
    },
  };
}

function makeDoStorage() {
  const data = new Map();
  let alarm = null;
  return {
    data,
    async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; },
    async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { data.delete(k); },
    async deleteAll() { data.clear(); alarm = null; },
    async getAlarm() { return alarm; },
    async setAlarm(t) { alarm = t; },
    async deleteAlarm() { alarm = null; },
  };
}

function makeDoCtx(storage = makeDoStorage()) {
  const sockets = [];
  return {
    storage,
    sockets,
    getWebSockets: () => sockets.filter((s) => s.readyState === 1),
    acceptWebSocket: (ws) => { sockets.push(ws); },
    setWebSocketAutoResponse: () => {},
    waitUntil: () => {},
  };
}

async function withWsResponse(fn) {
  const RealResponse = globalThis.Response;
  globalThis.Response = class MockWsResponse extends RealResponse {
    constructor(body, init = {}) {
      if (init && init.status === 101) {
        super(null, { status: 200, headers: init.headers });
        this._wsStatus = 101;
        this.webSocket = init.webSocket;
      } else {
        super(body, init);
      }
    }
    get status() {
      return this._wsStatus ?? super.status;
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.Response = RealResponse;
  }
}

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const WORKER_CTX = { waitUntil: () => {}, passThroughOnException: () => {} };
function makeEnv(extra = {}) {
  const DB = d1();
  const FILES = makeR2();
  const kv = new Map();
  const OAUTH_KV = {
    async get(k) { return kv.get(k) ?? null; },
    async put(k, v) { kv.set(k, v); },
    async delete(k) { kv.delete(k); },
    async list() { return { keys: [...kv.keys()].map((name) => ({ name })), list_complete: true }; },
  };
  return {
    DB,
    FILES,
    OAUTH_KV,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    CREATOR_ORIGIN: 'https://creator.hearthcade.test',
    ADMIN_ORIGIN: 'https://admin.hearthcade.test',
    ...extra,
  };
}

function seedUser(db, id, role = 'user', extra = {}) {
  const email = extra.email || `${id}@example.test`;
  const name = extra.name || id;
  db.sql.prepare(
    "INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at, email_verified_at) VALUES (?, ?, ?, '', ?, ?, 1, ?, 1)",
  ).run(id, email, name, role, extra.status || 'active', extra.totp_enabled_at ?? null);
}

function seedProject(db, id, ownerId, extra = {}) {
  db.sql.prepare(
    "INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, next_version, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1)",
  ).run(
    id,
    ownerId,
    extra.slug || id,
    extra.title || `Title ${id}`,
    extra.status ?? 'live',
    extra.price_cents ?? 0,
    extra.live_version ?? 1,
    extra.next_version ?? 2,
  );
}

function mountApiApp(env, userRef = { current: null }, site = 'play') {
  const host = new Hono();
  host.onError((e, c) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/api/v1/')) return apiMod.apiV1 ? workerErrorV1(e, c) : c.json({ error: e.message }, 500);
    return c.json({ error: e.message, code: e.code || 'error' }, e.status || 500);
  });
  host.use('*', async (c, next) => {
    c.env = env;
    c.set('origin', env.PUBLIC_ORIGIN);
    c.set('reqOrigin', env.PUBLIC_ORIGIN);
    c.set('site', site);
    c.set('sites', { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN, split: true });
    c.set('user', userRef.current);
    await next();
  });
  host.route('/api/v1/admin', admin);
  host.route('/api/admin', admin);
  host.route('/api/v1', apiV1);
  host.route('/api', api);
  host.route('/webhooks', webhooks);
  return host;
}

function workerErrorV1(e, c) {
  const status = e.status || 500;
  return c.json(
    {
      ok: false,
      error: {
        code: e.code || 'error',
        message: e.message || 'Internal error',
        requestId: c.req.header('x-request-id') || 'req_test',
      },
    },
    status,
  );
}

// ---------------------------------------------------------------------------
// 1. /api/v1/* envelopes vs legacy /api/* & 11 preserved exports
// ---------------------------------------------------------------------------
test('api.ts preserves all 11 named exports and wraps /api/v1/* responses in unified envelopes', async () => {
  const expectedExports = [
    'api',
    'requireConfirmed',
    'stepUpByFactor',
    'processStripeEvent',
    'retryStripeEvents',
    'trialStats',
    'LOGIN_MAIL_PER_H',
    'TWO_FACTOR_CODES_PER_15_MIN',
    'TWO_FACTOR_CODES_PER_DAY',
    'REPORT_REASONS',
    'takeOffline',
  ];
  for (const name of expectedExports) {
    assert.ok(apiMod[name] !== undefined, `Expected export ${name} on src/routes/api.ts`);
  }

  const env = makeEnv();
  const resLegacy = await worker.fetch(new Request('https://hearthcade.test/api/config'), env, WORKER_CTX);
  assert.equal(resLegacy.status, 200);
  const bodyLegacy = await resLegacy.json();
  assert.equal('ok' in bodyLegacy, false, 'legacy /api/config returns raw object');
  assert.ok(bodyLegacy.settings);

  const resV1 = await worker.fetch(new Request('https://hearthcade.test/api/v1/config'), env, WORKER_CTX);
  assert.equal(resV1.status, 200);
  const bodyV1 = await resV1.json();
  assert.equal(bodyV1.ok, true);
  assert.ok(bodyV1.data?.settings);

  const errLegacy = await worker.fetch(new Request('https://hearthcade.test/api/games/no-such-slug'), env, WORKER_CTX);
  assert.equal(errLegacy.status, 404);
  const errLegacyJson = await errLegacy.json();
  assert.equal('ok' in errLegacyJson, false);
  assert.equal(errLegacyJson.code, 'not_found');

  const errV1 = await worker.fetch(new Request('https://hearthcade.test/api/v1/games/no-such-slug'), env, WORKER_CTX);
  assert.equal(errV1.status, 404);
  const errV1Json = await errV1.json();
  assert.equal(errV1Json.ok, false);
  assert.equal(errV1Json.error.code, 'not_found');
  assert.ok(typeof errV1Json.error.requestId === 'string' && errV1Json.error.requestId.length > 0);
  assert.ok(typeof errV1Json.error.message === 'string');

  const missV1 = await worker.fetch(new Request('https://hearthcade.test/api/v1/does-not-exist'), env, WORKER_CTX);
  assert.equal(missV1.status, 404);
  const missV1Json = await missV1.json();
  assert.equal(missV1Json.ok, false);
  assert.equal(missV1Json.error.code, 'not_found');
});

// ---------------------------------------------------------------------------
// 2. GET /me/purchases?status=paid|refunded authoritative server filtering
// ---------------------------------------------------------------------------
test('GET /api/v1/me/purchases?status=paid|refunded filters authoritatively on the server', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_maker');
  seedUser(env.DB, 'u_buyer');
  for (let i = 1; i <= 5; i++) seedProject(env.DB, `g${i}`, 'u_maker', { price_cents: 500 });

  const statuses = [
    ['pur_1', 'g1', 'paid'],
    ['pur_2', 'g2', 'dispute_won'],
    ['pur_3', 'g3', 'won_duplicate'],
    ['pur_4', 'g4', 'refunded'],
    ['pur_5', 'g5', 'dispute_lost'],
  ];
  for (const [id, pid, st] of statuses) {
    env.DB.sql.prepare(
      "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency) VALUES (?, 'u_buyer', ?, 'u_maker', 500, 75, 425, 'stripe', ?, ?, 1000, 'gbp')",
    ).run(id, pid, `cs_${id}`, st);
  }

  const host = mountApiApp(env, { current: { id: 'u_buyer', email: 'u_buyer@example.test', name: 'Buyer', role: 'user', status: 'active' } });

  const rPaid = await host.request('https://hearthcade.test/api/v1/me/purchases?status=paid');
  assert.equal(rPaid.status, 200);
  const jPaid = await rPaid.json();
  assert.equal(jPaid.ok, true);
  assert.equal(jPaid.data.total, 3);
  assert.deepEqual(
    jPaid.data.purchases.map((p) => p.status).sort(),
    ['dispute_won', 'paid', 'won_duplicate'],
  );

  const rRef = await host.request('https://hearthcade.test/api/v1/me/purchases?status=refunded');
  assert.equal(rRef.status, 200);
  const jRef = await rRef.json();
  assert.equal(jRef.data.total, 1);
  assert.deepEqual(
    jRef.data.purchases.map((p) => p.id),
    ['pur_4'],
  );

  const rAll = await host.request('https://hearthcade.test/api/v1/me/purchases?status=all');
  assert.equal((await rAll.json()).data.total, 5);
});

// ---------------------------------------------------------------------------
// 3. Streaming /orders.csv (LIMIT 500 batches) & formula-injection escaping
// ---------------------------------------------------------------------------
test('streaming /orders.csv paginates across >500 rows in LIMIT 500 batches and escapes spreadsheet formulas', async () => {
  assert.equal(escapeCsvCell('=cmd()'), '"\'=cmd()"');
  assert.equal(escapeCsvCell('+1+1'), '"\'+1+1"');
  assert.equal(escapeCsvCell('-2+3'), '"\'-2+3"');
  assert.equal(escapeCsvCell('@SUM(A1)'), '"\'@SUM(A1)"');
  assert.equal(escapeCsvCell('\t=1'), '"\'\t=1"');
  assert.equal(escapeCsvCell('\r=1'), '"\'\r=1"');
  assert.equal(escapeCsvCell('=A"B'), '"\'=A""B"');

  const env = makeEnv();
  seedUser(env.DB, 'u_maker');
  seedProject(env.DB, 'g_inj', 'u_maker', { title: '=HYPERLINK("http://evil","Click")', price_cents: 500 });
  seedProject(env.DB, 'g_ok', 'u_maker', { title: 'Normal "Game"', price_cents: 500 });

  const insUser = env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 1)");
  const ins = env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency) VALUES (?, ?, ?, 'u_maker', 500, 75, 425, 'stripe', ?, 'paid', ?, 'gbp')",
  );
  for (let i = 0; i < 505; i++) {
    const uid = `u_b_${i}`;
    insUser.run(uid, `${uid}@example.test`);
    ins.run(`pur_${String(i).padStart(4, '0')}`, uid, i === 0 ? 'g_inj' : 'g_ok', `cs_${i}`, 1_700_000_000_000 + i);
  }

  const host = mountApiApp(env, { current: { id: 'u_maker', email: 'u_maker@example.test', name: 'Maker', role: 'user', status: 'active', creator: 1, creator_plan: 'lifetime' } });
  const res = await host.request('https://hearthcade.test/api/v1/console/earnings/orders.csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /^text\/csv/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'CSV starts with UTF-8 BOM');
  const csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  assert.ok(csv.startsWith('\uFEFForder_id,project_id,title,'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 506, 'header + 505 streamed rows across 2 LIMIT 500 cursor batches');
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil"",""Click""\)"/);
  assert.match(csv, /"Normal ""Game"""/);

  // Direct streamOrdersCsv check verifies stream yields multiple chunks across 500-row batches
  const stream = streamOrdersCsv(env, 'u_maker', null);
  const reader = stream.getReader();
  let chunks = 0;
  while (true) {
    const { done } = await reader.read();
    if (done) break;
    chunks++;
  }
  assert.ok(chunks >= 3, `Expected >=3 chunks (header + 500 + 5), got ${chunks}`);
});

// ---------------------------------------------------------------------------
// 4. watch_tickets: minting, single-use consumption on /rt/room & GameRoom, reject ?watch=1
// ---------------------------------------------------------------------------
test('watch_tickets mint after authorization, consume single-use on /rt/room and GameRoom, and reject raw ?watch=1', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_owner');
  seedUser(env.DB, 'u_viewer');
  seedUser(env.DB, 'u_stranger');
  seedProject(env.DB, 'glive001', 'u_owner', { slug: 'live-game' });
  env.DB.sql.prepare("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_owner', 'u_viewer', 1), ('u_viewer', 'u_owner', 1)").run();

  let sharedRoom = 'match-9';   // the room the friend shares now (SocialHub watchInfo)
  const socialStub = {
    watchInfo: async () => ({ game: { id: 'glive001', slug: 'live-game', title: 'Live' }, room: sharedRoom }),
  };
  env.SOCIAL = { idFromName: (id) => id, get: () => socialStub };

  const userRef = { current: { id: 'u_stranger', email: 's@example.test', name: 'S', role: 'user', status: 'active' } };
  const host = mountApiApp(env, userRef);

  // Non-friend rejected
  const deny = await host.request('https://hearthcade.test/api/v1/games/live-game/watch-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ friend_id: 'u_owner' }),
  });
  assert.equal(deny.status, 404);

  // Friend succeeds and mints watch_ticket
  userRef.current = { id: 'u_viewer', email: 'v@example.test', name: 'V', role: 'user', status: 'active' };
  const mintRes = await host.request('https://hearthcade.test/api/v1/games/live-game/watch-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ friend_id: 'u_owner' }),
  });
  assert.equal(mintRes.status, 200);
  const mintJson = await mintRes.json();
  assert.equal(mintJson.ok, true);
  assert.equal(mintJson.data.room, 'match-9');
  assert.equal(mintJson.data.scope, 'watch:match-9');
  assert.match(mintJson.data.ticket, /^wt_/);

  // Prepare rt token + ROOMS DO stub
  const exp = Math.floor(Date.now() / 1000) + 600;
  const tok = await signPlayToken(
    { g: 'glive001', e: 'live', u: 'u_viewer', k: 'player', n: 'V', s: 'sid_v', x: exp },
    await playKey(env, 'glive001', 'live'),
  );
  env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('sid_v', 'glive001', 1, 'live', 'u_viewer', 'player', 1, 1)").run();

  const forwardedUrls = [];
  const rtEnv = {
    ...env,
    ROOMS: {
      idFromName: (k) => k,
      get: () => ({
        fetch: async (req) => {
          forwardedUrls.push(req.url);
          return new Response('forwarded', { status: 200 });
        },
      }),
    },
  };
  const rtHost = new Hono();
  rtHost.onError((e, c) => c.json({ error: e.message, code: e.code }, e.status || 500));
  rtHost.use('*', async (c, next) => { c.env = rtEnv; await next(); });
  rtHost.route('/rt', rt);

  // Unauthenticated raw ?watch=1 rejected 403
  const rawWatch = await rtHost.request(`https://hearthcade.test/rt/room?t=${encodeURIComponent(tok)}&room=match-9&watch=1`);
  assert.equal(rawWatch.status, 403);
  assert.equal((await rawWatch.json()).code, 'not_watchable');

  // Valid watch_ticket succeeds once
  const okWatch = await rtHost.request(
    `https://hearthcade.test/rt/room?t=${encodeURIComponent(tok)}&room=match-9&watch=1&watch_ticket=${encodeURIComponent(mintJson.data.ticket)}`,
  );
  assert.equal(okWatch.status, 200);
  assert.equal(forwardedUrls.length, 1);
  assert.match(forwardedUrls[0], /wsig=[0-9a-f]+/);

  // Replaying same ticket fails 403 (single-use)
  const replay = await rtHost.request(
    `https://hearthcade.test/rt/room?t=${encodeURIComponent(tok)}&room=match-9&watch=1&watch_ticket=${encodeURIComponent(mintJson.data.ticket)}`,
  );
  assert.equal(replay.status, 403);

  // Direct GameRoom DO upgrade with watch_ticket: consumes once, rejects replay
  const room = new GameRoom(makeDoCtx(), env);
  await withWsResponse(async () => {
    const p1 = await room.fetch(new Request('https://do/room?g=glive001&e=live&r=r2&uid=u_owner', { headers: { upgrade: 'websocket' } }));
    assert.equal(p1.status, 101);
    // the friend plays the game and shares room r2 now: a ticket for that room (review 2026-12-20 F7: only the shared room)
    sharedRoom = 'r2';
    env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('sid_o', 'glive001', 1, 'live', 'u_owner', 'player', ?1, ?1)").run(Date.now());
    const t2 = (await (await host.request('https://hearthcade.test/api/v1/games/live-game/watch-ticket', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ room: 'r2' }),
    })).json()).data.ticket;
    const w1 = await room.fetch(new Request(`https://do/room?g=glive001&e=live&r=r2&uid=u_viewer&w=1&watch_ticket=${t2}`, { headers: { upgrade: 'websocket' } }));
    assert.equal(w1.status, 101);
    assert.equal(w1.webSocket.closed, null);
    const w2 = await room.fetch(new Request(`https://do/room?g=glive001&e=live&r=r2&uid=u_viewer&w=1&watch_ticket=${t2}`, { headers: { upgrade: 'websocket' } }));
    assert.equal(w2.webSocket.closed?.code, 4003);
  });
});

// ---------------------------------------------------------------------------
// 5. Explicit mfaUsed in src/auth.ts + 2FA disable session rotation & SocialHub WS close
// ---------------------------------------------------------------------------
test('createSessionCookies honours explicit mfaUsed and 2FA disable revokes other sessions, rotates current session, and closes SocialHub sockets', async () => {
  const env = makeEnv();
  const closedSocial = [];
  env.SOCIAL = {
    idFromName: (uid) => uid,
    get: (uid) => ({
      closeAll: async () => { closedSocial.push(uid); },
      closeLogin: async () => { closedSocial.push(uid); },
    }),
  };

  seedUser(env.DB, 'u_2fa', 'user');
  const t0 = Date.now() - 60_000;
  const setup = await tf.beginSetup(env, { id: 'u_2fa', email: 'u_2fa@example.test' }, 'HearthCade', t0);
  const code = await tf.totpAt(tf.unbase32(setup.secret), tf.stepOf(t0));
  await tf.confirmSetup(env, 'u_2fa', code, t0);

  // Explicit mfaUsed = false leaves mfa_at NULL even though user has totp_enabled_at set!
  const req = new Request('https://hearthcade.test/api/v1/auth/login/verify');
  const cNoMfa = await createSessionCookies(env, req, 'u_2fa', 'email', 'play', false);
  const tokNoMfa = cNoMfa[0].split(';')[0].split('=')[1];
  const rowNoMfa = env.DB.sql.prepare('SELECT id, mfa_at FROM sessions WHERE id = ?').get(await sha256(tokNoMfa));
  assert.equal(rowNoMfa.mfa_at, null);

  // Explicit mfaUsed = true sets mfa_at
  const cMfa = await createSessionCookies(env, req, 'u_2fa', 'email', 'play', true);
  const tokMfa = cMfa[0].split(';')[0].split('=')[1];
  const rowMfa = env.DB.sql.prepare('SELECT id, mfa_at FROM sessions WHERE id = ?').get(await sha256(tokMfa));
  assert.ok(rowMfa.mfa_at > 0);

  // Seed another active session on admin site too
  await createSessionCookies(env, new Request('https://admin.hearthcade.test/'), 'u_2fa', 'email', 'admin', true);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u_2fa'").get().n, 3);

  const disableCode = await tf.totpAt(tf.unbase32(setup.secret), tf.stepOf(Date.now()));
  const res = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/account/2fa/disable', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://hearthcade.test',
        cookie: `__Secure-gcp_session=${tokMfa}`,
      },
      body: JSON.stringify({ code: disableCode }),
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.ended, 2);
  assert.ok(closedSocial.includes('u_2fa'), 'closeUserSocialSockets invoked on 2FA disable');

  const remaining = env.DB.sql.prepare("SELECT id, mfa_at FROM sessions WHERE user_id = 'u_2fa'").all();
  assert.equal(remaining.length, 1, 'only the rotated current session remains');
  assert.notEqual(remaining[0].id, rowMfa.id, 'session token rotated');
  assert.equal(remaining[0].mfa_at, null, '2FA disabled session has mfa_at NULL');
});

// ---------------------------------------------------------------------------
// 6. WEBHOOK_PATHS CSRF/auth exemptions, signature rejection, Origin 403, admin site 404
// ---------------------------------------------------------------------------
test('WEBHOOK_PATHS bypass CSRF/auth and enforce signatures; cross-origin mutations return 403; /api/v1/admin/* 404s off admin origin', async () => {
  const env = makeEnv({
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    WISE_WEBHOOK_PUBLIC_KEY: 'invalid-pem',
    DIDIT_WEBHOOK_SECRET: 'didit_sec',
    TAXBANDITS_CLIENT_ID: 'tb_id',
    TAXBANDITS_CLIENT_SECRET: 'tb_sec',
    TAXBANDITS_USER_TOKEN: 'tb_tok',
  });

  const webhookPaths = [
    '/webhooks/stripe',
    '/webhooks/wise',
    '/webhooks/didit',
    '/webhooks/taxbandits',
    '/api/stripe/webhook',
    '/api/wise/webhook',
    '/api/didit/webhook',
    '/api/taxbandits/webhook',
    '/api/v1/stripe/webhook',
    '/api/v1/wise/webhook',
    '/api/v1/didit/webhook',
    '/api/v1/taxbandits/webhook',
  ];
  for (const path of webhookPaths) {
    const res = await worker.fetch(
      new Request(`https://hearthcade.test${path}`, {
        method: 'POST',
        headers: { origin: 'https://third-party-provider.example', 'content-type': 'application/json' },
        body: '{}',
      }),
      env,
      WORKER_CTX,
    );
    assert.notEqual(res.status, 403, `${path} must bypass CSRF Origin check`);
    assert.notEqual(res.status, 404, `${path} must be routed`);
    assert.ok(res.status === 400 || res.status === 401, `${path} rejects unsigned payload (${res.status})`);
  }

  // Origin mismatch on /api/v1/games returns 403
  const csrfRes = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/games/demo/view', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(csrfRes.status, 403);
  const csrfJson = await csrfRes.json();
  assert.equal(csrfJson.ok, false);
  assert.equal(csrfJson.error.code, 'csrf');

  // /api/v1/admin/* 404s on play & creator sites, allowed (401 unauth) on admin site (non-local split origins)
  const splitEnv = { ...env, DEPLOY_DRIVER: '' };
  for (const origin of ['https://hearthcade.test', 'https://creator.hearthcade.test']) {
    const r404 = await worker.fetch(new Request(`${origin}/api/v1/admin/overview`), splitEnv, WORKER_CTX);
    assert.equal(r404.status, 404, `admin API must 404 on ${origin}`);
    assert.equal((await r404.json()).ok, false);
  }
  const rAdm = await worker.fetch(new Request('https://admin.hearthcade.test/api/v1/admin/overview'), splitEnv, WORKER_CTX);
  assert.equal(rAdm.status, 401, 'admin API reaches admin auth guard on admin origin');
});

// ---------------------------------------------------------------------------
// 7. CONFIRM regexes
// ---------------------------------------------------------------------------
test('admin CONFIRM regexes match newly added sensitive routes', () => {
  for (const p of ['/hosting/rollout', '/storage-requests/sr_123', '/copyright', '/social-reports/rep_1']) {
    assert.equal(adminSensitive(p), true, `Expected adminSensitive("${p}") to be true`);
  }
  assert.equal(adminSensitive('/collections/featured'), false);
});

// ---------------------------------------------------------------------------
// 8. [ARCH-P2-1] NEEDS.community, collaborator /api/media/*, retryPreview branch check, 4 MCP fixes
// ---------------------------------------------------------------------------
test('[ARCH-P2-1] NEEDS.community, collaborator media access, retryPreview branch isolation & MCP NEEDS/audit alignment', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_owner');
  seedUser(env.DB, 'u_mod');
  seedUser(env.DB, 'u_dev');
  seedUser(env.DB, 'u_other');
  seedProject(env.DB, 'g_comm', 'u_owner', { slug: 'comm-game', status: 'draft' });
  env.DB.sql.prepare("UPDATE projects SET cover_key = 'covers/g_comm-abc.png' WHERE id = 'g_comm'").run();
  await env.FILES.put('covers/g_comm-abc.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { httpMetadata: { contentType: 'image/png' } });

  // u_mod has store: 2 (NEEDS.community), u_dev has dev: 1 (view only, no community edit)
  env.DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_comm', 'u_mod', 'member', '{\"store\":2}', 'u_owner', 1, 1)").run();
  env.DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_comm', 'u_dev', 'member', '{\"dev\":1}', 'u_owner', 1, 1)").run();

  env.DB.sql.prepare(
    "INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, created_at) VALUES ('clp_1', 'g_comm', 'u_other', 'clips/clp_1.webm', 'video/webm', 100, 1000, 1)",
  ).run();
  env.DB.sql.prepare(
    "INSERT INTO levels (id, project_id, env, user_id, title, data, bytes, created_at, updated_at) VALUES ('lvl_1', 'g_comm', 'live', 'u_other', 'Stage 1', '{}', 2, 1, 1)",
  ).run();
  env.DB.sql.prepare(
    "INSERT INTO reviews (project_id, user_id, rating, body, created_at, updated_at, ref) VALUES ('g_comm', 'u_other', 5, 'Great!', 1, 1, 'revref1')",
  ).run();

  const userRef = { current: { id: 'u_mod', email: 'm@example.test', name: 'Mod', role: 'user', status: 'active' } };
  const host = mountApiApp(env, userRef);

  // Store-edit collaborator can hide clip & level
  assert.equal(
    (await host.request('https://hearthcade.test/api/v1/clips/clp_1/hidden', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hidden: true }),
    })).status,
    200,
  );
  assert.equal(
    (await host.request('https://hearthcade.test/api/v1/levels/lvl_1/hidden', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hidden: true }),
    })).status,
    200,
  );

  // Dev-only collaborator cannot hide clip or level
  userRef.current = { id: 'u_dev', email: 'd@example.test', name: 'Dev', role: 'user', status: 'active' };
  assert.equal(
    (await host.request('https://hearthcade.test/api/v1/clips/clp_1/hidden', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hidden: false }),
    })).status,
    403,
  );
  assert.equal(
    (await host.request('https://hearthcade.test/api/v1/levels/lvl_1/hidden', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hidden: false }),
    })).status,
    403,
  );

  // Unpublished /api/v1/media/*: accessible to collaborator (u_dev), 404 for unrelated u_other
  assert.equal((await host.request('https://hearthcade.test/api/v1/media/covers/g_comm-abc.png')).status, 200);
  userRef.current = { id: 'u_other', email: 'o@example.test', name: 'Other', role: 'user', status: 'active' };
  assert.equal((await host.request('https://hearthcade.test/api/v1/media/covers/g_comm-abc.png')).status, 404);

  // Reviews rid visible only to NEEDS.community (make project live for reviews route)
  env.DB.sql.prepare("UPDATE projects SET status = 'live' WHERE id = 'g_comm'").run();
  userRef.current = { id: 'u_mod', email: 'm@example.test', name: 'Mod', role: 'user', status: 'active' };
  const revMod = await (await host.request('https://hearthcade.test/api/v1/games/comm-game/reviews')).json();
  assert.equal(revMod.data.reviews[0].rid, 'u_other');
  userRef.current = { id: 'u_dev', email: 'd@example.test', name: 'Dev', role: 'user', status: 'active' };
  const revDev = await (await host.request('https://hearthcade.test/api/v1/games/comm-game/reviews')).json();
  assert.equal(revDev.data.reviews[0].rid, undefined);

  // retryPreview branch check: branch collaborator cannot retry main failed version
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, status, branch, created_at) VALUES ('g_comm', 1, 'failed', NULL, 1)").run();
  env.DB.sql.prepare("INSERT INTO branches (id, project_id, name, created_by, status, created_at, updated_at) VALUES ('br_1', 'g_comm', 'feat-a', 'u_dev', 'open', 1, 1)").run();
  env.DB.sql.prepare("UPDATE project_members SET perms = '{\"dev\":2}' WHERE project_id = 'g_comm' AND user_id = 'u_dev'").run();
  const deployTool = TOOLS.find((t) => t.name === 'deploy_preview');
  const accessMap = new Map([['g_comm', { owner: false, admin: false, dev: 2, store: 0, buyers: 0, data: 0, pricing: 0, finance: 0, merge: false, publish: false }]]);
  await assert.rejects(
    deployTool.run(
      { project: 'g_comm', branch: 'feat-a', retry_version: 1 },
      { env, user: { id: 'u_dev', name: 'Dev', role: 'user' }, origin: env.PUBLIC_ORIGIN, client: 'test', tool: 'deploy_preview', allowedProjects: null, access: accessMap },
    ),
    /not on branch feat-a/,
  );

  // Verify NEEDS & audit alignment in MCP tools
  const toolsSrc = readFileSync(resolve(ROOT, 'src/mcp/tools.ts'), 'utf8');
  const collabToolsSrc = readFileSync(resolve(ROOT, 'src/mcp/collab-tools.ts'), 'utf8');
  assert.deepEqual(NEEDS.community, { area: 'store', level: 2 });
  assert.match(toolsSrc, /name: 'jam'[\s\S]*logEvent\(/);
  assert.match(toolsSrc, /name: 'update_project'[\s\S]*assertCan\(roleIn\(c, p\), 'edit_listing'/);
  assert.match(toolsSrc, /name: 'update_project'[\s\S]*assertCan\(roleIn\(c, p\), 'pricing'/);
  assert.match(toolsSrc, /name: 'game_metadata'[\s\S]*assertCan\(roleIn\(c, p\), 'edit_listing'/);
  assert.match(toolsSrc, /name: 'buyer_messages'[\s\S]*a\.action === 'draft' \? 'buyers_reply' : 'buyers_read'/);
  assert.match(collabToolsSrc, /revoke[\s\S]*logEvent\(/);
  assert.match(collabToolsSrc, /resolve[\s\S]*logEvent\(/);
  assert.match(collabToolsSrc, /dismiss_review[\s\S]*logEvent\(/);
});

// ---------------------------------------------------------------------------
// 9. [ARCH-P2-6] Strictly read-only GETs + idempotent POST /view beacons
// ---------------------------------------------------------------------------
test('[ARCH-P2-6] GET /admin/games/:id/release, GET /api/v1/games/:slug, GET /api/v1/clips/:id do zero DB writes; POST /view is idempotent', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_owner');
  seedUser(env.DB, 'u_admin', 'admin', { totp_enabled_at: 1 });
  const adminCookies = await createSessionCookies(env, new Request('https://admin.hearthcade.test/'), 'u_admin', 'email', 'admin', true);
  const adminCookieHeader = adminCookies.map((c) => c.split(';')[0]).join('; ');
  seedProject(env.DB, 'g_ro', 'u_owner', { slug: 'ro-game' });
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at) VALUES ('g_ro', 1, 'verified', 1)").run();
  env.DB.sql.prepare(
    "INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, created_at) VALUES ('clp_ro', 'g_ro', 'u_owner', 'clips/clp_ro.webm', 'video/webm', 100, 1000, 1)",
  ).run();

  let writeQueries = [];
  const origPrepare = env.DB.prepare;
  const spyingEnv = {
    ...env,
    DB: {
      ...env.DB,
      prepare(q) {
        if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q) && !/^\s*INSERT\s+INTO\s+admin_log\b/i.test(q)) {
          const base = origPrepare(q);
          return {
            bind: (...a) => {
              const b = base.bind(...a);
              return { ...b, run: async () => { writeQueries.push(q); return b.run(); } };
            },
            run: async () => { writeQueries.push(q); return base.run(); },
          };
        }
        return origPrepare(q);
      },
    },
  };

  const userRef = { current: { id: 'u_admin', email: 'u_admin@example.test', name: 'Admin', role: 'admin', status: 'active', totp_enabled_at: 1 } };
  const host = mountApiApp(spyingEnv, userRef, 'admin');

  assert.equal((await host.request('https://admin.hearthcade.test/api/v1/admin/games/g_ro/release', { headers: { cookie: adminCookieHeader } })).status, 200);
  assert.deepEqual(writeQueries, [], 'GET /admin/games/:id/release executes zero DB writes');

  // Reviewer 3 [ARCH-P2-6]: clean publishable/live version (files != null, valid manifest) also executes 0 DB writes
  seedProject(env.DB, 'g_pub_ro', 'u_owner', { slug: 'pub-ro-game', status: 'live', live_version: 1 });
  await env.FILES.put('v/g_pub_ro/1/index.html', '<html></html>');
  env.DB.sql.prepare(
    "INSERT INTO versions (project_id, n, status, files, manifest, bytes, created_at) VALUES ('g_pub_ro', 1, 'verified', '[{\"path\":\"index.html\",\"size\":13}]', '{}', 13, 1)",
  ).run();
  assert.equal((await host.request('https://admin.hearthcade.test/api/v1/admin/games/g_pub_ro/release', { headers: { cookie: adminCookieHeader } })).status, 200);
  assert.deepEqual(writeQueries, [], 'GET /admin/games/:id/release on clean live/publishable version executes zero DB writes');

  userRef.current = null;
  assert.equal((await host.request('https://hearthcade.test/api/v1/games/ro-game')).status, 200);
  assert.deepEqual(writeQueries, [], 'GET /api/v1/games/:slug executes zero DB writes');

  assert.equal((await host.request('https://hearthcade.test/api/v1/clips/clp_ro')).status, 200);
  assert.deepEqual(writeQueries, [], 'GET /api/v1/clips/:id executes zero DB writes');

  // Idempotent POST view beacons
  const gv1 = await (await host.request('https://hearthcade.test/api/v1/games/ro-game/view', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' }, body: JSON.stringify({ ref: 'share' }),
  })).json();
  assert.equal(gv1.data.counted, true);
  const gv2 = await (await host.request('https://hearthcade.test/api/v1/games/ro-game/view', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' }, body: JSON.stringify({ ref: 'share' }),
  })).json();
  assert.equal(gv2.data.counted, false);
  assert.equal(env.DB.sql.prepare("SELECT views, shared_views FROM game_daily WHERE project_id = 'g_ro'").get().views, 1);

  const cv1 = await (await host.request('https://hearthcade.test/api/v1/clips/clp_ro/view', {
    method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.11' },
  })).json();
  assert.equal(cv1.data.counted, true);
  const cv2 = await (await host.request('https://hearthcade.test/api/v1/clips/clp_ro/view', {
    method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.11' },
  })).json();
  assert.equal(cv2.data.counted, false);
  assert.equal(env.DB.sql.prepare("SELECT views FROM clips WHERE id = 'clp_ro'").get().views, 1);
});

// ---------------------------------------------------------------------------
// 10. GameTally.add() atomic rollback on db.batch throw
// ---------------------------------------------------------------------------
test('GameTally.add() rolls back staged tally on db.batch failure so retry never double-counts', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_owner');
  seedProject(env.DB, 'g_tally', 'u_owner');

  const storage = makeDoStorage();
  const realBatch = env.DB.batch;
  let failOnce = true;
  const flakyEnv = {
    ...env,
    DB: {
      ...env.DB,
      batch: async (stmts) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('D1 transient failure');
        }
        return realBatch(stmts);
      },
    },
  };

  const tallyDo = new GameTally(makeDoCtx(storage), flakyEnv);
  const today = new Date().toISOString().slice(0, 10);
  const addPayload = {
    project: 'g_tally',
    days: { [today]: { seconds: 120, plays: 2, sessions: 1 } },
    seen: [{ user: 'u1', env: 'live', at: Date.now() }],
  };

  // First add triggers write (since written_at === 0) and fails inside db.batch -> must throw & leave storage clean
  await assert.rejects(() => tallyDo.add(addPayload), /D1 transient failure/);
  assert.equal(storage.data.get('tally'), undefined, 'failed db.batch does not commit staged tally to DO storage');

  // Retry from PlayClock succeeds and writes exact counts once (120s, 2 plays, NOT 240s / 4 plays)
  await tallyDo.add(addPayload);
  const row = env.DB.sql.prepare("SELECT plays, seconds FROM projects WHERE id = 'g_tally'").get();
  assert.deepEqual({ ...row }, { plays: 2, seconds: 120 });
});

// ---------------------------------------------------------------------------
// 11. SocialHub WS security, forgetGame(), gameAnalytics SQL aggregations & web consolidation
// ---------------------------------------------------------------------------
test('SocialHub enforces ticket/session verification & rate cap; forgetGame cleans R2+D1; gameAnalytics aggregates via SQL; web pages consolidate rules', async () => {
  // SocialHub WS security
  const env = makeEnv();
  seedUser(env.DB, 'u_soc');
  const loginId = await sha256('tok_soc');
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES (?, 'u_soc', 1, ?, 'app')").run(loginId, Date.now() + 60_000);
  const hubCtx = makeDoCtx();
  const hub = new SocialHub(hubCtx, env);

  await withWsResponse(async () => {
    // Missing/bad ticket rejected 4003
    const badRes = await hub.fetch(new Request(`https://do/ws?uid=u_soc&login=${loginId}&ts=${Date.now()}&ticket=bad`, {
      headers: { upgrade: 'websocket', origin: 'https://hearthcade.test' },
    }));
    assert.equal(badRes.webSocket.closed?.code, 4003);

    // Valid ticket connects
    const ts = Date.now();
    const ticket = await hmacHex(env.SESSION_SECRET, `social-ws|u_soc|${loginId}|${ts}|https://hearthcade.test`);
    const okRes = await hub.fetch(new Request(`https://do/ws?uid=u_soc&login=${loginId}&ts=${ts}&ticket=${ticket}`, {
      headers: { upgrade: 'websocket', origin: 'https://hearthcade.test' },
    }));
    assert.equal(okRes.webSocket.closed, null);
    const serverWs = hubCtx.sockets[hubCtx.sockets.length - 1];

    // Rate cap > 40 messages / 10s closes socket with 4008
    for (let i = 0; i < 41; i++) {
      await hub.webSocketMessage(serverWs, JSON.stringify({ t: 'ping' }));
    }
    assert.equal(okRes.webSocket.closed?.code, 4008);
  });

  // forgetGame() removes R2 prefixes + D1 child rows
  seedUser(env.DB, 'u_fg');
  seedProject(env.DB, 'g_fg', 'u_fg');
  await env.FILES.put('v/g_fg/1/index.html', 'hi');
  await env.FILES.put('pv/g_fg/1/index.html', 'hi');
  await env.FILES.put('ws/g_fg/main.js', 'hi');
  await env.FILES.put('covers/g_fg-abc.png', 'png');
  await env.FILES.put('shots/g_fg/1.png', 'png');
  await env.FILES.put('feedback/g_fg/f1.png', 'png');
  await env.FILES.put('clips/c_fg.webm', 'vid');
  env.DB.sql.prepare("INSERT INTO clips (id, project_id, user_id, r2_key, type, bytes, ms, created_at) VALUES ('c_fg', 'g_fg', 'u_fg', 'clips/c_fg.webm', 'video/webm', 100, 1000, 1)").run();
  env.DB.sql.prepare("INSERT INTO watch_tickets (ticket, game_id, user_id, scope, created_at, expires_at) VALUES ('wt_fg', 'g_fg', 'u_fg', 'watch', 1, 9999999999999)").run();

  await forgetGame(env, 'g_fg');
  assert.equal(env.FILES.map.size, 0, 'all R2 artifacts for game deleted');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM clips WHERE project_id = 'g_fg'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM watch_tickets WHERE game_id = 'g_fg'").get().n, 0);

  // gameAnalytics SQL aggregations
  seedProject(env.DB, 'g_an', 'u_fg');
  const nowMs = Date.now();
  env.DB.sql.prepare(
    "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds, counted, ready, errors) VALUES ('p1', 'g_an', 1, 'live', 'u_soc', 'player', ?, ?, ?, 45, 1, 1, 0), ('p2', 'g_an', 1, 'live', 'u_soc', 'player', ?, ?, ?, 200, 1, 1, 1)",
  ).run(nowMs - 2 * 86400_000, nowMs - 2 * 86400_000, nowMs - 2 * 86400_000, nowMs - 1000, nowMs - 1000, nowMs - 1000);
  const analytics = await gameAnalytics(env, 'g_an', 30);
  assert.equal(analytics.totals.sessions, 2);
  assert.equal(analytics.totals.players, 1);
  assert.equal(analytics.totals.counted_plays, 2);
  assert.equal(analytics.reported_by_game.sessions_with_errors, 1);

  // Web pages consolidated to src/contracts/commerce.ts
  for (const rel of ['web/src/pages/Earnings.tsx', 'web/src/pages/Revenue.tsx', 'web/src/pages/Game.tsx', 'web/src/pages/Purchases.tsx', 'web/src/lib.tsx']) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.match(src, /src\/contracts\/commerce\.ts/, `${rel} imports canonical commerce rules`);
  }
  const purchasesSrc = readFileSync(resolve(ROOT, 'web/src/pages/Purchases.tsx'), 'utf8');
  assert.match(purchasesSrc, /\/me\/purchases\?page=/);
  assert.doesNotMatch(purchasesSrc, /d\.purchases\.filter\(/, 'Purchases.tsx relies on server-side status filtering');
});

// ---------------------------------------------------------------------------
// 12. Gate 2 Challenge Probes: /api/v1/admin/* MFA bypass, CSV 1005-tie streaming,
//     WEBHOOK_PATHS + path/assistant isolation, and full 400..429 error parity
// ---------------------------------------------------------------------------
test('Gate 2 regression: /api/v1/admin/* enforces adminSensitive step-up MFA and logs normalized path', async () => {
  const env = makeEnv({ DEPLOY_DRIVER: '' });
  seedUser(env.DB, 'u_adm_v1', 'admin');
  const oldAt = Date.now() - 3600_000;
  const setup = await tf.beginSetup(env, { id: 'u_adm_v1', email: 'u_adm_v1@example.test' }, 'HearthCade', oldAt);
  const code = await tf.totpAt(tf.unbase32(setup.secret), tf.stepOf(oldAt));
  await tf.confirmSetup(env, 'u_adm_v1', code, oldAt);

  const admCookies = await createSessionCookies(env, new Request('https://admin.hearthcade.test/'), 'u_adm_v1', 'email', 'admin', true);
  const admTok = admCookies[0].split(';')[0].split('=')[1];
  env.DB.sql.prepare('UPDATE sessions SET mfa_at = ?, confirmed_at = ? WHERE id = ?').run(oldAt, oldAt, await sha256(admTok));

  const legacyRes = await worker.fetch(
    new Request('https://admin.hearthcade.test/api/admin/hosting/rollout', {
      method: 'POST',
      headers: { origin: 'https://admin.hearthcade.test', 'content-type': 'application/json', cookie: `__Host-gcp_admin=${admTok}` },
      body: '{}',
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(legacyRes.status, 403);
  assert.equal((await legacyRes.json()).code, 'mfa_required');

  const v1Res = await worker.fetch(
    new Request('https://admin.hearthcade.test/api/v1/admin/hosting/rollout', {
      method: 'POST',
      headers: { origin: 'https://admin.hearthcade.test', 'content-type': 'application/json', cookie: `__Host-gcp_admin=${admTok}` },
      body: '{}',
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(v1Res.status, 403, '/api/v1/admin/hosting/rollout must enforce requireMfa via adminSensitive');
  const v1Json = await v1Res.json();
  assert.equal(v1Json.ok, false);
  assert.equal(v1Json.error?.code, 'mfa_required');
});

test('Gate 2 probe: /orders.csv streams >=1,005 rows with created_at ties without drops/dupes and escapes adversarial formulas', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_tie_maker');
  seedProject(env.DB, 'g_tie_1', 'u_tie_maker', { title: "=cmd|'/C calc'!A0", price_cents: 500 });
  seedProject(env.DB, 'g_tie_2', 'u_tie_maker', { title: '@SUM(A1)\n"quoted",+1+1', price_cents: 500 });

  const insU = env.DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'B', '', 'user', 'active', 1)");
  const insP = env.DB.sql.prepare(
    "INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency) VALUES (?, ?, ?, 'u_tie_maker', 500, 75, 425, 'stripe', ?, 'paid', ?, 'gbp')",
  );
  const insS = env.DB.sql.prepare(
    "INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency) VALUES (?, ?, 'g_tie_1', 'u_tie_maker', 300, 45, 255, 'stripe', ?, 'paid', ?, 'gbp')",
  );
  const tiedTs = 1_700_000_000_000;
  for (let i = 0; i < 900; i++) {
    const uid = `u_tb_${i}`;
    insU.run(uid, `${uid}@example.test`);
    insP.run(`pur_t_${String(i).padStart(4, '0')}`, uid, i === 0 ? 'g_tie_1' : 'g_tie_2', `cs_t_${i}`, tiedTs);
  }
  for (let i = 0; i < 105; i++) {
    insS.run(`skp_t_${String(i).padStart(4, '0')}`, `u_tb_${i}`, `css_t_${i}`, tiedTs);
  }

  const csvText = await new Response(streamOrdersCsv(env, 'u_tie_maker', null)).text();
  const s = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const rows = [];
  let row = [], cur = '', inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"' && s[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cur); cur = ''; }
      else if (ch === '\r' && s[i + 1] === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; i++; }
      else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += ch;
    }
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }

  const ids = rows.slice(1).map((r) => r[0]);
  assert.equal(ids.length, 1005, 'all 1,005 tied orders streamed across 3 LIMIT 500 batches');
  assert.equal(new Set(ids).size, 1005, 'zero duplicate order IDs across cursor boundaries');
  assert.match(csvText, /"'=cmd\|'\/C calc'!A0"/);
  assert.match(csvText, /"'@SUM\(A1\)\n""quoted"",\+1\+1"/);
});

test('Gate 2 probe: path tricks, assistant header isolation, and /api/v1/* 400..429 error envelopes', async () => {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const spki = await crypto.subtle.exportKey('spki', kp.publicKey);
  const wisePem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString('base64')}\n-----END PUBLIC KEY-----`;
  const env = makeEnv({
    DEPLOY_DRIVER: '',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    WISE_WEBHOOK_PUBLIC_KEY: wisePem,
    DIDIT_WEBHOOK_SECRET: 'didit_sec',
    TAXBANDITS_CLIENT_ID: 'tb_id',
    TAXBANDITS_CLIENT_SECRET: 'tb_sec',
    TAXBANDITS_USER_TOKEN: 'tb_tok',
  });

  // Path traversal & assistant scope checks
  for (const path of ['/webhooks/stripe/../../api/v1/admin/overview', '/webhooks/stripe/%2e%2e/%2e%2e/api/v1/admin/overview', '/api/v1//admin/overview']) {
    const r = await worker.fetch(new Request(`https://hearthcade.test${path}`), env, WORKER_CTX);
    assert.equal(r.status, 404, `${path} must 404 on play origin`);
  }
  const wiseSpoof = await worker.fetch(
    new Request('https://hearthcade.test/webhooks/wise', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-test-notification': 'true', 'content-type': 'application/json' },
      body: '{"event_type":"transfers#state-change"}',
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(wiseSpoof.status, 400);

  const playerDraft = await worker.fetch(
    new Request('https://creator.hearthcade.test/api/v1/console/purchase-help/case_1/draft', {
      method: 'PUT',
      headers: { origin: 'https://creator.hearthcade.test', 'x-hearthcade-assistant': 'player', 'content-type': 'application/json' },
      body: '{"body":"hi"}',
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(playerDraft.status, 403);
  assert.equal((await playerDraft.json()).error.code, 'assistant_scope');

  // 400, 401, 403, 404, 409, 429 error envelopes on /api/v1/*
  seedUser(env.DB, 'u_err', 'user');
  env.DB.sql.prepare("UPDATE users SET creator = 1 WHERE id = 'u_err'").run();
  const cookies = await createSessionCookies(env, new Request('https://hearthcade.test/'), 'u_err', 'email', 'play', false);
  const tok = cookies[0].split(';')[0].split('=')[1];

  const err400 = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/auth/login', {
      method: 'POST', headers: { origin: 'https://hearthcade.test', 'content-type': 'application/json' }, body: '{"email":"bad"}',
    }),
    env, WORKER_CTX,
  );
  const err401 = await worker.fetch(new Request('https://hearthcade.test/api/v1/me/purchases'), env, WORKER_CTX);
  const err403 = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/games/demo/view', { method: 'POST', headers: { origin: 'null' }, body: '{}' }),
    env, WORKER_CTX,
  );
  const err404 = await worker.fetch(new Request('https://hearthcade.test/api/v1/games/missing-slug'), env, WORKER_CTX);
  const err409 = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/billing/license', {
      method: 'POST',
      headers: { origin: 'https://hearthcade.test', 'content-type': 'application/json', cookie: `__Secure-gcp_session=${tok}` },
      body: '{"plan":"term"}',
    }),
    env, WORKER_CTX,
  );
  for (let i = 0; i < 31; i++) {
    await worker.fetch(
      new Request('https://hearthcade.test/api/v1/auth/signup', {
        method: 'POST',
        headers: { origin: 'https://hearthcade.test', 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' },
        body: '{"email":"x@example.test","age_confirmed":true}',
      }),
      env, WORKER_CTX,
    );
  }
  const err429 = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/auth/signup', {
      method: 'POST',
      headers: { origin: 'https://hearthcade.test', 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' },
      body: '{"email":"x@example.test","age_confirmed":true}',
    }),
    env, WORKER_CTX,
  );
  for (const [status, res] of [[400, err400], [401, err401], [403, err403], [404, err404], [409, err409], [429, err429]]) {
    assert.equal(res.status, status);
    const j = await res.json();
    assert.equal(j.ok, false);
    assert.ok(typeof j.error?.code === 'string' && typeof j.error?.message === 'string' && typeof j.error?.requestId === 'string');
  }
});

// ---------------------------------------------------------------------------
// 13. Gate 2 Challenger 2 Probes: watch_tickets authorization, 2FA/SocialHub WS,
//     GameTally.add() rollback + concurrency, [ARCH-P2-6] trace, forgetGame(),
//     and gameAnalytics SQL vs JS reference differential
// ---------------------------------------------------------------------------
test('Gate 2 regression (Bug #1): POST /games/:slug/watch-ticket without friend_id enforces viewer authorization', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_wt_owner');
  seedUser(env.DB, 'u_wt_stranger');
  seedProject(env.DB, 'g_wt_free', 'u_wt_owner', { slug: 'wt-free', price_cents: 0 });
  seedProject(env.DB, 'g_wt_paid', 'u_wt_owner', { slug: 'wt-paid', price_cents: 999 });

  const userRef = { current: { id: 'u_wt_stranger', email: 's@example.test', name: 'Stranger', role: 'user', status: 'active' } };
  const host = mountApiApp(env, userRef);

  // A stranger who is neither a friend of any room participant, nor the owner/collaborator,
  // nor a buyer (for paid games) must NOT be able to mint a watch ticket simply by omitting friend_id.
  const freeBypass = await host.request('https://hearthcade.test/api/v1/games/wt-free/watch-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: 'match-9' }),
  });
  assert.notEqual(freeBypass.status, 200, 'stranger omitting friend_id must not mint free-game watch ticket');

  const paidBypass = await host.request('https://hearthcade.test/api/v1/games/wt-paid/watch-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: 'match-9' }),
  });
  assert.notEqual(paidBypass.status, 200, 'non-buyer stranger omitting friend_id must not mint paid-game watch ticket');
});

test('Gate 2 probe: watch_tickets cross-game/user/room/expiry & GameRoom forged wsig/stale wts', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_wo');
  seedUser(env.DB, 'u_wv');
  seedUser(env.DB, 'u_ws');
  seedProject(env.DB, 'gwlive01', 'u_wo', { slug: 'gw-a' });
  seedProject(env.DB, 'gwlive02', 'u_wo', { slug: 'gw-b' });
  env.DB.sql.prepare("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_wo', 'u_wv', 1), ('u_wv', 'u_wo', 1)").run();
  env.SOCIAL = { idFromName: () => 'soc', get: () => ({ watchInfo: async () => ({ game: { id: 'gwlive01', slug: 'gw-a', title: 'A' }, room: 'room-a' }) }) };

  const userRef = { current: { id: 'u_wv', email: 'wv@example.test', name: 'WV', role: 'user', status: 'active' } };
  const host = mountApiApp(env, userRef);
  const mint = await (await host.request('https://hearthcade.test/api/v1/games/gw-a/watch-ticket', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ friend_id: 'u_wo' }),
  })).json();
  assert.equal(mint.ok, true);

  const exp = Math.floor(Date.now() / 1000) + 600;
  const tokVA = await signPlayToken({ g: 'gwlive01', e: 'live', u: 'u_wv', k: 'player', n: 'WV', s: 'sid_va', x: exp }, await playKey(env, 'gwlive01', 'live'));
  const tokVB = await signPlayToken({ g: 'gwlive02', e: 'live', u: 'u_wv', k: 'player', n: 'WV', s: 'sid_vb', x: exp }, await playKey(env, 'gwlive02', 'live'));
  const tokSA = await signPlayToken({ g: 'gwlive01', e: 'live', u: 'u_ws', k: 'player', n: 'WS', s: 'sid_sa', x: exp }, await playKey(env, 'gwlive01', 'live'));
  env.DB.sql.prepare(
    "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES ('sid_va', 'gwlive01', 1, 'live', 'u_wv', 'player', 1, 1), ('sid_vb', 'gwlive02', 1, 'live', 'u_wv', 'player', 1, 1), ('sid_sa', 'gwlive01', 1, 'live', 'u_ws', 'player', 1, 1)",
  ).run();
  env.DB.sql.prepare("INSERT INTO watch_tickets (ticket, game_id, user_id, scope, created_at, expires_at) VALUES ('wt_expired', 'gwlive01', 'u_wv', 'watch:room-a', 1, 1000)").run();

  const rtEnv = { ...env, ROOMS: { idFromName: (k) => k, get: () => ({ fetch: async () => new Response('ok', { status: 200 }) }) } };
  const rtHost = new Hono();
  rtHost.onError((e, c) => c.json({ error: e.message, code: e.code }, e.status || 500));
  rtHost.use('*', async (c, next) => { c.env = rtEnv; await next(); });
  rtHost.route('/rt', rt);

  assert.equal((await rtHost.request(`https://hearthcade.test/rt/room?t=${encodeURIComponent(tokVA)}&room=room-a&watch=1&watch_ticket=wt_expired`)).status, 403);
  assert.equal((await rtHost.request(`https://hearthcade.test/rt/room?t=${encodeURIComponent(tokVB)}&room=room-a&watch=1&watch_ticket=${mint.data.ticket}`)).status, 403);
  assert.equal((await rtHost.request(`https://hearthcade.test/rt/room?t=${encodeURIComponent(tokSA)}&room=room-a&watch=1&watch_ticket=${mint.data.ticket}`)).status, 403);
  assert.equal((await rtHost.request(`https://hearthcade.test/rt/room?t=${encodeURIComponent(tokVA)}&room=room-b&watch=1&watch_ticket=${mint.data.ticket}`)).status, 403);

  const room = new GameRoom(makeDoCtx(), env);
  await withWsResponse(async () => {
    await room.fetch(new Request('https://do/room?g=gwlive01&e=live&r=room-a&uid=u_wo', { headers: { upgrade: 'websocket' } }));
    const oldTs = Date.now() - 120_000;
    const staleSig = await hmacHex(env.SESSION_SECRET, `room-watch|gwlive01|live|room-a|u_wv|${oldTs}`);
    const wStale = await room.fetch(new Request(`https://do/room?g=gwlive01&e=live&r=room-a&uid=u_wv&w=1&wts=${oldTs}&wsig=${staleSig}`, { headers: { upgrade: 'websocket' } }));
    const wForged = await room.fetch(new Request(`https://do/room?g=gwlive01&e=live&r=room-a&uid=u_wv&w=1&wts=${Date.now()}&wsig=deadbeef`, { headers: { upgrade: 'websocket' } }));
    assert.equal(wStale.webSocket.closed?.code, 4003);
    assert.equal(wForged.webSocket.closed?.code, 4003);
  });
});

test('Gate 2 probe: SocialHub WS forged Origin & expired ts + email/link/passkey mfa_at', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_ws_sec', 'user');
  const cEmail = await createSessionCookies(env, new Request('https://hearthcade.test/'), 'u_ws_sec', 'email', 'play', false);
  const cLink = await createSessionCookies(env, new Request('https://hearthcade.test/'), 'u_ws_sec', 'link', 'play', false);
  const cPk = await createSessionCookies(env, new Request('https://hearthcade.test/'), 'u_ws_sec', 'passkey', 'play', true);
  const tokOf = (c) => c[0].split(';')[0].split('=')[1];
  const loginId = await sha256(tokOf(cEmail));
  assert.equal(env.DB.sql.prepare('SELECT mfa_at FROM sessions WHERE id = ?').get(loginId).mfa_at, null);
  assert.equal(env.DB.sql.prepare('SELECT mfa_at FROM sessions WHERE id = ?').get(await sha256(tokOf(cLink))).mfa_at, null);
  assert.ok(env.DB.sql.prepare('SELECT mfa_at FROM sessions WHERE id = ?').get(await sha256(tokOf(cPk))).mfa_at > 0);

  const hub = new SocialHub(makeDoCtx(), env);
  await withWsResponse(async () => {
    const ts = Date.now();
    const ticket = await hmacHex(env.SESSION_SECRET, `social-ws|u_ws_sec|${loginId}|${ts}|https://hearthcade.test`);
    const forged = await hub.fetch(new Request(`https://do/ws?uid=u_ws_sec&login=${loginId}&ts=${ts}&ticket=${ticket}`, {
      headers: { upgrade: 'websocket', origin: 'https://evil.example' },
    }));
    assert.equal(forged.webSocket.closed?.code, 4003);

    const oldTs = ts - 120_000;
    const expTicket = await hmacHex(env.SESSION_SECRET, `social-ws|u_ws_sec|${loginId}|${oldTs}|https://hearthcade.test`);
    const expired = await hub.fetch(new Request(`https://do/ws?uid=u_ws_sec&login=${loginId}&ts=${oldTs}&ticket=${expTicket}`, {
      headers: { upgrade: 'websocket', origin: 'https://hearthcade.test' },
    }));
    assert.equal(expired.webSocket.closed?.code, 4003);
  });
});

test('Gate 2 regression (Bug #2): GameTally.add() serializes concurrent buffered and flushing adds without lost updates or double-counting', async () => {
  const today = dayOf(Date.now());
  const delayStorage = () => {
    const base = makeDoStorage();
    return {
      ...base,
      async get(k) { await new Promise((r) => setTimeout(r, 5)); return base.get(k); },
      async put(k, v) { await new Promise((r) => setTimeout(r, 5)); return base.put(k, v); },
    };
  };

  // Case 1: Concurrent buffered adds (t - written_at < TALLY_WRITE_EVERY_MS) must not lose updates
  const env1 = makeEnv();
  seedUser(env1.DB, 'u_o1');
  seedProject(env1.DB, 'g_conc_1', 'u_o1');
  const tally1 = new GameTally(makeDoCtx(delayStorage()), env1);
  await tally1.add({ project: 'g_conc_1', days: { [today]: { seconds: 10, plays: 1, sessions: 1 } }, seen: [] });
  await Promise.all([
    tally1.add({ project: 'g_conc_1', days: { [today]: { seconds: 20, plays: 1, sessions: 1 } }, seen: [] }),
    tally1.add({ project: 'g_conc_1', days: { [today]: { seconds: 30, plays: 1, sessions: 1 } }, seen: [] }),
  ]);
  await tally1.alarm();
  const r1 = env1.DB.sql.prepare("SELECT plays, seconds FROM projects WHERE id = 'g_conc_1'").get();
  assert.deepEqual({ ...r1 }, { plays: 3, seconds: 60 }, 'concurrent buffered GameTally.add() calls must not lose updates');

  // Case 2: Concurrent flushing adds with pre-buffered tally must not double-count buffered tally
  const env2 = makeEnv();
  seedUser(env2.DB, 'u_o2');
  seedProject(env2.DB, 'g_conc_2', 'u_o2');
  const realBatch = env2.DB.batch;
  env2.DB.batch = async (stmts) => { await new Promise((r) => setTimeout(r, 20)); return realBatch(stmts); };
  const st2 = delayStorage();
  await st2.put('project', 'g_conc_2');
  await st2.put('tally', { days: { [today]: { seconds: 60, plays: 1, sessions: 1 } }, seen: {}, written_at: Date.now() - 60_000, online_written: '', online_at: 0 });
  const tally2 = new GameTally(makeDoCtx(st2), env2);
  await Promise.all([
    tally2.add({ project: 'g_conc_2', days: { [today]: { seconds: 20, plays: 1, sessions: 1 } }, seen: [] }),
    tally2.add({ project: 'g_conc_2', days: { [today]: { seconds: 30, plays: 1, sessions: 1 } }, seen: [] }),
  ]);
  await tally2.alarm();
  const r2 = env2.DB.sql.prepare("SELECT plays, seconds FROM projects WHERE id = 'g_conc_2'").get();
  assert.deepEqual({ ...r2 }, { plays: 3, seconds: 110 }, 'concurrent flushing GameTally.add() calls must not double-count buffered tally');
});

test('Gate 2 regression (Bug #3) & [ARCH-P2-6] / analytics differential: cold-manifest GETs zero writes, forgetGame() zero D1/R2 orphans, gameAnalytics matches JS oracle', async () => {
  // 1. [ARCH-P2-6] cold manifest '{}' on GET /api/playtests/:code & /api/games/:slug & /api/admin/games/:id/release
  const env = makeEnv();
  seedUser(env.DB, 'u_g2o');
  seedUser(env.DB, 'u_g2a', 'admin', { totp_enabled_at: 1 });
  const admCookies = await createSessionCookies(env, new Request('https://admin.hearthcade.test/'), 'u_g2a', 'email', 'admin', true);
  const admCookieHeader = admCookies.map((c) => c.split(';')[0]).join('; ');
  seedProject(env.DB, 'g_cold', 'u_g2o', { slug: 'cold-game', price_cents: 500, live_version: 1 });
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, status, manifest, files, created_at) VALUES ('g_cold', 1, 'verified', '{}', '[]', 1)").run();
  env.DB.sql.prepare("UPDATE projects SET preview_version = 1 WHERE id = 'g_cold'").run();
  env.DB.sql.prepare("INSERT INTO playtests (id, project_id, version, code, title, note, questions, seats, status, created_at, closes_at) VALUES ('pt_cold', 'g_cold', 1, 'cold01', 'PT', '', '[]', 5, 'open', 1, ?)").run(Date.now() + 86400_000);

  const writes = [];
  const origPrepare = env.DB.prepare;
  const spyingEnv = {
    ...env,
    DB: {
      ...env.DB,
      prepare(q) {
        if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q) && !/^\s*INSERT\s+INTO\s+admin_log\b/i.test(q)) {
          const base = origPrepare(q);
          return {
            bind: (...a) => {
              const b = base.bind(...a);
              return { ...b, run: async () => { writes.push(q); return b.run(); } };
            },
            run: async () => { writes.push(q); return base.run(); },
          };
        }
        return origPrepare(q);
      },
    },
  };
  const ptHost = mountApiApp(spyingEnv, { current: null }, 'play');
  const admHost = mountApiApp(spyingEnv, { current: { id: 'u_g2a', email: 'u_g2a@example.test', name: 'A', role: 'admin', status: 'active', totp_enabled_at: 1 } }, 'admin');
  assert.equal((await ptHost.request('https://hearthcade.test/api/playtests/cold01')).status, 200);
  assert.equal((await ptHost.request('https://hearthcade.test/api/v1/playtests/cold01')).status, 200);
  assert.equal((await ptHost.request('https://hearthcade.test/api/games/cold-game')).status, 200);
  assert.equal((await admHost.request('https://admin.hearthcade.test/api/admin/games/g_cold/release', { headers: { cookie: admCookieHeader } })).status, 200);
  assert.deepEqual(writes, [], 'cold-manifest GET endpoints must execute zero D1 writes');

  // 2. forgetGame() zero FK errors and zero non-financial D1/R2 orphans across 146 migrations
  env.DB.sql.exec('PRAGMA foreign_keys = ON;');
  seedUser(env.DB, 'u_g2p');
  await env.FILES.put('ws/g_cold~feat/main.js', 'hi');
  await env.FILES.put('covers/g_cold-v1.mp4', 'vid');
  env.DB.sql.prepare("INSERT INTO id_index (h, project_id, version) VALUES (999, 'g_cold', 1)").run();
  env.DB.sql.prepare("INSERT INTO downloads (token_hash, project_id, user_id, version, expires_at) VALUES ('dl_cold', 'g_cold', 'u_g2p', 1, 9999999999999)").run();
  env.DB.sql.prepare("INSERT INTO gift_requests (id, from_id, to_id, project_id, status, created_at, expires_at) VALUES ('gr_cold', 'u_g2p', 'u_g2o', 'g_cold', 'pending', 1, 9999999999999)").run();
  env.DB.sql.prepare("INSERT INTO daily_challenges (day, project_id, board, asc, seed, created_at) VALUES ('2026-12-14', 'g_cold', 'default', 0, 's', 1)").run();
  env.DB.sql.prepare("INSERT INTO weekly_goals (week, project_id, goal_minutes, created_at) VALUES ('2026-12-14', 'g_cold', 10, 1)").run();
  await forgetGame(env, 'g_cold');
  assert.equal(env.FILES.map.size, 0);
  for (const tb of ['id_index', 'downloads', 'gift_requests', 'daily_challenges', 'weekly_goals']) {
    assert.equal(env.DB.sql.prepare(`SELECT COUNT(*) AS n FROM ${tb} WHERE project_id = 'g_cold'`).get().n, 0, `forgetGame() must clean ${tb}`);
  }
});

test('Gate 2 probe: gameAnalytics SQL aggregations match JS reference oracle across empty, multi-day, multi-cohort & tie datasets', async () => {
  const env = makeEnv();
  seedUser(env.DB, 'u_g2o');
  // gameAnalytics SQL vs JS reference differential across empty + multi-day/multi-cohort/Sunday/ties
  seedProject(env.DB, 'g_diff_empty', 'u_g2o');
  seedProject(env.DB, 'g_diff_full', 'u_g2o');
  const nowMs = Date.now();
  const DAY = 86400_000;
  const rows = [
    ['pd1', 'g_diff_full', 1, 'live', 'u_vet', 'player', nowMs - 40 * DAY, 300, 1, 1, 0],
    ['pd2', 'g_diff_full', 2, 'live', 'u_vet', 'player', nowMs - 1000, 180, 1, 1, 0],
    ['pd3', 'g_diff_full', 1, 'live', 'u_c1', 'player', nowMs - 10 * DAY, 60, 1, 1, 0],
    ['pd4', 'g_diff_full', 2, 'live', 'u_c1', 'player', nowMs - 2 * DAY, 240, 1, 1, 1],
    ['pd5', 'g_diff_full', 1, 'live', 'u_c2', 'player', nowMs - 5 * DAY, 30, 0, 0, 0],
    ['pd6', 'g_diff_full', 2, 'live', 'u_c3', 'player', nowMs - 12 * 3600_000, 45, 0, 1, 0],
    ['pd7', 'g_diff_full', 2, 'live', 'u_c3', 'player', nowMs - 3600_000, 90, 1, 1, 0],
    ['pd8', 'g_diff_full', 2, 'live', 'u_g2o', 'owner', nowMs - 2000, 999, 1, 1, 0],
    ['pd9', 'g_diff_full', 2, 'preview', 'u_c1', 'player', nowMs - 2000, 999, 1, 1, 0],
  ];
  const insU = env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'U', '', 'user', 'active', 1)");
  const insP = env.DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seen_at, seconds, counted, ready, errors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const [id, pid, v, e, u, k, st, sec, cnt, rdy, err] of rows) {
    insU.run(u, `${u}@example.test`);
    insP.run(id, pid, v, e, u, k, st, st, st, sec, cnt, rdy, err);
  }

  for (const pid of ['g_diff_empty', 'g_diff_full']) {
    const got = await gameAnalytics(env, pid, 30);
    const today = dayOf(nowMs), firstDay = addDays(today, -29), since = Date.parse(firstDay + 'T00:00:00Z');
    const livePlayer = env.DB.sql.prepare("SELECT * FROM plays WHERE project_id = ? AND env = 'live' AND kind = 'player'").all(pid);
    const winPlays = livePlayer.filter((p) => p.started_at >= since);
    const byUser = new Map();
    for (const p of livePlayer) byUser.set(p.user_id, [...(byUser.get(p.user_id) || []), p]);
    for (const arr of byUser.values()) arr.sort((a, b) => a.started_at - b.started_at);
    const active = [...byUser.values()].filter((arr) => arr.some((p) => p.started_at >= since));
    const newArr = active.filter((arr) => arr[0].started_at >= since);
    const retArr = active.filter((arr) => arr[0].started_at < since || new Set(arr.map((p) => dayOf(p.started_at))).size > 1);
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    const secs = winPlays.map((p) => p.seconds).sort((a, b) => a - b);
    const median = secs.length ? secs[Math.floor(secs.length / 2)] : 0;
    const totalSec = winPlays.reduce((a, p) => a + p.seconds, 0);
    const uniq = new Set(winPlays.map((p) => p.user_id)).size;
    assert.deepEqual(got.totals, {
      sessions: winPlays.length,
      players: uniq,
      new_players: newArr.length,
      returning_players: retArr.length,
      returning_share: pct(retArr.length, active.length),
      counted_plays: winPlays.reduce((a, p) => a + (p.counted || 0), 0),
      minutes_played: Math.round(totalSec / 60),
      avg_session_minutes: winPlays.length ? Math.round((totalSec / winPlays.length / 60) * 10) / 10 : 0,
      median_session_minutes: Math.round((median / 60) * 10) / 10,
      sessions_per_player: uniq ? Math.round((winPlays.length / uniq) * 10) / 10 : 0,
    });
    const refRet = retentionOf(newArr.map((arr) => ({ first_at: arr[0].started_at, last_at: arr[arr.length - 1].started_at })), nowMs);
    assert.deepEqual(got.retention, refRet);
  }
});

test('Gate 2 regression (Reviewer 2): /api/v1/console/* writes project_audit, /api/v1/claim-admin bootstraps admin, and /api/v1/rt/file/:n/* serves bundle files', async () => {
  const env = makeEnv({ DEPLOY_DRIVER: '', ADMIN_CLAIM_TOKEN: 'claim-secret-123' });
  seedUser(env.DB, 'u_rev2', 'user');
  env.DB.sql.prepare("UPDATE users SET creator = 1 WHERE id = 'u_rev2'").run();
  seedProject(env.DB, 'gr2001', 'u_rev2', { slug: 'rev2-game', status: 'draft', live_version: 0, next_version: 1 });
  await env.FILES.put('v/gr2001/1/assets/hello.txt', 'hello-v1');

  const cookies = await createSessionCookies(env, new Request('https://hearthcade.test/'), 'u_rev2', 'email', 'play', false);
  const tok = cookies[0].split(';')[0].split('=')[1];

  // 1. /api/v1/console/projects/:id mutation writes project_audit
  const patchRes = await worker.fetch(
    new Request('https://creator.hearthcade.test/api/v1/console/projects/gr2001', {
      method: 'PATCH',
      headers: { origin: 'https://creator.hearthcade.test', 'content-type': 'application/json', cookie: `__Secure-gcp_session=${tok}` },
      body: JSON.stringify({ title: 'Updated Rev2 Title' }),
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(patchRes.status, 200);
  const audits = env.DB.sql.prepare("SELECT action, via FROM project_audit WHERE project_id = 'gr2001'").all();
  assert.ok(audits.length >= 1, '/api/v1/console/* mutation must record project_audit entry');

  // 2. /api/v1/claim-admin promotes initial admin via userFromRequest on admin origin
  const admCookies = await createSessionCookies(env, new Request('https://admin.hearthcade.test/'), 'u_rev2', 'email', 'admin', false);
  const admTok = admCookies[0].split(';')[0].split('=')[1];
  const claimRes = await worker.fetch(
    new Request('https://admin.hearthcade.test/api/v1/claim-admin', {
      method: 'POST',
      headers: { origin: 'https://admin.hearthcade.test', 'content-type': 'application/json', cookie: `__Host-gcp_admin=${admTok}` },
      body: JSON.stringify({ token: 'claim-secret-123' }),
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(claimRes.status, 200);
  assert.equal(env.DB.sql.prepare("SELECT role FROM users WHERE id = 'u_rev2'").get().role, 'admin');

  // 3. /api/v1/rt/file/:n/* extracts bundle path without 404
  const fileRes = await worker.fetch(
    new Request('https://hearthcade.test/api/v1/rt/file/1/assets%2Fhello.txt', {
      headers: { 'x-gcp-game': 'gr2001', 'x-gcp-env': 'live', 'x-gcp-key': await storeKey(env, 'gr2001', 'live') },
    }),
    env,
    WORKER_CTX,
  );
  assert.equal(fileRes.status, 200);
  assert.equal(await fileRes.text(), 'hello-v1');
});
