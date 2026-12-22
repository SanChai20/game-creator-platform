// The page functions of the verifier as they are deployed: wrangler bundles with esbuild's keepNames, which adds calls to a
// bundle helper (__name) inside functions that are sent to a page. Run: node --test tests/verify-bundle.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const out = join(tmpdir(), `gcp-verify-bundle-${process.pid}.mjs`);
createRequire(import.meta.url)('esbuild').buildSync({ entryPoints: [fileURLToPath(new URL('../src/verify-core.js', import.meta.url))], bundle: true, format: 'esm', platform: 'node', keepNames: true, outfile: out });
const V = await import(pathToFileURL(out).href);
rmSync(out, { force: true });

/** A page context with only what the clock touches. */
const pageContext = () => {
  const ctx = vm.createContext({ performance: { now: () => 0 }, setTimeout, clearTimeout, setInterval, clearInterval, URL });
  vm.runInContext('globalThis.window = globalThis; class EventTarget { addEventListener() {} } globalThis.EventTarget = EventTarget;', ctx);
  return ctx;
};
const sent = async (page) => { const scripts = []; await V.nameHelper({ evaluateOnNewDocument: async (s) => { scripts.push(s); } }); return scripts.map((s) => vm.runInContext(s, page)); };

test('the verifier\'s clock starts in a page when it comes from the deployed bundle', async () => {
  assert.match(String(V.twinClock), /__name\(/, 'the bundle adds its helper, as in production');
  const bare = pageContext();
  assert.throws(() => vm.runInContext(`(${V.twinClock})(7)`, bare), /__name is not defined/, 'without the helper it throws');
  const page = pageContext(); await sent(page);
  vm.runInContext(`(${V.twinClock})(7)`, page);
  const r = vm.runInContext('let n = 0; setInterval(() => { n++; }, 100); requestAnimationFrame(function f() { requestAnimationFrame(f); }); const t0 = Date.now(); __gcpTwin(1000); [n, Date.now() - t0]', page);
  assert.equal(r[0], 10); assert.ok(Math.abs(r[1] - 1000) < 1e-6);
});

test('every page the verifier opens gets the helper before it loads the game', async () => {
  const order = [], page = { evaluateOnNewDocument: async (s) => { order.push(typeof s === 'string' ? 'helper' : 'clock'); }, on() {}, goto: async () => { order.push('goto'); throw new Error('stop'); }, close: async () => {} };
  const r = await V.twinCheck(async () => page, 'https://game.example/');
  assert.equal(r.skipped, 'stop'); assert.deepEqual(order, ['helper', 'clock', 'goto']);
});

test('a handler set as a property (div.onclick) counts as listening; the platform\'s own controls do not', () => {
  const el = (over) => ({ closest: () => null, ...over }), f = () => {};
  const run = (els) => vm.runInContext(`(${V.pageHandlers})()`, vm.createContext({ __name: (x) => x, document: { querySelectorAll: () => els } }));
  assert.deepEqual([...run([el({}), el({ onclick: f }), el({ onclick: f, onpointerdown: f })])], ['click', 'pointerdown']);
  assert.deepEqual([...run([el({ onclick: f, closest: () => ({}) })])], []);
});
