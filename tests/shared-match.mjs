// Server-run matches on the shared game host (src/shared-match.ts): the game's match code runs as a Dynamic Worker facet of
// the platform's SharedMatch, its network goes through GameOutbound, and such games no longer get a Worker of their own.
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

export function d1() {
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
globalThis.fetch = async () => Response.json({});


const H = await import('../src/hosting.ts');
const SM = await import('../src/shared-match.ts');
const GW = await import('../src/runtime/game-worker.js');

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'a@x.test', 'A', '', 'user', 'active', 0)");
  const files = JSON.stringify([{ path: 'index.html', size: 10 }, { path: 'server/match.js', size: 40 }, { path: 'shared/rules.js', size: 20 }]);
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, published_at, created_at, updated_at) VALUES ('gm1', 'u1', 'gm', 'Match Game', 'live', 1, 1, 1, 0, 0)").run();
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, files, manifest, created_at) VALUES ('gm1', 1, 'ready', ?, '{}', 0)").run(files);
  const store = { 'v/gm1/1/server/match.js': 'export default { init() { return {}; }, tick() {} };', 'v/gm1/1/shared/rules.js': 'export const x = 1;' };
  const FILES = { get: async (k) => (k in store ? { text: async () => store[k] } : null) };
  return { DB, FILES, PUBLIC_ORIGIN: 'https://hearthcade.test', GAME_HOST: 'hearthcade.app', DEPLOY_DRIVER: 'shared', SESSION_SECRET: 'x'.repeat(40) };
}
const route = { script: 'gcp-gm1-live', pid: 'gm1', env: 'live', base: '', via: 'host' };

test('with SharedMatch bound, games with server-run matches are hosted like every other game (no Worker of their own)', () => {
  const env = { DEPLOY_DRIVER: 'shared', GAME_HOST: 'hearthcade.app', GAME_ZONE_ID: 'z' };
  assert.equal(H.matchHostId(env), 'workers:hearthcade.app', 'before: a standard Worker on a route');
  assert.equal(H.matchHostId({ ...env, SHARED_MATCH: {} }), H.hostId(env));
});

test('the runtime forwards a match connection to the platform\'s match object, which gets the game\'s route (never the player\'s)', async () => {
  const seen = [];
  const ns = { idFromName: (n) => 'id:' + n, get: (id, opts) => ({ fetch: async (req) => { seen.push({ id, opts, route: req.headers.get(SM.MATCH_ROUTE_HEADER), origin: req.headers.get(SM.MATCH_ORIGIN_HEADER), up: req.headers.get('upgrade') }); return new Response('ok'); } }) };
  const env = { ...world(), MATCH: SM.sharedMatchNamespace(ns, route, 'https://hearthcade.test') };
  // a ticket is checked in the match object; here only the routing: the runtime has no match code of its own in this isolate
  const playKey = 'k'.repeat(32);
  const ticket = await GW.signPlayToken({ g: 'gm1', e: 'live', u: 'p1', typ: 'match', m: 'a'.repeat(20), r: [{ id: 'p1' }], h: 'weur', x: Date.now() / 1000 + 60 }, await GW.matchKey(playKey));
  const req = new Request(`https://gcp-gm1-live.hearthcade.app/__gcp/match?t=${ticket}`, { headers: { upgrade: 'websocket', [SM.MATCH_ROUTE_HEADER]: '{"script":"gcp-other-live","pid":"other"}' } });
  const r = await GW.handle(req, { GAME_ID: 'gm1', ENV: 'live', PLAY_KEY: playKey, PLATFORM: 'https://hearthcade.test', MATCH: env.MATCH }, { waitUntil() {} }, '');
  assert.equal(await r.text(), 'ok');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'id:gcp-gm1-live:' + 'a'.repeat(20), 'one object per game and match');
  assert.deepEqual(seen[0].opts, { locationHint: 'weur' });
  assert.equal(JSON.parse(seen[0].route).script, 'gcp-gm1-live', 'the route the player sent is replaced');
  assert.equal(seen[0].up, 'websocket');
});

test('SharedMatch runs the game\'s match code as a facet: its own Dynamic Worker, network through GameOutbound', async () => {
  const env = world(), calls = { loader: [], outbound: [], facet: [] };
  env.LOADER = { get: (id, make) => { calls.loader.push(id); return { getDurableObjectClass: (name) => ({ name, config: make() }) }; } };
  const ctx = {
    exports: { GameOutbound: ({ props }) => { calls.outbound.push(props); return { outbound: true }; } },
    facets: { get: (name, start) => ({ fetch: async (req) => { const s = await start(); calls.facet.push({ name, s, req }); return new Response('facet'); } }) },
  };
  const obj = new SM.SharedMatch(ctx, env);
  const h = { upgrade: 'websocket', [SM.MATCH_ROUTE_HEADER]: JSON.stringify(route), [SM.MATCH_ORIGIN_HEADER]: 'https://hearthcade.test' };
  const r = await obj.fetch(new Request('https://gcp-gm1-live.hearthcade.app/__gcp/match?t=x', { headers: h }));
  assert.equal(await r.text(), 'facet');
  const f = calls.facet[0], config = await f.s.class.config;
  assert.equal(f.name, 'match');
  assert.equal(f.s.class.name, 'FacetMatch');
  assert.equal(config.mainModule, SM.MATCH_MAIN_MODULE);
  assert.match(config.modules[SM.MATCH_MAIN_MODULE], /class FacetMatch extends DurableObject/);
  assert.match(config.modules['server/match.js'], /tick/, 'the game\'s own match code');
  assert.deepEqual(config.globalOutbound, { outbound: true }, 'every request goes through GameOutbound');
  assert.equal(calls.outbound[0].game, 'gm1');
  assert.equal(config.env.GAME_ID, 'gm1');
  assert.ok(calls.loader[0].startsWith('match:gcp-gm1-live:v1:'));
  assert.equal(f.req.headers.get(SM.MATCH_ROUTE_HEADER), null, 'the platform\'s headers do not reach the game');
  // a request that did not come through the shared host is refused
  assert.equal((await obj.fetch(new Request('https://x.test/__gcp/match'))).status, 400);
});
