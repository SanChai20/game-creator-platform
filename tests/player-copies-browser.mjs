// What players get, in a real browser: each game's player copies are made by the real build (src/player-build.js),
// served by the real game Worker (src/runtime/game-worker.js) and run in Chromium, next to the same game as uploaded.
// Pages the browser accepts as uploaded must still start, look the same and show the same text after the build:
// integrity hashes (also after an editor's data-src, also in a page over 3 MB), a CSP that pins inline code by hash
// whatever the order of its attributes, a <textarea> that shows code, and CSS whose map comment separates two tokens.
// And no inline source map reaches the player where the build says it was taken out.
// Needs Playwright's Chromium:   npm run test:player-copies
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { handle, signPlayToken } from '../src/runtime/game-worker.js';
import { buildPlayerCopies } from '../src/player-build.js';

const require = createRequire(import.meta.url);
let playwright; try { playwright = require('playwright'); } catch { playwright = require(join(process.env.NODE_PATH || '', 'playwright')); }
const SDK = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url));
const KEY = 'test-play-key', now = () => Math.floor(Date.now() / 1000);
const sri = (s) => 'sha384-' + createHash('sha384').update(s).digest('base64');
const sha256 = (s) => 'sha256-' + createHash('sha256').update(s).digest('base64');
const MAP = '//# sourceMappingURL=data:application/json;base64,' + Buffer.from(JSON.stringify({ version: 3, sources: ['src/main.ts'], sourcesContent: ['const SECRET_RULES = 42;'], mappings: 'AAAA' })).toString('base64');
const CSSMAP = '/*# sourceMappingURL=data:application/json;base64,' + Buffer.from('{"sourcesContent":["SECRET_STYLE"]}').toString('base64') + ' */';
const boot = 'window.booted = (window.booted || 0) + 1;';

const main = `${boot}\n${MAP}\n`, style = `body{color:rgb(1, 2, 3)}\n${CSSMAP}\n`;
const inlineBoot = `\n${boot}\n${MAP}\n`;
const frameMain = `parent.booted = (parent.booted || 0) + 1;\n${MAP}\n`;
const GAMES = {
  // an editor's data-src before the real src; the hash pins main.js and style.css as uploaded
  datasrc: { 'index.html': `<!doctype html><html><head><link rel="stylesheet" href="style.css" integrity="${sri(style)}"></head><body><script data-src="src/main.ts" src="main.js" integrity="${sri(main)}"></script></body></html>`, 'main.js': main, 'style.css': style },
  // the CSP meta with content before http-equiv: inline code pinned by its hash
  csp: { 'index.html': `<!doctype html><html><head><meta content="script-src 'self' 'unsafe-inline' '${sha256(inlineBoot)}' http: 'unsafe-eval'" http-equiv="Content-Security-Policy"></head><body><script>${inlineBoot}</script></body></html>` },
  // a page over 3 MB (level data inside) pinning its script and stylesheet
  big: { 'index.html': `<!doctype html><html><head><link rel="stylesheet" href="style.css" integrity="${sri(style)}"></head><body><script>window.level = "${'x'.repeat(3.2 * 1024 * 1024)}";</script><script src="main.js" integrity="${sri(main)}"></script></body></html>`, 'main.js': main, 'style.css': style },
  // a textarea showing a script, and an inline module with an editor's data-src carrying a map
  text: { 'index.html': `<!doctype html><html><head></head><body><textarea id="t"><script>example();\n${MAP}\n</script></textarea><script type="module" data-src="src/main.ts">${inlineBoot}</script></body></html>` },
  // a loader that sets the first level's integrity hash at run time, then runs the level (with and without publish.keep)
  loader: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `const s = document.createElement("script"); s.src = "levels/1.js"; s.integrity = "${sri(main)}"; document.body.append(s);\n${MAP}\n`, 'levels/1.js': main },
  // the same loader uploaded Brotli-compressed (fetch with the integrity shorthand): read like any other script
  loaderbr: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js.br"></script></body></html>', 'loader.js.br': brotliCompressSync(Buffer.from(`const integrity = "${sri(main)}"; fetch("levels/1.js", { integrity }).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n`)), 'levels/1.js': main },
  // the hash in a request options variable, and a loader split over two scripts (one makes the element, one pins it)
  loaderopts: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `const options = { integrity: "${sri(main)}" }; fetch("levels/1.js", options).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n`, 'levels/1.js': main },
  loadersplit: { 'index.html': '<!doctype html><html><head></head><body><script src="factory.js"></script><script src="loader.js"></script></body></html>', 'factory.js': 'function newLevelTag() { return document.createElement("script"); }\n', 'loader.js': `const tag = newLevelTag(); tag.src = "levels/1.js"; tag.integrity = "${sri(main)}"; document.body.append(tag);\n`, 'levels/1.js': main },
  // a script element cloned from a template, and one made with createElementNS: the hash set on it still pins the level
  loadertemplate: { 'index.html': '<!doctype html><html><head></head><body><template id="t"><script></script></template><script src="loader.js"></script></body></html>', 'loader.js': `const tag = document.getElementById("t").content.firstElementChild.cloneNode(); tag.setAttribute("integrity", "${sri(main)}"); tag.src = "levels/1.js"; document.body.append(tag);\n`, 'levels/1.js': main },
  loaderns: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `const tag = document.createElementNS("http://www.w3.org/1999/xhtml", "script"); tag.integrity = "${sri(main)}"; tag.src = "levels/1.js"; document.body.append(tag);\n`, 'levels/1.js': main },
  // the level pinned by a static hash on a tag inside an iframe srcdoc page (it runs in the frame and reports to the page)
  srcdocpin: { 'index.html': `<!doctype html><html><head></head><body><iframe srcdoc="${`<script src="levels/1.js" integrity="${sri(frameMain)}"></script>`.replaceAll('"', '&quot;')}"></iframe></body></html>`, 'levels/1.js': frameMain },
  // a hash assigned later, in a field filled at start, through a parameter, and request options built in another module
  loaderlater: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `let checksum; checksum = "${sri(main)}"; const tag = document.createElement("script"); tag.src = "levels/1.js"; tag.integrity = checksum; document.body.append(tag);\n`, 'levels/1.js': main },
  loaderfield: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `const buildInfo = { checksum: null }; buildInfo.checksum = "${sri(main)}"; const tag = document.createElement("script"); tag.src = "levels/1.js"; tag.setAttribute("integrity", buildInfo.checksum); document.body.append(tag);\n`, 'levels/1.js': main },
  loaderparam: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `function health() { const checksum = 0; return checksum; } function start(checksum) { const tag = document.createElement("script"); tag.src = "levels/1.js"; tag.integrity = checksum; document.body.append(tag); } start("${sri(main)}");\n`, 'levels/1.js': main },
  loaderoptions: { 'index.html': '<!doctype html><html><head></head><body><script src="factory.js"></script><script src="loader.js"></script></body></html>', 'factory.js': 'function levelOptions(checksum) { return { integrity: checksum }; }\n', 'loader.js': `fetch("levels/1.js", levelOptions("${sri(main)}")).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n`, 'levels/1.js': main },
  // request options from a JSON asset list, and from a class instance
  loadermanifest: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': 'fetch("assets.json").then((r) => r.json()).then((m) => fetch(m.first.url, m.first.request)).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n', 'assets.json': JSON.stringify({ first: { url: 'levels/1.js', request: { integrity: sri(main) } } }), 'levels/1.js': main },
  loaderclass: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `class LevelOptions { integrity = "${sri(main)}"; } fetch("levels/1.js", new LevelOptions()).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n`, 'levels/1.js': main },
  // the same level under two names (and gzipped), the asset list naming the first with its slashes escaped
  loadertwins: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': 'fetch("assets.json").then((r) => r.json()).then((m) => fetch(m.first.url, m.first.request)).then((r) => r.text()).then((t) => { const s = document.createElement("script"); s.textContent = t; document.body.append(s); });\n', 'assets.json': JSON.stringify({ first: { url: 'levels/1.js', request: { integrity: sri(main) } } }).replace(/\//g, '\\/'), 'levels/1.js': main, 'levels/2.js': main },
  loaderkeep: { 'index.html': '<!doctype html><html><head></head><body><script src="loader.js"></script></body></html>', 'loader.js': `const s = document.createElement("script"); s.src = "levels/1.js"; s.integrity = "${sri(main)}"; document.body.append(s);\n${MAP}\n`, 'levels/1.js': main, keep: ['levels/*.js'] },
  // a help <template> with a <base> of its own: the main script resolves against the page
  template: { 'index.html': `<!doctype html><html><head></head><body><template id="help"><base href="help/"><p>Help</p></template><script src="main.js" integrity="${sri(main)}"></script></body></html>`, 'main.js': main, 'help/main.js': `${MAP}\n` },
  // CSS whose map comment alone keeps two numbers apart
  css: { 'index.html': '<!doctype html><html><head><link rel="stylesheet" href="o.css"></head><body><div id="d" style="width:100px;height:40px"></div><script src="main.js"></script></body></html>', 'o.css': `#d{transform-origin:0${CSSMAP}.5px}\n`, 'main.js': main },
};

// the build of each game, as the pipeline makes it before anything serves the version
const BUILT = {};
for (const [g, all] of Object.entries(GAMES)) {
  const { keep = null, ...files } = all;
  GAMES[g] = files;
  const copies = {};
  const r = await buildPlayerCopies(Object.entries(files).map(([path, v]) => ({ path, size: Buffer.byteLength(v) })), async (p) => (files[p] == null ? null : new Uint8Array(Buffer.from(files[p]))), async (p, b) => { copies[p] = Buffer.from(b); }, { minify: false, keep });
  BUILT[g] = { copies, r };
}

let PORT = 0;
const server = await new Promise((ok) => { const s = createServer(async (q, r) => {
  const u = new URL(q.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/sdk/gcp.js') { r.writeHead(200, { 'content-type': 'text/javascript' }); return r.end(SDK); }
  if (u.pathname.startsWith('/api/')) { r.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return r.end('{"ok":true}'); }
  // /<game>/<uploaded|player>/… : the real game Worker over that game's files, as uploaded or with its player copies
  const [, g, how] = u.pathname.split('/');
  const files = GAMES[g], built = BUILT[g];
  const env = {
    PREFIX: 'v/', GAME_ID: 'game01', SLUG: g, TITLE: 'G', VERSION: '1', ENV: 'live', PLAY_KEY: KEY, PLATFORM: `http://127.0.0.1:${PORT}`,
    MANIFEST: JSON.stringify(how === 'player' ? { min: { files: built.r.made } } : {}),
    FILES: { get: async (k) => {
      const copy = k.startsWith('pv/'), path = k.slice(copy ? 3 : 2);
      const f = copy ? built.copies[path] : files[path];
      if (f == null) return null;
      const b = Buffer.from(f);
      return { body: b, size: b.length, httpEtag: '"e"', httpMetadata: {}, text: async () => b.toString(), arrayBuffer: async () => b };
    } },
  };
  const rest = new URL(u); rest.pathname = u.pathname.split('/').slice(3).join('/').replace(/^/, '/');
  const res = await handle(new Request(rest, { method: q.method, headers: q.headers }), env, {});
  const h = {}; res.headers.forEach((v, k) => { h[k] = v; });
  if (h.location) h.location = h.location.replace(/^(https?:\/\/[^/]+)?\//, `/${g}/${how}/`);
  r.writeHead(res.status, h); r.end(Buffer.from(await res.arrayBuffer()));
}).listen(0, '127.0.0.1', () => { PORT = s.address().port; ok(s); }); });

const browser = await playwright.chromium.launch();
let failed = 0;
async function open(g, how) {
  const ctx = await browser.newContext(), page = await ctx.newPage(), errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const t = await signPlayToken({ g: 'game01', e: 'live', u: 'u_p', n: 'P', k: 'player', s: 'ps_p', x: now() + 600 }, KEY);
  await page.goto(`http://127.0.0.1:${PORT}/${g}/${how}/~t/${t}/index.html`);
  await page.waitForTimeout(400);
  const seen = await page.evaluate(() => ({
    booted: window.booted || 0,
    color: getComputedStyle(document.body).color,
    text: document.getElementById('t')?.value ?? null,
    origin: document.getElementById('d') ? getComputedStyle(document.getElementById('d')).transformOrigin : null,
    html: document.documentElement.outerHTML.length < 200000 ? document.documentElement.outerHTML : '',
  }));
  await ctx.close();
  return { ...seen, errors };
}
async function check(label, fn) {
  try { await fn(); console.log('  ✓', label); } catch (e) { failed++; console.log('  ✗', label, '-', String(e.message || e).split('\n')[0]); }
}

for (const g of Object.keys(GAMES)) {
  await check(`${g}: the player copy starts and looks as the upload does`, async () => {
    const up = await open(g, 'uploaded'), pl = await open(g, 'player');
    assert.ok(up.booted >= 1, `the upload itself starts (${up.errors.join(' | ')})`);
    assert.equal(pl.booted, up.booted, `the player copy starts (${pl.errors.join(' | ')})`);
    assert.equal(pl.color, up.color, 'same stylesheet');
    assert.equal(pl.text, up.text, 'same text in the textarea');
    assert.equal(pl.origin, up.origin, 'same CSS values');
    assert.ok(!pl.errors.some((e) => /integrity|Content Security Policy/i.test(e)), pl.errors.join(' | '));
  });
}
await check('what the build reports matches what players get', async () => {
  // taken out of the inline module with data-src; the textarea's example left as text
  const page = BUILT.text.copies['index.html'].toString();
  assert.ok(!page.includes('src/main.ts"],"sourcesContent') && page.split(MAP).length === 2, 'only the textarea keeps its text');
  // the pinned files, the CSP-pinned page and the CSS map that separates two numbers are reported, not changed
  assert.deepEqual(BUILT.datasrc.r.kept.map((k) => k.path).sort(), ['main.js', 'style.css']);
  assert.deepEqual(BUILT.big.r.kept.map((k) => k.path).sort(), ['main.js', 'style.css']);
  assert.deepEqual(BUILT.csp.r.kept.map((k) => k.path), ['index.html']);
  assert.ok(BUILT.css.r.kept.some((k) => k.path === 'o.css'));
  assert.ok(BUILT.css.copies['main.js'], 'an unpinned script is still cleaned');
  // a run-time integrity loader: nothing changed without publish.keep; with it, only the level keeps its bytes
  assert.deepEqual(BUILT.loader.r.made, []);
  assert.ok(BUILT.loader.r.kept.some((k) => k.path === 'loader.js' && /run time/.test(k.why)));
  assert.ok(!BUILT.loaderkeep.copies['levels/1.js'] && BUILT.loaderkeep.copies['loader.js']);
  for (const g of ['loaderopts', 'loadersplit', 'loadertemplate', 'loaderns', 'loaderlater', 'loaderfield', 'loaderparam', 'loaderoptions', 'loaderclass']) assert.ok(BUILT[g].r.runtimeIntegrity && !BUILT[g].copies['levels/1.js'], g);
  assert.ok(!BUILT.srcdocpin.copies['levels/1.js'] && BUILT.srcdocpin.r.kept.some((k) => k.path === 'levels/1.js' && /integrity hash/.test(k.why)));
  assert.ok(!BUILT.loadermanifest.copies['levels/1.js'] && /digest is written in assets\.json/.test(BUILT.loadermanifest.r.kept.find((k) => k.path === 'levels/1.js').why));
  assert.ok(!BUILT.loadertwins.copies['levels/1.js'] && !BUILT.loadertwins.copies['levels/2.js']);
  assert.deepEqual(BUILT.loaderbr.r.made, []);
  assert.ok(BUILT.loaderbr.r.runtimeIntegrity === 'loader.js.br' && BUILT.loaderbr.r.kept.some((k) => k.path === 'levels/1.js'));
  // the template's <base> is not the page's: main.js is the pinned one
  assert.ok(!BUILT.template.copies['main.js']);
});

await browser.close(); server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
