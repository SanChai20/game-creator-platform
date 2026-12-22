// The ad measurement question (web/src/ad-choice.tsx) in a real browser, with the built site and the real Worker over an
// in-memory database: who is asked, what is stored before and after the answer, and that the box fits a phone and a desktop
// window, day and night, clear of the dock. Needs `npm run build` first. SHOTS=<dir> also saves pictures.
//   npm run test:ad-prompt
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { createRequire, register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
let playwright; try { playwright = require('playwright'); } catch { playwright = require(join(process.env.NODE_PATH || '', 'playwright')); }
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { default: worker } = await import('../src/index.ts');
const { putSettings } = await import('../src/settings.ts');

const DIST = new URL('../dist/', import.meta.url).pathname, TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png' };
const asset = (path) => { let f = join(DIST, decodeURIComponent(path)); if (!f.startsWith(DIST) || !existsSync(f) || statSync(f).isDirectory()) f = join(DIST, 'index.html'); return new Response(readFileSync(f), { headers: { 'content-type': TYPES[extname(f)] || 'application/octet-stream' } }); };
function d1() {
  const sql = new DatabaseSync(':memory:'), dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }) });
  return { prepare: (q) => stmt(q), batch: async (l) => { const out = []; for (const s of l) out.push(await s.all()); return out; }, sql };
}
const kv = new Map();
const env = { DB: d1(), SESSION_SECRET: 'test-session-secret-0123456789abcdef', DEPLOY_DRIVER: 'local', DEV_MAIL: '1', ASSETS: { fetch: async (r) => asset(new URL(r.url).pathname) },
  FILES: { get: async () => null, put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) },
  OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k), list: async () => ({ keys: [], list_complete: true }) } };
const setUp = async (on) => { await putSettings(env, { reddit_pixel_id: on ? 'a2_testpixel' : '' }); if (on) env.REDDIT_CONVERSIONS_TOKEN = 'test'; else delete env.REDDIT_CONVERSIONS_TOKEN; };

const server = createServer(async (q, r) => {
  try {
    const url = new URL(q.url, `http://${q.headers.host}`), body = []; for await (const c of q) body.push(c);
    const res = /^\/(assets|fonts|icons)\//.test(url.pathname) ? asset(url.pathname)
      : await worker.fetch(new Request(url, { method: q.method, headers: q.headers, body: body.length ? Buffer.concat(body) : undefined }), env, { waitUntil() {}, passThroughOnException() {} });
    const h = Object.fromEntries([...res.headers].filter(([k]) => k !== 'set-cookie')); if (res.headers.getSetCookie().length) h['set-cookie'] = res.headers.getSetCookie();
    r.writeHead(res.status, h); r.end(Buffer.from(await res.arrayBuffer()));
  } catch (e) { console.error(q.url, e.message); if (!r.headersSent) r.writeHead(500); r.end(); }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const ORIGIN = `http://localhost:${server.address().port}`, AD = '/?rdt_cid=7712345678901234567&utm_source=reddit&utm_campaign=launch';
const shots = process.env.SHOTS; if (shots) mkdirSync(shots, { recursive: true });
const browser = await playwright.chromium.launch();
const SIZES = { phone: { width: 390, height: 844 }, small: { width: 320, height: 640 }, desktop: { width: 1360, height: 860 } };
let failed = 0;
async function check(label, opts, fn) {
  const { path = AD, ...rest } = opts, ctx = await browser.newContext({ viewport: SIZES.desktop, locale: 'en-US', ...rest }), page = await ctx.newPage();
  const asked = []; page.on('request', (x) => { const u = new URL(x.url()); if (u.origin !== ORIGIN) asked.push(u.origin); });
  try {
    await page.goto(ORIGIN + path, { waitUntil: 'load' });
    await fn(page, ctx, page.locator('.ad-ask'));
    assert.deepEqual(asked.filter((o) => /reddit/.test(o)), [], 'the page itself never contacts Reddit');
    console.log('ok   ' + label);
  } catch (e) { failed++; console.log(`FAIL ${label}\n     ${e.message}`); }
  if (shots) await page.screenshot({ path: join(shots, label.replace(/\W+/g, '-') + '.png') }).catch(() => {});
  if (process.env.SHOTS_IN_LOG && /en-US|es-ES|phone light zh/.test(label)) { const b = (await page.screenshot({ type: 'jpeg', quality: 55 })).toString('base64'); for (let i = 0; i < b.length; i += 4000) console.log(`SHOT ${label.replace(/\W+/g, '-')} ${b.slice(i, i + 4000)}`); }
  await ctx.close();
}
const settled = (page) => page.waitForTimeout(2500);
const adCookie = async (ctx) => (await ctx.cookies()).find((c) => /gcp_ads$/.test(c.name))?.value ?? null;

await setUp(false);
await check('not set up: a visitor from an ad is not asked', {}, async (page, ctx, box) => { await settled(page); assert.equal(await box.count(), 0); assert.equal(await adCookie(ctx), null); });
await setUp(true);
await check('a visitor who did not come from an ad is not asked', { path: '/' }, async (page, ctx, box) => { await settled(page); assert.equal(await box.count(), 0); assert.equal(await adCookie(ctx), null); });
for (const [size, viewport] of Object.entries(SIZES)) for (const scheme of ['light', 'dark']) for (const locale of size === 'small' ? ['es-ES'] : ['en-US', 'zh-CN']) {
  await check(`${size} ${scheme} ${locale}: fits, clear of the dock`, { viewport, colorScheme: scheme, locale }, async (page, ctx, box) => {
    await box.waitFor({ timeout: 10_000 }); await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), scheme === 'dark' ? 'night' : 'day');
    const b = await box.boundingBox();
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= viewport.width && b.y + b.height <= viewport.height, 'inside the window: ' + JSON.stringify(b));
    const r = await box.evaluate((el) => {
      const mid = (x) => { const q = x.getClientRects()[0];   // a link may wrap onto a second line
        return document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2); };
      return { wide: el.scrollWidth > el.clientWidth + 1, hidden: [...el.querySelectorAll('button, a')].filter((x) => !x.contains(mid(x))).map((x) => x.textContent), cut: [...el.querySelectorAll('button')].filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => x.textContent) };
    });
    assert.deepEqual(r, { wide: false, hidden: [], cut: [] });
    assert.equal(await adCookie(ctx), null, 'nothing is stored before the answer');
  });
}
await check('no: only the refusal is kept, and it is not asked again', {}, async (page, ctx, box) => {
  await box.locator('button').first().click(); await box.waitFor({ state: 'detached' });
  assert.equal(await adCookie(ctx), 'no');
  await page.goto(ORIGIN + AD); await settled(page); assert.equal(await box.count(), 0);
});
await check('yes: the click is kept, and the Cookie Policy page takes it back', {}, async (page, ctx, box) => {
  await box.locator('button').last().click(); await box.waitFor({ state: 'detached' });
  assert.match(Buffer.from(await adCookie(ctx), 'base64url').toString(), /"click":"7712345678901234567".*"campaign":"launch".*"age":18/);
  await page.goto(ORIGIN + '/legal/cookies');
  await page.getByRole('button', { name: 'Stop and delete what was kept' }).click();
  await page.getByText('Not allowed. Nothing about you is sent to Reddit.').waitFor();
  assert.equal(await adCookie(ctx), 'no');
});
await check('a browser with Global Privacy Control is not asked', {}, async (page, ctx, box) => {
  await ctx.addInitScript(() => Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => true }));
  await page.goto(ORIGIN + AD); await settled(page); assert.equal(await box.count(), 0);
});
await browser.close(); server.close();
if (failed) { console.log(`${failed} failed`); process.exit(1); }
process.exit(0);
