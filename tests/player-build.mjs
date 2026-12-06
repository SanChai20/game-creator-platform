// What players download (src/player-build.js, src/runtime/game-worker.js): debug source maps are never served to them,
// and with gcp.json "publish": { "minify": true } the game's own scripts reach them minified, with module addresses,
// export names, license comments and function names kept, and inline source maps gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { DEBUG_MAP, MAX_SCAN_FILE, bytesOf, cleanInlineMaps, pinnedScripts, buildPlayerCopies, candidates, isDebugMap, isModule, looksMinified, minifyScript, playerKey, wantsMinify } from '../src/player-build.js';
import { DEBUG_MAP as RUNTIME_DEBUG_MAP, handle, signPlayToken } from '../src/runtime/game-worker.js';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { auditObject } = await import('../src/audit.ts');

test('debug source maps are told apart from a game\'s own map data, the same way in the runtime', () => {
  assert.equal(String(DEBUG_MAP), String(RUNTIME_DEBUG_MAP));
  for (const p of ['game.js.map', 'src/main.mjs.map', 'a.cjs.map', 'style.css.map', 'Build/game.js.map.gz', 'x.js.map.br', 'A.JS.MAP']) assert.equal(isDebugMap(p), true, p);
  for (const p of ['level1.map', 'maps/world.map', 'game.js', 'tiles.tmj', 'map.json', 'mapping.js', 'x.map.js']) assert.equal(isDebugMap(p), false, p);
});

test('only code games ask for minifying; engine exports are left alone', () => {
  assert.equal(wantsMinify({ minify: true }), true);
  assert.equal(wantsMinify({ minify: true, engine: { id: 'three' } }), true);
  assert.equal(wantsMinify({ minify: true, engine: { id: 'unity' } }), false);
  assert.equal(wantsMinify({}), false);
  const files = [{ path: 'src/main.js', size: 10 }, { path: 'server/index.js', size: 10 }, { path: 'vendor/lib.js', size: 10 }, { path: 'lib/pixi.min.js', size: 10 }, { path: 'a.js.gz', size: 10 }, { path: 'b.js.br', size: 10 }, { path: 'c.css', size: 10 }, { path: 'big.js', size: 9e6 }];
  assert.deepEqual(candidates(files).map((f) => f.path), ['src/main.js', 'a.js.gz']);
});

const MODULE = `/*! Lantern Run v1 (c) its maker, MIT */
import { createLoop } from '@gcp/core.js';
import * as THREE from 'three';
import data from './levels/one.js';
// a long explanation the player does not need
export const SPEED = 4.5;
export function makeEnemy(kind) { const hitPoints = kind === 'boss' ? 400 : 20; return { kind, hitPoints, name: makeEnemy.name }; }
export default class Lantern { constructor() { this.lightRadius = 3; } }
const later = () => import('./late/boss.js');
console.log(import.meta.url, THREE, createLoop, data, later);
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=
`;

test('a module keeps its imports, module addresses, export names, license and function names; comments and maps go', async () => {
  assert.equal(isModule(MODULE), true);
  const out = await minifyScript(MODULE);
  assert.ok(out && out.length < MODULE.length);
  for (const keep of ["'@gcp/core.js'", "'three'", "'./levels/one.js'", "'./late/boss.js'", 'import.meta.url', 'export', 'SPEED', 'makeEnemy', 'Lantern', 'MIT']) assert.ok(out.includes(keep) || out.includes(keep.replace(/'/g, '"')), keep);
  assert.ok(!out.includes('sourceMappingURL'), 'the inline source map is gone');
  assert.ok(!out.includes('long explanation'), 'comments are gone');
  assert.ok(!out.includes('hitPoints') || !out.includes('const hitPoints'), 'locals are renamed or folded');
});

test('a classic script keeps its top-level names, which the page and other scripts call', async () => {
  const src = `// shared by index.html's inline script\nvar highScore = 0;\nfunction startGame(level) { var enemiesLeft = level * 3; highScore = Math.max(highScore, enemiesLeft); return enemiesLeft; }\nclass Player { constructor(n) { this.n = n; } }\nwindow.onGameReady = function () { return startGame(2) + new Player(1).n; };\n//# sourceMappingURL=game.js.map\n`;
  assert.equal(isModule(src), false);
  const out = await minifyScript(src);
  assert.ok(out && !out.includes('sourceMappingURL'));
  const ctx = vm.createContext({ window: {}, Math });
  vm.runInContext(out + ';this.window=window;', ctx);
  assert.equal(typeof ctx.startGame, 'function', 'top-level function kept by name');
  assert.equal(ctx.startGame.name, 'startGame');
  assert.equal(ctx.window.onGameReady(), 7);
  assert.equal(vm.runInContext('highScore', ctx), 6);
});

test('player copies: the game\'s scripts minified (gzip too), already minified and broken ones left as they are', async () => {
  const minified = 'var a=1;'.repeat(1000);
  const store = {
    'src/main.js': MODULE, 'src/util.js': 'export function add(firstNumber, secondNumber) {\n  // adds\n  return firstNumber + secondNumber;\n}\n',
    'lib/three.js': minified, 'src/broken.js': 'function ( {', 'server/index.js': 'export default {}', 'b.js.gz': gzipSync(Buffer.from('function longName(parameterOne) {\n  return parameterOne * 2; // twice\n}\nwindow.f = longName;\n')),
  };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const written = {};
  const r = await buildPlayerCopies(files, async (p) => new Uint8Array(Buffer.from(store[p])), async (p, b) => { written[p] = Buffer.from(b); });
  assert.deepEqual(r.made.map((f) => f.path).sort(), ['b.js.gz', 'src/main.js', 'src/util.js']);
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.path, s.why])), { 'lib/three.js': 'already minified', 'src/broken.js': 'not smaller, or not parsed' });
  assert.ok(!('server/index.js' in written));
  for (const f of r.made) assert.equal(f.size, written[f.path].length);
  const gz = gunzipSync(written['b.js.gz']).toString();
  assert.ok(gz.includes('longName') && !gz.includes('twice'));
  assert.ok(r.saved > 0);
  assert.equal(looksMinified(minified), true); assert.equal(looksMinified(MODULE), false);
  assert.equal(playerKey('abc123', 4, 'src/main.js'), 'pv/abc123/4/src/main.js');
});

// ---- the game host ----
const now = () => Math.floor(Date.now() / 1000);
function host(over = {}) {
  const reads = [];
  const env = {
    PREFIX: 'v/game01/3/', GAME_ID: 'game01', SLUG: 'g', VERSION: '3', ENV: 'live', PLAY_KEY: 'k', PLATFORM: 'https://p', MANIFEST: '{}',
    FILES: { get: async (key) => { reads.push(key); return { body: 'x:' + key, size: 3, httpEtag: '"e"', httpMetadata: {}, text: async () => 'x:' + key }; } },
    ...over,
  };
  return { env, reads };
}
const tok = (k = 'player', e = 'live') => signPlayToken({ g: 'game01', e, u: 'u1', n: 'P', k, s: 'ps', x: now() + 600 }, 'k');

test('a debug source map is never served to players, live or preview; the owner gets it in the preview', async () => {
  for (const [e, k, status] of [['live', 'player', 404], ['live', 'owner', 404], ['preview', 'player', 404], ['preview', 'owner', 200]]) {
    const { env, reads } = host({ ENV: e });
    const t = await tok(k, e);
    for (const f of ['src/main.js.map', 'css/app.css.map', 'Build/game.js.map.gz']) {
      const r = await handle(new Request(`https://g.example/~t/${t}/${f}`), env, {});
      assert.equal(r.status, status, `${e} ${k} ${f}`);
    }
    if (status === 404) assert.deepEqual(reads, [], 'not even read');
  }
  const { env } = host();
  assert.equal((await handle(new Request(`https://g.example/~t/${await tok()}/maps/level1.map`), env, {})).status, 200, 'a game\'s own map data is served');
});

test('a version with player copies serves them in place of the files as uploaded, and only those', async () => {
  const { env, reads } = host({ MANIFEST: JSON.stringify({ min: { at: 1, files: [{ path: 'src/main.js', size: 3 }], saved: 10, skipped: 0 } }) });
  const t = await tok();
  assert.equal(await (await handle(new Request(`https://g.example/~t/${t}/src/main.js`), env, {})).text(), 'x:pv/game01/3/src/main.js');
  assert.equal(await (await handle(new Request(`https://g.example/~t/${t}/src/other.js`), env, {})).text(), 'x:v/game01/3/src/other.js');
  assert.deepEqual(reads, ['pv/game01/3/src/main.js', 'v/game01/3/src/other.js']);
  // through the platform (no bucket of its own): the copy is asked for by name
  const calls = [];
  const { env: e2 } = host({ MANIFEST: env.MANIFEST, FILES: undefined, __testFetch: async (u) => { calls.push(String(u)); return new Response('min', { headers: { etag: '"e"', 'x-gcp-size': '3' } }); } });
  delete e2.FILES;
  assert.equal((await handle(new Request(`https://g.example/~t/${t}/src/main.js`), e2, {})).status, 200);
  assert.match(calls[0], /\/api\/rt\/file\/3\/src\/main\.js\?copy=player$/);
});

test('the bucket audit takes player copies its version recorded, and flags any other', () => {
  const version = { created_at: 1000, files: [{ path: 'src/main.js', size: 100 }], min: { at: 5000, files: [{ path: 'src/main.js', size: 40 }] } };
  assert.equal(auditObject({ key: 'pv/game01/3/src/main.js', size: 40, uploaded: 5000 }, version, null), null);
  assert.match(auditObject({ key: 'pv/game01/3/src/main.js', size: 41, uploaded: 5000 }, version, null), /size differs/);
  assert.match(auditObject({ key: 'pv/game01/3/src/evil.js', size: 40, uploaded: 5000 }, version, null), /does not list/);
  assert.match(auditObject({ key: 'pv/game01/3/src/main.js', size: 40, uploaded: 5000 + 3600e3 }, version, null), /written after/);
  assert.match(auditObject({ key: 'pv/game01/3/src/main.js', size: 40, uploaded: 5000 }, null, null), /no version record/);
});

test('import.meta only in a comment or a string leaves a classic script classic (its top level is kept)', async () => {
  const src = '// module builds use import.meta.url\nvar label = "import.meta";\nfunction bootGame(levelNumber) { return levelNumber + 1; }\nwindow.go = bootGame;\n';
  assert.equal(isModule(src), false);
  const out = await minifyScript(src);
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(out, ctx);
  assert.equal(typeof ctx.bootGame, 'function');
  assert.equal(isModule('console.log(import.meta.url);'), true);
});

test('a gzip that inflates past the limits is left as it is, never inflated whole', async () => {
  const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024, 32));   // 40 MB of spaces, a few KB packed
  const files = [{ path: 'bomb.js.gz', size: bomb.length }];
  const r = await buildPlayerCopies(files, async () => new Uint8Array(bomb), async () => { throw new Error('nothing is written'); });
  // too large to read, so it could be a loader that pins files at run time: everything stays as uploaded
  assert.deepEqual(r.skipped, []);
  assert.equal(r.runtimeIntegrity, 'bomb.js.gz');
  assert.deepEqual(r.kept.map((k) => k.path), ['bomb.js.gz']);
  assert.match(r.kept[0].why, /too large to read/);
  assert.deepEqual(r.made, []);
});

test('scripts a page pins with an integrity hash are left as uploaded, or the browser would refuse them', async () => {
  const html = `<!doctype html><script type="importmap">{"imports":{},"integrity":{"./lib/a.js":"sha384-x"}}</script>
<script src="src/main.js" integrity="sha384-abc" crossorigin></script><link rel="modulepreload" href='./src/b.js' integrity=sha384-y>
<script src="src/free.js"></script><script src="https://cdn.example/x.js" integrity="sha384-z"></script>`;
  assert.deepEqual([...pinnedScripts([{ path: 'index.html', text: html }, { path: 'levels/one.html', text: '<script src="../src/c.js" integrity="sha256-q"></script>' }])].filter((p) => !/\.(?:gz|br)$/.test(p)).sort(), ['lib/a.js', 'src/b.js', 'src/c.js', 'src/main.js']);
  // a <base href> moves where the browser loads from, and a precompressed twin is pinned with its script
  const based = pinnedScripts([{ path: 'play/index.html', text: '<base href="../scripts/"><script src="game.js" integrity="sha384-g"></script>' }]);
  assert.deepEqual([...based].sort(), ['scripts/game.js', 'scripts/game.js.br', 'scripts/game.js.gz']);
  const store = { 'index.html': html, 'src/main.js': 'function longName(argumentOne) {\n  return argumentOne; // x\n}\n', 'src/free.js': 'function longName(argumentOne) {\n  return argumentOne; // x\n}\n' };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const r = await buildPlayerCopies(files, async (p) => new Uint8Array(Buffer.from(store[p])), async () => {});
  assert.deepEqual(r.made.map((f) => f.path), ['src/free.js']);
  assert.deepEqual(r.skipped, [{ path: 'src/main.js', why: 'pinned by an integrity hash' }]);
});

test('inline source maps are taken out of what players get, with minify off, in .min.js, vendored files, CSS and .gz', async () => {
  const { gzipSync, gunzipSync } = await import('node:zlib');
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=';
  const store = {
    'index.html': '<script src="game.min.js"></script><script src="lib/pinned.js" integrity="sha384-p"></script>',
    'game.js': `function play() { return 1; }\n${map}\n`,
    'game.min.js': `function play(){return 1}\n${map}`,
    'vendor/lib.js': `var lib = 1;\n${map}\n`,
    'style.css': 'body{margin:0}\n/*# sourceMappingURL=data:application/json;base64,e30= */\n',
    'zipped.js': gzipSync(`var z = 2;\n${map}\n`),
    'lib/pinned.js': `var p = 3;\n${map}\n`,
    'big.js.br': Buffer.from('opaque'),
    'clean.js': 'var c = 4;\n',
    'server/index.js': `export default {};\n${map}\n`,
  };
  const files = Object.entries(store).map(([path, v]) => ({ path: path === 'zipped.js' ? 'zipped.js.gz' : path, size: Buffer.byteLength(v) }));
  const read = async (p) => { const v = store[p.replace(/\.gz$/, '')] ?? store[p]; return v == null ? null : new Uint8Array(Buffer.from(v)); };
  for (const minify of [false, true]) {
    const out = {};
    const r = await buildPlayerCopies(files, read, async (p, b) => { out[p] = Buffer.from(b); }, { minify });
    for (const p of ['game.min.js', 'vendor/lib.js', 'style.css', 'zipped.js.gz', 'game.js']) assert.ok(out[p], `${p} has a player copy (minify ${minify})`);
    for (const [p, b] of Object.entries(out)) {
      const text = (p.endsWith('.gz') ? gunzipSync(b) : b).toString();
      assert.ok(!/sourceMappingURL=data:/.test(text), `${p} still carries its inline map`);
    }
    assert.match(out['game.min.js'].toString(), /function play\(\)\{return 1\}/, 'a file left unminified keeps its code');
    assert.ok(!out['clean.js'] || minify, 'a file without a map needs no copy unless minified');
    assert.ok(!out['server/index.js'] && !out['lib/pinned.js'], 'server code is never served; a pinned file keeps its bytes');
    assert.deepEqual(r.kept.map((k) => k.path).sort(), ['big.js.br', 'lib/pinned.js']);
    assert.match(r.kept.find((k) => k.path === 'lib/pinned.js').why, /rebuild/);
  }
});

test('a map at the end of a code line is taken out by its comment boundary, the code kept', async () => {
  const text = 'var a = 1; //# sourceMappingURL=data:application/json;base64,e30=\nvar b = 2;\n';
  const out = {};
  const r = await buildPlayerCopies([{ path: 'a.js', size: text.length }], async () => new Uint8Array(Buffer.from(text)), async (p, b) => { out[p] = Buffer.from(b).toString(); }, { minify: false });
  assert.deepEqual(r.kept, []);
  assert.equal(out['a.js'], 'var a = 1; \nvar b = 2;\n');
});

test('only the map comment goes: CSS after it, later comments, and strings that mention a map stay as they were', () => {
  const css = 'a{color:red}\n/*# sourceMappingURL=data:application/json;base64,e30= */\n.b{color:blue}\n/* note */\n.c{content:"/*# sourceMappingURL=data:x */"}\n';
  const c = cleanInlineMaps(css, 'css');
  assert.equal(c.text, 'a{color:red}\n\n.b{color:blue}\n/* note */\n.c{content:"/*# sourceMappingURL=data:x */"}\n');
  const js = 'const tutorial = `line one\n//# sourceMappingURL=data:not-a-map\nline three`;\nconsole.log(tutorial);\n//# sourceMappingURL=data:application/json;base64,e30=\n';
  const j = cleanInlineMaps(js, 'js');
  assert.equal(j.text, 'const tutorial = `line one\n//# sourceMappingURL=data:not-a-map\nline three`;\nconsole.log(tutorial);\n\n');
  // a string alone that mentions one is not a map
  assert.deepEqual(cleanInlineMaps('var s = "//# sourceMappingURL=data:x";\n', 'js'), { found: false, text: 'var s = "//# sourceMappingURL=data:x";\n', left: [] });
  // a block map between two tokens becomes the space it stood for
  assert.equal(cleanInlineMaps('var a = 1/*# sourceMappingURL=data:x */+2;', 'js').text, 'var a = 1 +2;');
  // in CSS a comment that alone keeps two words apart cannot go without changing the selector
  assert.equal(cleanInlineMaps('div/*# sourceMappingURL=data:x */span{}', 'css').text, null);
  // url() without quotes is not a comment start
  assert.equal(cleanInlineMaps('a{background:url(x/*y.png)}\n/*# sourceMappingURL=data:e30= */', 'css').text, 'a{background:url(x/*y.png)}\n');
  // JavaScript that does not parse is reported, never guessed at
  assert.equal(cleanInlineMaps('var = ;\n//# sourceMappingURL=data:e30=\n', 'js').text, null);
});

test('a page\'s own <script> and <style> are cleaned too, unless a CSP hash pins them', async () => {
  const page = '<!doctype html><style>b{color:red}\n/*# sourceMappingURL=data:e30= */</style><script type="module">import "./x.js";\n//# sourceMappingURL=data:application/json;base64,e30=\n</script><script type="application/json">{"//# sourceMappingURL=data:": 1}</script>';
  const c = cleanInlineMaps(page, 'html');
  assert.equal(c.text, '<!doctype html><style>b{color:red}\n</style><script type="module">import "./x.js";\n\n</script><script type="application/json">{"//# sourceMappingURL=data:": 1}</script>');
  const csp = `<meta http-equiv="Content-Security-Policy" content="script-src 'sha256-abc'">` + page;
  { const c = cleanInlineMaps(csp, 'html'); assert.equal(c.found, true); assert.equal(c.text, null); assert.match(c.left[0], /Content-Security-Policy/); }
  const out = {};
  const r = await buildPlayerCopies([{ path: 'index.html', size: page.length }], async () => new Uint8Array(Buffer.from(page)), async (p, b) => { out[p] = Buffer.from(b).toString(); }, { minify: false });
  assert.equal(out['index.html'], c.text); assert.deepEqual(r.kept, []);
});

test('integrity hashes in a page of any readable size are kept; a page too large to read leaves every file as uploaded', async () => {
  const big = 'x'.repeat(4 * 1024 * 1024);   // over the old 3 MB page limit
  const page = `<!doctype html><script>var level = "${big}";</script><script src="main.js" integrity="sha384-m"></script><link rel="stylesheet" href="s.css" integrity="sha384-s">`;
  const map = '\n//# sourceMappingURL=data:application/json;base64,e30=\n';
  const store = { 'index.html': page, 'main.js': 'function longName(argumentOne) {\n  return argumentOne;\n}' + map, 's.css': 'b{color:red}\n/*# sourceMappingURL=data:e30= */\n', 'other.js': 'var o = 1;' + map };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const out = {};
  const r = await buildPlayerCopies(files, async (p) => new Uint8Array(Buffer.from(store[p])), async (p, b) => { out[p] = b; }, { minify: true });
  assert.ok(!out['main.js'] && !out['s.css'], 'pinned files keep their bytes');
  assert.ok(out['other.js'], 'an unpinned file is still cleaned');
  assert.deepEqual(r.kept.map((k) => k.path).sort(), ['main.js', 's.css']);
  // a page over what is read: nothing is changed at all, and every script and stylesheet is named
  const huge = [...files.filter((f) => f.path !== 'index.html'), { path: 'index.html', size: MAX_SCAN_FILE + 1 }];
  const r2 = await buildPlayerCopies(huge, async (p) => new Uint8Array(Buffer.from(store[p])), async () => { throw new Error('no copies'); }, { minify: true });
  assert.deepEqual(r2.made, []);
  assert.ok(r2.kept.some((k) => k.path === 'other.js' && /integrity hashes/.test(k.why)));
});

test('pages are read by a real HTML parser: data-src is not src, CSP attributes in any order, <textarea> is text', async () => {
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=';
  // an editor's data-src before the real src: the integrity hash pins main.js, never the data-src file
  const pinned = pinnedScripts([{ path: 'index.html', text: '<script data-src="editor/main.ts" src="main.js" integrity="sha384-x"></script><p title="a > b">' }]);
  assert.ok(pinned.has('main.js') && !pinned.has('editor/main.ts'));
  // a CSP meta whose content comes before http-equiv still pins the page's inline code
  const csp = `<meta content="script-src 'sha256-abc'" http-equiv="content-security-policy"><script>run();\n${map}\n</script>`;
  { const c = cleanInlineMaps(csp, 'html'); assert.equal(c.found, true); assert.equal(c.text, null); assert.match(c.left[0], /Content-Security-Policy/); }
  // an inline module with an editor's data-src runs from the page: cleaned
  const mod = `<script type="module" data-src="src/main.ts">run();\n${map}\n</script>`;
  assert.equal(cleanInlineMaps(mod, 'html').text, '<script type="module" data-src="src/main.ts">run();\n\n</script>');
  // a <textarea> showing a script is text for the player: left alone
  const ta = `<textarea><script>example();\n${map}\n</script></textarea>`;
  assert.deepEqual(cleanInlineMaps(ta, 'html'), { found: false, text: ta, left: [] });
  // a > inside a quoted attribute does not end the tag
  const gt = `<script title="1 > 0" type="module">run();\n${map}\n</script>`;
  assert.equal(cleanInlineMaps(gt, 'html').text, '<script title="1 > 0" type="module">run();\n\n</script>');
});

test('a CSS map comment that alone keeps two tokens apart stays, and the file is reported', async () => {
  const css = '.a{transform-origin:0/*# sourceMappingURL=data:e30= */.5px}\n';
  assert.deepEqual(cleanInlineMaps(css, 'css'), { found: true, text: null, left: [] });
  const r = await buildPlayerCopies([{ path: 'a.css', size: css.length }], async () => new Uint8Array(Buffer.from(css)), async () => { throw new Error('no copy'); }, { minify: false });
  assert.match(r.kept[0].why, /safely/);
});

test('minify never edits its output with a pattern: a String.raw line that shows a map comment is kept', async () => {
  const text = 'function showHelp(target) {\n  const example = String.raw`first line\n//# sourceMappingURL=data:application/json;base64,e30=\nlast line`;\n  target.textContent = example;\n  return example.split("\\n").length;\n}\nshowHelp(document.body);\n';
  const out = {};
  await buildPlayerCopies([{ path: 'help.js', size: text.length }], async () => new Uint8Array(Buffer.from(text)), async (p, b) => { out[p] = Buffer.from(b).toString(); }, { minify: true });
  const code = out['help.js'] ?? text;
  assert.match(code, /first line\n\/\/# sourceMappingURL=data:application\/json;base64,e30=\nlast line/);
});

test('a loader that sets integrity hashes at run time: every file stays as uploaded, unless publish.keep names the pinned ones', async () => {
  const map = '\n//# sourceMappingURL=data:application/json;base64,e30=\n';
  const store = {
    'index.html': '<script src="loader.js"></script>',
    'loader.js': 'const s = document.createElement("script"); s.src = "levels/1.js"; s.integrity = "sha384-abc"; s.crossOrigin = "anonymous"; document.head.append(s);' + map,
    'levels/1.js': 'window.level = 1;' + map,
    'ui.js': 'window.ui = 1;' + map,
  };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const read = async (p) => new Uint8Array(Buffer.from(store[p]));
  const r = await buildPlayerCopies(files, read, async () => { throw new Error('no copies'); }, { minify: true });
  assert.deepEqual(r.made, []);
  assert.equal(r.runtimeIntegrity, 'loader.js');
  assert.deepEqual(r.kept.map((k) => k.path).sort(), ['levels/1.js', 'loader.js', 'ui.js']);
  assert.match(r.kept[0].why, /publish.*keep/);
  // with publish.keep: exactly those stay, the rest is cleaned
  const out = {};
  const k = await buildPlayerCopies(files, read, async (p, b) => { out[p] = Buffer.from(b).toString(); }, { minify: false, keep: ['levels/*.js'] });
  assert.ok(!out['levels/1.js'] && out['ui.js'] && out['loader.js']);
  assert.deepEqual(k.kept.map((x) => x.path), ['levels/1.js']);
  assert.match(k.kept[0].why, /publish\.keep/);
});

test('a <base> inside a <template> is not the page\'s: integrity hashes resolve against the page', () => {
  const pinned = pinnedScripts([{ path: 'index.html', text: '<template id="help"><base href="help/"><p>Help</p></template><script src="main.js" integrity="sha384-m"></script>' }]);
  assert.ok(pinned.has('main.js') && !pinned.has('help/main.js'));
  const real = pinnedScripts([{ path: 'index.html', text: '<base href="assets/"><script src="main.js" integrity="sha384-m"></script>' }]);
  assert.ok(real.has('assets/main.js'));
});

test('code a page carries in a data: address or an iframe srcdoc is named as still carrying its map', async () => {
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJ0eXBlIFQgPSAxIl19';
  const js = `window.mini = 1;\n${map}\n`;
  const page = `<!doctype html><script src="data:text/javascript;base64,${Buffer.from(js).toString('base64')}"></script>`
    + `<iframe srcdoc="<script>window.inner = 1;&#10;${map}&#10;</script>"></iframe>`;
  const c = cleanInlineMaps(page, 'html');
  assert.equal(c.found, true);
  assert.equal(c.left.length, 2);
  assert.match(c.left.join(' '), /data: script/); assert.match(c.left.join(' '), /srcdoc/);
  const r = await buildPlayerCopies([{ path: 'index.html', size: page.length }], async () => new Uint8Array(Buffer.from(page)), async () => { throw new Error('nothing to clean'); }, { minify: false });
  assert.deepEqual(r.kept.map((k) => k.path), ['index.html']);
  assert.match(r.kept[0].why, /file of its own/);
});

const { setsIntegrityAtRunTime, globMatch, keepMatcher, planPlayerCopies } = await import('../src/player-build.js');
const MAP = '\n//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=\n';
const project = (store) => ({ files: Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) })), read: async (p) => (store[p] == null ? null : new Uint8Array(Buffer.from(store[p]))) });

test('a page whose only map is in a data: script, as a project of its own, is reported', async () => {
  const js = Buffer.from('var x = 1;' + MAP).toString('base64');
  const { files, read } = project({ 'index.html': `<!doctype html><canvas></canvas><script src="data:text/javascript;base64,${js}"></script>` });
  const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); });
  assert.equal(r.kept.length, 1);
  assert.match(r.kept[0].why, /data: script/);
});

test('integrity set at run time is read from the syntax: fetch shorthand counts, a game field does not', () => {
  assert.equal(setsIntegrityAtRunTime('const integrity = "sha384-x"; fetch("levels/1.js", { integrity });'), true);
  assert.equal(setsIntegrityAtRunTime('fetch(u, { "integrity": h })'), true);
  assert.equal(setsIntegrityAtRunTime('new Request(u, { integrity: h })'), true);
  assert.equal(setsIntegrityAtRunTime('const s = document.createElement("script"); s.setAttribute("integrity", h);'), true);
  assert.equal(setsIntegrityAtRunTime('hull.integrity -= 5; hull.integrity = 3; makeShip({ integrity: 100 });'), false);
});

test('publish.keep: ** matches no folder or many, a pattern that matches nothing is named and not trusted', async () => {
  assert.ok(globMatch('levels/**/*.js', 'levels/1.js'));
  assert.ok(globMatch('levels/**/*.js', 'levels/a/b/1.js.gz'));
  assert.ok(!globMatch('levels/**/*.js', 'other/1.js'));
  const t0 = Date.now();
  assert.ok(!globMatch('*a*a*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(5000)));
  assert.ok(!globMatch('**/**/**/**/**/**/**/x', 'a/'.repeat(500) + 'y'));
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(keepMatcher(['levels/*.js', 'level/*.js'], ['levels/1.js']).unmatched, ['level/*.js']);
  // a loader that pins at run time, with a typo in keep: the default protection stays (every file as uploaded)
  const { files, read } = project({ 'index.html': '<script src="boot.js"></script>', 'boot.js': 'fetch("levels/1.js", { integrity: "sha384-x" });', 'levels/1.js': 'var a = 1;' + MAP });
  const bad = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { keep: ['levels/*.js', 'level/*.js'] });
  assert.equal(bad.runtimeIntegrity, 'boot.js');
  assert.deepEqual(bad.keepUnmatched, ['level/*.js']);
  const written = [];
  const good = await buildPlayerCopies(files, read, async (p) => { written.push(p); }, { minify: false, keep: ['levels/**/*.js'] });
  assert.equal(good.runtimeIntegrity, undefined);
  assert.deepEqual(written, []);
  assert.match(good.kept.find((k) => k.path === 'levels/1.js').why, /publish\.keep/);
});

test('a Brotli loader is read like any other: it pins at run time, and Brotli files with a map are listed', async () => {
  const { brotliCompressSync } = await import('node:zlib');
  const store = { 'index.html': '<script src="boot.js"></script>', 'main.js': 'var m = 1;' + MAP, 'boot.js.br': brotliCompressSync(Buffer.from('const integrity = h; fetch("main.js", { integrity });')), 'art.js.br': brotliCompressSync(Buffer.from('var a = 1;' + MAP)) };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const read = async (p) => new Uint8Array(Buffer.from(store[p]));
  const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); });
  assert.equal(r.runtimeIntegrity, 'boot.js.br');
  assert.deepEqual(r.kept.map((k) => k.path).sort(), ['art.js.br', 'main.js']);
  // without the loader: main.js is cleaned, the Brotli file is listed to rebuild
  delete store['boot.js.br'];
  const r2 = await buildPlayerCopies(files.filter((f) => f.path !== 'boot.js.br'), read, async () => {});
  assert.deepEqual(r2.made.map((f) => f.path), ['main.js']);
  assert.deepEqual(r2.kept.map((k) => k.path), ['art.js.br']);
});

test('every file left with a map is listed, past fifty, and each file is read once', async () => {
  const store = { 'index.html': '<script src="a0.js" integrity="sha384-x"></script>' };
  for (let i = 0; i < 60; i++) store[`a${i}.js`] = `var a${i} = 1;` + MAP;
  const html = '<!doctype html>' + Array.from({ length: 60 }, (_, i) => `<script src="a${i}.js" integrity="sha384-x"></script>`).join('');
  store['index.html'] = html;
  const { files, read } = project(store);
  let reads = 0;
  const r = await buildPlayerCopies(files, async (p) => { reads++; return read(p); }, async () => {});
  assert.equal(r.kept.length, 60);
  assert.equal(reads, files.length);
  const plan = await planPlayerCopies(files, async (p) => new Uint8Array(Buffer.from(store[p])));
  assert.equal(plan.kept.length, 60);
});

test('run-time integrity across a whole game: an options variable, a loader split over two files; game fields are not', async () => {
  assert.equal(setsIntegrityAtRunTime('const options = { integrity: "sha384-x" }; fetch("levels/1.js", options);'), true);
  assert.equal(setsIntegrityAtRunTime('const hull = {}; Object.assign(hull, { integrity: 90 }); hull.integrity = hull.integrity - dmg;'), false);
  const level = 'var l = 1;' + MAP;
  for (const store of [
    { 'index.html': '<script src="loader.js"></script>', 'loader.js': 'const options = { integrity: "sha384-x" }; fetch("levels/1.js", options);', 'levels/1.js': level },
    { 'index.html': '<script src="factory.js"></script><script src="loader.js"></script>', 'factory.js': 'function newTag() { return document.createElement("script"); }', 'loader.js': 'const t = newTag(); t.src = "levels/1.js"; t.integrity = "sha384-x"; document.body.append(t);', 'levels/1.js': level },
    // a loader inside an iframe srcdoc page counts too
    { 'index.html': `<iframe srcdoc="${'<script>fetch(&quot;levels/1.js&quot;, { integrity: h });</script>'}"></iframe>`, 'levels/1.js': level },
  ]) {
    const { files, read } = project(store);
    const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { minify: false });
    assert.ok(r.runtimeIntegrity, JSON.stringify(r));
    assert.ok(r.kept.some((k) => k.path === 'levels/1.js'));
  }
  const { files, read } = project({ 'index.html': '<script src="ship.js"></script><script src="levels/1.js"></script>', 'ship.js': 'const hull = {}; Object.assign(hull, { integrity: 90 }); document.body.append(document.createElement("script"));', 'levels/1.js': level });
  const r = await buildPlayerCopies(files, read, async () => {}, { minify: false });
  assert.equal(r.runtimeIntegrity, undefined);
  assert.deepEqual(r.made.map((m) => m.path), ['levels/1.js']);
});

test('publish.keep names a compressed file by its own name or by the name inside it', () => {
  assert.ok(globMatch('levels/first.js.gz', 'levels/first.js.gz'));
  assert.ok(globMatch('levels/first.js.br', 'levels/first.js.br'));
  assert.ok(globMatch('levels/first.js', 'levels/first.js.gz'));
  assert.ok(globMatch('levels/*.js', 'levels/first.js.br'));
  assert.ok(!globMatch('levels/first.js.gz', 'levels/first.js'));
  assert.deepEqual(keepMatcher(['levels/first.js.gz', 'levles/*.js'], ['levels/first.js.gz']).unmatched, ['levles/*.js']);
});

test('a page partly cleaned is one entry saying what is left; a srcdoc page hiding a base64 data: script is read', async () => {
  const sub = `<script src="data:text/javascript;base64,${Buffer.from('var s = 1;' + MAP).toString('base64')}"></script>`;
  const page = `<!doctype html><script>var own = 1;${MAP}</script><iframe srcdoc='${sub}'></iframe>`;
  const { files, read } = project({ 'index.html': page });
  const out = {};
  const r = await buildPlayerCopies(files, read, async (p, b) => { out[p] = Buffer.from(b).toString(); }, { minify: false });
  assert.equal(r.kept.length, 1);
  assert.ok(r.kept[0].partial && /partly cleaned/.test(r.kept[0].why) && /srcdoc/.test(r.kept[0].why), JSON.stringify(r.kept));
  assert.ok(out['index.html'] && !out['index.html'].includes('var own = 1;' + MAP) && out['index.html'].includes('srcdoc'));
});

test('the version lists every file left with a map, past five hundred', async () => {
  const { publicVersion } = await import('../src/projects.ts');
  const paths = Array.from({ length: 501 }, (_, i) => `levels/${i}.js`);
  const v = { n: 1, manifest: JSON.stringify({ min: { at: 0, files: [], saved: 0, skipped: 0, kept: [{ why: 'kept as uploaded by gcp.json publish.keep: rebuild it without an inline source map', paths }] } }) };
  const left = publicVersion(v, 'https://hearthcade.com').player_copies.inline_maps_left;
  assert.equal(left.length, 501);
  assert.equal(left[500].path, 'levels/500.js');
});

test('only a provably constant integrity is safe: any other set counts however the element or value was made', async () => {
  const set = 'tag.setAttribute("integrity", "sha384-x"); tag.src = "levels/1.js"; document.body.append(tag);';
  assert.equal(setsIntegrityAtRunTime('const tag = document.getElementById("t").content.firstElementChild.cloneNode();' + set), true);
  assert.equal(setsIntegrityAtRunTime('const tag = document.createElementNS("http://www.w3.org/1999/xhtml", "script");' + set), true);
  assert.equal(setsIntegrityAtRunTime('export function pin(tag, h) { tag.integrity = h; }'), true);
  // only a constant number or flag, or arithmetic, is provably not a hash: a variable may hold one however it is set
  assert.equal(setsIntegrityAtRunTime('const hull = { integrity: 90 }; hull.integrity = hull.integrity - dmg; hull.integrity -= 5; fetch("text.json");'), false);
  assert.equal(setsIntegrityAtRunTime('const spawnStats = { initialHP: 90 }; const hull = { integrity: spawnStats.initialHP };'), true);
  assert.equal(setsIntegrityAtRunTime('const hull = { integrity: "intact" };'), true);
  assert.equal(setsIntegrityAtRunTime('let c; c = "sha384-x"; tag.integrity = c;'), true);
  assert.equal(setsIntegrityAtRunTime('function levelOptions(c) { return { integrity: c }; }'), true);
  assert.equal(setsIntegrityAtRunTime('show("Hull integrity: " + hull.integrity); let integrity = 100; integrity -= 5;'), false);
  assert.equal(setsIntegrityAtRunTime('const attrs = [["integrity", h]];'), true);
  assert.equal(setsIntegrityAtRunTime('var a = 1;'), false);
  const { files, read } = project({ 'index.html': '<script src="ship.js"></script><script src="lang.js"></script><script src="levels/1.js"></script>', 'ship.js': 'const hull = { integrity: 90 }; hull.integrity -= 5;', 'lang.js': 'fetch("text.json").then((r) => r.json());', 'levels/1.js': 'var l = 1;' + MAP });
  const r = await buildPlayerCopies(files, read, async () => {}, { minify: false });
  assert.equal(r.runtimeIntegrity, undefined);
  assert.deepEqual(r.made.map((m) => m.path), ['levels/1.js']);
});

test('integrity hashes on tags inside an iframe srcdoc page pin their files, from the parent page\'s base', async () => {
  const attr = (s) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const page = `<!doctype html><base href="game/"><iframe srcdoc="${attr('<script src="levels/1.js" integrity="sha384-x"></script>')}"></iframe>`;
  assert.ok(pinnedScripts([{ path: 'index.html', text: page }]).has('game/levels/1.js'));
  const { files, read } = project({ 'index.html': page, 'game/levels/1.js': 'var l = 1;' + MAP });
  const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { minify: false });
  assert.match(r.kept.find((k) => k.path === 'game/levels/1.js').why, /integrity hash/);
});

test('a string game field named integrity keeps the bytes and says where, so the creator can rename it', async () => {
  const { files, read } = project({ 'index.html': '<script src="ship.js"></script><script src="levels/1.js"></script>', 'ship.js': 'const hull = {\n  integrity: "intact" };', 'levels/1.js': 'var l = 1;' + MAP });
  const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { minify: false });
  assert.equal(r.runtimeIntegrity, 'ship.js');
  assert.match(r.kept.find((k) => k.path === 'levels/1.js').why, /ship\.js \(line 2\).*integrity: "intact".*another name/);
});

test('srcdoc pages nested deeper than the build reads keep every file as uploaded', async () => {
  const esc = (s) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const nest = (n) => { let inside = '<script src="levels/1.js" integrity="sha384-x"></script>'; for (let i = 0; i < n; i++) inside = `<iframe srcdoc="${esc(inside)}"></iframe>`; return inside; };
  const { MAX_FRAME_DEPTH } = await import('../src/player-build.js');
  for (const [depth, deep] of [[MAX_FRAME_DEPTH, false], [MAX_FRAME_DEPTH + 1, true]]) {
    const { files, read } = project({ 'index.html': nest(depth), 'levels/1.js': 'var l = 1;' + MAP });
    const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { minify: false });
    const why = r.kept.find((k) => k.path === 'levels/1.js').why;
    assert.match(why, deep ? /more than \d+ deep/ : /integrity hash/, `${depth}: ${why}`);
  }
});

test('a file whose integrity digest is written anywhere in the game keeps its bytes, whatever the code looks like', async () => {
  const { createHash } = await import('node:crypto');
  const level = 'var l = 1;' + MAP;
  const d = (a) => createHash(a).update(level).digest('base64');
  for (const [where, store] of [
    ['asset-list.json', { 'asset-list.json': JSON.stringify({ first: { url: 'levels/1.js', request: { integrity: 'sha384-' + d('sha384') } } }) }],
    ['hashes.txt', { 'hashes.txt': `levels/1.js ${d('sha256').replace(/=+$/, '')}\n` }],
    ['boot.js', { 'boot.js': `const H = "sha512-${d('sha512')}";` }],
  ]) {
    const { files, read } = project({ 'index.html': '<script src="levels/1.js"></script>', 'levels/1.js': level, ...store });
    const r = await buildPlayerCopies(files, read, async () => { throw new Error('nothing is written'); }, { minify: false });
    assert.match(r.kept.find((k) => k.path === 'levels/1.js').why, new RegExp(`digest is written in ${where.replace('.', '\\.')}`));
  }
  // another file's digest pins nothing here
  const { files, read } = project({ 'index.html': '<script src="levels/1.js"></script>', 'levels/1.js': level, 'list.json': JSON.stringify({ x: 'sha384-' + createHash('sha384').update('other').digest('base64') }) });
  const r = await buildPlayerCopies(files, read, async () => {}, { minify: false });
  assert.deepEqual(r.made.map((m) => m.path), ['levels/1.js']);
});

test('class fields count as integrity sets; destructuring and a variable given to a function are reads', () => {
  assert.equal(setsIntegrityAtRunTime('class LevelOptions { integrity = "sha384-x"; } fetch("levels/1.js", new LevelOptions());'), true);
  assert.equal(setsIntegrityAtRunTime('class O { get integrity() { return h; } }'), true);
  assert.equal(setsIntegrityAtRunTime('const stats = JSON.parse(\'{"integrity":90}\'); const { integrity: armor } = stats; show(armor);'), false);
  assert.equal(setsIntegrityAtRunTime('const integrity = 90, label = document.body; function display(v, n) { n.dataset.a = String(v); } display(integrity, label);'), false);
  assert.equal(setsIntegrityAtRunTime('el.setAttribute("integrity", h);'), true);
});

test('digests: every path with the same bytes, the bytes as served (BOM, not UTF-8), any file, JSON escapes', async () => {
  const { createHash } = await import('node:crypto');
  const { gzipSync } = await import('node:zlib');
  const level = Buffer.from('var l = 1;' + MAP);
  const sri = (b) => 'sha384-' + createHash('sha384').update(b).digest('base64');
  const build = async (store) => {
    const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
    const out = {};
    const r = await buildPlayerCopies(files, async (p) => (store[p] == null ? null : new Uint8Array(Buffer.from(store[p]))), async (p, b) => { out[p] = b; }, { minify: false });
    return { r, out };
  };
  const list = (b, path = 'levels/first.js') => JSON.stringify({ first: { url: path, request: { integrity: sri(b) } } });
  // two names, one content: both keep their bytes, whichever the list names
  for (const target of ['levels/first.js', 'levels/second.js']) {
    const { out } = await build({ 'index.html': '<script src="boot.js"></script>', 'boot.js': 'var b = 1;', 'levels/first.js': level, 'levels/second.js': level, 'assets.json': list(level, target) });
    assert.deepEqual(Object.keys(out), [], target);
  }
  // a .js and its .js.gz
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js': level, 'levels/first.js.gz': gzipSync(level), 'assets.json': list(level) })).out), []);
  // a byte-order mark, gzipped; a comment byte that is not UTF-8
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), level]);
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js.gz': gzipSync(bom), 'assets.json': list(bom) })).out), []);
  const latin = Buffer.concat([Buffer.from('/* caf'), Buffer.from([0xe9]), Buffer.from(' */\n'), level]);
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js': latin, 'assets.json': list(latin) })).out), []);
  // JSON with escaped slashes, a .data file
  const escaped = list(level).replace(/\//g, '\\/');
  assert.ok(escaped.includes('\\/'));
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js': level, 'assets.json': escaped })).out), []);
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js': level, 'game.data': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(list(level))]) })).out), []);
  // with no digest written anywhere it is cleaned
  assert.deepEqual(Object.keys((await build({ 'index.html': '', 'levels/first.js': level })).out), ['levels/first.js']);
});

test('a file too large to search keeps every file as uploaded, with one entry per path', async () => {
  const { planPlayerCopies, MAX_SEARCH_FILE } = await import('../src/player-build.js');
  const page = `<!doctype html><script>var own = 1;${MAP}</script><iframe srcdoc="<script>var s = 1;${MAP.replace(/"/g, '&quot;')}</script>"></iframe>`;
  const files = [{ path: 'index.html', size: page.length }, { path: 'big.json', size: MAX_SEARCH_FILE + 1 }];
  const plan = await planPlayerCopies(files, async (p) => (p === 'index.html' ? new Uint8Array(Buffer.from(page)) : null), { minify: false });
  assert.deepEqual(plan.work, []);
  assert.deepEqual(plan.kept.map((k) => k.path), ['index.html']);
  assert.match(plan.kept[0].why, /too large to search/);
});

test('digests in UTF-16 text and in base64 data: URLs pin; a debug map or server/ file does not', async () => {
  const level = Buffer.from('window.level = 27;' + MAP);
  const sri = (b) => 'sha384-' + createHash('sha384').update(b).digest('base64');
  const build = async (store) => {
    const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
    const out = {};
    await buildPlayerCopies(files, async (p) => (store[p] == null ? null : new Uint8Array(Buffer.from(store[p]))), async (p, b) => { out[p] = b; }, { minify: false });
    return Object.keys(out);
  };
  const list = JSON.stringify({ first: { url: 'levels/first.js', request: { integrity: sri(level) } } });
  const base = { 'index.html': '', 'levels/first.js': level };
  // UTF-16LE with a BOM, UTF-16BE without one
  assert.deepEqual(await build({ ...base, 'levels.data': Buffer.from('﻿' + list, 'utf16le') }), []);
  assert.deepEqual(await build({ ...base, 'levels.data': Buffer.from(list, 'utf16le').swap16() }), []);
  // a JSON list in a base64 data: URL inside a script, also base64url-free plain, JSON-escaped and percent-escaped
  const url = 'data:application/json;base64,' + Buffer.from(list).toString('base64');
  assert.deepEqual(await build({ ...base, 'loader.js': `fetch(${JSON.stringify(url)})` }), []);
  assert.deepEqual(await build({ ...base, 'loader.js': `fetch(${JSON.stringify(url).replace(/\//g, '\\/')})` }), []);
  assert.deepEqual(await build({ ...base, 'loader.js': `fetch("${url.replace(/\+/g, '%2B').replace(/\//g, '%2F')}")` }), []);
  assert.deepEqual(await build({ ...base, 'loader.js': `fetch("data:application/json,${encodeURIComponent(list)}")` }), []);
  // two levels deep: a data: URL whose JSON holds another data: URL
  const inner = 'data:application/json;base64,' + Buffer.from(JSON.stringify({ list: url })).toString('base64');
  assert.deepEqual(await build({ ...base, 'loader.js': `fetch(${JSON.stringify(inner)})` }), []);
  // in UTF-16 text, a data: URL
  assert.deepEqual(await build({ ...base, 'pack.data': Buffer.from('﻿' + JSON.stringify({ url }), 'utf16le') }), []);
  // files players cannot fetch say nothing about what a loader checks
  assert.deepEqual(await build({ ...base, 'author-ui.js.map': JSON.stringify({ sourcesContent: [list] }) }), ['levels/first.js']);
  assert.deepEqual(await build({ ...base, 'server/levels.json': list }), ['levels/first.js']);
  assert.deepEqual(await build({ ...base, 'levels.json': list }), []);
});

test('the search budget is charged by the bytes searched, inflated, not the stored size', async () => {
  const { planPlayerCopies } = await import('../src/player-build.js');
  const big = Buffer.alloc(300000, 'a');
  const store = { 'index.html': '<script src="boot.js"></script>', 'boot.js': 'var b = 1;' + MAP, 'pack.json.gz': gzipSync(big) };
  const files = Object.entries(store).map(([path, v]) => ({ path, size: Buffer.byteLength(v) }));
  const read = async (p, cap) => bytesOf(p, new Uint8Array(Buffer.from(store[p])), cap);
  assert.ok(files.reduce((n, f) => n + f.size, 0) < 200000);
  const tight = await planPlayerCopies(files, read, { minify: false, searchTotal: 200000 });
  assert.deepEqual(tight.work, []);
  assert.equal(tight.runtime, 'pack.json.gz');
  const room = await planPlayerCopies(files, read, { minify: false, searchTotal: 400000 });
  assert.deepEqual(room.work.map((w) => w.path), ['boot.js']);
});
