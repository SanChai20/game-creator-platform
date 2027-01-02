// Game hosting is one interface over standard Workers and Workers for Platforms (src/hosting.ts, src/dispatch.ts,
// src/runtime/outbound-worker.js): names, tags, upload metadata, addresses, routing, limits and the outbound policy
// must work the same for both, so the move to a dispatch namespace is a configuration change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gameLimits, gameUrlFor, hostId, hostKind, hostingProblems, matchGameRequest, metadataLimits, outboundParams, parseHostId,
  parseScriptName, scriptBindings, scriptMetadata, scriptName, scriptsPath, scriptTags,
} from '../src/hosting.ts';
import { dispatchGame, dispatchOptions } from '../src/dispatch.ts';
import outbound, { outboundDecision } from '../src/runtime/outbound-worker.js';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { deployGame } = await import('../src/deploy.ts');
const { GameOutbound } = await import('../src/index.ts');

const cfg = (o = {}) => ({ DEPLOY_DRIVER: 'cloudflare', ...o });

test('script names are the same in every host and round-trip', () => {
  assert.equal(scriptName('abc123', 'live'), 'gcp-abc123-live');
  assert.deepEqual(parseScriptName('gcp-abc123-preview'), { pid: 'abc123', env: 'preview' });
  for (const bad of ['gcp-ABC123-live', 'gcp-abc-live', 'gcp-abc123-prod', 'x-gcp-abc123-live', 'gcp-abc123-live.evil', ''])
    assert.equal(parseScriptName(bad), null, bad);
  assert.ok(scriptName('a'.repeat(16), 'preview').length <= 63);
});

test('drivers map to hosts', () => {
  assert.equal(hostKind(cfg()), 'workers');
  assert.equal(hostKind(cfg({ DEPLOY_DRIVER: 'dispatch' })), 'dispatch');
  assert.equal(hostKind(cfg({ DEPLOY_DRIVER: 'local' })), 'local');
  assert.equal(hostId(cfg({ DEPLOY_DRIVER: 'dispatch', DISPATCH_NAMESPACE: 'gcp-games' })), 'dispatch:gcp-games');
  assert.deepEqual(parseHostId('dispatch:gcp-games'), { kind: 'dispatch', namespace: 'gcp-games' });
  assert.deepEqual(parseHostId(null), { kind: 'workers' });
  assert.deepEqual(parseHostId('workers:play.example.com'), { kind: 'workers', routeHost: 'play.example.com' });   // rows written before the hosting columns existed
  assert.equal(scriptsPath({ kind: 'workers' }), '/workers/scripts');
  assert.equal(scriptsPath({ kind: 'dispatch', namespace: 'gcp-games' }), '/workers/dispatch/namespaces/gcp-games/scripts');
  assert.throws(() => scriptsPath({ kind: 'dispatch' }));
  assert.deepEqual(hostingProblems(cfg()), []);
  assert.equal(hostingProblems(cfg({ DEPLOY_DRIVER: 'dispatch' })).length, 3);
  assert.deepEqual(hostingProblems(cfg({ DEPLOY_DRIVER: 'dispatch', DISPATCH_NAMESPACE: 'n', GAME_HOST: 'play.example.com', DISPATCHER: {} })), []);
});

test('tags fit Workers for Platforms rules', () => {
  const tags = scriptTags({ pid: 'abc123', owner: 'u_Ab,c&d', env: 'live', server: true });
  assert.ok(tags.length <= 8);
  assert.ok(tags.every((t) => !/[,&\s]/.test(t) && t.length > 0), tags.join(' '));
  assert.ok(tags.includes('project-abc123') && tags.includes('owner-u_Abcd') && tags.includes('gcp-live') && tags.includes('server-code'));
});

test('upload metadata: same script and bindings for both hosts, limits where each host takes them', () => {
  const bindings = scriptBindings({ PREFIX: 'p/', PLAY_KEY: 'secret' });
  // never a bucket: the game's server code shares the isolate, so a bucket binding would be the creator's
  assert.ok(!bindings.some((b) => b.type === 'r2_bucket'));
  assert.deepEqual(bindings, [
    { type: 'plain_text', name: 'PREFIX', text: 'p/' },
    { type: 'secret_text', name: 'PLAY_KEY', text: 'secret' },
  ]);
  const limits = gameLimits({ game_cpu_ms: 50, game_subrequests: 100 });
  const w = scriptMetadata('workers', { bindings, tags: ['gcp-game'], limits });
  const d = scriptMetadata('dispatch', { bindings, tags: ['gcp-game'], limits });
  assert.deepEqual(w.limits, { cpu_ms: 50, subrequests: 100 });
  assert.equal(d.limits, undefined);   // per request, through dispatcher.get
  for (const m of [w, d]) {
    assert.equal(m.main_module, 'game-worker.js');
    assert.ok(m.compatibility_flags.includes('disallow_importable_env'));
    assert.deepEqual(m.bindings, bindings);
  }
  assert.deepEqual(scriptMetadata('workers', { bindings, tags: [], limits: gameLimits({}) }).limits, undefined);
});

test('limits: 0 means the plan default, values are clamped to what Cloudflare accepts', () => {
  assert.deepEqual(gameLimits({ game_cpu_ms: 0, game_subrequests: 0 }), {});
  assert.deepEqual(gameLimits({ game_cpu_ms: 999999, game_subrequests: 1e9 }), { cpuMs: 300000, subRequests: 10000000 });
  assert.equal(metadataLimits({}), undefined);
});

test('addresses for each host', () => {
  const o = { origin: 'https://platform.test', subdomain: 'acct' };
  const at = (env) => gameUrlFor(env, parseHostId(hostId(env)), 'gcp-abc123-live', o);
  assert.equal(at(cfg()), 'https://gcp-abc123-live.acct.workers.dev/');
  const routed = cfg({ GAME_HOST: 'play.example.com', GAME_ZONE_ID: 'z' });
  assert.equal(hostId(routed), 'workers:play.example.com');   // a different host id, so the rollout puts every game on its route first
  assert.equal(at(routed), 'https://gcp-abc123-live.play.example.com/');
  assert.equal(at(cfg({ GAME_HOST: 'play.example.com' })), 'https://gcp-abc123-live.acct.workers.dev/');   // no zone: no routes
  // the address a routed standard Worker had is the one the dispatch Worker answers on: nothing changes for players
  assert.equal(at({ ...routed, DEPLOY_DRIVER: 'dispatch', DISPATCH_NAMESPACE: 'n' }), at(routed));
  // a row written while games were routed keeps its address even after the configuration changed
  assert.equal(gameUrlFor(cfg(), parseHostId('workers:play.example.com'), 'gcp-abc123-live', o), 'https://gcp-abc123-live.play.example.com/');
  assert.throws(() => at(cfg({ DEPLOY_DRIVER: 'dispatch' })), /GAME_HOST/);
  assert.equal(gameUrlFor(cfg({ DEPLOY_DRIVER: 'local' }), { kind: 'local' }, 'gcp-abc123-preview', o), 'https://platform.test/__game/abc123/preview/');
  assert.equal(at(cfg({ GAME_HOST: 'https://Play.Example.com/', DEPLOY_DRIVER: 'dispatch' })), 'https://gcp-abc123-live.play.example.com/');
});

test('routing a request to its game', () => {
  const d = cfg({ DEPLOY_DRIVER: 'dispatch', GAME_HOST: 'play.example.com' });
  assert.deepEqual(matchGameRequest(d, new URL('https://gcp-abc123-live.play.example.com/index.html')), { script: 'gcp-abc123-live', pid: 'abc123', env: 'live', base: '', via: 'host' });
  assert.deepEqual(matchGameRequest(d, new URL('https://evil.play.example.com/')), { script: null });
  assert.deepEqual(matchGameRequest(d, new URL('https://a.gcp-abc123-live.play.example.com/')), { script: null });
  assert.equal(matchGameRequest(d, new URL('https://platform.example.com/')), null);
  assert.equal(matchGameRequest(d, new URL('https://platform.example.com/__game/abc123/live/')), null);   // only the local driver
  const l = cfg({ DEPLOY_DRIVER: 'local' });
  assert.deepEqual(matchGameRequest(l, new URL('http://localhost:8787/__game/abc123/preview/a/b.png')), { script: 'gcp-abc123-preview', pid: 'abc123', env: 'preview', base: '/__game/abc123/preview', via: 'path' });
  assert.equal(matchGameRequest(l, new URL('http://localhost:8787/__game/ABC/preview/')), null);
});

const route = { script: 'gcp-abc123-live', pid: 'abc123', env: 'live', base: '', via: 'host' };
const S = { game_cpu_ms: 40, game_subrequests: 0, game_blocked_hosts: 'evil.test, *.bad.test' };

test('dispatch passes the limits, and outbound params only when an outbound Worker is bound', () => {
  assert.deepEqual(dispatchOptions({}, S, route, 'https://p.test'), { limits: { cpuMs: 40 } });
  assert.deepEqual(dispatchOptions({ GAME_OUTBOUND: '1' }, { ...S, game_cpu_ms: 0 }, route, 'https://p.test'), {
    outbound: { gcp: { game: 'abc123', env: 'live', script: 'gcp-abc123-live', platform: 'https://p.test', blocked: ['evil.test', 'bad.test'], creator: 'https://creator.p.test', admin: 'https://admin.p.test', www: 'https://www.p.test' } },
  });
  assert.deepEqual(outboundParams(route, 'https://p.test', '').blocked, []);
});

test('dispatch: success passes through; missing Worker is 404; a limit is a 503 that says so', async () => {
  const calls = [];
  const ns = (impl) => ({ get: (name, args, opts) => { calls.push({ name, opts }); return { fetch: impl }; } });
  const ok = await dispatchGame(new Request('https://gcp-abc123-live.play.example.com/'), {}, ns(async () => new Response('hi')), S, route, 'https://p.test');
  assert.equal(await ok.text(), 'hi');
  assert.deepEqual(calls[0], { name: 'gcp-abc123-live', opts: { limits: { cpuMs: 40 } } });
  const gone = await dispatchGame(new Request('https://x/'), {}, { get: () => { throw new Error('Worker not found.'); } }, S, route, '');
  assert.equal(gone.status, 404);
  const cpu = await dispatchGame(new Request('https://x/api/run'), {}, ns(async () => { throw new Error('Worker exceeded CPU time limit.'); }), S, route, '');
  assert.equal(cpu.status, 503);
  assert.equal((await cpu.json()).code, 'limit_exceeded');
  const crash = await dispatchGame(new Request('https://x/'), {}, ns(async () => { throw new Error('boom'); }), S, route, '');
  assert.equal(crash.status, 502);
  const none = await dispatchGame(new Request('https://evil.play.example.com/'), {}, ns(async () => new Response('no')), S, { script: null }, '');
  assert.equal(none.status, 404);
});

test('outbound policy: blocked hosts, and only the runtime paths of the platform', () => {
  const p = { game: 'abc123', env: 'live', platform: 'https://p.test', blocked: ['evil.test', 'bad.test'] };
  assert.equal(outboundDecision('https://api.example.com/x', p).allow, true);
  assert.equal(outboundDecision('https://evil.test/x', p).allow, false);
  assert.equal(outboundDecision('https://a.b.bad.test/x', p).allow, false);
  assert.equal(outboundDecision('https://notbad.test/x', p).allow, true);
  assert.deepEqual(outboundDecision('https://p.test/api/rt/server-store', p), { allow: true, platform: true });
  assert.equal(outboundDecision('https://p.test/api/admin/settings', p).allow, false);
  assert.equal(outboundDecision('https://p.test/authorize', p).allow, false);
  assert.equal(outboundDecision('not a url', p).allow, false);
});

test('outbound Worker: refuses blocked calls, stamps the real game on platform calls', async () => {
  const sent = [], real = globalThis.fetch;
  globalThis.fetch = async (r) => { sent.push(r); return new Response('ok'); };
  try {
    const env = { gcp: { game: 'abc123', env: 'live', platform: 'https://p.test', blocked: ['evil.test'] } };
    assert.equal((await outbound.fetch(new Request('https://evil.test/'), env)).status, 403);
    await outbound.fetch(new Request('https://p.test/api/rt/server-store', { method: 'POST', headers: { 'x-gcp-game': 'someoneelse' }, body: '{}' }), env);
    assert.equal(sent[0].headers.get('x-gcp-game'), 'abc123');
    await outbound.fetch(new Request('https://api.example.com/'), env);
    assert.equal(sent.length, 2);
  } finally { globalThis.fetch = real; }
});

test('outbound policy blocks non-public platform hosts (creator, admin, www) and sibling games (*.hearthcade.app)', () => {
  const opts = dispatchOptions(
    { GAME_OUTBOUND: '1', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com', GAME_HOST: 'hearthcade.app' },
    { ...S, game_cpu_ms: 0 },
    route,
    'https://hearthcade.com',
  );
  const p = opts.outbound.gcp;
  for (const blocked of [
    'https://creator.hearthcade.com/api/me',
    'https://creator.hearthcade.com/api/rt/server-store',
    'https://admin.hearthcade.com/',
    'https://admin.hearthcade.com/api/admin/settings',
    'https://admin.hearthcade.com/api/rt/server-store',
    'https://www.hearthcade.com/',
    'https://www.hearthcade.com/api/rt/server-store',
    'https://gcp-other1-live.hearthcade.app/',
    'https://gcp-other1-live.hearthcade.app/api/state',
    'https://hearthcade.com/api/admin/settings',
    'https://hearthcade.com/authorize',
  ]) {
    assert.equal(outboundDecision(blocked, p).allow, false, blocked);
  }
  assert.deepEqual(outboundDecision('https://hearthcade.com/api/rt/server-store', p), { allow: true, platform: true });
  assert.equal(outboundDecision('https://api.example.com/v1/data', p).allow, true);
});

test('outbound Worker and GameOutbound block 302 redirects to blocked hosts or admin host, and strip auth on cross-origin redirects', async () => {
  const real = globalThis.fetch;
  const gcp = dispatchOptions(
    { GAME_OUTBOUND: '1', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com', GAME_HOST: 'hearthcade.app' },
    { ...S, game_cpu_ms: 0 },
    route,
    'https://hearthcade.com',
  ).outbound.gcp;
  const gw = new GameOutbound({ props: gcp, waitUntil() {}, passThroughOnException() {} }, {});

  try {
    for (const target of ['https://evil.test/steal', 'https://admin.hearthcade.com/api/admin/settings', 'https://creator.hearthcade.com/api/me', 'https://www.hearthcade.com/', 'https://gcp-other1-live.hearthcade.app/api/x']) {
      const seen = [];
      globalThis.fetch = async (input) => {
        const u = typeof input === 'string' ? input : input.url;
        seen.push(u);
        return new Response(null, { status: 302, headers: { location: target } });
      };
      for (const res of [
        await outbound.fetch(new Request('https://api.example.com/hop'), { gcp }),
        await gw.fetch(new Request('https://api.example.com/hop')),
      ]) {
        assert.equal(res.status, 403, target);
        assert.equal((await res.json()).code, 'outbound_blocked', target);
      }
      assert.deepEqual(seen, ['https://api.example.com/hop', 'https://api.example.com/hop'], `never followed redirect to ${target}`);
    }

    // Legitimate cross-origin 302 succeeds and strips Authorization / Cookie headers
    const hops = [];
    globalThis.fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      hops.push({ url: req.url, auth: req.headers.get('authorization'), cookie: req.headers.get('cookie') });
      if (req.url === 'https://api.example.com/start') return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/next' } });
      return new Response('ok', { status: 200 });
    };
    const ok = await gw.fetch(new Request('https://api.example.com/start', { headers: { authorization: 'Bearer secret', cookie: 's=1' } }));
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'ok');
    assert.equal(hops.length, 2);
    assert.equal(hops[1].auth, null);
    assert.equal(hops[1].cookie, null);
  } finally { globalThis.fetch = real; }
});

test('server/match.js under shared mode narrows route to /__gcp/match* and stubs server/index.js', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const DB = { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())), sql };
  const t = Date.now();
  sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u@x', 'U', '', 'user', 'active', ?)").run(t);
  sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('abc123', 'u1', 'slug', 'Title', 'draft', ?, ?)").run(t, t);

  const files = new Map([
    ['v/abc123/1/server/index.js', 'export default { async fetch() { return new Response("leaked"); } };\n'],
    ['v/abc123/1/server/match.js', 'export default { init() { return {}; } };\n'],
  ]);
  const env = {
    DB, DEPLOY_DRIVER: 'shared', GAME_HOST: 'hearthcade.app', GAME_ZONE_ID: 'z1', CF_API_TOKEN: 'cf-tok', CF_ACCOUNT_ID: 'cf-acct', SESSION_SECRET: 'sec',
    FILES: { get: async (k) => files.has(k) ? { arrayBuffer: async () => new TextEncoder().encode(files.get(k)).buffer } : null },
  };
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    let body = init.body;
    if (body instanceof FormData) {
      const serverIndex = body.get('server/index.js');
      const serverMatch = body.get('server/match.js');
      body = { serverIndex: serverIndex ? await serverIndex.text() : null, serverMatch: serverMatch ? await serverMatch.text() : null };
    }
    calls.push({ method: init.method || 'GET', url: u, body });
    if (u.includes('/workers/services/')) return Response.json({ success: true, result: null }, { status: 404 });
    if ((init.method || 'GET') === 'GET' && u.endsWith('/workers/routes')) return Response.json({ success: true, result: [] });
    return Response.json({ success: true, result: { id: 'ok' } });
  };
  try {
    await deployGame(env, 'https://hearthcade.com', { id: 'abc123', owner_id: 'u1', slug: 'slug', title: 'Title' }, { project_id: 'abc123', n: 1, manifest: '{}', files: JSON.stringify([{ path: 'index.html' }, { path: 'server/index.js' }, { path: 'server/match.js' }]) }, 'live');
    const put = calls.find((c) => c.method === 'PUT' && c.url.includes('/workers/scripts/gcp-abc123-live'));
    assert.ok(put, 'match Worker uploaded');
    assert.equal(put.body.serverIndex, 'export default null;\n');
    assert.match(put.body.serverMatch, /init\(\)/);
    const routeReq = calls.find((c) => c.method === 'POST' && c.url.endsWith('/zones/z1/workers/routes'));
    assert.ok(routeReq, 'zone route created');
    assert.equal(JSON.parse(routeReq.body).pattern, 'gcp-abc123-live.hearthcade.app/__gcp/match*');
  } finally { globalThis.fetch = real; }
});

test('hc-d2-outbound-unbounded-body-oom: outbound Worker and GameOutbound enforce 4 MiB body cap (413 outbound_too_large)', async () => {
  const MAX = 4 * 1024 * 1024;
  const gcp = dispatchOptions(
    { GAME_OUTBOUND: '1', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com', GAME_HOST: 'hearthcade.app' },
    { ...S, game_cpu_ms: 0 },
    route,
    'https://hearthcade.com',
  ).outbound.gcp;
  const gw = new GameOutbound({ props: gcp, waitUntil() {}, passThroughOnException() {} }, {});

  const prevStage = globalThis.__HC_STAGE__;
  delete globalThis.__HC_STAGE__;
  const real = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (input, init) => {
    fetchCalls++;
    const req = input instanceof Request ? input : new Request(input, init);
    const buf = req.body ? await req.arrayBuffer() : new ArrayBuffer(0);
    return new Response(String(buf.byteLength), { status: 200 });
  };
  try {
    // 1. Declared Content-Length > 4 MiB fast-fails 413 without hitting fetch()
    for (const run of [
      () => outbound.fetch(new Request('https://api.example.com/upload', { method: 'POST', headers: { 'content-length': String(MAX + 1) }, body: 'small' }), { gcp }),
      () => gw.fetch(new Request('https://api.example.com/upload', { method: 'POST', headers: { 'content-length': String(MAX + 1) }, body: 'small' })),
    ]) {
      const res = await run();
      assert.equal(res.status, 413);
      assert.equal((await res.json()).code, 'outbound_too_large');
    }
    assert.equal(fetchCalls, 0, 'declared Content-Length > 4 MiB must never call upstream fetch');

    // 2. Chunked stream without Content-Length exceeding 4 MiB fails 413 while reading stream
    const makeStream = (chunks, size) => new ReadableStream({
      start(ctl) {
        for (let i = 0; i < chunks; i++) ctl.enqueue(new Uint8Array(size));
        ctl.close();
      },
    });
    for (const run of [
      () => outbound.fetch(new Request('https://api.example.com/stream', { method: 'POST', duplex: 'half', body: makeStream(5, 1024 * 1024) }), { gcp }),
      () => gw.fetch(new Request('https://api.example.com/stream', { method: 'POST', duplex: 'half', body: makeStream(5, 1024 * 1024) })),
    ]) {
      const res = await run();
      assert.equal(res.status, 413);
      assert.equal((await res.json()).code, 'outbound_too_large');
    }
    assert.equal(fetchCalls, 0, 'oversized streamed body must never call upstream fetch');

    // 3. Exactly 4 MiB succeeds (200)
    const exactPayload = new Uint8Array(MAX);
    const okOut = await outbound.fetch(new Request('https://api.example.com/exact', { method: 'POST', body: exactPayload }), { gcp });
    assert.equal(okOut.status, 200);
    assert.equal(await okOut.text(), String(MAX));

    const okGw = await gw.fetch(new Request('https://api.example.com/exact', { method: 'POST', body: exactPayload }));
    assert.equal(okGw.status, 200);
    assert.equal(await okGw.text(), String(MAX));
    assert.equal(fetchCalls, 2);
  } finally {
    globalThis.fetch = real;
    if (prevStage !== undefined) globalThis.__HC_STAGE__ = prevStage;
  }
});

test('hc-d2-outbound-missing-private-ip-guard: outboundDecision, outbound.fetch, and GameOutbound block private/loopback/link-local/CGNAT/IPv6-mapped IPs', async () => {
  const gcp = dispatchOptions(
    { GAME_OUTBOUND: '1', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com', GAME_HOST: 'hearthcade.app' },
    { ...S, game_cpu_ms: 0 },
    route,
    'https://hearthcade.com',
  ).outbound.gcp;
  const gw = new GameOutbound({ props: gcp, waitUntil() {}, passThroughOnException() {} }, {});

  const privateTargets = [
    'http://127.0.0.1/',
    'http://127.0.0.2:8080/health',
    'http://localhost/admin',
    'http://sub.localhost/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://224.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:10.0.0.1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://redis.local/',
    'http://db.internal/',
    'http://intranet/',
  ];
  for (const target of privateTargets) {
    assert.equal(outboundDecision(target, gcp).allow, false, `outboundDecision must block ${target}`);
  }

  for (const publicTarget of [
    'https://api.example.com/v1',
    'https://1.1.1.1/',
    'https://172.32.0.1/',
    'https://100.128.0.1/',
  ]) {
    assert.equal(outboundDecision(publicTarget, gcp).allow, true, `outboundDecision must allow ${publicTarget}`);
  }

  const prevStage = globalThis.__HC_STAGE__;
  delete globalThis.__HC_STAGE__;
  const real = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = async () => { fetchCalls++; return new Response('nope', { status: 200 }); };
    for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8787/', 'http://[::ffff:169.254.169.254]/', 'http://metadata.google.internal/']) {
      for (const res of [await outbound.fetch(new Request(target), { gcp }), await gw.fetch(new Request(target))]) {
        assert.equal(res.status, 403, target);
        assert.equal((await res.json()).code, 'outbound_blocked', target);
      }
    }
    assert.equal(fetchCalls, 0, 'blocked private targets must never invoke upstream fetch');

    // 302 redirect from public URL to private/metadata IP is blocked
    for (const redirectTarget of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://[::ffff:10.0.0.1]/']) {
      const hops = [];
      globalThis.fetch = async (input) => {
        hops.push(typeof input === 'string' ? input : input.url);
        return new Response(null, { status: 302, headers: { location: redirectTarget } });
      };
      for (const res of [
        await outbound.fetch(new Request('https://api.example.com/hop'), { gcp }),
        await gw.fetch(new Request('https://api.example.com/hop')),
      ]) {
        assert.equal(res.status, 403, redirectTarget);
        assert.equal((await res.json()).code, 'outbound_blocked', redirectTarget);
      }
      assert.deepEqual(hops, ['https://api.example.com/hop', 'https://api.example.com/hop'], `never followed redirect to ${redirectTarget}`);
    }
  } finally {
    globalThis.fetch = real;
    if (prevStage !== undefined) globalThis.__HC_STAGE__ = prevStage;
  }
});
