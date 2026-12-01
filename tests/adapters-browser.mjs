// The engine adapters in a real browser (web/public/sdk/adapters/): an engine export that never calls GCP.ready() is
// started by the adapter for its engine, through the real game Worker (which adds the adapters for manifest.engine
// .autoAdapt). Stand-ins for Unity's loader and Godot's Engine report progress and start; a plain WebGL page is started
// from its frames; a failed WebAssembly start becomes GCP.fatal(); a game that starts itself gets no adapter.
//   npm run test:adapters
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
let playwright; try { playwright = require('playwright'); } catch { playwright = require(join(process.env.NODE_PATH || '', 'playwright')); }
const { handle, signPlayToken } = await import('../src/runtime/game-worker.js');
const PLAT = 8141, GAME = 8142;
const sdk = (p) => readFileSync(new URL('../web/public' + p, import.meta.url));
const DRAW = 'function draw(){const c=document.querySelector("canvas")||document.body.appendChild(document.createElement("canvas"));const gl=c.getContext("webgl");gl.clearColor(0.2,0.4,0.6,1);gl.clear(gl.COLOR_BUFFER_BIT);gl.drawArrays(gl.TRIANGLES,0,0);requestAnimationFrame(draw)}';
const games = {
  unity: {
    'index.html': '<!doctype html><html><head></head><body><canvas id="c"></canvas><script>const s=document.createElement("script");s.src="Build/w.loader.js";s.onload=()=>{createUnityInstance(document.querySelector("#c"),{showBanner:(m,t)=>{document.title="banner:"+t}},(p)=>{window.__p=(window.__p||[]).concat(p)}).then(()=>{window.__started=1})};document.body.appendChild(s)</script></body></html>',
    'Build/w.loader.js': `function createUnityInstance(canvas, config, onProgress){ return new Promise((ok)=>{ let p=0; const t=setInterval(()=>{ p+=0.25; onProgress(p); if(p>=1){ clearInterval(t); config.showBanner("WebGL builds are not supported on mobile","warning"); ${DRAW}; draw(); ok({}); } },100); }); }`,
  },
  godot: {
    'index.html': '<!doctype html><html><head></head><body><canvas id="canvas"></canvas><script src="index.js"></script><script>const engine=new Engine({});engine.startGame({onProgress:(c,t)=>{window.__p=(window.__p||[]).concat(c/t)}}).then(()=>{window.__started=1})</script></body></html>',
    'index.js': `const Engine = class { constructor(c){} startGame(o){ return new Promise((ok)=>{ let c=0; const t=setInterval(()=>{ c+=50; o.onProgress(c,200); if(c>=200){ clearInterval(t); ${DRAW}; draw(); ok(); } },100); }); } };`,
  },
  generic: { 'index.html': `<!doctype html><html><head></head><body><canvas></canvas><script>setTimeout(()=>{${DRAW};draw()},300)</script></body></html>` },
  broken: { 'index.html': '<!doctype html><html><head></head><body><canvas></canvas><script>setTimeout(()=>{throw new Error("RuntimeError: Aborted(CompileError: WebAssembly.instantiate(): expected magic word)")},200)</script></body></html>' },
  // the page hooks fetch after the adapter did (an engine's own network layer, an analytics library)
  wrapped: { 'index.html': `<!doctype html><html><head></head><body><canvas></canvas><script>const inner=window.fetch;window.__mine=function(){return inner.apply(this,arguments)};window.fetch=window.__mine;setTimeout(()=>{${DRAW};draw()},300)</script></body></html>` },
  // a WebAssembly app that builds its page from elements: nothing is ever drawn on a canvas
  nocanvas: { 'index.html': '<!doctype html><html><head></head><body><p>ui</p><script>document.body.appendChild(document.createElement("button")).textContent="play"</script></body></html>' },
  // an engine page gets the token path as its <base> (stable-url): a link to a place on the page must stay on the page
  links: { 'index.html': `<!doctype html><html><head></head><body><canvas></canvas><a id="l" href="#about">about</a><a id="m" href="#">menu</a><script>${DRAW};draw()</script></body></html>` },
  own: { 'index.html': `<!doctype html><html><head></head><body><canvas></canvas><script>${DRAW};draw();setTimeout(()=>GCP.ready({mine:1}),1500)</script></body></html>` },
  // PlayCanvas makes its app after fetching config.json, with no script loading then: the adapter still finds it
  playcanvas: { 'index.html': `<!doctype html><html><head></head><body><canvas></canvas><script>window.pc={};setTimeout(()=>{const h={};pc.app={_time:0,frame:0,on(){},once(e,f){h[e]=f}};setTimeout(()=>{${DRAW};draw();window.__started=1;h.start&&h.start()},300)},800)</script></body></html>` },
};

async function run(id, engineId = id, autoAdapt = true, after = null) {
  const files = games[id];
  const env = {
    PREFIX: 'v/', GAME_ID: 'g1', ENV: 'live', PLAY_KEY: 'k', PLATFORM: `http://localhost:${PLAT}`, MANIFEST: JSON.stringify({ engine: { id: engineId, autoAdapt } }),
    FILES: { get: async (k) => { const b = files[k.slice(2)]; if (b == null) return null; const body = new TextEncoder().encode(b); return { body, size: body.length, httpEtag: '"e"', httpMetadata: {}, text: async () => b }; } },
  };
  const tok = await signPlayToken({ u: 'u_1', n: 'A', s: 's1', k: 'verify', g: 'g1', e: 'live', x: Math.floor(Date.now() / 1000) + 3600 }, 'k');
  const game = createServer(async (req, res) => {
    const r = await handle(new Request(`http://localhost:${GAME}${req.url}`, { headers: req.headers }), env, { waitUntil() {} });
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
  }).listen(GAME);
  const plat = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/sdk/')) { res.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' }); res.end(sdk(u.pathname)); return; }
    if (u.pathname.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><iframe style="width:640px;height:360px" src="http://localhost:${GAME}/index.html?gcp_t=${tok}"></iframe>`);
  }).listen(PLAT);
  const browser = await playwright.chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${PLAT}/`);
    let f = null;
    for (let i = 0; i < 50 && !f; i++) { f = page.frames().find((x) => x.url().startsWith(`http://localhost:${GAME}`)); if (!f) await page.waitForTimeout(100); }
    await f.waitForFunction(() => window.__GCP && (window.__GCP.ready || window.__GCP.fatal), null, { timeout: 15000 }).catch(() => {});
    if (after) return await after(page, () => page.frames().find((x) => x.url().startsWith(`http://localhost:${GAME}`)));
    return await f.evaluate(() => ({ ready: window.__GCP.ready, fatal: window.__GCP.fatal, stats: window.__GCP.stats, progress: window.__GCP.progress, started: !!window.__started, own: window.__p || null, title: document.title, adapter: window.__GCP_ADAPT && window.__GCP_ADAPT.engine, capture: !!window.__GCP.capture, kept: window.__mine ? window.fetch === window.__mine : null }));
  } finally { await browser.close(); game.close(); plat.close(); }
}

const unity = await run('unity');
assert.equal(unity.ready, true, 'unity ready'); assert.equal(unity.adapter, 'unity'); assert.equal(unity.started, true);
assert.equal(unity.stats.adapter, 'unity'); assert.deepEqual(unity.own, [0.25, 0.5, 0.75, 1]);   // the game's own onProgress still gets every call
assert.notEqual(unity.title, 'banner:warning');   // the warning stayed off the screen
assert.equal(unity.capture, true);
const godot = await run('godot');
assert.equal(godot.ready, true, 'godot ready'); assert.equal(godot.adapter, 'godot'); assert.equal(godot.started, true); assert.deepEqual(godot.own, [0.25, 0.5, 0.75, 1]);
const playcanvas = await run('playcanvas');
assert.equal(playcanvas.ready, true, 'playcanvas ready well before the 60 s fallback'); assert.equal(playcanvas.adapter, 'playcanvas'); assert.equal(playcanvas.started, true);
const generic = await run('generic', 'emscripten');
assert.equal(generic.ready, true, 'generic ready'); assert.equal(generic.adapter, 'generic'); assert.equal(generic.stats.why, 'frames');
const broken = await run('broken', 'emscripten');
assert.equal(broken.ready, false); assert.match(String(broken.fatal), /CompileError/);
// the adapter takes its own hooks off when it is done, and leaves a hook the page put on top of them where it is
const wrapped = await run('wrapped', 'emscripten');
assert.equal(wrapped.ready, true, 'wrapped ready'); assert.equal(wrapped.kept, true, 'the page\'s fetch hook survived the adapter');
const nocanvas = await run('nocanvas', 'emscripten');
assert.equal(nocanvas.ready, true, 'a page with no canvas is up once it is quiet'); assert.equal(nocanvas.stats.why, 'idle');
const links = await run('links', 'emscripten', true, async (page, frame) => {
  await frame().evaluate(() => { window.__same = 1; document.querySelector('#l').click(); document.querySelector('#m').click(); });
  await page.waitForTimeout(700);
  return frame().evaluate(() => ({ same: window.__same || 0, path: location.pathname, base: document.baseURI, fixes: window.GCP.runtime.fixes }));
});
assert.ok(links.fixes.includes('stable-url')); assert.equal(links.path, '/index.html'); assert.match(links.base, /\/~t\//);
assert.equal(links.same, 1, 'a click on <a href="#about"> did not load the game again');
// a game that starts itself (deploy saw GCP.ready(), or gcp.json engine.auto_adapt false) gets no adapter
const own = await run('own', 'emscripten', false);
assert.equal(own.ready, true); assert.deepEqual(own.stats, { mine: 1 }); assert.equal(own.adapter, undefined);
console.log('adapters-browser: ok');
