// Threads in a real browser: a game that needs SharedArrayBuffer, framed by the platform page exactly as the player
// frames it (same sandbox and allow list), launched through the game Worker's ?gcp_t= redirect. The page around it is
// isolated (src/page-isolation.ts), the frame gets SharedArrayBuffer, and an engine export sees its address without the
// play token while its files still load. A game that does not need threads is left as it was.
// BROWSER=chromium|firefox|webkit (default chromium).   npm run test:isolation
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire, register } from 'node:module';
import assert from 'node:assert/strict';

register('./ts-hook.mjs', import.meta.url);
const require = createRequire(import.meta.url);
let playwright; try { playwright = require('playwright'); } catch { playwright = require(join(process.env.NODE_PATH || '', 'playwright')); }
const { handle, signPlayToken } = await import('../src/runtime/game-worker.js');
const { withIsolation } = await import('../src/page-isolation.ts');
const SDK = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url));
const SANDBOX = (readFileSync(new URL('../web/src/player.tsx', import.meta.url), 'utf8').match(/const GAME_SANDBOX = '([^']+)'/) || [])[1];
const ALLOW = (readFileSync(new URL('../web/src/player.tsx', import.meta.url), 'utf8').match(/allow="([^"]+)"/) || [])[1];
const PLAT = 8131, GAME = 8132;
const files = {
  'index.html': '<!doctype html><html><head></head><body><script src="Build/w.js"></script><script>setTimeout(()=>{parent.postMessage({probe:{coi:self.crossOriginIsolated,sab:typeof SharedArrayBuffer,path:location.pathname,w:window.__w}},"*")},400)</script></body></html>',
  'Build/w.js': 'window.__w = "loaded";',
};

async function run(manifest) {
  const env = {
    PREFIX: 'v/', GAME_ID: 'g1', ENV: 'live', PLAY_KEY: 'k', PLATFORM: `http://localhost:${PLAT}`, ISOLATION: manifest.isolation || '', MANIFEST: JSON.stringify(manifest),
    FILES: { get: async (k) => { const b = files[k.slice(2)]; if (b == null) return null; const body = new TextEncoder().encode(b); return { body, size: body.length, httpEtag: '"e"', httpMetadata: {}, text: async () => b }; } },
  };
  const tok = await signPlayToken({ u: 'u_1', n: 'A', s: 's1', k: 'verify', g: 'g1', e: 'live', x: Math.floor(Date.now() / 1000) + 3600 }, 'k');
  const game = createServer(async (req, res) => {
    const r = await handle(new Request(`http://localhost:${GAME}${req.url}`, { headers: req.headers }), env, { waitUntil() {} });
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(GAME);
  const plat = createServer(async (req, res) => {
    if (req.url.startsWith('/sdk/gcp.js')) { res.writeHead(200, { 'content-type': 'text/javascript', 'cross-origin-resource-policy': 'cross-origin' }); res.end(SDK); return; }
    let r = new Response(`<!doctype html><iframe sandbox="${SANDBOX}" allow="${ALLOW}" src="http://localhost:${GAME}/index.html?gcp_t=${tok}"></iframe>`, { headers: { 'content-type': 'text/html' } });
    if (manifest.isolation) r = withIsolation(r);
    res.writeHead(200, Object.fromEntries(r.headers)); res.end(await r.text());
  }).listen(PLAT);
  const browser = await playwright[process.env.BROWSER || 'chromium'].launch();
  try {
    const page = await browser.newPage();
    const got = new Promise((ok) => page.exposeFunction('__done', ok));
    await page.addInitScript(() => addEventListener('message', (e) => { if (e.data && e.data.probe) window.__done(e.data.probe); }));
    await page.goto(`http://localhost:${PLAT}/g/x`);
    return await Promise.race([got, new Promise((r) => setTimeout(() => r('no answer from the game frame'), 10000))]);
  } finally { await browser.close(); game.close(); plat.close(); }
}

const threaded = await run({ engine: { id: 'godot' }, isolation: 'require-corp' });
assert.deepEqual(threaded, { coi: true, sab: 'function', path: '/index.html', w: 'loaded' }, 'a threaded engine export');
const plain = await run({ engine: { id: 'unity' } });
assert.deepEqual(plain, { coi: false, sab: 'undefined', path: '/index.html', w: 'loaded' }, 'a single-threaded engine export');
const own = await run({});
assert.equal(own.coi, false); assert.match(own.path, /^\/~t\//); assert.equal(own.w, 'loaded');
console.log('isolation-browser: ok');
