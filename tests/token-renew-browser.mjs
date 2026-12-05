// Play tokens last 30 minutes. In a real browser, with the real game Worker (src/runtime/game-worker.js) answering the
// game's files and the real SDK in the page: a page whose token ran out still loads its late files (a module imported
// late, a fetched level, a worker, an image) with no cookie at all while the platform renews the session, and stops
// after the platform refuses (a sign-out, a refund). The SDK renews a token that ran out before a service call, once for
// calls made together, and at once when the page wakes (visible again, back online, shown from the back-forward cache).
// Needs Playwright's Chromium:   npm run test:token-renew
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { handle, signPlayToken } from '../src/runtime/game-worker.js';

const require = createRequire(import.meta.url);
let playwright; try { playwright = require('playwright'); } catch { playwright = require(join(process.env.NODE_PATH || '', 'playwright')); }
const SDK = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url));
const KEY = 'test-play-key', now = () => Math.floor(Date.now() / 1000);
const sign = (s, x, extra = {}) => signPlayToken({ g: 'game01', e: 'live', u: 'u_' + s, n: 'P', k: 'player', s, x, ...extra }, KEY);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const FILES = {
  'index.html': '<!doctype html><html><head></head><body><canvas></canvas><script type="module" src="src/main.js"></script></body></html>',
  'src/main.js': 'window.booted = true;',
  'src/late.js': 'export const level = 5;',
  'levels/5.json': '{"boss":true}',
  'src/w.js': 'postMessage("worker up");',
  'img/a.png': PNG,
};

let PORT = 0, refuse = new Set();
const calls = [];
const server = await new Promise((ok) => { const s = createServer(async (q, r) => {
  const u = new URL(q.url, `http://127.0.0.1:${PORT}`);
  const chunks = []; for await (const c of q) chunks.push(c);
  const body = Buffer.concat(chunks).toString();
  if (u.pathname === '/sdk/gcp.js') { r.writeHead(200, { 'content-type': 'text/javascript' }); return r.end(SDK); }
  // the platform: renew answers a fresh token for a session it still renews; services answer as long as the token is fresh
  if (u.pathname.startsWith('/api/rt/')) {
    const path = u.pathname.slice(8), j = JSON.parse(body || '{}'), p = JSON.parse(Buffer.from(String(j.t).split('.')[0], 'base64url').toString());
    calls.push({ path, t: j.t, x: p.x });
    const send = (status, o) => { r.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); r.end(JSON.stringify(o)); };
    if (path === 'renew') return refuse.has(p.s) ? send(402, { error: 'Buy the game to keep playing.', code: 'not_owned' }) : send(200, { token: await sign(p.s, now() + 1800, p.tr ? { tr: 1 } : {}), expires_in: 1800 });
    if (path === 'check') return send(200, { ok: true });
    return p.x > now() ? send(200, { ok: true, value: null, keys: [] }) : send(401, { error: 'Play session expired.', code: 'bad_token' });
  }
  if (q.method === 'OPTIONS') { r.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }); return r.end(); }
  // the game's own site: the real game Worker over these files, asking this server as the platform
  const env = {
    PREFIX: 'v/', GAME_ID: 'game01', SLUG: 'g', TITLE: 'G', VERSION: '1', ENV: 'live', PLAY_KEY: KEY, PLATFORM: `http://127.0.0.1:${PORT}`, MANIFEST: '{}',
    FILES: { get: async (k) => { const f = FILES[k.slice(2)]; if (f == null) return null; const b = Buffer.from(f); return { body: b, size: b.length, httpEtag: '"e"', httpMetadata: {}, text: async () => b.toString() }; } },
  };
  const res = await handle(new Request(u, { method: q.method, headers: q.headers, ...(q.method === 'GET' || q.method === 'HEAD' ? {} : { body }) }), env, {});
  const h = {}; res.headers.forEach((v, k) => { h[k] = v; });
  r.writeHead(res.status, h); r.end(Buffer.from(await res.arrayBuffer()));
}).listen(0, '127.0.0.1', () => { PORT = s.address().port; ok(s); }); });

const browser = await playwright.chromium.launch();
let failed = 0;
async function check(label, fn) {
  const ctx = await browser.newContext(), page = await ctx.newPage();
  try { await fn(page, ctx); console.log('  ✓', label); }
  catch (e) { failed++; console.log('  ✗', label, '-', String(e.message || e).split('\n')[0]); }
  finally { await ctx.close(); }
}
const lateLoads = (page) => page.evaluate(async () => {
  const out = {};
  out.module = await import('./src/late.js?' + Math.random()).then((m) => m.level, (e) => 'failed');
  out.fetch = await fetch('levels/5.json?' + Math.random()).then((r) => r.status);
  out.worker = await new Promise((ok) => { const w = new Worker('src/w.js?' + Math.random()); w.onmessage = (e) => ok(e.data); w.onerror = () => ok('failed'); setTimeout(() => ok('timeout'), 3000); });
  out.image = await new Promise((ok) => { const i = new Image(); i.onload = () => ok('loaded'); i.onerror = () => ok('failed'); i.src = 'img/a.png?' + Math.random(); });
  return out;
});

await check('late files load with no cookie after the token in the page address ran out, while the session is renewed', async (page, ctx) => {
  const t = await sign('ps_late', now() + 3);
  await page.goto(`http://127.0.0.1:${PORT}/~t/${t}/index.html`);
  await page.waitForFunction(() => window.booted === true);
  await page.waitForTimeout(4000);                       // the first token runs out
  await ctx.clearCookies();                              // a browser that keeps no cookie for the framed game
  assert.ok(page.url().includes(`/~t/${t}/`), 'the page still has the first token in its address');
  assert.deepEqual(await lateLoads(page), { module: 5, fetch: 200, worker: 'worker up', image: 'loaded' });
  // a reload from the old address opens at a fresh one
  await ctx.clearCookies(); await page.reload(); await page.waitForFunction(() => window.booted === true);
  assert.ok(!page.url().includes(t), 'reloaded on a fresh token');
});

await check('after a refund or a sign-out the platform refuses, and the same late files are refused', async (page, ctx) => {
  const t = await sign('ps_refunded', now() + 3);
  await page.goto(`http://127.0.0.1:${PORT}/~t/${t}/index.html`);
  await page.waitForFunction(() => window.booted === true);
  refuse.add('ps_refunded');
  await page.waitForTimeout(4000); await ctx.clearCookies();
  const got = await lateLoads(page);
  assert.equal(got.module, 'failed'); assert.equal(got.fetch, 401); assert.notEqual(got.worker, 'worker up'); assert.equal(got.image, 'failed');
});

// The page's own clock is moved on (Playwright's clock) to stand for a page asleep for a while: timers do not run, the
// token the SDK holds is then past its end or close to it.
await check('a service call with a token that ran out while the page slept renews it first, once for calls made together', async (page) => {
  await page.clock.install();
  const t = await sign('ps_sleep', now() + 1700);   // not the second a renewal signs at, so the two tokens differ
  await page.goto(`http://127.0.0.1:${PORT}/~t/${t}/index.html`);
  await page.waitForFunction(() => window.booted === true && window.GCP);
  await page.clock.setSystemTime(Date.now() + 40 * 60000);   // 40 minutes asleep
  calls.length = 0;
  const r = await page.evaluate(async () => Promise.all([GCP.save.get('a'), GCP.save.get('b'), GCP.playerStats.get('runs')]).then(() => 'ok', (e) => String(e.message)));
  assert.equal(r, 'ok');
  const mine = calls.filter((c) => c.path !== 'beat' && c.path !== 'record');
  assert.equal(mine.filter((c) => c.path === 'renew').length, 1, JSON.stringify(mine.map((c) => c.path)));
  assert.equal(mine[0].path, 'renew'); assert.equal(mine[0].t, t, 'renewed from the token that ran out');
  assert.ok(mine.filter((c) => c.path !== 'renew').every((c) => c.t !== t), 'every call went with the fresh token ' + JSON.stringify(mine.map((c) => [c.path, c.t === t])));
});

for (const ev of ['visibilitychange', 'online', 'pageshow']) {
  await check(`a page that wakes (${ev}) renews at once, not at the next minute`, async (page) => {
    await page.clock.install();
    const t = await sign('ps_wake_' + ev, now() + 1800);
    await page.goto(`http://127.0.0.1:${PORT}/~t/${t}/index.html`);
    await page.waitForFunction(() => window.booted === true && window.GCP);
    await page.waitForTimeout(300); calls.length = 0;
    await page.clock.setSystemTime(Date.now() + 20 * 60000);   // asleep 20 minutes: 10 left, under the 15 that renews
    await page.evaluate((ev) => (ev === 'visibilitychange' ? document : window).dispatchEvent(new Event(ev)), ev);
    await page.waitForTimeout(500);
    assert.equal(calls.filter((c) => c.path === 'renew').length, 1, JSON.stringify(calls.map((c) => c.path)));
  });
}

await check('a free trial is never renewed: its token ends with the trial', async (page) => {
  const t = await sign('ps_trial', now() - 60, { tr: 1 });
  await page.goto(`http://127.0.0.1:${PORT}/~t/${t}/index.html`).catch(() => {});
  calls.length = 0;
  await page.evaluate(() => window.GCP && GCP.save.get('a').catch(() => {})).catch(() => {});
  await page.waitForTimeout(300);
  assert.equal(calls.filter((c) => c.path === 'renew' && JSON.parse(Buffer.from(c.t.split('.')[0], 'base64url').toString()).tr).length, 0);
});

await browser.close(); server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
