// Store covers: reading an image's size from its bytes, the size check, and the rules agents are given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { Hono } from 'hono';
import { COVER, PORTRAIT, checkCover, checkPortrait, coverRules, imageSize, portraitRules, safeRect } from '../src/cover-spec.js';

const png = (w, h) => { const b = new Uint8Array(33); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]); const dv = new DataView(b.buffer); dv.setUint32(16, w); dv.setUint32(20, h); return b; };
const jpeg = (w, h) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xdb, 0, 3, 0, 0xff, 0xc2, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0, 0, 0]);
const webpX = (w, h) => { const b = new Uint8Array(40); b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0); b.set([...'WEBPVP8X'].map((c) => c.charCodeAt(0)), 8); const W = w - 1, H = h - 1; b.set([W & 255, (W >> 8) & 255, W >> 16, H & 255, (H >> 8) & 255, H >> 16], 24); return b; };

test('image size from png, jpeg and webp headers', () => {
  assert.deepEqual(imageSize(png(1920, 1080)), { width: 1920, height: 1080, type: 'png' });
  assert.deepEqual(imageSize(jpeg(1280, 720)), { width: 1280, height: 720, type: 'jpeg' });
  assert.deepEqual(imageSize(webpX(1920, 1080)), { width: 1920, height: 1080, type: 'webp' });
  assert.equal(imageSize(new Uint8Array([1, 2, 3])), null);
});

test('the size check flags covers the store would crop or blur', () => {
  assert.deepEqual(checkCover(png(1920, 1080)).notes, []);
  assert.equal(checkCover(jpeg(1280, 720)).ok, true);
  assert.match(checkCover(png(1600, 1200)).notes.join(' '), /not 16:9/);
  assert.match(checkCover(png(960, 540)).notes.join(' '), /smaller than 1280x720/);
  assert.equal(checkCover(new Uint8Array(10)).ok, false);
});

test('the console rejects an invalid replacement before writing the new cover', async () => {
  const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject {}');
  register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, next) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : next(s, c); }`));
  register('./ts-hook.mjs', import.meta.url);
  const { api } = await import('../src/routes/api.ts');
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, e.status ?? 500));
  app.use('*', async (c, next) => {
    c.set('origin', 'https://creator.example');
    c.set('user', { id: 'owner' });
    await next();
  });
  app.route('/api', api);

  const project = { id: 'game', owner_id: 'owner', status: 'live', live_version: 1, cover_key: 'covers/old.png' };
  const files = new Map([[project.cover_key, png(1920, 1080)]]);
  const env = {
    DB: {
      prepare(sql) {
        return {
          all: async () => ({ results: [{ key: 'content_check', value: 'false' }] }),
          bind(...args) {
            return {
              async first() {
                if (sql.includes('rate_limits')) return { n: 1 };
                if (sql.startsWith('SELECT * FROM projects WHERE id')) return { ...project };
                return null;
              },
              async run() {
                if (sql.startsWith('UPDATE projects SET cover_key')) project.cover_key = args[0];
              },
            };
          },
        };
      },
    },
    FILES: {
      put: async (key, bytes) => { files.set(key, bytes); },
      delete: async (key) => { files.delete(key); },
    },
  };
  const upload = (body) => app.request('/api/console/projects/game/cover', { method: 'PUT', body }, env);
  for (const [body, message] of [[png(1600, 1200), /not 16:9/], [png(960, 540), /smaller than 1280x720/]]) {
    const response = await upload(body);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
    assert.equal(project.cover_key, 'covers/old.png');
    assert.deepEqual([...files.keys()], ['covers/old.png']);
  }
  const accepted = await upload(png(1280, 720));
  const result = await accepted.json();
  assert.equal(accepted.status, 200, result.error);
  assert.equal(result.size, '1280x720');
  assert.notEqual(project.cover_key, 'covers/old.png');
  assert.deepEqual([...files.keys()], [project.cover_key]);
});

test('the rules name the composition area, fixed and responsive crops, and the template', () => {
  const r = coverRules('https://x');
  assert.match(r, /x 30% to 80%, y 12% to 86%/);
  assert.match(r, /576 to 1536 px across and 130 to 930 px down/);
  assert.match(r, /16:10 cards and thumbnails/);
  assert.match(r, /21:9 skill banner/);
  assert.match(r, /variable crops.*sign-in and registration art/);
  assert.match(r, /search thumbnail is 48 px wide/);
  assert.ok(r.includes('https://x' + COVER.template));
  assert.deepEqual(safeRect(), { left: 576, right: 1536, top: 130, bottom: 930 });
});

test('the optional portrait cover is 3:4, checked for size, and recommended text-free', () => {
  assert.deepEqual([PORTRAIT.width, PORTRAIT.height], [1200, 1600]);
  assert.equal(checkPortrait(png(1200, 1600)).ok, true);
  assert.equal(checkPortrait(jpeg(900, 1200)).ok, true);
  assert.match(checkPortrait(png(1920, 1080)).notes.join(' '), /not 3:4/);
  assert.match(checkPortrait(png(600, 800)).notes.join(' '), /smaller than 900x1200/);
  const r = portraitRules();
  assert.match(r, /1200x1600 \(3:4/);
  assert.match(r, /text-free/);
  assert.match(r, /never required to publish/);
  assert.ok(coverRules('').includes(r), 'the cover rules carry the portrait advice');
  assert.match(coverRules(''), /text-free art/);
});

test('a live game\'s portrait covers are public, like its covers; other files under covers/ are not', async () => {
  const { api } = await import('../src/routes/api.ts');
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, e.status ?? 500));
  app.use('*', async (c, next) => { c.set('origin', 'https://play.example'); await next(); });
  app.route('/api', api);
  const project = { owner_id: 'owner', status: 'live', cover_key: 'covers/game-a1.png', portrait_key: 'covers/game-pb2.png', listing_i18n: JSON.stringify({ zh: { portrait_key: 'covers/game-zh-pc3.png' } }) };
  const env = {
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ ...project }) }) }) },
    FILES: { get: async (key) => (['covers/game-pb2.png', 'covers/game-zh-pc3.png', 'covers/game-old.png'].includes(key) ? { body: png(1200, 1600), httpEtag: '"e"' } : null) },
  };
  const get = (k) => app.request(`/api/media/${k}`, {}, env);
  assert.equal((await get('covers/game-pb2.png')).status, 200);
  assert.equal((await get('covers/game-zh-pc3.png')).status, 200);
  assert.equal((await get('covers/game-old.png')).status, 404);
});

test('new listing text for a language keeps that language\'s cover and portrait cover; only removal drops them', async () => {
  const { mergeListingText } = await import('../src/listing.ts');
  const stored = { zh: { title: '旧', tagline: 't', cover_key: 'covers/g-zh-a.png', portrait_key: 'covers/g-zh-pb.png' }, ja: { title: 'x', portrait_key: 'covers/g-ja-pc.png' } };
  const out = mergeListingText(stored, { zh: { title: '新标题' }, ja: {} });
  assert.deepEqual(out.zh, { title: '新标题', cover_key: 'covers/g-zh-a.png', portrait_key: 'covers/g-zh-pb.png' });
  assert.deepEqual(out.ja, { portrait_key: 'covers/g-ja-pc.png' });
  assert.deepEqual(mergeListingText(stored, { zh: null }), { ja: stored.ja });
  assert.deepEqual(mergeListingText({ ko: { title: 'k' } }, { ko: {} }), {});
  assert.equal(stored.zh.title, '旧', 'the stored record is not changed in place');
});

test('R23: a media path with a malformed escape is a 404, not a server error', async () => {
  const { api } = await import('../src/routes/api.ts');
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, e.status ?? 500));
  app.route('/api', api);
  const env = { DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) }, FILES: { get: async () => null } };
  assert.equal((await app.request('/api/media/covers/game-%E0%A4%A.png', {}, env)).status, 404);
  assert.equal((await app.request('/api/media/covers/%', {}, env)).status, 404);
});
