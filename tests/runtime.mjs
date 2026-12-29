// The game runtime (web/public/sdk/gcp.js): the fixes that make every game behave the same in every browser, registered
// by name and reported through GCP.runtime. Each one only fills in what is missing, so a modern browser is left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SDK = fs.readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url), 'utf8');

/** Runs the SDK in a small fake page. before(ctx) runs in the page first (to take features away, as an old browser would). */
function load({ framed = true, before = '', storageThrows = false, navigator = {}, styles = [], config = {}, path = '/' } = {}) {
  const noop = () => {}, listeners = {}, posted = [], timers = [];
  class Element extends EventTarget { constructor(id) { super(); this.id = id; this.attrs = {}; this.isConnected = true; } setAttribute(k, v) { this.attrs[k] = v; } removeAttribute(k) { delete this.attrs[k]; } }
  class Document extends EventTarget {}
  class Navigator {}
  const html = new Element('html'); html.style = { setProperty: noop }; html.classList = { toggle: noop };
  const doc = new Document();
  Object.assign(doc, { documentElement: html, head: { appendChild: noop }, body: null, getElementById: () => null, createElement: () => ({ getContext: () => null, style: {}, setAttribute: noop }), querySelector: () => null });
  const parent = { postMessage: (m) => posted.push(m) };
  const win = { addEventListener: (k, f) => { (listeners[k] ||= []).push(f); }, requestAnimationFrame: () => 0, location: { search: '', pathname: path, hash: '', origin: 'https://g.example', href: 'https://g.example' + path }, history: { state: null, replaceState: (_s, _t, u) => { win.location.pathname = u.split('?')[0]; win.location.href = 'https://g.example' + u; } } };
  win.parent = framed ? parent : win;
  const nav = Object.assign(new Navigator(), navigator);
  const store = { getItem: () => null, setItem: noop, removeItem: noop };
  const ctx = {
    window: win, location: win.location, history: win.history, URLSearchParams, console: { ...console, error: noop }, navigator: nav, Navigator, parent: win.parent,
    addEventListener: win.addEventListener, matchMedia: () => ({ matches: false, addEventListener: noop }), screen: { width: 1920, height: 1080 },
    document: doc, Element, Document, EventTarget, Event, DOMException, URL, getComputedStyle: () => ({}),
    performance: { now: () => 0, timeOrigin: 1.7e12 }, setTimeout: (f) => { timers.push(f); return timers.length; }, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    __styles: styles, fetch: () => Promise.reject(new Error('offline')), Blob: class {}, Int8Array, Uint8Array, Float32Array, ArrayBuffer, DataView, Map, Set, WeakMap, WeakSet, Reflect, Symbol, Promise,
  };
  if (framed) ctx.__GCP_CONFIG = { api: 'https://p.example', token: '', gameId: 'g', version: 1, env: 'live', base: '', player: { id: 'u', name: 'U' }, kind: 'player', session: 's', ...config };
  win.window = win; Object.assign(win, ctx);
  Object.defineProperty(win, 'localStorage', { configurable: true, get: () => { if (storageThrows) throw new DOMException('The operation is insecure.', 'SecurityError'); return store; } });
  Object.defineProperty(win, 'sessionStorage', { configurable: true, get: () => { if (storageThrows) throw new DOMException('The operation is insecure.', 'SecurityError'); return store; } });
  vm.createContext(win);
  if (before) vm.runInContext(before, win);
  vm.runInContext(SDK, win);
  const send = (d) => (listeners.message || []).forEach((f) => f({ source: parent, data: d }));
  const flush = () => { while (timers.length) timers.shift()(); };
  return { win, GCP: win.GCP, posted, send, flush, timers, html, doc, Element };
}

test('GCP.runtime names the runtime version and the fixes that are on', () => {
  const { GCP, win } = load();
  assert.match(GCP.runtime.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Array.isArray(GCP.runtime.fixes));
  assert.ok(GCP.runtime.fixes.includes('fullscreen-api'));
  assert.deepEqual(win.__GCP.runtime, GCP.runtime);   // the verifier reads the same
});

test('built-ins an older Safari lacks are filled in and behave like the standard ones', () => {
  const { win, GCP } = load({ before: 'delete Array.prototype.at; delete String.prototype.at; delete Array.prototype.findLast; delete Array.prototype.toSorted; delete Object.hasOwn; delete Object.groupBy; delete Promise.withResolvers;' });
  const r = vm.runInContext(`({
    at: [1, 2, 3].at(-1), at2: 'abc'.at(0), out: [1].at(5),
    last: [1, 2, 3, 4].findLast((x) => x % 2), sorted: [3, 1, 2].toSorted().join(), hasOwn: Object.hasOwn({ a: 1 }, 'a'),
    groups: JSON.stringify(Object.groupBy([1, 2, 3], (x) => (x % 2 ? 'odd' : 'even'))), wr: typeof Promise.withResolvers().resolve,
  })`, win);
  assert.deepEqual({ ...r }, { at: 3, at2: 'a', out: undefined, last: 3, sorted: '1,2,3', hasOwn: true, groups: '{"odd":[1,3],"even":[2]}', wr: 'function' });
  assert.ok(GCP.runtime.fixes.includes('js-builtins'));
});

test('a modern browser keeps its own built-ins (nothing is replaced)', () => {
  const { win, GCP } = load();
  assert.equal(vm.runInContext('Array.prototype.at === [].at && !Object.getOwnPropertyDescriptor(Array.prototype, "at").value.toString().includes("rel(")', win), true);
  assert.ok(!GCP.runtime.fixes.includes('js-builtins'));
});

test('structuredClone is filled in with Map, Set, Date, typed arrays and cycles kept', () => {
  const { win } = load();
  const r = vm.runInContext(`(() => { const o = { d: new Date(5), m: new Map([[1, 'a']]), s: new Set([2]), t: new Uint8Array([7, 8]) }; o.self = o;
    const c = structuredClone(o); return [c !== o, c.self === c, c.d.getTime(), c.m.get(1), c.s.has(2), c.t[1], c.t !== o.t]; })()`, win);
  assert.deepEqual([...r], [true, true, 5, 'a', true, 8, true]);
  assert.throws(() => vm.runInContext('structuredClone({ f() {} })', win), /could not be cloned/);
});

test('requestIdleCallback and navigator.vibrate exist where the browser has none', () => {
  const { win, flush, GCP } = load();
  let got = null; vm.runInContext('requestIdleCallback', win)((d) => { got = d; }); flush();
  assert.equal(typeof got.timeRemaining(), 'number');
  assert.equal(win.navigator.vibrate(100), false);
  for (const f of ['idle-callback', 'vibrate']) assert.ok(GCP.runtime.fixes.includes(f), f);
});

test('storage the browser refuses to the frame keeps working in memory', () => {
  const { win, GCP } = load({ storageThrows: true });
  win.localStorage.setItem('k', 1);
  assert.equal(win.localStorage.getItem('k'), '1');
  assert.equal(win.localStorage.length, 1);
  win.localStorage.clear(); assert.equal(win.localStorage.getItem('k'), null);
  assert.ok(GCP.runtime.fixes.includes('storage'));
});

test('element.requestFullscreen() in the player asks the player and follows it', async () => {
  const { win, posted, send, Element, doc } = load();
  const canvas = new Element('c'); const events = [];
  canvas.addEventListener('fullscreenchange', () => events.push(!!doc.fullscreenElement));   // it bubbles up to the document in a real page
  assert.equal(doc.fullscreenElement, null); assert.equal(doc.fullscreenEnabled, true);
  const p = canvas.requestFullscreen();
  assert.deepEqual({ ...posted.at(-1) }, { gcp: 'fullscreen', on: true });
  send({ gcp: 'display', fullscreen: true, mode: 'immersive', touch: true });
  await p;
  assert.equal(doc.fullscreenElement, canvas);
  assert.equal(canvas.attrs['data-gcp-fullscreen'], '');   // it fills the frame, as the browser's own fullscreen would show it
  const q = doc.exitFullscreen();
  assert.deepEqual({ ...posted.at(-1) }, { gcp: 'fullscreen', on: false });
  send({ gcp: 'display', fullscreen: false, mode: 'inline', touch: true });
  await q;
  assert.equal(doc.fullscreenElement, null);
  assert.equal(canvas.attrs['data-gcp-fullscreen'], undefined);
  assert.deepEqual(events, [true, false]);
  assert.equal(typeof win.Element.prototype.webkitRequestFullscreen, 'function');
});

test('outside the player the browser keeps its own fullscreen', () => {
  const { win } = load({ framed: false, before: 'Element.prototype.requestFullscreen = function () { return "native"; };' });
  assert.ok(!win.GCP.runtime.fixes.includes('fullscreen-api'));
  assert.equal(new win.Element('x').requestFullscreen(), 'native');
});

test('screen.orientation.lock() asks the player; a stand-in exists where the browser has none', async () => {
  const { win, posted, GCP } = load();
  assert.equal(win.screen.orientation.type, 'landscape-primary');
  await win.screen.orientation.lock('portrait-primary');
  assert.deepEqual({ ...posted.at(-1) }, { gcp: 'display_prefs', orientation: 'portrait' });
  assert.ok(GCP.runtime.fixes.includes('orientation-lock'));
});

test('font-ready: the page stays out of sight until the fonts the platform started are in, and never longer than the cap', async () => {
  const styles = [];
  const before = `document.head.appendChild = (el) => { el.remove = () => { el.removed = true; }; __styles.push(el); };
    document.createElement = () => ({ style: {}, setAttribute() {}, getContext: () => null });
    document.readyState = 'complete'; document.fonts = { ready: Promise.resolve() };`;
  // no fonts listed: nothing is held
  const plain = load();
  assert.equal(plain.GCP.runtime.fixes.includes('font-ready'), false);
  // fonts listed: held, then shown once they are ready
  const { win } = (() => { const l = loadWithFonts(before, styles); return l; })();
  const hold = styles.filter((s) => s.id === 'gcp-font-hold');
  assert.equal(hold.length, 1);
  assert.match(hold[0].textContent, /visibility:hidden/);
  assert.ok(win.GCP.runtime.fixes.includes('font-ready'));
  await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0));
  win.__frames.splice(0).forEach((f) => f()); win.__frames.splice(0).forEach((f) => f());
  assert.equal(hold[0].removed, true);
});

test('font-ready: the cap shows the page even if a font never arrives, and ready() shows it at once', () => {
  const styles = [];
  const before = `document.head.appendChild = (el) => { el.remove = () => { el.removed = true; }; __styles.push(el); };
    document.createElement = () => ({ style: {}, setAttribute() {}, getContext: () => null });
    document.readyState = 'loading'; document.fonts = { ready: new Promise(() => {}) };`;
  const holds = () => styles.filter((s) => s.id === 'gcp-font-hold');
  const a = loadWithFonts(before, styles);
  assert.equal(holds()[0].removed, undefined);
  a.flush();   // the timers run: the cap among them
  assert.equal(holds()[0].removed, true);
  const b = loadWithFonts(before, styles);
  assert.equal(holds()[1].removed, undefined);
  b.GCP.ready();
  assert.equal(holds()[1].removed, true);
});

function loadWithFonts(before, styles) {
  return load({ before: `__GCP_CONFIG.fonts = ['/fonts/a.woff2']; window.__styles = __styles; window.__frames = []; window.requestAnimationFrame = (f) => { window.__frames.push(f); return 1; }; requestAnimationFrame = window.requestAnimationFrame; ${before}`, styles });
}

test('splash-handoff: the player is told once the game has spoken and its page is settled, at once on ready()', () => {
  const shown = (posted) => posted.filter((m) => m && m.gcp === 'shown');
  // GCP.progress() and then a quiet page: shown, once
  const a = load();
  assert.ok(a.GCP.runtime.fixes.includes('splash-handoff'));
  assert.equal(shown(a.posted).length, 0);
  a.GCP.progress(0.05);   // the first word: the game may still be filling in its loading screen
  assert.equal(a.timers.length, 1);   // only the cap
  a.GCP.progress(0.1);
  a.timers.pop()();   // the quiet wait (the timer before it is the cap)
  assert.equal(shown(a.posted).length, 1);
  assert.equal(shown(a.posted)[0].why, 'settled');
  a.GCP.ready(); a.GCP.progress(0.5);
  assert.equal(shown(a.posted).length, 1);
  // ready() before anything else: shown at once
  const b = load();
  b.GCP.ready();
  assert.deepEqual(shown(b.posted).map((m) => m.why), ['ready']);
  // a game that never speaks is shown at the cap, and fatal() shows it at once
  const c = load(); c.flush();
  assert.deepEqual(shown(c.posted).map((m) => m.why), ['cap']);
  const d = load(); d.GCP.fatal(new Error('no'));
  assert.deepEqual(shown(d.posted).map((m) => m.why), ['fatal']);
  // outside the player nothing is sent
  const e = load({ framed: false }); e.GCP.ready();
  assert.equal(e.GCP.runtime.fixes.includes('splash-handoff'), false);
});

test('splash-handoff: a game with no loading screen of its own stays under the splash until ready(), not just 1.2 s', () => {
  // Ashen Signal's case: a canvas title drawn from code (the old cover) while the title picture downloads, one
  // GCP.progress(1) right before GCP.ready(). Handing over early showed the stand-in, then the new picture.
  const shown = (posted) => posted.filter((m) => m && m.gcp === 'shown');
  const a = load();
  a.timers.shift()();   // 6 s pass with no loading screen announced: the cap moves on to 12 s instead of sending
  assert.equal(shown(a.posted).length, 0);
  a.GCP.progress(1); a.GCP.ready();
  assert.deepEqual(shown(a.posted).map((m) => m.why), ['ready']);
  const b = load();
  b.timers.shift()(); b.timers.shift()();   // the game never becomes ready: lifted at 12 s
  assert.deepEqual(shown(b.posted).map((m) => m.why), ['cap']);
  // a game that announced its loading screen (two progress calls) keeps the 6 s cap
  const c = load(); c.GCP.progress(0.1); c.GCP.progress(0.2);
  c.timers.shift()();
  assert.deepEqual(shown(c.posted).map((m) => m.why), ['cap']);
});

test('splash-handoff: never while the page is held for its fonts', () => {
  const styles = [];
  const l = loadWithFonts(`document.head.appendChild = (el) => { el.remove = () => { el.removed = true; }; __styles.push(el); };
    document.createElement = () => ({ style: {}, setAttribute() {}, getContext: () => null });
    document.readyState = 'loading'; document.fonts = { ready: new Promise(() => {}) };`, styles);
  l.GCP.progress(0.05); l.GCP.progress(0.1);
  assert.equal(l.posted.filter((m) => m && m.gcp === 'shown').length, 0);
  l.flush();   // the font cap releases the page, then the quiet wait passes
  assert.equal(styles.find((s) => s.id === 'gcp-font-hold').removed, true);
  l.flush();
  assert.equal(l.posted.filter((m) => m && m.gcp === 'shown').length, 1);
});

test('stable-url: an engine export sees its address without the play token, and its requests get it back', async () => {
  const base = '/~t/TOKEN123456789012';
  // the game Worker's <base>, which is in the page before the runtime
  const theirs = (href) => `document.querySelector = (q) => (q === 'base[href]' && ${JSON.stringify(href)} ? { getAttribute: () => ${JSON.stringify(href)} } : null);`;
  const before = `document.baseURI = 'https://g.example${base}/'; fetch = window.fetch = (u) => { __seen.push(String(u)); return Promise.resolve({}); }; ${theirs(base + '/')}`;
  const off = load({ config: { base }, path: base + '/index.html', before: theirs(base + '/') });
  assert.equal(off.GCP.runtime.fixes.includes('stable-url'), false);   // not an engine export: left as it is
  const { win, GCP } = load({ config: { base, engine: 'unity' }, path: base + '/index.html', before: `var __seen = []; ${before}` });
  assert.ok(GCP.runtime.fixes.includes('stable-url'));
  assert.equal(win.location.pathname, '/index.html');
  await win.fetch('/Build/Web.data');
  await win.fetch('Build/Web.wasm');
  await win.fetch('https://g.example/StreamingAssets/a.json');
  await win.fetch('https://cdn.example/x.js');
  await win.fetch('blob:https://g.example/0d0c1a2e-1111-4222-8333-444455556666');
  await win.fetch('data:text/plain,hi');
  const got = vm.runInContext('__seen', win);
  // a relative address already resolves through <base>, so it is left as it is; so is what is not a file of the site
  assert.deepEqual([...got], [`https://g.example${base}/Build/Web.data`, 'Build/Web.wasm', `https://g.example${base}/StreamingAssets/a.json`, 'https://cdn.example/x.js', 'blob:https://g.example/0d0c1a2e-1111-4222-8333-444455556666', 'data:text/plain,hi']);
});

test('stable-url: a page with a <base> of its own keeps its address, so its relative files keep the token', () => {
  const base = '/~t/TOKEN123456789012';
  // the Worker adds no <base> to such a page: none is there when the runtime starts (the page's own comes later)
  const none = load({ config: { base, engine: 'godot' }, path: base + '/index.html' });
  assert.equal(none.GCP.runtime.fixes.includes('stable-url'), false);
  assert.equal(none.win.location.pathname, base + '/index.html');
  assert.equal(none.win.__GCP.withToken, undefined);
  // nor for a <base> that points somewhere else
  const other = load({ config: { base, engine: 'godot' }, path: base + '/index.html', before: `document.querySelector = (q) => (q === 'base[href]' ? { getAttribute: () => 'https://cdn.example/game/' } : null);` });
  assert.equal(other.GCP.runtime.fixes.includes('stable-url'), false);
});

test('stable-url: a link to a place on the page stays on the page, although <base> points elsewhere', () => {
  const base = '/~t/TOKEN123456789012';
  const { win } = load({ config: { base, engine: 'unity' }, path: base + '/index.html', before: `document.baseURI = 'https://g.example${base}/'; document.querySelector = (q) => (q === 'base[href]' ? { getAttribute: () => '${base}/' } : null); var __clicks = []; var __add = window.addEventListener; addEventListener = window.addEventListener = (k, f) => { if (k === 'click') __clicks.push(f); __add(k, f); };` });
  const onClick = [...vm.runInContext('__clicks', win)].filter((f) => /a\[href\]/.test(String(f)));
  assert.equal(onClick.length, 1);
  const click = (href, over = {}) => { const e = { defaultPrevented: false, button: 0, prevented: false, preventDefault() { this.prevented = true; }, target: { closest: () => ({ getAttribute: () => href, target: '' }) }, ...over }; onClick[0](e); return e.prevented; };
  assert.equal(click('#settings'), true);
  assert.equal(win.location.hash, '#settings');   // a move on this page, not a load of the base address
  assert.equal(click('#'), true);
  assert.equal(click('levels.html'), false);   // a real link is followed as written
  assert.equal(click('#x', { defaultPrevented: true }), false);   // the page handled it
  assert.equal(click('#x', { ctrlKey: true }), false);
});

test('service-worker-guard: an engine\'s own service worker is never installed', async () => {
  const { GCP, win } = load({ navigator: { serviceWorker: { register: () => Promise.resolve('installed') } } });
  assert.ok(GCP.runtime.fixes.includes('service-worker-guard'));
  let settled = false;
  win.navigator.serviceWorker.register('sw.js').then(() => { settled = true; }, () => { settled = true; });
  assert.equal((await win.navigator.serviceWorker.getRegistrations()).length, 0);
  assert.equal(await win.navigator.serviceWorker.getRegistration(), undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
});

test('stable-url: withToken leaves same-origin /api/rt/*, /sdk/*, /kits/*, /vendor/*, and base URL unprefixed while prefixing game routes', async () => {
  const base = '/~t/TOKEN123456789012';
  const origin = 'https://game.example';
  const before = [
    'var __seen = [];',
    `location.origin = ${JSON.stringify(origin)};`,
    `location.href = ${JSON.stringify(origin + base + '/index.html')};`,
    `history.replaceState = (_s, _t, u) => { window.location.pathname = u.split('?')[0]; window.location.href = ${JSON.stringify(origin)} + u; };`,
    `document.baseURI = ${JSON.stringify(origin + base + '/')};`,
    `document.querySelector = (q) => (q === 'base[href]' ? { getAttribute: () => ${JSON.stringify(base + '/')} } : null);`,
    'fetch = window.fetch = (u) => { __seen.push(String(u)); return Promise.resolve({}); };',
  ].join(' ');
  const { win, GCP } = load({ config: { api: origin, base, engine: 'unity' }, path: base + '/index.html', before });
  assert.ok(GCP.runtime.fixes.includes('stable-url'));

  // Platform assets, runtime APIs, and bare base URL must NOT be prefixed with /~t/<token>
  const unchanged = [
    `${origin}/api/rt/beat`,
    `${origin}/api/v1/rt/save`,
    `${origin}/kits/v1/core.js`,
    `${origin}/sdk/gcp.js`,
    `${origin}/vendor/three.js`,
    `${origin}${base}`,
    `${origin}${base}/index.html`,
  ];
  for (const u of unchanged) await win.fetch(u);

  // Game root-relative paths ARE prefixed with /~t/<token>; relative paths stay relative to <base href="/~t/<token>/">
  await win.fetch('/api/score');
  await win.fetch('/assets/data.json');
  await win.fetch('assets/data.json');

  const seen = vm.runInContext('__seen', win);
  assert.deepEqual([...seen], [
    ...unchanged,
    `${origin}${base}/api/score`,
    `${origin}${base}/assets/data.json`,
    'assets/data.json',
  ]);
});
