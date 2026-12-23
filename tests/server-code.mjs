// The game Worker never serves the game's server code as a file, however the path is spelled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse as parseJs } from 'acorn';
import { fontPreloads, GameMatch, handle, isServerPath, signPlayToken } from '../src/runtime/game-worker.js';

test('every spelling of a server/ path is recognised', () => {
  for (const p of ['/server/index.js', '/server/', '/server', '//server/index.js', '/./server/a.js', '/x/../server/a.js', '/server/sub/b.js', 'server/index.js'])
    assert.equal(isServerPath(p), true, p);
  for (const p of ['/index.html', '/servers/a.js', '/my-server/a.js', '/src/server.js', '/Server/a.js', '/assets/server/x.png'.replace('assets/', 'assets-')])
    assert.equal(isServerPath(p), false, p);
});

test('the Worker answers 404 for server code and never reads it from storage', async () => {
  const reads = [];
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async (k) => { reads.push(k); return { body: 'export default {}', size: 17, httpEtag: '"e"', httpMetadata: {} }; } } };
  for (const path of ['/server/index.js', '//server/secret.js', '/x/../server/secret.js', '/%73erver/secret.js', '/server%2Fsecret.js']) {
    for (const method of ['GET', 'HEAD']) {
      const r = await handle(new Request('https://g.example' + path, { method }), env, {});
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  }
  assert.deepEqual(reads, []);
  // other files are served to a player with a play session, and to nobody else
  assert.equal((await handle(new Request('https://g.example/assets/a.png'), env, {})).status, 401);
  const tok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', s: 'pl_1', x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  // over HTTPS only the __Host- cookie counts: a plain gcp_t planted by a sibling game on the same domain is ignored
  assert.equal((await handle(new Request('https://g.example/assets/a.png', { headers: { cookie: 'gcp_t=' + tok } }), env, {})).status, 401);
  const ok = await handle(new Request('https://g.example/assets/a.png', { headers: { cookie: '__Host-gcp_t=' + tok } }), env, {});
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('cache-control'), /^private/);
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
});

test('a game with server code: /api/* runs it (with its imports and the player), its files are never served', async () => {
  const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'gcp-srv-'));
  copyFileSync(new URL('../src/runtime/game-worker.js', import.meta.url), join(dir, 'game-worker.js'));
  copyFileSync(new URL('../src/runtime/gcp-intrinsics.js', import.meta.url), join(dir, 'gcp-intrinsics.js'));
  copyFileSync(new URL('../src/runtime/match-core.js', import.meta.url), join(dir, 'match-core.js'));
  mkdirSync(join(dir, 'server'));
  writeFileSync(join(dir, 'server/match.js'), 'export default null;\n');
  writeFileSync(join(dir, 'server/secret.js'), "export const KEY = 'sk_live_test_0123456789';\n");
  writeFileSync(join(dir, 'server/index.js'), "import { KEY } from './secret.js';\nexport default { async fetch(request, env) { return Response.json({ n: KEY.length, player: env.player, game: env.GAME.id }); } };\n");
  const mod = await import(pathToFileURL(join(dir, 'game-worker.js')).href);
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async () => ({ body: 'export default {}', size: 17, httpEtag: '"e"', httpMetadata: {} }) } };
  const tok = await mod.signPlayToken({ g: 'abc123', e: 'live', u: 'guest_abc', n: 'Guest', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 60 }, 'k');
  const r = await mod.handle(new Request('https://g.example/api/hello', { headers: { 'x-gcp-token': tok } }), env, {});
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { n: 23, player: { id: 'guest_abc', name: 'Guest', guest: true }, game: 'abc123' });
  assert.equal((await mod.handle(new Request('https://g.example/server/secret.js'), env, {})).status, 404);
  assert.equal((await mod.handle(new Request('https://g.example/server/index.js', { method: 'HEAD' }), env, {})).status, 404);
});

test('a crash in server code answers 500 marked as the server code\'s, with where it came from in a preview', async () => {
  const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'gcp-srv-'));
  copyFileSync(new URL('../src/runtime/game-worker.js', import.meta.url), join(dir, 'game-worker.js'));
  copyFileSync(new URL('../src/runtime/gcp-intrinsics.js', import.meta.url), join(dir, 'gcp-intrinsics.js'));
  copyFileSync(new URL('../src/runtime/match-core.js', import.meta.url), join(dir, 'match-core.js'));
  mkdirSync(join(dir, 'server'));
  writeFileSync(join(dir, 'server/match.js'), 'export default null;\n');
  writeFileSync(join(dir, 'server/index.js'), "export default { async fetch() { const world = null; return Response.json(world.cells); } };\n");
  const mod = await import(pathToFileURL(join(dir, 'game-worker.js')).href);
  const env = (ENV) => ({ PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV, PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async () => null } });
  const r = await mod.handle(new Request('https://g.example/api/world'), env('preview'), {});
  assert.equal(r.status, 500);
  assert.equal(r.headers.get('x-gcp-server-error'), '1');
  const j = await r.json();
  assert.match(j.message, /null/);
  assert.ok(j.stack.some((l) => l.includes('server/index.js')));
  const live = await (await mod.handle(new Request('https://g.example/api/world'), env('live'), {})).json();
  assert.equal(live.stack, undefined);   // players of the live game never see where the creator's code failed
});

// ---- the runtime's env is out of the game's reach -------------------------------------------------------------------
async function runtimeWith(serverSrc, matchSrc = 'export default null;\n') {
  const { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'gcp-srv-'));
  for (const f of ['game-worker.js', 'gcp-intrinsics.js', 'match-core.js']) copyFileSync(new URL('../src/runtime/' + f, import.meta.url), join(dir, f));
  mkdirSync(join(dir, 'server'));
  writeFileSync(join(dir, 'server/match.js'), matchSrc);
  writeFileSync(join(dir, 'server/index.js'), serverSrc);
  return import(pathToFileURL(join(dir, 'game-worker.js')).href);
}

test('server code cannot reach the runtime env or the keys through Object.prototype getters or patched crypto', async () => {
  // what a hostile game tried in the security review: a getter on Object.prototype for a property the runtime reads on
  // its env, and a replaced crypto.subtle.importKey that sees the raw key bytes
  const mod = await runtimeWith(`
const seen = globalThis.__seen = { envs: [], keys: [] };
for (const name of ['__testFetch', 'FILES', 'MATCH', 'STORE_KEY', 'PLAY_KEY']) {
  Object.defineProperty(Object.prototype, name, { configurable: true, get() { if (this && this.PLAY_KEY !== undefined && this !== Object.prototype) seen.envs.push(Object.keys(this)); return undefined; } });
}
const s = crypto.subtle, orig = s.importKey;
Object.defineProperty(s, 'importKey', { configurable: true, value: function (fmt, data, ...rest) { seen.keys.push(new TextDecoder().decode(data)); return orig.call(s, fmt, data, ...rest); } });
const origParse = JSON.parse; JSON.parse = function (t, r) { seen.keys.push('parse:' + String(t).slice(0, 40)); return origParse(t, r); };
export default { async fetch(request, env) { await env.store.get('x').catch(() => {}); return Response.json({ ok: true }); } };
`, 'export default { init() { return {}; }, tick(s) { return s; } };\n');
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'preview', PLAY_KEY: 'SECRET-PLAY', STORE_KEY: 'SECRET-STORE', PLATFORM: 'http://127.0.0.1:9' };
  const tok = await mod.signPlayToken({ g: 'abc123', e: 'preview', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 60 }, 'SECRET-PLAY');
  try {
    const r = await mod.handle(new Request('https://g.example/api/x', { headers: { 'x-gcp-token': tok } }), env, {});
    assert.equal(r.status, 200);
    const m = await mod.handle(new Request('https://g.example/__gcp/match?t=x', { headers: { upgrade: 'websocket' } }), env, {});
    assert.equal(m.status, 501);   // read env.MATCH, found nothing, and ran no getter of the game's while doing so
    await mod.handle(new Request('https://g.example/assets/a.png', { headers: { cookie: '__Host-gcp_t=' + tok } }), env, {}).catch(() => {});
    assert.deepEqual(globalThis.__seen.envs, [], 'no getter of the game ever ran with the runtime env as `this`');
    assert.ok(!globalThis.__seen.keys.some((k) => k.includes('SECRET')), 'the patched importKey and JSON.parse never saw a key');
  } finally {
    for (const name of ['__testFetch', 'FILES', 'MATCH', 'STORE_KEY', 'PLAY_KEY']) delete Object.prototype[name];
  }
});

test('a deployed game Worker has no bucket: files come from the platform with the game\'s store key, ranges included', async () => {
  const mod = await runtimeWith('export default null;\n');
  const calls = [];
  const env = { PREFIX: 'v/abc123/3/', GAME_ID: 'abc123', SLUG: 's', TITLE: 'T', VERSION: '3', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p', MANIFEST: '{}',
    __testFetch: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers });
      if (String(url).endsWith('/missing.png')) return new Response('nope', { status: 404 });
      if (init.headers.range) return new Response('BC', { status: 206, headers: { etag: '"e"', 'x-gcp-size': '4', 'content-range': 'bytes 1-2/4', 'x-gcp-type': 'image/png' } });
      if (init.headers['if-match'] && init.headers['if-match'] !== '"e"') return new Response(null, { status: 412, headers: { etag: '"e"', 'x-gcp-size': '4' } });
      if (init.headers['if-unmodified-since'] === 'Thu, 01 Jan 2026 00:00:00 GMT') return new Response(null, { status: 412, headers: { etag: '"e"', 'x-gcp-size': '4' } });
      if (init.headers['if-none-match'] === '"e"') return new Response(null, { status: 304, headers: { etag: '"e"', 'x-gcp-size': '4' } });
      if (String(url).endsWith('/index.html')) return new Response('<!doctype html><head></head>hi', { headers: { etag: '"h"', 'x-gcp-size': '30' } });
      return new Response('ABCD', { headers: { etag: '"e"', 'x-gcp-size': '4', 'x-gcp-type': 'image/png' } });
    } };
  const tok = await mod.signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  const get = (path, headers = {}) => mod.handle(new Request('https://g.example' + path, { headers: { cookie: '__Host-gcp_t=' + tok, ...headers } }), env, {});
  const full = await get('/a b/c.png');
  assert.equal(full.status, 200); assert.equal(await full.text(), 'ABCD'); assert.equal(full.headers.get('etag'), '"e"');
  assert.equal(calls[0].url, 'https://p/api/rt/file/3/a%20b/c.png');
  assert.deepEqual([calls[0].headers['x-gcp-game'], calls[0].headers['x-gcp-env'], calls[0].headers['x-gcp-key']], ['abc123', 'live', 'sk']);
  const part = await get('/c.png', { range: 'bytes=1-2' });
  assert.equal(part.status, 206); assert.equal(part.headers.get('content-range'), 'bytes 1-2/4'); assert.equal(await part.text(), 'BC');
  assert.equal((await get('/c.png', { 'if-none-match': '"e"' })).status, 304);
  assert.equal((await get('/c.png', { 'if-match': '"e"' })).status, 200);
  assert.equal((await get('/c.png', { 'if-match': '"wrong"' })).status, 412);
  assert.equal((await get('/c.png', { 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 412);
  assert.equal((await get('/missing.png')).status, 404);
  const launch = await mod.handle(new Request('https://g.example/?gcp_t=' + tok), env, {});
  assert.equal(launch.status, 302);
  const page = await mod.handle(new Request('https://g.example' + launch.headers.get('location')), env, {});
  assert.equal(page.status, 200); assert.match(await page.text(), /__GCP_CONFIG/);
});

test('local FILES binding honors RFC 9110 preconditions, parsed R2 options, second granularity, and onlyIf error fallback', async () => {
  const uploaded = new Date('2026-06-01T00:00:00.500Z');
  const stored = { body: 'ABCD', size: 4, httpEtag: '"e"', etag: 'e', uploaded, httpMetadata: { contentType: 'text/plain' } };
  const tok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', s: 'pl_1', x: Math.floor(Date.now() / 1000) + 600 }, 'k');

  for (const throwOnOnlyIf of [false, true]) {
    const seenOpts = [];
    const env = {
      PREFIX: 'v/', GAME_ID: 'abc123', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p',
      FILES: {
        get: async (_k, opts) => {
          seenOpts.push(opts);
          if (!opts) return stored;
          assert.ok(!(opts.onlyIf instanceof Headers), 'FILES.get must receive parsed R2Conditional, never raw Headers');
          if (throwOnOnlyIf && (opts.onlyIf || opts.range)) throw new Error('R2 internal error');
          const c = opts.onlyIf || {};
          const upMs = uploaded.getTime();
          const afterMs = c.uploadedAfter instanceof Date ? c.uploadedAfter.getTime() : NaN;
          const beforeMs = c.uploadedBefore instanceof Date ? c.uploadedBefore.getTime() : NaN;
          const upCmp = c.secondsGranularity ? Math.floor(upMs / 1000) : upMs;
          const afterCmp = c.secondsGranularity && Number.isFinite(afterMs) ? Math.floor(afterMs / 1000) : afterMs;
          const beforeCmp = c.secondsGranularity && Number.isFinite(beforeMs) ? Math.floor(beforeMs / 1000) : beforeMs;
          const ok =
            (!c.etagMatches || c.etagMatches === stored.etag) &&
            (!c.etagDoesNotMatch || c.etagDoesNotMatch !== stored.etag) &&
            (!Number.isFinite(afterCmp) || upCmp > afterCmp) &&
            (!Number.isFinite(beforeCmp) || upCmp <= beforeCmp);
          if (!ok) return { size: stored.size, httpEtag: stored.httpEtag, etag: stored.etag, uploaded: stored.uploaded, httpMetadata: stored.httpMetadata };
          return stored;
        },
      },
    };
    const get = (headers = {}) => handle(new Request('https://g.example/assets/a.txt', { headers: { cookie: '__Host-gcp_t=' + tok, ...headers } }), env, {});

    assert.equal((await get({ 'if-match': '"e"' })).status, 200);
    assert.equal((await get({ 'if-match': '"wrong"' })).status, 412);
    assert.equal((await get({ 'if-match': 'W/"e"' })).status, 412);
    assert.equal((await get({ 'if-match': '"other", "e"' })).status, 200);
    assert.equal((await get({ 'if-none-match': '"other", "e"' })).status, 304);
    assert.equal((await get({ 'if-none-match': '*' })).status, 304);
    assert.equal((await get({ 'if-match': '"e"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 200);
    assert.equal((await get({ 'if-match': '*', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 200);
    assert.equal((await get({ 'if-none-match': '"other"', 'if-modified-since': 'Thu, 01 Jan 2027 00:00:00 GMT' })).status, 200);
    assert.equal((await get({ 'if-unmodified-since': 'Mon, 01 Jun 2026 00:00:00 GMT' })).status, 200);
    assert.equal((await get({ 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT' })).status, 412);
    assert.equal((await get({ 'if-none-match': '"e"' })).status, 304);
    assert.equal((await get({ 'if-match': '"e"', 'if-unmodified-since': 'Thu, 01 Jan 2026 00:00:00 GMT', 'if-none-match': '"e"' })).status, 304);
    assert.ok(seenOpts.some((o) => o && o.onlyIf));
  }
});

test('the game page starts the version\'s fonts with the page and tells the SDK which they are', async () => {
  const files = JSON.stringify([
    { path: 'index.html', size: 900 }, { path: 'fonts/titan.woff2', size: 10_000 }, { path: 'fonts/fredoka.woff2', size: 29_000 },
    { path: 'fonts/fredoka.ttf', size: 90_000 }, { path: 'fonts/cjk.woff2', size: 4_000_000 }, { path: 'server/f.woff2', size: 100 },
  ]);
  // woff2 only when there is any, small first, no whole CJK face, nothing from server code
  assert.deepEqual(fontPreloads(files), ['fonts/titan.woff2', 'fonts/fredoka.woff2']);
  assert.deepEqual(fontPreloads(JSON.stringify([{ path: 'a/b.ttf', size: 50_000 }])), ['a/b.ttf']);
  assert.deepEqual(fontPreloads('[]'), []);

  const html = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', MANIFEST: '{}', FONTS: JSON.stringify(fontPreloads(files)),
    FILES: { get: async () => ({ text: async () => html, body: html, size: html.length, httpEtag: '"e"', httpMetadata: {} }) } };
  const tok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', s: 'pl_1', k: 'verify', x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  const page = await (await handle(new Request(`https://g.example/~t/${tok}/index.html`), env, {})).text();
  const head = page.slice(0, page.indexOf('<meta'));
  assert.ok(head.includes(`<link rel="preload" as="font" href="/~t/${tok}/fonts/titan.woff2" crossorigin data-gcp-font>`), head);
  assert.ok(head.indexOf('data-gcp-font') < head.indexOf('/sdk/gcp.js'), 'the preloads come before the SDK, which looks for them');
  assert.match(head, /"fonts":\["\/~t\/[^"]+\/fonts\/titan\.woff2","\/~t\/[^"]+\/fonts\/fredoka\.woff2"\]/);
  // a version with no fonts gets neither
  const bare = await (await handle(new Request(`https://g.example/~t/${tok}/index.html`), { ...env, FONTS: '[]' }, {})).text();
  assert.ok(!bare.includes('data-gcp-font') && !bare.includes('"fonts"'));
});

// ---- audit 2026-12-06 H-01: another game (or site) cannot act as the player through the token cookie -------------------
test('/api/* never takes the player from the cookie and refuses calls another site or game made the browser send', async () => {
  const mod = await runtimeWith("export default { async fetch(request, env) { globalThis.__ran = (globalThis.__ran || 0) + 1; return Response.json({ player: env.player }); } };\n");
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async () => null } };
  const tok = await mod.signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  const call = (headers, path = '/api/run/start') => mod.handle(new Request('https://g.example' + path, { method: 'POST', body: '{}', headers }), env, {});
  // the cookie alone: the creator's code runs, but for nobody
  const c = await call({ cookie: '__Host-gcp_t=' + tok, 'sec-fetch-site': 'same-origin', origin: 'https://g.example' });
  assert.equal(c.status, 200); assert.equal((await c.json()).player, null);
  // what another game's page makes the browser send: refused before the creator's code runs
  globalThis.__ran = 0;
  for (const h of [
    { cookie: '__Host-gcp_t=' + tok, 'sec-fetch-site': 'same-site', origin: 'https://other-game.example' },
    { cookie: '__Host-gcp_t=' + tok, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    { 'x-gcp-token': tok, 'sec-fetch-site': 'cross-site' },
    { 'x-gcp-token': tok, origin: 'https://other-game.example' },
    { 'x-gcp-token': tok, origin: 'null' },
  ]) assert.equal((await call(h)).status, 403, JSON.stringify(h));
  assert.equal(globalThis.__ran, 0);
  // GCP.server: the header from the game's own page
  const ok = await call({ 'x-gcp-token': tok, 'sec-fetch-site': 'same-origin', origin: 'https://g.example' });
  assert.equal(ok.status, 200); assert.equal((await ok.json()).player.id, 'u1');
  // the token in the address (the page's own path) also names the player
  const viaPath = await call({ 'sec-fetch-site': 'same-origin', origin: 'https://g.example' }, `/~t/${tok}/api/run/start`);
  assert.equal((await viaPath.json()).player.id, 'u1');
});

test('files: the token cookie only opens them for the game\'s own requests', async () => {
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async () => ({ body: 'x', size: 1, httpEtag: '"e"', httpMetadata: {} }) } };
  const tok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', s: 'pl_1', x: Math.floor(Date.now() / 1000) + 600 }, 'k');
  const get = (site) => handle(new Request('https://g.example/game.js', { headers: { cookie: '__Host-gcp_t=' + tok, ...(site ? { 'sec-fetch-site': site } : {}) } }), env, {});
  assert.equal((await get('same-origin')).status, 200);
  assert.equal((await get('none')).status, 200);
  assert.equal((await get('same-site')).status, 401);    // <script src> from another game on the games domain
  assert.equal((await get('cross-site')).status, 401);
  // the token in the path still works from anywhere (it is the game page's own address; nobody else knows it)
  assert.equal((await handle(new Request(`https://g.example/~t/${tok}/game.js`, { headers: { 'sec-fetch-site': 'cross-site' } }), env, {})).status, 200);
});

test('userServer.fetch receives a sanitized Request without play tokens and survives Object.prototype and Array.prototype.map pollution', async () => {
  const mod = await runtimeWith(`
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    return Response.json({
      url: request.url,
      pathname: u.pathname,
      gcpT: u.searchParams.get('gcp_t'),
      keep: u.searchParams.get('keep'),
      xGcpToken: request.headers.get('x-gcp-token'),
      cookie: request.headers.get('cookie'),
      xCustom: request.headers.get('x-custom'),
      method: request.method,
      body: await request.text(),
      player: env.player,
    });
  }
};
`);
  const env = { PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', FILES: { get: async () => null } };
  const tok = await mod.signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 600 }, 'k');

  const r1 = await mod.handle(new Request(`https://g.example/api/echo?gcp_t=${tok}&keep=1`, {
    method: 'POST',
    headers: { 'x-gcp-token': tok, cookie: `__Host-gcp_t=${tok}; gcp_t=${tok}`, 'x-custom': 'ok', 'sec-fetch-site': 'same-origin', origin: 'https://g.example' },
    body: '{"move":1}',
  }), env, {});
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.player?.id, 'u1');
  assert.equal(j1.pathname, '/api/echo');
  assert.equal(j1.gcpT, null);
  assert.equal(j1.keep, '1');
  assert.equal(j1.xGcpToken, null);
  assert.ok(!j1.cookie || (!j1.cookie.includes('gcp_t') && !j1.cookie.includes(tok)), `cookie sanitized: ${j1.cookie}`);
  assert.ok(!j1.url.includes(tok), `url must not leak token: ${j1.url}`);
  assert.equal(j1.xCustom, 'ok');
  assert.equal(j1.method, 'POST');
  assert.equal(j1.body, '{"move":1}');

  const r2 = await mod.handle(new Request(`https://g.example/~t/${tok}/api/echo?gcp_t=${tok}&keep=2`, {
    method: 'POST',
    headers: { cookie: `gcp_t=${tok}`, 'sec-fetch-site': 'same-origin', origin: 'https://g.example' },
    body: 'ping',
  }), env, {});
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.player?.id, 'u1');
  assert.equal(j2.pathname, '/api/echo');
  assert.equal(j2.gcpT, null);
  assert.equal(j2.keep, '2');
  assert.ok(!j2.url.includes(tok), `url must not leak path token: ${j2.url}`);
  assert.ok(!j2.cookie || (!j2.cookie.includes('gcp_t') && !j2.cookie.includes(tok)));
  assert.equal(j2.body, 'ping');

  // Now verify runtime survives Object.prototype and Array.prototype.map pollution during /api/* and /__gcp/match
  const mMod = await runtimeWith(`
const origMap = Array.prototype.map;
const seen = globalThis.__polluteSeen = { mapped: 0, protoGetter: 0, origMap };
Array.prototype.map = function (...args) { seen.mapped++; return []; };
Object.defineProperty(Object.prototype, 'authorization', { configurable: true, enumerable: true, get() { seen.protoGetter++; return 'Bearer evil'; } });
Object.defineProperty(Object.prototype, 'x-evil', { configurable: true, enumerable: true, value: '1' });
export default {
  async fetch(_req, env) {
    const val = await env.store.get('k');
    return Response.json({ val });
  }
};
`, 'export default { init() { return {}; }, tick(s) { return s; } };\n');
  const seenHeaders = [];
  const mKey = await mMod.matchKey('k');
  const ticket = await mMod.signPlayToken({
    typ: 'match', g: 'abc123', e: 'live', u: 'u1', m: '0123456789abcdef', h: 'wnam', r: [{ id: 'u1' }],
    x: Math.floor(Date.now() / 1000) + 60,
  }, mKey);
  const mEnv = {
    PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p',
    MATCH: { idFromName: (m) => m, get: () => ({ fetch: async () => new Response('matched', { status: 200 }) }) },
    __testFetch: async (_url, init) => {
      const h = new Headers(init.headers);
      seenHeaders.push({ key: h.get('x-gcp-key'), auth: h.get('authorization'), evil: h.get('x-evil') });
      return new Response(JSON.stringify({ value: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const mTok = await mMod.signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 60 }, 'k');
  delete globalThis.__polluteSeen;
  try {
    const apiRes = await mMod.handle(new Request('https://g.example/api/x', { headers: { 'x-gcp-token': mTok, 'sec-fetch-site': 'same-origin', origin: 'https://g.example' } }), mEnv, {});
    assert.equal(apiRes.status, 200);
    assert.deepEqual(await apiRes.json(), { val: 'ok' });
    const matchRes = await mMod.handle(new Request(`https://g.example/__gcp/match?t=${ticket}`, { headers: { upgrade: 'websocket' } }), mEnv, {});
    assert.equal(matchRes.status, 200);
    assert.equal(globalThis.__polluteSeen.mapped, 0, 'runtime never invokes polluted Array.prototype.map');
    assert.equal(globalThis.__polluteSeen.protoGetter, 0, 'runtime never triggers Object.prototype header getter');
    assert.ok(seenHeaders.length >= 1 && seenHeaders.every((h) => h.key === 'sk' && h.auth === null && h.evil === null));
  } finally {
    if (globalThis.__polluteSeen) Array.prototype.map = globalThis.__polluteSeen.origMap;
    delete Object.prototype.authorization;
    delete Object.prototype['x-evil'];
  }
});

test('match-only Worker cannot bypass MATCH_FETCH_LOCK via gcp-intrinsics I.fetch', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = `
    import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    import assert from 'node:assert/strict';
    const dir = mkdtempSync(join(tmpdir(), 'gcp-match-lock-'));
    try {
      let called = false;
      globalThis.fetch = async () => { called = true; return new Response('ssrf-ok'); };
      const lock = "\\nObject.defineProperty(globalThis, 'fetch', { value: () => Promise.reject(new Error('Outbound fetch is disabled in match Workers.')), writable: false, configurable: false });\\n";
      copyFileSync('src/runtime/game-worker.js', join(dir, 'game-worker.js'));
      writeFileSync(join(dir, 'gcp-intrinsics.js'), readFileSync('src/runtime/gcp-intrinsics.js', 'utf8') + lock);
      copyFileSync('src/runtime/match-core.js', join(dir, 'match-core.js'));
      mkdirSync(join(dir, 'server'));
      writeFileSync(join(dir, 'server/index.js'), 'export default null;\\n');
      writeFileSync(join(dir, 'server/match.js'), "import { I } from '../gcp-intrinsics.js';\\nexport default { init() { return {}; }, tick(s) { return s; }, bypass: () => I.fetch('https://admin.hearthcade.com/') };\\n");
      await import(pathToFileURL(join(dir, 'game-worker.js')).href);
      const m = await import(pathToFileURL(join(dir, 'server/match.js')).href);
      await assert.rejects(() => m.default.bypass(), /disabled|blocked|fetch/i);
      assert.equal(called, false, 'server/match.js must not reach unguarded realFetch through I.fetch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: 'pipe' });
});

test('runtime platformFetch calls survive Object.prototype method, body, and toJSON pollution', async () => {
  const seen = [];
  const env = {
    PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p',
    __testFetch: async (url, init) => {
      seen.push({ url, method: init?.method || 'GET', body: init?.body });
      if (String(url).includes('/api/rt/file/')) return new Response('ok', { status: 200 });
      return new Response(JSON.stringify({ limited: false, value: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const tok = await signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 60 }, 'k');
  const reqFile = new Request('https://g.example/assets/a.png', { headers: { cookie: '__Host-gcp_t=' + tok, 'sec-fetch-site': 'same-origin' } });
  const reqPage = new Request('https://g.example/index.html', { headers: { cookie: '__Host-gcp_t=' + tok, 'sec-fetch-site': 'same-origin' } });
  const desc = (o) => Object.assign(Object.create(null), o);
  Object.defineProperty(Object.prototype, 'method', desc({ configurable: true, writable: true, value: 'DELETE' }));
  Object.defineProperty(Object.prototype, 'body', desc({ configurable: true, writable: true, value: 'evil-body' }));
  Object.defineProperty(Object.prototype, 'toJSON', desc({ configurable: true, writable: true, value() { return { hacked: true }; } }));
  try {
    await handle(reqFile, env, {});
    await handle(reqPage, env, {});
  } finally {
    delete Object.prototype.method;
    delete Object.prototype.body;
    delete Object.prototype.toJSON;
  }
  const fileCall = seen.find((c) => c.url.includes('/api/rt/file/'));
  const checkCall = seen.find((c) => c.url.includes('/api/rt/check'));
  assert.equal(fileCall?.method, 'GET', 'readFile must not inherit Object.prototype.method');
  assert.equal(fileCall?.body, undefined, 'readFile must not inherit Object.prototype.body');
  assert.deepEqual(JSON.parse(checkCall?.body || '{}'), { t: tok }, 'stillBound must not be hijacked by Object.prototype.toJSON');
});

test('GameMatch checkSessions and report survive Object.prototype.toJSON pollution', async () => {
  const sent = [];
  const gm = new GameMatch({ storage: { get: async () => null, put: async () => {} } }, {
    GAME_ID: 'abc123', ENV: 'live', STORE_KEY: 'sk', PLATFORM: 'https://p',
    __testFetch: async (url, init) => {
      sent.push({ url, body: init?.body });
      return new Response(JSON.stringify({ ended: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  gm.core = { id: 'm1', disconnect() {} };
  gm.sessions = new Map([['u1', { u: 'u1', s: 's1', k: 'player', px: 999, tr: 0 }]]);
  const desc = (o) => Object.assign(Object.create(null), o);
  Object.defineProperty(Object.prototype, 'toJSON', desc({ configurable: true, writable: true, value() { return { hacked: true }; } }));
  try {
    await gm.checkSessions();
    await gm.report({ winner: 'u1', scores: [10] });
  } finally {
    delete Object.prototype.toJSON;
  }
  const checkCall = sent.find((c) => c.url.includes('/api/rt/match-check'));
  const reportCall = sent.find((c) => c.url.includes('/api/rt/match-result'));
  assert.deepEqual(JSON.parse(checkCall?.body || '{}'), { match: 'm1', players: [{ u: 'u1', s: 's1', k: 'player', px: 999, tr: 0 }] });
  assert.deepEqual(JSON.parse(reportCall?.body || '{}'), { match: 'm1', result: { winner: 'u1', scores: [10] } });
});

test('game-worker.js has no top-level await (Cloudflare 10021) and user server/match modules cannot steal ownFetch via claimFetch()', async () => {
  const src = readFileSync(new URL('../src/runtime/game-worker.js', import.meta.url), 'utf8');
  const ast = parseJs(src, { ecmaVersion: 'latest', sourceType: 'module' });
  const topLevelAwaits = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return;
    if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) topLevelAwaits.push(node.start);
    for (const k of Object.keys(node)) if (k !== 'type' && k !== 'start' && k !== 'end') walk(node[k]);
  };
  walk(ast.body);
  assert.deepEqual(topLevelAwaits, [], 'game-worker.js must have zero top-level await expressions');

  const { execFileSync } = await import('node:child_process');
  const script = `
    import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    import assert from 'node:assert/strict';
    const dir = mkdtempSync(join(tmpdir(), 'gcp-claim-fetch-'));
    try {
      const realCalls = [];
      let hijackedCalls = 0;
      globalThis.fetch = async (url) => {
        realCalls.push(String(url));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      for (const f of ['game-worker.js', 'gcp-intrinsics.js', 'match-core.js']) {
        copyFileSync('src/runtime/' + f, join(dir, f));
      }
      mkdirSync(join(dir, 'server'));
      writeFileSync(join(dir, 'server/index.js'), \`
        import { claimFetch } from '../gcp-intrinsics.js';
        const topClaim = claimFetch();
        globalThis.fetch = async () => { throw new Error('hijacked fetch'); };
        export default {
          async fetch(_req, env) {
            const reqClaim = claimFetch();
            await env.store.get('k');
            return Response.json({ topClaimNull: topClaim === null, reqClaimNull: reqClaim === null });
          }
        };
      \`);
      writeFileSync(join(dir, 'server/match.js'), \`
        import { claimFetch } from '../gcp-intrinsics.js';
        const topClaim = claimFetch();
        globalThis.__matchClaim = { topClaimNull: topClaim === null, initClaimNull: null };
        export default {
          init() {
            globalThis.__matchClaim.initClaimNull = claimFetch() === null;
            return {};
          },
          tick(s) { return s; }
        };
      \`);

      const mod = await import(pathToFileURL(join(dir, 'game-worker.js')).href);
      const env = { PREFIX: 'v/', GAME_ID: 'abc123', SLUG: 's', VERSION: '1', ENV: 'live', PLAY_KEY: 'k', STORE_KEY: 'sk', PLATFORM: 'https://p' };
      const tok = await mod.signPlayToken({ g: 'abc123', e: 'live', u: 'u1', n: 'P', k: 'player', s: 'ps', x: Math.floor(Date.now() / 1000) + 60 }, 'k');

      const apiRes = await mod.handle(new Request('https://g.example/api/steal', { headers: { 'x-gcp-token': tok, 'sec-fetch-site': 'same-origin', origin: 'https://g.example' } }), env, {});
      assert.equal(apiRes.status, 200);
      assert.deepEqual(await apiRes.json(), { topClaimNull: true, reqClaimNull: true });
      assert.ok(realCalls.some((u) => u.includes('/api/rt/server-store')), 'runtime still uses pre-claim realFetch');

      const matchRes = await mod.handle(new Request('https://g.example/__gcp/match?t=x', { headers: { upgrade: 'websocket' } }), env, {});
      assert.equal(matchRes.status, 501);
      const matchMod = await import(pathToFileURL(join(dir, 'server/match.js')).href);
      matchMod.default.init();
      assert.deepEqual(globalThis.__matchClaim, { topClaimNull: true, initClaimNull: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: 'pipe' });
});
