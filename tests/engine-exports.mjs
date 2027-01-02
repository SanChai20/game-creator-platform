// Engine web exports (docs/engine-exports.md): every file a mainstream engine's export writes is taken, precompressed
// files are served with their Content-Encoding and the logical type, programs still cannot get in (not even gzipped),
// and folders sync in pieces (plan → PUT → commit) with large files streamed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { register } from 'node:module';
import { readApiSources } from './helpers/read-api-sources.mjs';

register('./ts-hook.mjs', import.meta.url);
const { parseAssetPath, cleanAssetPath, TYPES } = await import('../src/asset-path.js');
const { nonWebContent, nonWebTail } = await import('../src/web-only.js');
const { nonWebUpload, inflateStart, inflateText } = await import('../src/upload-check.js');
const { handle, signPlayToken, assetOf, RUNTIME_TYPES, isolationHeaders } = await import('../src/runtime/game-worker.js');
const { cleanPath, typeOf, isText } = await import('../src/util.ts');

// What each engine's export writes, from its documented layout (one or two of each kind of file).
const EXPORTS = {
  'Unity (Brotli)': ['index.html', 'Build/Web.loader.js', 'Build/Web.framework.js.br', 'Build/Web.data.br', 'Build/Web.wasm.br', 'TemplateData/style.css', 'TemplateData/favicon.ico', 'StreamingAssets/aa/catalog.json', 'StreamingAssets/aa/WebGL/group_assets_all.bundle', 'StreamingAssets/aa/catalog.hash'],
  'Unity (Gzip)': ['Build/Web.framework.js.gz', 'Build/Web.data.gz', 'Build/Web.wasm.gz'],
  'Unity (fallback)': ['Build/Web.data.unityweb', 'Build/Web.wasm.unityweb', 'Build/Web.framework.js.unityweb'],
  'Godot 4': ['index.html', 'index.js', 'index.wasm', 'index.pck', 'index.side.wasm', 'index.audio.worklet.js', 'index.audio.position.worklet.js', 'index.worker.js', 'index.service.worker.js', 'index.manifest.json', 'index.png', 'index.icon.png'],
  'Cocos Creator 3': ['application.js', 'src/import-map.json', 'src/system.bundle.js', 'cocos-js/cc.js', 'cocos-js/assets/spine-1a2b.wasm', 'assets/main/import/0a/0a1b2c.cconb', 'assets/main/import/0a/0a1b.ccon', 'assets/resources/native/aa/hero.skel', 'assets/resources/native/bb/ui.plist', 'assets/resources/native/cc/font.fnt', 'assets/resources/native/dd/tex.astc', 'assets/resources/native/ee/tex.pkm', 'assets/resources/native/ff/tex.pvr', 'assets/resources/native/gg/hero.atlas'],
  Defold: ['dmloader.js', 'mygame_wasm.js', 'mygame.wasm', 'archive/archive_files.json', 'archive/game.arcd0', 'archive/game.arci0', 'archive/game.dmanifest0', 'archive/game.projectc0', 'archive/game.public.der0', 'archive/game.arcd12'],
  'Construct 3': ['data.json', 'sw.js', 'appmanifest.json', 'scripts/c3runtime.js', 'scripts/opus.wasm', 'media/jump.webm', 'images/shared-0-sheet0.webp'],
  GameMaker: ['html5game/MyGame.js', 'options.ini', 'runner.js', 'runner.wasm', 'runner.data', 'game.unx', 'audiogroup1.dat'],
  GDevelop: ['code0.js', 'data.js', 'assets/music.aac', 'assets/spine.atlas', 'assets/font.fnt'],
  'RPG Maker MV/MZ': ['js/rmmz_core.js', 'data/Map001.json', 'img/faces/Actor1.png_', 'audio/bgm/Theme.ogg_', 'audio/bgm/Theme.m4a_', 'img/faces/Actor1.rpgmvp', 'audio/bgm/Theme.rpgmvo', 'effects/Hit.efkefc'],
  LayaAir: ['libs/laya.core.js', 'scene/Main.ls', 'prefab/Hero.lh', 'mesh/Hero.lm', 'mat/Hero.lmat', 'anim/Run.lani', 'skel/Hero.sk'],
  PlayCanvas: ['__start__.js', 'files/assets/1/1/tex.basis', 'files/assets/2/1/tex.dds', 'files/assets/3/1/model.glb'],
  'Bevy / Rust': ['game_bg.wasm', 'assets/scene.ron', 'assets/hero.png.meta'],
  'Haxe / libGDX': ['assets/data/level.tmx', 'assets/data/level.xml', 'assets/fonts/pixel.fnt', 'res.pak', 'html/0A1B.cache.js'],
  'Three / Babylon': ['env/sky.exr', 'env/sky.hdr', 'models/old.fbx', 'models/old.obj', 'tex/a.ktx2', 'manifest.webmanifest'],
};

test('every file of a mainstream engine export is taken', () => {
  for (const [engine, files] of Object.entries(EXPORTS)) for (const p of files) assert.equal(cleanPath(p), p, `${engine}: ${p}`);
});

test('the logical type and transfer encoding come from the path', () => {
  assert.deepEqual(parseAssetPath('Build/Web.wasm.br'), { ext: 'wasm', encoding: 'br', type: 'application/wasm', allowed: true });
  assert.deepEqual(parseAssetPath('Build/Web.framework.js.gz'), { ext: 'js', encoding: 'gzip', type: 'text/javascript', allowed: true });
  assert.equal(parseAssetPath('Build/Web.data.br').type, 'application/octet-stream');
  assert.equal(parseAssetPath('archive/game.arcd0').ext, 'arcd');
  assert.equal(parseAssetPath('Build/Web.data.unityweb').encoding, null);   // Unity decompresses .unityweb itself
  assert.equal(typeOf('Build/Web.wasm.br'), 'application/wasm');
  assert.equal(isText('Build/Web.framework.js.br'), false);   // compressed text is binary to the checks and edits
  assert.equal(isText('src/import-map.json'), true);
});

test('paths: what is refused', () => {
  for (const p of ['game.br', 'game.gz', 'a.js.gz.br', 'setup.exe', 'game.apk', 'archive.zip', '.git/config', 'x/.DS_Store', '__MACOSX/a.png', 'Thumbs.db', 'a/../b.js', 'a?.js', 'a#b.js', 'a%20.js', 'x:y.js', 'a\u0007.js', 'x'.repeat(258) + '.js', ' lead.js'])
    assert.equal(cleanAssetPath(p), null, p);
  for (const p of ['关卡/第一关.json', 'assets/Hero (1).png', 'img/[sheet]~2.png', 'Ünïcödé/naïve.png', 'a b/c d.js'])
    assert.equal(cleanAssetPath(p), p, p);
  assert.equal(cleanAssetPath('x'.repeat(250) + '.js')?.length, 253);
});

test('gzip files are taken only under a .gz name, and what is inside is checked too', async () => {
  const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...new Array(600).fill(7)]);
  const gz = new Uint8Array(gzipSync(wasm));
  assert.equal(nonWebContent(gz, 'Build/Web.wasm.gz'), null);
  assert.equal(await nonWebUpload(gz, 'Build/Web.wasm.gz'), null);
  assert.equal(await nonWebUpload(gz, 'Build/Web.wasm.unityweb'), null);
  assert.match(nonWebContent(gz, 'Build/Web.data'), /compressed archive/);   // gzip under a name that does not say so
  const exe = new Uint8Array(gzipSync(new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, ...new Array(2000).fill(1)])));
  assert.match(await nonWebUpload(exe, 'Build/Web.data.gz'), /Windows program.*compressed with gzip/);
  assert.match(await nonWebUpload(exe.subarray(0, 40), 'Build/Web.data.gz'), /Windows program/);   // only the start of it
  assert.match(nonWebContent(new Uint8Array([1, 2, 3, 4, 5]), 'Build/Web.data.gz'), /not gzip data/);
  assert.match(nonWebContent(new Uint8Array([0x50, 0x4b, 3, 4, 20, 0]), 'game.pck'), /zip archive/);   // zips stay out
  assert.equal(nonWebContent(new TextEncoder().encode('RPGMV\0\0\0'), 'img/a.png_'), null);
});

test('what a .br file holds is checked like a .gz: Brotli it must be, and no program inside', async () => {
  const program = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, ...new Array(2000).fill(1)]);
  const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...new Array(600).fill(7)]);
  assert.match(await nonWebUpload(new Uint8Array(brotliCompressSync(program)), 'Build/Web.data.br'), /Windows program.*compressed with Brotli/);
  assert.equal(await nonWebUpload(new Uint8Array(brotliCompressSync(wasm)), 'Build/Web.wasm.br'), null);
  const long = new Uint8Array(300000).map((_, i) => (i * 7919) % 251); long.set(wasm.subarray(0, 8));
  assert.equal(await nonWebUpload(new Uint8Array(brotliCompressSync(long)).subarray(0, 3000), 'Build/Web.wasm.br', false), null);   // only the start of it
  assert.match(await nonWebUpload(wasm, 'Build/Web.wasm.br'), /not Brotli data/);   // it would be served as Brotli and fail to load
  assert.match(await nonWebUpload(new Uint8Array(gzipSync(wasm)), 'Build/Web.wasm.br'), /compressed archive/);
  assert.equal(await nonWebUpload(new Uint8Array(brotliCompressSync(new Uint8Array(0))), 'empty.json.br'), null);
  // a hashbang in compressed JavaScript is still JavaScript; in compressed data it is a script
  assert.equal(await nonWebUpload(new Uint8Array(brotliCompressSync('#!/usr/bin/env node\n1')), 'tool.js.br'), null);
  assert.match(await nonWebUpload(new Uint8Array(brotliCompressSync('#!/bin/sh\nrm -rf /')), 'tool.data.br'), /shell script/);
});

test('compression cannot hide a program: not twice over, not behind padding, not in Unity\'s .unityweb', async () => {
  const program = new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, ...new Array(2000).fill(1)]);
  const gz = new Uint8Array(gzipSync(program));
  // gzip inside gzip under .unityweb: the inner name no longer says gzip
  assert.match(await nonWebUpload(new Uint8Array(gzipSync(gz)), 'Build/Web.data.unityweb'), /compressed archive.*compressed with gzip/);
  assert.match(await nonWebUpload(new Uint8Array(gzipSync(gz)), 'Build/Web.data.gz'), /compressed archive.*compressed with gzip/);
  // Unity 2019 wrote Brotli under .unityweb too
  assert.match(await nonWebUpload(new Uint8Array(brotliCompressSync(program)), 'Build/Web.data.unityweb'), /Windows program.*Brotli/);
  assert.equal(await nonWebUpload(new TextEncoder().encode('UnityWebData1.0\0' + 'x'.repeat(900)), 'Build/Web.data.unityweb'), null);   // and uncompressed
  // an empty first member, then the program: tools join the members, so the check does too
  assert.match(await nonWebUpload(new Uint8Array(Buffer.concat([gzipSync(new Uint8Array(0)), gz])), 'Build/Web.data.gz'), /Windows program/);
  // 70 KB of file-name padding in the gzip header push the data past the bytes that are looked at: refused unseen
  const header = Buffer.from(gz.subarray(0, 10)); header[3] |= 8;
  const padded = new Uint8Array(Buffer.concat([header, Buffer.alloc(70000, 0x61), Buffer.from([0]), gz.subarray(10)]));
  assert.match(await nonWebUpload(padded.subarray(0, 65536), 'Build/Web.data.gz', false), /decompress to nothing/);
  // a disk image is known by its last 512 bytes
  const dmg = new Uint8Array(1024); dmg.set([0x6b, 0x6f, 0x6c, 0x79], 512);
  assert.match(nonWebTail(dmg.subarray(-512)), /disk image/);
  assert.equal(nonWebTail(new Uint8Array(512)), null);
});

test('looking inside a compressed file stops at the bytes it needs, so a decompression bomb costs nothing', async () => {
  const bomb = new Uint8Array(gzipSync(new Uint8Array(64 * 1048576), { level: 9 }));   // 64 MB of zeros in about 64 KB
  const before = process.memoryUsage().arrayBuffers;
  const r = await inflateStart(bomb.subarray(0, 65536), 'gzip', { want: 512, whole: false });
  assert.equal(r.bytes.length, 512);
  assert.equal(r.full, true);
  assert.ok(process.memoryUsage().arrayBuffers - before < 8 * 1048576, 'the bomb was not inflated');
  assert.equal(await inflateText(bomb, 'gzip', 1048576), null);   // text over the cap is not read
  assert.equal(await inflateText(new Uint8Array(brotliCompressSync('GCP.ready(); // héllo')), 'br', 1000), 'GCP.ready(); // héllo');
  assert.equal(await inflateText(new Uint8Array(gzipSync('x'.repeat(1000))), 'gzip', 1000), 'x'.repeat(1000));
  assert.equal(await inflateText(new TextEncoder().encode('not compressed'), 'gzip', 1000), null);
});

test('the runtime keeps the same types as the upload rules', () => {
  for (const [ext, t] of Object.entries(TYPES)) assert.equal(String(RUNTIME_TYPES[ext] || '').split(';')[0], t, ext);
  assert.equal(Object.keys(RUNTIME_TYPES).length, Object.keys(TYPES).length);
  assert.deepEqual(assetOf('/Build/Web.wasm.br'), { ext: 'wasm', encoding: 'br' });
  assert.deepEqual(assetOf('/archive/game.dmanifest0'), { ext: 'dmanifest', encoding: null });
});

// ---- serving ---------------------------------------------------------------------------------------------------------
const KEY = 'k', GAME = 'abc123';
async function served(files, env = {}) {
  const reads = [];
  const store = { ...files };
  const e = {
    PREFIX: 'v/', GAME_ID: GAME, ENV: 'live', PLAY_KEY: KEY, PLATFORM: 'https://hearthcade.com', ...env,
    FILES: { get: async (k, o) => { reads.push({ k, o }); const b = store[k.slice(2)]; if (b == null) return null; const body = typeof b === 'string' ? new TextEncoder().encode(b) : b; return { body, size: body.byteLength, httpEtag: '"e"', httpMetadata: {}, text: async () => new TextDecoder().decode(body), range: (o?.range instanceof Headers ? o.range.get('range') : o?.range) ? { offset: 0, length: 2 } : undefined }; } },
  };
  const tok = await signPlayToken({ u: 'u_1', n: 'A', s: 's1', k: 'verify', g: GAME, e: e.ENV, x: Math.floor(Date.now() / 1000) + 3600 }, KEY);
  const get = (path, headers = {}) => handle(new Request(`https://gcp-${GAME}-${e.ENV}.hearthcade.app/~t/${tok}/${path}`, { headers }), e, { waitUntil() {} });
  return { get, reads };
}

test('a precompressed file is sent as stored, with its Content-Encoding and the logical type, never in ranges', async () => {
  const br = new Uint8Array([0x1b, 1, 2, 3]);
  const { get, reads } = await served({ 'Build/Web.wasm.br': br, 'Build/Web.framework.js.gz': new Uint8Array(gzipSync('x')), 'Build/Web.data': 'abc', 'index.pck': 'pck', 'archive/game.arcd0': 'a' });
  const w = await get('Build/Web.wasm.br', { range: 'bytes=0-1' });
  assert.equal(w.status, 200);
  assert.equal(w.headers.get('content-type'), 'application/wasm');
  assert.equal(w.headers.get('content-encoding'), 'br');
  assert.equal(w.headers.get('accept-ranges'), null);
  assert.match(w.headers.get('vary'), /accept-encoding/);
  assert.deepEqual(new Uint8Array(await w.arrayBuffer()), br);   // the bytes as stored (encodeBody: manual on Workers)
  assert.equal(reads[0].o?.range, undefined);   // the range was not passed on
  const j = await get('Build/Web.framework.js.gz');
  assert.equal(j.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(j.headers.get('content-encoding'), 'gzip');
  const d = await get('Build/Web.data', { range: 'bytes=0-1' });
  assert.equal(d.status, 206);   // an uncompressed file still streams in ranges
  assert.deepEqual(reads[2].o?.range, { offset: 0, length: 2 });
  assert.equal(d.headers.get('content-encoding'), null);
  assert.equal((await get('archive/game.arcd0')).headers.get('content-type'), 'application/octet-stream');
});

test('the preview never adds its worker helper to a compressed file, a worklet or an engine thread', async () => {
  const pthread = 'var ENVIRONMENT_IS_PTHREAD = true; onmessage = function(){}';
  const { get } = await served({ 'w.js': 'onmessage = () => {}', 'index.worker.js': pthread, 'w.js.gz': new Uint8Array(gzipSync('x')), 'index.audio.worklet.js': 'registerProcessor("a", class {})' }, { ENV: 'preview' });
  assert.match(await (await get('w.js', { 'sec-fetch-dest': 'worker' })).text(), /__gcpw/);
  assert.doesNotMatch(await (await get('index.worker.js', { 'sec-fetch-dest': 'worker' })).text(), /__gcpw/);
  assert.doesNotMatch(await (await get('index.audio.worklet.js', { 'sec-fetch-dest': 'audioworklet' })).text(), /__gcpw/);
  const z = await get('w.js.gz', { 'sec-fetch-dest': 'worker' });
  assert.equal(z.headers.get('content-encoding'), 'gzip');
  assert.equal((await z.arrayBuffer()).byteLength, gzipSync('x').byteLength);
});

test('cross-origin isolation headers only for a game that needs threads', async () => {
  assert.deepEqual(isolationHeaders({}, true), {});
  assert.deepEqual(isolationHeaders({ ISOLATION: 'require-corp' }, false), { 'cross-origin-resource-policy': 'cross-origin' });
  const plain = await served({ 'index.wasm': 'x' });
  assert.equal((await plain.get('index.wasm')).headers.get('cross-origin-resource-policy'), null);
  const iso = await served({ 'index.wasm': 'x' }, { ISOLATION: 'require-corp' });
  assert.equal((await iso.get('index.wasm')).headers.get('cross-origin-resource-policy'), 'cross-origin');
});

// ---- folder sync -----------------------------------------------------------------------------------------------------
function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a), exec: () => sql.prepare(q).run(...args),
    first: async () => sql.prepare(q).get(...args) ?? null, all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (l) => l.map((s) => s.exec()), sql };
}
function r2() {
  const m = new Map();
  return {
    m,
    put: async (k, v, o) => {
      let bytes;
      if (v instanceof Uint8Array) bytes = v;
      else { const chunks = []; for await (const c of v) chunks.push(c); bytes = new Uint8Array(Buffer.concat(chunks)); }
      m.set(k, { bytes, meta: o?.httpMetadata });
    },
    get: async (k) => { const o = m.get(k); return o ? { body: o.bytes, size: o.bytes.byteLength, text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength), httpMetadata: o.meta } : null; },
    delete: async (k) => { m.delete(k); },
  };
}
// Workers-only stream classes, as small stand-ins: a pass-through of a stated length and a SHA-256 of what is written.
globalThis.FixedLengthStream ??= class extends TransformStream { constructor(n) { let seen = 0; super({ transform(c, ctl) { seen += c.byteLength; ctl.enqueue(c); }, flush() { if (seen !== n) throw new Error('length mismatch'); } }); } };
crypto.DigestStream ??= class extends WritableStream { constructor() { const h = createHash('sha256'); let done; const digest = new Promise((r) => { done = r; }); super({ write(c) { h.update(c); }, close() { done(new Uint8Array(h.digest()).buffer); } }); this.digest = digest; } };

const shaHex = (b) => createHash('sha256').update(b).digest('hex');
async function project() {
  const DB = d1(), FILES = r2();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@x.test', 'U', '', 'user', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('p1', 'u1', 'p1', 'P', 'draft', 0, 0)").run();
  const env = { DB, FILES };
  const { getProject } = await import('../src/projects.ts');
  return { env, p: await getProject(env, 'p1') };
}

test('a folder syncs in pieces: plan asks only for what changed, a big file streams, commit removes what is gone', async () => {
  const { planSync, putStream, commitSync, STREAM_FROM } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  const big = new Uint8Array(STREAM_FROM + 12345).fill(3); big.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const html = new TextEncoder().encode('<!doctype html><canvas></canvas>');
  const files = [{ path: 'index.html', size: html.byteLength, sha: shaHex(html) }, { path: 'index.wasm', size: big.byteLength, sha: shaHex(big) }, { path: '.DS_Store', size: 4, sha: shaHex('x') }];
  const plan = await planSync(env, p, 'p1', files, true);
  assert.deepEqual(plan.upload.sort(), ['index.html', 'index.wasm']);
  assert.deepEqual(plan.rejected.map((r) => r.path), ['.DS_Store']);
  const put = (path, bytes, sha) => putStream(env, p, 'p1', path, new Request('https://x/', { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.byteLength) }, duplex: 'half' }), sha);
  await put('index.html', html, shaHex(html));
  const { readFile } = await import('../src/projects.ts');
  const row = await put('index.wasm', big, shaHex(big));
  assert.equal(row.sha, shaHex(big).slice(0, 32));
  const stored = await readFile(env, 'p1', 'index.wasm');
  assert.equal(stored.bytes.byteLength, big.byteLength);
  assert.equal(env.FILES.m.get(row.obj_key).meta.contentType, 'application/wasm');
  // nothing changed: the next plan uploads nothing
  const again = await planSync(env, p, 'p1', files.slice(0, 2), true);
  assert.deepEqual(again.upload, []);
  assert.deepEqual(again.skip.sort(), ['index.html', 'index.wasm']);
  // a file left out of the folder is removed by a clean commit
  const end = await commitSync(env, 'p1', files.slice(0, 1), true);
  assert.deepEqual(end.removed, ['index.wasm']);
  assert.equal(end.complete, true);
});

test('a streamed upload refuses a program, a wrong sha and a body longer than it said, and keeps none of it', async () => {
  const { putStream, STREAM_FROM } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  const exe = new Uint8Array(STREAM_FROM + 10); exe.set([0x4d, 0x5a, 0x90, 0]);
  const req = (b, n = b.byteLength) => new Request('https://x/', { method: 'PUT', body: b, headers: { 'content-length': String(n) }, duplex: 'half' });
  const count = () => env.DB.prepare('SELECT COUNT(*) AS n FROM files').first().then((r) => r.n);
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data', req(exe)), /Windows program/);
  const gz = new Uint8Array(gzipSync(exe));
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data.gz', req(gz)), /Windows program/);
  const br = new Uint8Array(STREAM_FROM + 10); br.set(brotliCompressSync(exe.subarray(0, 4096)));
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data.br', req(br)), /Windows program.*Brotli/);
  assert.equal(env.FILES.m.size, 0);
  // the sha is known only when the last byte is in, and by then the bucket has the object: it is taken out again
  const ok = new Uint8Array(STREAM_FROM + 10).fill(9);
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data', req(ok), 'ab'.repeat(16)), /do not match/);
  assert.equal(env.FILES.m.has('ws/p1/Build/Web.data'), false);
  assert.equal(await count(), 0);
  // so is a disk image, known by its last 512 bytes
  const dmg = new Uint8Array(STREAM_FROM + 1024).fill(9); dmg.set([0x6b, 0x6f, 0x6c, 0x79], dmg.length - 512);
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data', req(dmg)), /disk image/);
  assert.equal(env.FILES.m.has('ws/p1/Build/Web.data'), false);
  // a good file that a bad upload tries to replace stays intact and readable because streaming writes to a staged key first
  const { readFile } = await import('../src/projects.ts');
  const goodRow = await putStream(env, p, 'p1', 'Build/Web.data', req(ok), shaHex(ok));
  assert.equal(await count(), 1);
  const other = new Uint8Array(STREAM_FROM + 20).fill(8);
  await assert.rejects(putStream(env, p, 'p1', 'Build/Web.data', req(other), shaHex(ok)), /do not match/);
  assert.equal(await count(), 1, 'previous valid file row is preserved');
  assert.equal(env.FILES.m.size, 1, 'failed staged object is cleaned up with no orphans');
  const kept = await readFile(env, 'p1', 'Build/Web.data');
  assert.equal(kept.row.sha, goodRow.sha);
  assert.deepEqual(kept.bytes, ok);
});

test('a build whose file names change every time syncs again: the old files count as room until the commit removes them', async () => {
  const { planSync, putStream, commitSync, STREAM_FROM } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  env.DB.sql.prepare("UPDATE projects SET storage_bytes = ? WHERE id = 'p1'").run(STREAM_FROM * 2.5);
  const { getProject } = await import('../src/projects.ts');
  const game = await getProject(env, 'p1');
  const build = (n) => { const b = new Uint8Array(STREAM_FROM * 2).fill(n); b.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]); return b; };
  const put = (path, bytes, pending) => putStream(env, game, 'p1', path, new Request('https://x/', { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.byteLength) }, duplex: 'half' }), shaHex(bytes), pending);
  const first = build(1), second = build(2), third = build(3);
  const one = [{ path: 'Build/a1b2.wasm', size: first.byteLength, sha: shaHex(first) }];
  await put('Build/a1b2.wasm', first, (await planSync(env, game, 'p1', one, true)).pending);
  await commitSync(env, 'p1', one, true);
  // the second build: the plan fits (the first is deleted at commit), and so must its PUT, which comes before the commit
  const two = [{ path: 'Build/c3d4.wasm', size: second.byteLength, sha: shaHex(second) }];
  const plan = await planSync(env, game, 'p1', two, true);
  assert.deepEqual(plan.delete, ['Build/a1b2.wasm']);
  assert.deepEqual(plan.pending, { bytes: first.byteLength, files: 1 });
  // only the files the plan asked for may use that room (src/routes/upload.ts pendingFor)
  assert.deepEqual(plan.planned, { 'Build/c3d4.wasm': second.byteLength });
  // a body with no Content-Length is held in memory: over STREAM_FROM it is refused, not read
  const chunked = new Request('https://x/', { method: 'PUT', body: new ReadableStream({ start(c) { c.enqueue(third); c.close(); } }), duplex: 'half' });
  await assert.rejects(putStream(env, game, 'p1', 'Build/big.wasm', chunked), (e) => e.code === 'length_required');
  await assert.rejects(put('Build/c3d4.wasm', second), (e) => e.code === 'storage_full');   // without the plan there is no room
  // nor with a file bigger than the plan named (a PUT without a Content-Length is measured once it is in)
  await assert.rejects(put('Build/c3d4.wasm', second, { ...plan.pending, maxSize: 10 }), (e) => e.code === 'storage_full');
  await put('Build/c3d4.wasm', second, plan.pending);
  // never more than twice the game's storage, whatever a plan sets aside: a third build before any commit is refused
  await assert.rejects(put('Build/e5f6.wasm', third, { bytes: 1e12, files: 1e6 }), (e) => e.code === 'storage_full' && /during a sync/.test(e.message));
  assert.equal(env.FILES.m.has('ws/p1/Build/e5f6.wasm'), false);
  // a sync that never reached its commit leaves both builds behind, over the game's storage. The next plan clears what
  // its commit would delete anyway, so a third build can still go up
  const { clearForPlan } = await import('../src/upload-sync.ts');
  const three = [{ path: 'Build/e5f6.wasm', size: third.byteLength, sha: shaHex(third) }];
  const stuck = await planSync(env, game, 'p1', three, true);
  assert.equal(stuck.over, true);
  assert.deepEqual((await clearForPlan(env, 'p1', stuck)).sort(), ['Build/a1b2.wasm', 'Build/c3d4.wasm']);
  const e5 = await put('Build/e5f6.wasm', third);
  const end = await commitSync(env, 'p1', three, true);
  assert.deepEqual(end.removed, []);
  assert.equal(end.complete, true);
  assert.deepEqual([...env.FILES.m.keys()], [e5.obj_key]);
  // a workspace inside its storage is never cleared by a plan: the old build stays until the commit
  const four = [{ path: 'Build/g7h8.wasm', size: first.byteLength, sha: shaHex(first) }];
  const calm = await planSync(env, game, 'p1', four, true);
  assert.equal(calm.over, false);
  assert.deepEqual(await clearForPlan(env, 'p1', calm), []);
  assert.ok(env.FILES.m.has(e5.obj_key));
});

test('files that arrive at once cannot fill more than the game holds: the one that no longer fits is taken out', async () => {
  const { putStream, STREAM_FROM } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  env.DB.sql.prepare("UPDATE projects SET storage_bytes = ? WHERE id = 'p1'").run(STREAM_FROM * 3);
  const game = await (await import('../src/projects.ts')).getProject(env, 'p1');
  const file = (n) => new Uint8Array(STREAM_FROM * 2).fill(n);
  const put = (path, bytes) => putStream(env, game, 'p1', path, new Request('https://x/', { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.byteLength) }, duplex: 'half' }), shaHex(bytes));
  // each fits on its own and both start before either is written
  const done = await Promise.allSettled([put('a.data', file(1)), put('b.data', file(2))]);
  const total = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files').first().then((r) => r.n);
  assert.ok(total <= STREAM_FROM * 3, `the workspace holds ${total} bytes`);
  assert.ok(done.some((d) => d.status === 'rejected' && d.reason.code === 'storage_full'));
  assert.equal(env.FILES.m.size, total / (STREAM_FROM * 2));   // the bucket holds what the workspace lists
});

test('the plan answers in the spelling the manifest used: a Mac\'s decomposed names find their own files', async () => {
  const { planSync, putStream, commitSync } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  const nfd = 'img/' + 'café 게임.png'.normalize('NFD'), nfc = nfd.normalize('NFC');
  assert.notEqual(nfd, nfc);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const files = [{ path: nfd, size: png.byteLength, sha: shaHex(png) }];
  const plan = await planSync(env, p, 'p1', files, true);
  assert.deepEqual(plan.upload, [nfd]);   // what the client looks up in its own list
  await putStream(env, p, 'p1', plan.upload[0], new Request('https://x/', { method: 'PUT', body: png, headers: { 'content-length': String(png.byteLength) }, duplex: 'half' }), shaHex(png));
  assert.ok(env.FILES.m.has('ws/p1/' + nfc));   // stored composed, as browsers ask for it
  assert.deepEqual((await planSync(env, p, 'p1', files, true)).skip, [nfd]);
  assert.equal((await commitSync(env, 'p1', files, true)).complete, true);
});

test('the new storage defaults: 100 MB a game, 50 MB a file, 3000 files, up to 500 MB on request', async () => {
  const { SETTING_DEFS } = await import('../src/settings.ts');
  assert.equal(SETTING_DEFS.bundle_max_bytes.v, 100 * 1048576);
  assert.equal(SETTING_DEFS.file_max_bytes.v, 50 * 1048576);
  assert.equal(SETTING_DEFS.bundle_max_files.v, 3000);
  assert.equal(SETTING_DEFS.storage_max_bytes.v, 500 * 1048576);
});

// ---- engine detection and the static checks --------------------------------------------------------------------------
const { detectEngine } = await import('../src/engine-detect.js');
const list = (paths) => paths.map((path) => ({ path, size: /\.wasm/.test(path) ? 36 * 1048576 : 1000 }));

test('the engine is named from its export, with its runtime files, compression and threads', () => {
  const unity = detectEngine(list(EXPORTS['Unity (Brotli)']), { 'index.html': 'createUnityInstance(canvas, config)' });
  assert.equal(unity.id, 'unity');
  assert.deepEqual(unity.compression, ['br']);
  assert.ok(unity.vendorPaths.has('Build/Web.framework.js.br') && unity.vendorPaths.has('Build/Web.wasm.br') && !unity.vendorPaths.has('Build/Web.data.br'));
  // a threaded build compressed with Brotli: framework.js.br (read inflated by the deploy) says PThread
  assert.equal(unity.needsThreads, false);
  assert.equal(detectEngine(list(EXPORTS['Unity (Brotli)']), { 'index.html': 'createUnityInstance(canvas, config)', 'Build/Web.framework.js.br': 'var PThread = {};' }).needsThreads, true);
  const g4 = detectEngine(list(EXPORTS['Godot 4']), { 'index.html': 'const GODOT_CONFIG = {"ensureCrossOriginIsolationHeaders":true}; const GODOT_THREADS_ENABLED = true;' });
  assert.equal(g4.id, 'godot'); assert.equal(g4.majorVersion, 'Godot 4'); assert.equal(g4.needsThreads, true);
  assert.ok(g4.vendorPaths.has('index.wasm') && g4.vendorPaths.has('index.js') && !g4.vendorPaths.has('index.pck'));
  const g43 = detectEngine(list(EXPORTS['Godot 4'].filter((p) => !/worker\.js$/.test(p))), { 'index.html': 'const GODOT_CONFIG = {}; const GODOT_THREADS_ENABLED = false;' });
  assert.equal(g43.needsThreads, false);
  assert.equal(detectEngine(list(EXPORTS['Godot 4']), { 'index.html': 'GODOT_THREADS_ENABLED = true' }, { isolation: 'none' }).needsThreads, false);
  assert.ok(g4.diagnostics.some((d) => d.code === 'wasm_uncompressed'));
  assert.ok(g4.diagnostics.some((d) => d.code === 'service_worker'));
  for (const [paths, id] of [[EXPORTS['Cocos Creator 3'], 'cocos'], [EXPORTS['Construct 3'], 'construct'], [EXPORTS.Defold, 'defold'], [EXPORTS.GameMaker, 'gamemaker'], [EXPORTS['RPG Maker MV/MZ'], 'rpgmaker'], [EXPORTS.LayaAir, 'laya'], [['playcanvas-stable.min.js', '__start__.js'], 'playcanvas']])
    assert.equal(detectEngine(list(paths), {}).id, id, id);
  const c3 = detectEngine(list(EXPORTS['Construct 3']), {});
  assert.ok(c3.vendorPaths.has('scripts/c3runtime.js') && c3.vendorPaths.has('sw.js') && !c3.vendorPaths.has('data.json'));
  assert.equal(detectEngine(list(['index.html', 'game.js']), { 'index.html': '<canvas></canvas>' }).id, 'custom');
});

async function workspace(files) {
  const { env, p } = await project();
  const { putFile } = await import('../src/projects.ts');
  for (const [path, body] of Object.entries(files)) await putFile(env, p, path, typeof body === 'string' ? new TextEncoder().encode(body) : body, false, 'p1');
  return { env, p };
}
const wasmBytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

test('an engine export passes the static checks as it is: no GCP.ready() call needed, Node branches and the runtime not parsed', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const html = '<!doctype html><meta name="viewport" content="width=device-width"><canvas id="canvas"></canvas><script src="index.js"></script><script>const GODOT_CONFIG = {}; const GODOT_THREADS_ENABLED = false; new Engine(GODOT_CONFIG).startGame();</script>';
  // Emscripten glue: a Node-only dynamic import, and syntax acorn would choke on if it parsed it
  const glue = 'var Engine = function(){}; if (ENVIRONMENT_IS_NODE) { const fs = await import("fs"); } }}} broken {{';
  const { env, p } = await workspace({ 'index.html': html, 'index.js': glue, 'index.wasm': wasmBytes, 'index.pck': new TextEncoder().encode('GDPC\x02\0\0\0') });
  const r = await checkProject(env, p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(r.errors.map((e) => e.message), []);
  assert.equal(r.manifest.engine.id, 'godot');
  assert.equal(r.manifest.engine.autoAdapt, true);
  assert.equal(r.manifest.isolation, undefined);
  assert.ok(r.warnings.some((w) => /adapter starts it/.test(w.message)));
  // the engine's input is inside its runtime: a computer player has the keyboard and the mouse, so it can be published
  assert.deepEqual([...r.manifest.compat.requirements.input], ['keyboard', 'mouse']);
  assert.ok(!r.warnings.some((w) => /every_device/.test(w.message)), r.warnings.filter((w) => /every_device/.test(w.message)).map((w) => w.message).join(' | '));
});

test('a threaded build is marked for cross-origin isolation; a plain page without GCP.ready() still fails', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const html = '<!doctype html><canvas></canvas><script src="index.js"></script><script>const GODOT_CONFIG = {}; const GODOT_THREADS_ENABLED = true;</script>';
  const a = await workspace({ 'index.html': html, 'index.js': 'var x = 1;', 'index.wasm': wasmBytes, 'index.pck': new TextEncoder().encode('GDPC'), 'index.worker.js': 'var y;' });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.equal(r.manifest.isolation, 'require-corp');
  assert.equal(r.manifest.engine.isolation, 'require-corp');
  const b = await workspace({ 'index.html': '<!doctype html><p>hello</p><script>console.log(1)</script>' });
  const r2 = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(r2.errors.some((e) => /never calls GCP\.ready/.test(e.message)));
});

test('code uploaded precompressed is checked as the code it holds', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const page = '<!doctype html><meta name="viewport" content="width=device-width"><p>hi</p><button>go</button><script src="game.js.br"></script>';
  // the game's only GCP.ready() call is inside game.js.br: it counts
  const a = await workspace({ 'index.html': page, 'game.js.br': new Uint8Array(brotliCompressSync('addEventListener("keydown", () => {}); GCP.ready();')) });
  const ok = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(ok.errors.map((e) => e.message), []);
  // and so does what the checks refuse: a page that forwards the player elsewhere, a syntax error
  const b = await workspace({ 'index.html': page.replace('game.js.br', 'game.js.gz'), 'game.js.gz': new Uint8Array(gzipSync('GCP.ready();\nlocation.href = "https://elsewhere.example/play";')) });
  const away = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(away.errors.some((e) => e.file === 'game.js.gz' && e.line === 2 && /another site/.test(e.message)), JSON.stringify(away.errors));
  const c = await workspace({ 'index.html': page, 'game.js.br': new Uint8Array(brotliCompressSync('GCP.ready(); function (')) });
  const broken = await checkProject(c.env, c.p, 'https://hearthcade.com', 'p1');
  assert.ok(broken.errors.some((e) => e.file === 'game.js.br' && /syntax error/.test(e.message)));
});

test('the conduct check reads compressed code, and looks for miner code in the engine\'s runtime files too', async () => {
  const { printVersion } = await import('../src/originality-check.ts');
  const { conductRules } = await import('../src/content-check.js');
  const { verKey } = await import('../src/projects.ts');
  const version = async (files) => {
    const { env, p } = await project();
    env.ASSETS = { fetch: async () => new Response('', { status: 404 }) };
    const list = [];
    for (const [path, body] of Object.entries(files)) {
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      await env.FILES.put(verKey('p1', 1, path), bytes); list.push({ path, size: bytes.byteLength, sha: shaHex(bytes).slice(0, 32) });
    }
    return printVersion(env, p, { project_id: 'p1', n: 1, files: JSON.stringify(list), screenshot_key: null, report: '{}' });
  };
  const unity = '<!doctype html><canvas id="unity-canvas"></canvas><script src="Build/Web.loader.js"></script><script>createUnityInstance(document.querySelector("canvas"), {})</script>';
  const runtime = 'var unityFramework = function () {};\n' + '// padding\n'.repeat(5000);
  // a clean Unity export: its runtime is not the creator's code and nothing is flagged
  const clean = await version({ 'index.html': unity, 'Build/Web.loader.js': 'function createUnityInstance() {}', 'Build/Web.framework.js.br': new Uint8Array(brotliCompressSync(runtime)), 'Build/Web.wasm.br': new Uint8Array(brotliCompressSync(wasmBytes)) });
  assert.deepEqual(clean.texts.map((t) => t.path), ['index.html']);
  assert.equal(conductRules({ texts: clean.texts }).reason, null);
  // a miner inside "the engine's runtime", compressed: the name of a file does not keep it from being read
  const mined = await version({ 'index.html': unity, 'Build/Web.loader.js': 'function createUnityInstance() {}', 'Build/Web.framework.js.br': new Uint8Array(brotliCompressSync(runtime + 'new CoinHive.Anonymous("key").start();\n' + runtime)), 'Build/Web.wasm.br': new Uint8Array(brotliCompressSync(wasmBytes)) });
  assert.match(conductRules({ texts: mined.texts }).reason, /Build\/Web\.framework\.js\.br contains crypto-miner code/);
  assert.ok(mined.texts.find((t) => t.path === 'Build/Web.framework.js.br').text.length <= 400, 'only the lines around it are kept');
  // the game's own code, gzipped: read under the name of what it holds, so the miner and the copy checks see it
  const own = await version({ 'index.html': '<!doctype html><canvas></canvas><script src="game.js.gz"></script>', 'game.js.gz': new Uint8Array(gzipSync('GCP.ready(); const pool = "stratum+tcp://pool.example:3333";')) });
  assert.ok(own.texts.some((t) => t.path === 'game.js'));
  assert.match(conductRules({ texts: own.texts }).reason, /game\.js contains crypto-miner code/);
  // copied code in a folder the engine uses, next to an empty marker file: the game's own, for the copy check too
  const ops = ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>'], calls = ['Math.sin', 'Math.cos', 'Math.abs', 'Math.floor', 'Math.sqrt', 'Math.round', 'Math.max', 'Math.min'], keys = ['x', 'y', 'speed', 'hp', 'ammo', 'score', 'level', 'angle', 'mass', 'drag', 'lives'];
  const code = Array.from({ length: 200 }, (_, i) => `function step${i}(s) { ${i % 3 ? 'if' : 'while'} (s.${keys[i % 11]} ${ops[i % 10]} ${i} > s.${keys[(i * 7) % 11]}) { s.${keys[(i * 3) % 11]} = ${calls[i % 8]}(s.${keys[(i * 5) % 11]} ${ops[(i * 3) % 10]} ${i}); ${i % 2 ? 'break;' : 'return s;'} } ${i % 4 ? `return [s.${keys[(i + 2) % 11]}, ${calls[(i + 3) % 8]}(${i})];` : `throw new Error('step ${i}');`} }`).join('\n');
  const hidden = await version({ 'index.html': '<!doctype html><canvas></canvas><script src="cocos-js/game.js"></script>', 'cocos-js/a.js': '', 'cocos-js/game.js': code });
  assert.ok(hidden.texts.some((t) => t.path === 'cocos-js/game.js'), 'read as the game\'s code');
  assert.ok(hidden.prints.length > 0 && hidden.files.length === 1, 'and fingerprinted');
});

test('a Cocos Creator 3 page: its SystemJS import map names its bare imports', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const html = '<!doctype html><canvas id="GameCanvas"></canvas><script src="src/system.bundle.js"></script><script type="systemjs-importmap" src="src/import-map.json"></script><script type="module">import "cc"; GCP.ready();</script>';
  const { env, p } = await workspace({ 'index.html': html, 'src/system.bundle.js': 'var System;', 'src/import-map.json': '{"imports":{"cc":"./cocos-js/cc.js"}}', 'cocos-js/cc.js': 'export const x = 1;', 'application.js': 'x', 'src/settings.json': '{}' });
  const r = await checkProject(env, p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(r.errors.map((e) => e.message), []);
  assert.equal(r.manifest.engine.id, 'cocos');
  assert.equal(r.manifest.engine.autoAdapt, false);   // the game calls GCP.ready() itself
});

test('a file named like the engine\'s does not hide the game\'s own code (review)', () => {
  // an empty marker file used to make main.js/index.js (Cocos) or all of libs/ (an empty .ls: LayaAir) the engine's
  const cocos = detectEngine(list(['index.html', 'cocos-js/a.js', 'main.js', 'index.js', 'application.js']), { 'index.html': '' });
  assert.equal(cocos.id, 'cocos');
  for (const f of ['main.js', 'index.js', 'application.js']) assert.ok(!cocos.vendorPaths.has(f), f);
  assert.ok(cocos.vendorPaths.has('cocos-js/a.js'));
  const laya = detectEngine(list(['index.html', 'scene.ls', 'libs/game.js']), { 'index.html': '' });
  assert.notEqual(laya.id, 'laya'); assert.ok(!laya.vendorPaths.has('libs/game.js'));
  const rpg = detectEngine(list(['index.html', 'js/rmmz_core.js', 'js/main.js']), { 'index.html': '' });
  assert.equal(rpg.id, 'rpgmaker'); assert.ok(!rpg.vendorPaths.has('js/main.js'));
});

test('copied code next to an empty engine marker is the game\'s own for the copy check (review 3)', async () => {
  const src = readFileSync(new URL('../src/originality-check.ts', import.meta.url), 'utf8');
  assert.match(src, /if \(t && !engineFile\(engine\.id, t\)\) \{ engine\.vendorPaths\.delete\(f\.path\)/);
  const projects = readFileSync(new URL('../src/projects.ts', import.meta.url), 'utf8');
  assert.match(projects, /sort\(\(a, b\) => a\.size - b\.size\)\) \{\s+const cost = Math\.max\(f\.size, 8 \* 1024\)/, 'engine files: a byte budget, smallest first');
});

test('a page that plays a game needing threads is cross-origin isolated; other pages are not', async () => {
  const { pageIsolation, withIsolation } = await import('../src/page-isolation.ts');
  const DB = d1();
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, live_version, preview_version, next_version, live_isolation, preview_isolation, created_at, updated_at) VALUES ('p1', 'u1', 'threaded', 'T', 'live', 1, 2, 3, 'require-corp', NULL, 0, 0), ('p2', 'u1', 'plain', 'P', 'live', 1, 2, 3, NULL, 'require-corp', 0, 0)");
  DB.sql.exec("INSERT INTO playtests (id, project_id, version, code, title, created_at, closes_at, seats) VALUES ('t1', 'p2', 2, 'abcdef12', 'T', 0, 9999999999999, 10)");
  const env = { DB };
  assert.equal(await pageIsolation(env, '/g/threaded'), true);
  assert.equal(await pageIsolation(env, '/g/plain'), false);
  assert.equal(await pageIsolation(env, '/console/projects/p2'), true);    // the console plays the preview
  assert.equal(await pageIsolation(env, '/console/p/p2'), true);           // the address the app links to
  assert.equal(await pageIsolation(env, '/console/p/p2/selling'), true);
  assert.equal(await pageIsolation(env, '/console/workbench'), false);      // reloading it would drop the agents
  assert.equal(await pageIsolation(env, '/console/projects/p1/analytics'), false);
  assert.equal(await pageIsolation(env, '/playtest/abcdef12'), true);
  assert.equal(await pageIsolation(env, '/browse'), false);
  const r = withIsolation(new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }));
  assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp');
});

test('the version pointers carry isolation and devices; the game Worker gets ISOLATION', async () => {
  const { isolationOf, devicesOf, switchLive } = await import('../src/go-live.ts');
  assert.equal(isolationOf(JSON.stringify({ isolation: 'require-corp' })), 'require-corp');
  assert.equal(isolationOf('{}'), ''); assert.equal(isolationOf('not json'), '');
  assert.equal(devicesOf(JSON.stringify({ compat: { requirements: { devices: ['desktop'] } } })), '["desktop"]');
  assert.equal(devicesOf('{}'), null);
  const DB = d1();
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, live_version, next_version, created_at, updated_at) VALUES ('g1', 'u1', 'g', 'G', 'draft', NULL, 2, 0, 0)");
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at, manifest) VALUES ('g1', 1, 'verified', 0, ?)").run(JSON.stringify({ isolation: 'require-corp', compat: { requirements: { devices: ['desktop'] } } }));
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), v = DB.sql.prepare('SELECT * FROM versions WHERE n = 1').get();
  const h = await switchLive({ DB }, p, v, 'u', false, async () => ({ ok: true, detail: 'ok' }));
  assert.equal(h.ok, true);
  assert.deepEqual({ ...DB.sql.prepare("SELECT live_isolation, live_devices FROM projects WHERE id = 'g1'").get() }, { live_isolation: 'require-corp', live_devices: '["desktop"]' });
  const src = readFileSync(new URL('../src/deploy.ts', import.meta.url), 'utf8');
  assert.match(src, /ISOLATION: isolationOf\(v\.manifest\)/);
  assert.match(readFileSync(new URL('../src/pipeline.ts', import.meta.url), 'utf8'), /preview_isolation = \?/);
});

test('the player frame may be cross-origin isolated, and the app reloads to enter or leave an isolated page', () => {
  const player = readFileSync(new URL('../web/src/player.tsx', import.meta.url), 'utf8');
  assert.match(player, /allow="[^"]*cross-origin-isolated/);
  const lib = readFileSync(new URL('../web/src/lib.tsx', import.meta.url), 'utf8');
  assert.match(lib, /if \(isolatedAt && !samePath\)/);
  assert.match(lib, /export function needsIsolation/);
  for (const f of ['pages/Game.tsx', 'pages/Project.tsx', 'playtest-ui.tsx']) assert.match(readFileSync(new URL('../web/src/' + f, import.meta.url), 'utf8'), /needsIsolation\(r\.isolated\)/, f);
  assert.match(readFileSync(new URL('../src/contracts/game.ts', import.meta.url), 'utf8'), /'wasm-threads': \{ label: '[^']+', platform: true \}/);
});

test('an engine export gets the token path as its <base>; other games and pages with a <base> do not', async () => {
  const page = '<!doctype html><html><head><title>x</title></head><body></body></html>';
  const engine = await served({ 'index.html': page, 'sub/game.html': page, 'own.html': '<html><head><base href="./"></head></html>' }, { MANIFEST: JSON.stringify({ engine: { id: 'unity', name: 'Unity' } }) });
  const html = await (await engine.get('index.html')).text();
  assert.match(html, /<head><base href="\/~t\/[^"]+\/">/);
  assert.match(html, /"engine":"unity"/);
  assert.match(await (await engine.get('sub/game.html')).text(), /<base href="\/~t\/[^"]+\/sub\/">/);
  assert.doesNotMatch(await (await engine.get('own.html')).text(), /<base href="\/~t/);
  const plain = await served({ 'index.html': page });
  const ph = await (await plain.get('index.html')).text();
  assert.doesNotMatch(ph, /<base /); assert.doesNotMatch(ph, /"engine"/);
});

test('a file asked for in a Mac\'s decomposed spelling is found, and a .htm page is a page', async () => {
  const name = 'img/café 게임.png', page = '<!doctype html><html><head></head><body></body></html>';
  const game = await served({ [name]: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'index.html': page, 'help.htm': page });
  const r = await game.get(encodeURI(name.normalize('NFD')));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  const htm = await game.get('help.htm');
  assert.match(htm.headers.get('content-type'), /^text\/html/);
  assert.match(await htm.text(), /sdk\/gcp\.js/);   // the runtime is in it, as in any page of the game
  assert.match(htm.headers.get('content-security-policy'), /frame-ancestors/);
});

test('an isolated game sends the isolation headers on its launch redirect and its sign-in gate too', async () => {
  const src = readFileSync(new URL('../src/runtime/game-worker.js', import.meta.url), 'utf8');
  assert.match(src, /status: 302, headers: \{[^}]*\.\.\.isolationHeaders\(env, true\)/);
  assert.match(src, /status: 401, headers: \{ 'content-type': TYPES\.html[^}]*\.\.\.isolationHeaders\(env, true\)/);
});

test('an export that never calls GCP.ready() gets the shared adapter and its engine\'s, served from the platform', async () => {
  const { adapterScripts, ADAPTERS } = await import('../src/runtime/game-worker.js');
  assert.equal(adapterScripts(null, 'https://p'), '');
  assert.equal(adapterScripts({ id: 'unity', autoAdapt: false }, 'https://p'), '');
  assert.equal(adapterScripts({ id: 'unity', autoAdapt: true }, 'https://p'), '<script src="https://p/sdk/adapters/generic-webgl.js"></script><script src="https://p/sdk/adapters/unity.js"></script>');
  assert.equal(adapterScripts({ id: 'bevy', autoAdapt: true }, 'https://p'), '<script src="https://p/sdk/adapters/generic-webgl.js"></script>');
  for (const id of [...ADAPTERS, 'generic-webgl']) {
    const src = readFileSync(new URL(`../web/public/sdk/adapters/${id}.js`, import.meta.url), 'utf8');
    assert.doesNotThrow(() => new Function(src), id);
  }
});

test('the store offers a phone or tablet only the games that list it; computers see every game', async () => {
  const { deviceFilter } = await import('../src/go-live.ts');
  assert.equal(deviceFilter('desktop'), null); assert.equal(deviceFilter(undefined), null); assert.equal(deviceFilter('fridge'), null);
  const DB = d1();
  DB.sql.exec(`INSERT INTO projects (id, owner_id, slug, title, status, next_version, live_devices, created_at, updated_at) VALUES
    ('a', 'u', 'a', 'A', 'live', 1, '["desktop"]', 0, 0), ('b', 'u', 'b', 'B', 'live', 1, '["desktop","tablet","mobile"]', 0, 0), ('c', 'u', 'c', 'C', 'live', 1, NULL, 0, 0), ('d', 'u', 'd', 'D', 'live', 1, '["desktop","tablet"]', 0, 0)`);
  const ids = (device) => { const f = deviceFilter(device); return DB.sql.prepare(`SELECT id FROM projects p WHERE ${f.sql} ORDER BY id`).all(f.arg).map((r) => r.id); };
  assert.deepEqual(ids('mobile'), ['b', 'c']);
  assert.deepEqual(ids('tablet'), ['b', 'c', 'd']);
  const lib = readFileSync(new URL('../web/src/lib.tsx', import.meta.url), 'utf8');
  assert.match(lib, /fetch\('\/api' \+ forDevice\(path\)/);
  const api = readApiSources();
  assert.match(api, /device: qy\('device'\)/);
  assert.equal((api.match(/listGames\(c, \{[^}]*, device \}\)/g) || []).length, 7, 'every shelf of the home page');
});

test('engine_kit: every engine has its export, settings and a gcp.json; bridges for the scripted engines', async () => {
  const { ENGINE_KIT, engineKit, engineMarkdown, engineKitIndex } = await import('../src/engine-kit.js');
  assert.ok(engineKitIndex().length >= 12);
  for (const e of ENGINE_KIT) {
    assert.ok(e.export && e.settings.length && e.upload, e.id);
    const g = JSON.parse(e.gcp_json); assert.equal(g.engine.auto_adapt, true); assert.ok(g.requirements.devices.includes('desktop'));
    const md = engineMarkdown(e, 'https://hearthcade.com');
    for (const b of e.bridge) assert.ok(md.includes(b.path), `${e.id} ${b.path}`);
  }
  for (const id of ['unity', 'godot', 'cocos', 'construct', 'gamemaker', 'defold']) {
    const all = engineKit(id).bridge.map((b) => b.text).join('\n');
    for (const call of ['ready', 'save', 'unlock']) assert.match(all, new RegExp(call, 'i'), `${id} ${call}`);
  }
  assert.match(engineKit('unity').bridge[0].text, /mergeInto\(LibraryManager\.library/);
  assert.match(engineKit('unity').bridge.find((b) => b.path.startsWith('Assets/WebGLTemplates/')).text, /createUnityInstance\(.*GCP\.progress/s, 'a full-window Unity template that reports loading');
  assert.match(engineKit('godot').bridge[0].text, /JavaScriptBridge\.create_callback/);
  assert.equal(engineKit('unreal'), null);
  const tools = readFileSync(new URL('../src/mcp/tools.ts', import.meta.url), 'utf8'), server = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8');
  assert.match(tools, /name: 'engine_kit'/); assert.match(server, /gcp:\/\/engines\//);
});

test('the console upload takes the folder that holds index.html, whatever it was zipped in', async () => {
  const { rootFiles } = await import('../web/src/upload-files.ts');
  const f = (...paths) => paths.map((path) => ({ path }));
  assert.deepEqual(rootFiles(f('MyGame/index.html', 'MyGame/Build/a.wasm.br', 'MyGame/.DS_Store', '__MACOSX/MyGame/._index.html', 'readme.txt')), { root: 'MyGame/', files: f('index.html', 'Build/a.wasm.br') });
  assert.deepEqual(rootFiles(f('index.html', 'js/game.js', 'docs/index.html')).root, '');
  assert.equal(rootFiles(f('Build/a.wasm')), null);
  assert.equal(rootFiles(f('index.htm', 'game.js')), null);   // the platform serves index.html: say so here, not after the upload
  // a zip is unpacked in the page's memory: leftovers are never unpacked, and there is a size it stops at
  const { zipFilter, byPlanPath } = await import('../web/src/upload-files.ts');
  const { zipSync, unzipSync } = await import('fflate');
  const zipped = zipSync({ 'MyGame/index.html': new Uint8Array(10), 'MyGame/node_modules/x/big.js': new Uint8Array(5000), '__MACOSX/._x': new Uint8Array(3), 'MyGame/Build/': new Uint8Array(0), 'MyGame/Build/a.data': new Uint8Array(2000) });
  assert.deepEqual(Object.keys(unzipSync(zipped, { filter: zipFilter() })).sort(), ['MyGame/Build/a.data', 'MyGame/index.html']);
  assert.throws(() => unzipSync(zipped, { filter: zipFilter(1500) }), /too_large/);
  // the plan names a file as the manifest spelled it or composed: found either way
  const nfd = 'img/café.png'.normalize('NFD'), find = byPlanPath([{ path: nfd }, { path: 'index.html' }]);
  assert.equal(find(nfd).path, nfd); assert.equal(find(nfd.normalize('NFC')).path, nfd); assert.equal(find('nope.js'), undefined);
  const src = readFileSync(new URL('../src/console-deploy.ts', import.meta.url), 'utf8');
  assert.match(src, /checkProject\(env, p, origin, p\.id\)/); assert.match(src, /enqueue\(env, \{ kind: 'preview'/);
  assert.match(readApiSources(), /api\.post\('\/console\/projects\/:id\/upload-url'/);
});

// The hearthcade CLI (web/public/cli/hearthcade.mjs) against a stand-in server: the device sign-in, the MCP tools, and
// the real folder sync (planSync / putStream / commitSync) behind /api/upload.
test('the hearthcade CLI signs in, syncs only what changed, deploys, waits for the check and publishes', async () => {
  const { createServer } = await import('node:http');
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync: has } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { planSync, putStream, commitSync } = await import('../src/upload-sync.ts');
  const { env, p } = await project();
  const kit = await import('../src/engine-kit.js');
  const calls = [], tokenPolls = { n: 0 };
  let verification = 'passed', access = 'a1';
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks), url = new URL(req.url, 'http://x'), o = `http://127.0.0.1:${server.address().port}`;
    const send = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    try {
      if (url.pathname === '/oauth/device') return send(200, { device_code: 'dc', user_code: 'BCDF-GHJK', verification_uri_complete: `${o}/device?code=BCDF-GHJK`, interval: 0.01, expires_in: 60 });
      if (url.pathname === '/oauth/token') {
        const f = new URLSearchParams(body.toString());
        if (f.get('grant_type') === 'refresh_token') { calls.push('refresh:' + f.get('refresh_token')); access = 'a2'; return send(200, { access_token: access, refresh_token: 'r2', expires_in: 3600 }); }
        return ++tokenPolls.n < 2 ? send(400, { error: 'authorization_pending' }) : send(200, { access_token: access, refresh_token: 'r1', client_id: 'c1', expires_in: 3600 });
      }
      if (url.pathname === '/mcp') {
        if (req.headers.authorization !== `Bearer ${access}`) return send(401, { error: 'invalid_token' });
        const { id, params } = JSON.parse(body.toString()), a = params.arguments;
        calls.push(params.name);
        const out = {
          create_upload_url: () => ({ sync_url: { plan: `${o}/api/upload/T/plan`, commit: `${o}/api/upload/T/commit` } }),
          deploy_preview: () => ({ deployed: true, version: 1, verification: 'running', warnings: [] }),
          list_versions: () => ({ version: a.version, verification, report: { summary: verification === 'passed' ? 'Boots and plays' : 'Nothing drawn', checks: [{ ok: verification === 'passed', label: 'Renders', hint: 'Draw something' }] }, preview_page: `${o}/console/projects/p1` }),
          publish: () => ({ live: true, version: a.version, game_page: `${o}/g/p1` }),
          list_projects: () => ({ project: 'p1', slug: 'p1', title: 'P' }),
          engine_kit: () => { const e = kit.engineKit(a.engine); return a.action === 'guide' ? { markdown: kit.engineMarkdown(e) } : { files: [{ path: 'gcp.json (in the export folder, next to index.html)', text: e.gcp_json }, ...e.bridge, ...(e.plugin ? e.plugin.files : [])], ...(e.plugin ? { editor_plugin: { how: e.plugin.how } } : {}) }; },
        }[params.name];
        return send(200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out()) }], isError: false } });
      }
      const m = url.pathname.match(/^\/api\/upload\/T(\/plan|\/commit)?$/);
      if (m?.[1] === '/plan') { const j = JSON.parse(body.toString()); return send(200, await planSync(env, p, 'p1', j.files, j.clean)); }
      if (m?.[1] === '/commit') { const j = JSON.parse(body.toString()); return send(200, await commitSync(env, 'p1', j.files, j.clean)); }
      if (m && req.method === 'PUT') { await putStream(env, p, 'p1', url.searchParams.get('path'), new Request('https://x/', { method: 'PUT', body, headers: { 'content-length': String(body.byteLength) }, duplex: 'half' }), url.searchParams.get('sha')); return send(200, { ok: true }); }
      send(404, {});
    } catch (e) { send(400, { error: String(e.message) }); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = mkdtempSync(join(tmpdir(), 'hc-home-')), work = mkdtempSync(join(tmpdir(), 'hc-work-')), build = join(work, 'build', 'web');
  mkdirSync(join(build, '.git'), { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><canvas></canvas><script src="index.js"></script>');
  writeFileSync(join(build, 'index.js'), 'GCP.ready()');
  writeFileSync(join(build, '.git', 'HEAD'), 'ref');
  // a name as a Mac's file system spells it (decomposed): the upload stores it composed and the CLI still finds its file
  writeFileSync(join(build, 'café.png'.normalize('NFD')), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const was = { cwd: process.cwd(), log: console.log, err: console.error }, printed = [];
  Object.assign(process.env, { HEARTHCADE_URL: `http://127.0.0.1:${server.address().port}`, HEARTHCADE_HOME: home });
  console.log = console.error = (...x) => printed.push(x.join(' '));
  try {
    const cli = await import('../web/public/cli/hearthcade.mjs');
    process.chdir(work);
    assert.equal(await cli.main(['login']), 0);
    assert.ok(has(join(home, 'auth.json')), 'the sign-in is saved for this computer');
    if (process.platform !== 'win32') assert.equal((await import('node:fs')).statSync(join(home, 'auth.json')).mode & 0o777, 0o600, 'readable by this user only');
    // signing in again over a file another program left readable tightens it
    (await import('node:fs')).chmodSync(join(home, 'auth.json'), 0o644); tokenPolls.n = 0;
    assert.equal(await cli.main(['login']), 0);
    if (process.platform !== 'win32') assert.equal((await import('node:fs')).statSync(join(home, 'auth.json')).mode & 0o777, 0o600);
    assert.equal(await cli.main(['deploy', 'build/web', '--project', 'p1', '--publish']), 0, printed.join('\n'));
    assert.deepEqual(calls, ['create_upload_url', 'deploy_preview', 'list_versions', 'publish']);
    assert.deepEqual((await env.DB.prepare('SELECT path FROM files ORDER BY path').all()).results.map((r) => r.path), ['café.png'.normalize('NFC'), 'index.html', 'index.js'], 'dot folders stay home');
    assert.ok(printed.some((l) => /is live: .*\/g\/p1/.test(l)));
    // a second deploy sends nothing unchanged, and a failed check fails the command with the fix
    printed.length = 0; calls.length = 0; verification = 'failed';
    assert.equal(await cli.main(['deploy', 'build/web', '--project', 'p1', '--publish']), 1);
    assert.ok(printed.some((l) => /0 to upload/.test(l)), printed.join('\n'));
    assert.ok(printed.some((l) => /fix: Draw something/.test(l)));
    assert.ok(!calls.includes('publish'), 'a failed version is never published');
    // CI: the secret from login --ci is refreshed each run and never written anywhere
    const secret = cli.encodeCiAuth({ origin: process.env.HEARTHCADE_URL, client_id: 'c1', refresh_token: 'rci' });
    process.env.HEARTHCADE_AUTH = secret; verification = 'passed'; calls.length = 0;
    assert.equal(await cli.main(['deploy', 'build/web', '--project', 'p1']), 0, printed.join('\n'));
    assert.equal(calls[0], 'refresh:rci');
    assert.equal(cli.decodeCiAuth(secret).refresh_token, 'rci');
    assert.throws(() => cli.decodeCiAuth('nonsense'), /login --ci/);
    // init for an engine with an editor plugin: the bridge, the plugin, a copy of the CLI for it, and gcp.json kept
    // beside hearthcade.json until there is an export; deploy then finds everything from hearthcade.json alone
    delete process.env.HEARTHCADE_AUTH;
    const proj = mkdtempSync(join(tmpdir(), 'hc-godot-'));
    process.chdir(proj);
    assert.equal(await cli.main(['init', '--engine', 'godot', '--project', 'p1']), 0, printed.join('\n'));
    for (const f of ['hearthcade.json', 'hearthcade.gd', 'addons/hearthcade/plugin.cfg', 'addons/hearthcade/plugin.gd', 'addons/hearthcade/export_plugin.gd', '.hearthcade/hearthcade.mjs', '.hearthcade/gcp.json']) assert.ok(has(join(proj, f)), f);
    assert.deepEqual(JSON.parse(readFileSync(join(proj, 'hearthcade.json'), 'utf8')), { project: 'p1', engine: 'godot', build: 'build/web' });
    mkdirSync(join(proj, 'build', 'web'), { recursive: true });
    writeFileSync(join(proj, 'build', 'web', 'index.html'), '<!doctype html><canvas></canvas>');
    process.chdir(tmpdir());
    assert.equal(await cli.main(['deploy', '--config', join(proj, 'hearthcade.json')]), 0, printed.join('\n'));
    assert.deepEqual((await env.DB.prepare('SELECT path FROM files ORDER BY path').all()).results.map((r) => r.path), ['gcp.json', 'index.html'], 'the kept gcp.json goes up with the export');
    process.chdir(work);
    // a folder without index.html at its top is refused before anything is sent
    assert.equal(await cli.main(['deploy', 'build', '--project', 'p1']), 1);
    assert.ok(printed.some((l) => /no index\.html at its top/.test(l)));
  } finally {
    process.chdir(was.cwd); console.log = was.log; console.error = was.err;
    for (const k of ['HEARTHCADE_URL', 'HEARTHCADE_HOME', 'HEARTHCADE_AUTH']) delete process.env[k];
    server.close();
  }
});

test('the CLI opens only its own server\'s sign-in page, never through a shell, and writes only inside the project', async () => {
  const cli = await import('../web/public/cli/hearthcade.mjs');
  const link = 'https://hearthcade.com/device?code=BCDF-GHJK&x=1';
  assert.deepEqual(cli.browserCommand(link, 'win32', 'https://hearthcade.com'), ['rundll32', ['url.dll,FileProtocolHandler', link]]);   // no "cmd /c start": an & would start another command
  assert.deepEqual(cli.browserCommand(link, 'darwin', 'https://hearthcade.com'), ['open', [link]]);
  assert.deepEqual(cli.browserCommand(link, 'linux', 'https://hearthcade.com')[0], 'xdg-open');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'https://elsewhere.example/device', 'calc.exe', '-a Calculator', ''])
    assert.equal(cli.browserCommand(bad, 'win32', 'https://hearthcade.com'), null, bad);
  // the files init writes come from the server: a path that leads out of the project folder is skipped
  const root = process.platform === 'win32' ? 'C:\\work\\game' : '/work/game';
  for (const ok of ['hearthcade.gd', 'addons/hearthcade/plugin.gd', 'Assets/Editor/HearthCadeWindow.cs', 'a/../b.js']) assert.equal(cli.insideFolder(ok, root), true, ok);
  for (const bad of ['../outside.js', 'a/../../outside.js', '/etc/cron.d/x', 'C:\\Windows\\x.js', '', '.']) assert.equal(cli.insideFolder(bad, root), false, bad);
  // a sign-in is for one server: HEARTHCADE_URL pointing at another is said, not papered over
  const auth = { origin: 'https://hearthcade.com', client_id: 'c', refresh_token: 'r' };
  assert.equal(cli.checkServer(auth, undefined), auth);
  assert.equal(cli.checkServer(auth, 'https://hearthcade.com/'), auth);
  assert.throws(() => cli.checkServer(auth, 'https://staging.example'), /signed in for https:\/\/hearthcade\.com, but HEARTHCADE_URL is https:\/\/staging\.example/);
  assert.throws(() => cli.checkServer({ ...auth, ci: true }, 'https://staging.example'), /HEARTHCADE_AUTH is for/);
  // the folder sync never prints the upload URL's token
  const sync = readFileSync(new URL('../web/public/cli/sync.mjs', import.meta.url), 'utf8');
  assert.match(sync, /replace\(\/\\\/api\\\/upload\\\/\[\^\/\]\+\/, '\/api\/upload\/…'\)/);
});

test('the CLI reads flags the way its help says, and knows where each engine exports', async () => {
  const { parseArgs, BUILD_DIRS, reportLines } = await import('../web/public/cli/hearthcade.mjs');
  assert.deepEqual(parseArgs(['deploy', 'out', '--publish', '--note', 'hi', '--project=p1']), { _: ['deploy', 'out'], publish: true, note: 'hi', project: 'p1' });
  assert.deepEqual(parseArgs(['deploy', '--publish', 'out']), { _: ['deploy', 'out'], publish: true });
  const { ENGINE_KIT } = await import('../src/engine-kit.js');
  assert.deepEqual(Object.keys(BUILD_DIRS).sort(), ENGINE_KIT.map((e) => e.id).sort(), 'one default export folder per engine in the kit');
  // the Docs page and the engines guide name the same engines for init, and document every command and option
  const page = readFileSync(new URL('../web/src/pages/Docs.tsx', import.meta.url), 'utf8'), guide = readFileSync(new URL('../web/public/guides/engines.md', import.meta.url), 'utf8');
  assert.equal(/CLI_ENGINES = '([^']+)'/.exec(page)?.[1], Object.keys(BUILD_DIRS).join(', '), 'the Docs page lists the engines init takes');
  for (const id of ['engines', 'cli']) assert.match(page, new RegExp(`<section\\b[^>]*\\bid="${id}"`), `the Docs page has a ${id} section`);
  const ref = guide.slice(guide.indexOf('## The command line'));
  assert.ok(ref.length > 1000, 'the engines guide has the command line reference');
  for (const e of Object.keys(BUILD_DIRS)) assert.ok(ref.includes('`' + e + '`'), `the reference names the engine ${e}`);
  for (const [e, dir] of Object.entries(BUILD_DIRS)) assert.ok(ref.includes('`' + dir + '`'), `the reference names ${e}'s export folder ${dir}`);
  for (const w of ['login', 'login --ci', 'init', 'deploy [folder]', 'deploy --publish', 'status', 'logout', '--engine <id>', '--project <id or slug>', '--title <text>', '--build <folder>', '--note <text>', '--publish', '--patch-notes <text>', '--no-wait', '--keep', '--config <file>', '--force', '--open', 'HEARTHCADE_AUTH', 'HEARTHCADE_PROJECT', 'HEARTHCADE_HOME', 'HEARTHCADE_NODE', 'hearthcade.json']) {
    assert.ok(ref.includes(w), `the reference documents ${w}`);
    if (!w.startsWith('--')) assert.ok(page.includes(w.split(' <')[0]) || /HOME|NODE/.test(w), `the Docs page mentions ${w}`);
  }
  const listed = JSON.parse(readFileSync(new URL('../web/public/guides/index.json', import.meta.url), 'utf8')).guides.map((g) => g.topic);
  assert.ok(listed.includes('engines'), 'the engines guide is in the guide list');
  const { GUIDES } = await import('../src/seo.ts');
  assert.ok(GUIDES.some(([f]) => f === 'engines.md'), 'the engines guide is in llms.txt and the sitemap');
  assert.match(reportLines({ version: 3, verification: 'failed', report: { summary: 'x', checks: [{ ok: false, label: 'Boots', hint: 'h' }] } }).join('\n'), /Version 3: verification failed: x\n {2}failed {2}Boots\n.*fix: h/);
  const yml = readFileSync(new URL('../web/public/cli/github-action.yml', import.meta.url), 'utf8');
  assert.match(yml, /secrets\.HEARTHCADE_AUTH/); assert.match(yml, /hearthcade\.mjs" deploy/);
});

// Phase 3: the editor plugins and the long-tail bridges (src/engine-plugins.js).
test('the editor plugins hang together: their files point at each other and call the CLI with flags it knows', async () => {
  const { engineKit } = await import('../src/engine-kit.js');
  const { parseArgs } = await import('../web/public/cli/hearthcade.mjs');
  const godot = engineKit('godot').plugin, files = Object.fromEntries(godot.files.map((f) => [f.path, f.text]));
  assert.match(files['addons/hearthcade/plugin.cfg'], /script="plugin\.gd"/);
  assert.match(files['addons/hearthcade/plugin.gd'], /preload\("res:\/\/addons\/hearthcade\/export_plugin\.gd"\)/);
  assert.match(files['addons/hearthcade/export_plugin.gd'], /func _export_begin\(features: PackedStringArray, is_debug: bool, path: String, flags: int\)/);
  assert.doesNotMatch(files['addons/hearthcade/export_plugin.gd'], /var plugin: EditorPlugin/, 'an untyped plugin, so its own methods can be called');
  for (const id of ['godot', 'unity', 'cocos']) {
    const all = engineKit(id).plugin.files.map((f) => f.text).join('\n');
    assert.match(all, /\.hearthcade/, `${id}: runs the CLI init put in .hearthcade/`);
    assert.match(all, /--config/, `${id}: tells the CLI where hearthcade.json is`);
    assert.match(all, /HEARTHCADE_NODE/, `${id}: node can be named when the editor has no PATH to it`);
  }
  // every flag a plugin passes is one the CLI reads
  const f = parseArgs(['deploy', '/x/build/web', '--project', 'p1', '--config', '/x/hearthcade.json', '--note', 'Built', '--publish']);
  assert.deepEqual(f, { _: ['deploy', '/x/build/web'], project: 'p1', config: '/x/hearthcade.json', note: 'Built', publish: true });
  assert.deepEqual(parseArgs(['login', '--open']), { _: ['login'], open: true });
  // Cocos: the package names its builder, the builder its hooks, and the hooks deploy result.dest after a web build
  const cocos = Object.fromEntries(engineKit('cocos').plugin.files.map((x) => [x.path, x.text]));
  const pkg = JSON.parse(cocos['extensions/hearthcade/package.json']);
  assert.equal(pkg.contributions.builder, './builder.js'); assert.equal(pkg.main, './main.js');
  const load = (text, extra = {}) => { const module = { exports: {} }; new Function('module', 'exports', 'require', ...Object.keys(extra), text)(module, module.exports, (await0) => extra.req(await0), ...Object.values(extra)); return module.exports; };
  const builder = load(cocos['extensions/hearthcade/builder.js']);
  assert.deepEqual(Object.keys(builder.configs), ['web-mobile', 'web-desktop']);
  assert.equal(builder.configs['web-mobile'].hooks, './hooks.js');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'hc-cocos-'));
  mkdirSync(join(root, '.hearthcade')); writeFileSync(join(root, '.hearthcade', 'hearthcade.mjs'), ''); writeFileSync(join(root, 'hearthcade.json'), '{"project":"p9"}');
  const spawned = [], fake = { on() { return fake; }, stdout: { on() {} }, stderr: { on() {} } };
  const real = { fs: await import('node:fs'), path: await import('node:path') };
  const hooks = load(cocos['extensions/hearthcade/hooks.js'], { Editor: { Project: { path: root } }, req: (m) => (m === 'child_process' ? { spawn: (cmd, args) => { spawned.push(args); return fake; } } : real[m]) });
  const was = console.log; console.log = () => {};
  try {
    await hooks.onAfterBuild({ packages: { hearthcade: { deploy: true, publish: true } } }, { dest: '/b/web-mobile' });
    await hooks.onAfterBuild({ packages: { hearthcade: { deploy: false } } }, { dest: '/b/web-mobile' });
  } finally { console.log = was; }
  assert.equal(spawned.length, 1, 'only when Deploy to HearthCade is on');
  assert.deepEqual(spawned[0].slice(1, 4), ['deploy', '/b/web-mobile', '--project']);
  assert.equal(spawned[0][4], 'p9'); assert.ok(spawned[0].includes('--publish'));
});

test('the RPG Maker MZ plugin keeps saves on the account, lists them on another device, and starts the game once', async () => {
  const { engineKit } = await import('../src/engine-kit.js');
  const text = engineKit('rpgmaker').bridge.find((b) => b.path === 'js/plugins/HearthCade.js').text;
  assert.match(text, /@target MZ/);
  const cloud = new Map([['rmmz:index', ['file2']], ['rmmz:file2', 'ZIP2']]), sent = [], local = new Map();
  const GCP = {
    save: { get: async (k) => cloud.get(k) ?? null, set: async (k, v) => { cloud.set(k, v); return true; }, remove: async (k) => { cloud.delete(k); return true; } },
    leaderboard: { submit: (...a) => sent.push(['submit', ...a]) }, achievements: { unlock: (id) => sent.push(['unlock', id]) }, ready: () => sent.push(['ready']),
  };
  const StorageManager = {
    saveZip: async (n, z) => { local.set(n, z); }, loadZip: async (n) => (local.has(n) ? local.get(n) : null),
    exists: (n) => local.has(n), remove: (n) => { local.delete(n); },
  };
  const scene = () => { const S = function () {}; S.prototype.start = function () {}; S.prototype.isReady = () => true; return S; };
  const Scene_Boot = scene(), Scene_Title = scene(), Scene_Map = scene(), commands = {};
  const PluginManager = { registerCommand: (p, n, fn) => { commands[n] = fn; } }, $gameVariables = { value: (id) => (id === 3 ? 1200 : 0) };
  new Function('window', 'StorageManager', 'Scene_Boot', 'Scene_Title', 'Scene_Map', 'PluginManager', '$gameVariables', text)({ GCP }, StorageManager, Scene_Boot, Scene_Title, Scene_Map, PluginManager, $gameVariables);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(new Scene_Boot().isReady(), true, 'boot goes on once the save index is in');
  assert.equal(StorageManager.exists('file2'), true, 'a save made on another device is listed');
  assert.equal(await StorageManager.loadZip('file2'), 'ZIP2', '...and loads from the account');
  await StorageManager.saveZip('file1', 'ZIP1');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(local.get('file1'), 'ZIP1'); assert.equal(cloud.get('rmmz:file1'), 'ZIP1');
  assert.deepEqual(cloud.get('rmmz:index').sort(), ['file1', 'file2']);
  new Scene_Title().start(); new Scene_Map().start();
  commands.submitScore({ board: 'main', variableId: '3', lowerIsBetter: 'false' }); commands.unlock({ id: 'boss' });
  assert.deepEqual(sent, [['ready'], ['submit', 'main', 1200, 'desc'], ['unlock', 'boss']]);
  StorageManager.remove('file2');
  assert.equal(cloud.has('rmmz:file2'), false);
});

test('the long-tail bridges parse, and each engine without one before has one now', async () => {
  const { engineKit } = await import('../src/engine-kit.js');
  const { transformSync } = await import('esbuild');
  for (const id of ['rpgmaker', 'playcanvas', 'laya', 'gdevelop', 'emscripten', 'bevy']) assert.ok(engineKit(id).bridge.length, id);
  new Function('pc', 'window', engineKit('playcanvas').bridge[0].text)({ createScript: () => function () {} }, {});
  new Function('runtimeScene', 'window', engineKit('gdevelop').bridge[0].text)({}, {});
  transformSync(engineKit('laya').bridge[0].text, { loader: 'ts' });
  assert.match(engineKit('emscripten').bridge[0].text, /EM_ASYNC_JS\(char \*, hc_load/);
  assert.match(engineKit('bevy').bridge[0].text, /#\[wasm_bindgen\(inline_js/);
  assert.match(engineKit('defold').bridge[0].text, /function M\.result\(key\)/, 'Defold can load saves too');
  const { engineMarkdown } = await import('../src/engine-kit.js');
  assert.match(engineMarkdown(engineKit('godot')), /## Publish from the editor[\s\S]*init --engine godot/);
  assert.doesNotMatch(engineMarkdown(engineKit('playcanvas')), /## Publish from the editor/);
});

// ---- Item 2 regressions: incomplete clean commit preserves workspace & quota, two-tab revision concurrency, over-quota recovery ----

test('Item 2: incomplete clean commit keeps previous workspace files and upload quota; re-uploading missing file completes idempotently', async () => {
  const { Hono } = await import('hono');
  const { AppError } = await import('../src/env.ts');
  const { upload } = await import('../src/routes/upload.ts');
  const { putFile, readFile } = await import('../src/projects.ts');
  const { sha256 } = await import('../src/util.ts');
  const { env, p } = await project();
  const app = new Hono();
  app.onError((e, c) => e instanceof AppError ? c.json({ error: e.message, code: e.code }, e.status) : c.json({ error: String(e) }, 500));
  app.route('/', upload);
  const oldBytes = new TextEncoder().encode('console.log("old-v1");');
  await putFile(env, p, 'old.js', oldBytes, true, 'p1');

  const tok = 'tok-incomplete-1';
  env.DB.sql.prepare("INSERT INTO uploads (token_hash, project_id, user_id, expires_at, ws) VALUES (?, 'p1', 'u1', ?, NULL)").run(await sha256(tok), Date.now() + 600000);
  const html = new TextEncoder().encode('<!doctype html><canvas></canvas>');
  const manifest = [{ path: 'index.html', size: html.byteLength, sha: shaHex(html) }];

  // 1. Plan clean sync replacing old.js with index.html
  const planRes = await app.fetch(new Request(`https://x/${tok}/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manifest, clean: true }) }), env);
  assert.equal(planRes.status, 200);
  const planBody = await planRes.json();
  assert.deepEqual(planBody.upload, ['index.html']);
  assert.deepEqual(planBody.delete, ['old.js']);

  // 2. Commit BEFORE index.html arrives: must report incomplete, delete NOTHING, and keep pending plan quota intact!
  const badCommitRes = await app.fetch(new Request(`https://x/${tok}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manifest, clean: true }) }), env);
  assert.equal(badCommitRes.status, 200);
  const badCommit = await badCommitRes.json();
  assert.equal(badCommit.complete, false);
  assert.deepEqual(badCommit.missing, ['index.html']);
  assert.deepEqual(badCommit.removed, [], 'incomplete clean commit must NOT delete old.js');
  const oldStillThere = await readFile(env, 'p1', 'old.js');
  assert.deepEqual(oldStillThere.bytes, oldBytes, 'old.js stays readable in workspace');
  const quotaAfterFail = env.DB.sql.prepare('SELECT plan_bytes, plan_files, plan_rev FROM uploads WHERE token_hash = ?').get(await sha256(tok));
  assert.equal(quotaAfterFail.plan_bytes, oldBytes.byteLength, 'plan_bytes preserved after incomplete commit');
  assert.equal(quotaAfterFail.plan_files, 1, 'plan_files preserved after incomplete commit');

  // 3. Now PUT missing index.html and commit again -> succeeds and removes old.js
  const putRes = await app.fetch(new Request(`https://x/${tok}?path=index.html&sha=${shaHex(html)}`, { method: 'PUT', headers: { 'content-length': String(html.byteLength) }, body: html }), env);
  assert.equal(putRes.status, 200);
  const okCommitRes = await app.fetch(new Request(`https://x/${tok}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manifest, clean: true }) }), env);
  assert.equal(okCommitRes.status, 200);
  const okCommit = await okCommitRes.json();
  assert.equal(okCommit.complete, true);
  assert.deepEqual(okCommit.removed, ['old.js']);

  // 4. Repeating the same commit idempotently returns complete without error
  const repeatRes = await app.fetch(new Request(`https://x/${tok}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manifest, clean: true }) }), env);
  assert.equal(repeatRes.status, 200);
  const repeat = await repeatRes.json();
  assert.equal(repeat.complete, true);
  assert.deepEqual(repeat.missing, []);
  assert.deepEqual(repeat.removed, []);
});

test('Item 2: two tabs interleaving plan/PUT/commit cannot let stale plan overwrite or delete newer committed build', async () => {
  const { Hono } = await import('hono');
  const { AppError } = await import('../src/env.ts');
  const { upload } = await import('../src/routes/upload.ts');
  const { readFile } = await import('../src/projects.ts');
  const { sha256 } = await import('../src/util.ts');
  const { env } = await project();
  const app = new Hono();
  app.onError((e, c) => e instanceof AppError ? c.json({ error: e.message, code: e.code }, e.status) : c.json({ error: String(e) }, 500));
  app.route('/', upload);

  const tokA = 'tok-tab-a', tokB = 'tok-tab-b';
  env.DB.sql.prepare("INSERT INTO uploads (token_hash, project_id, user_id, expires_at, ws) VALUES (?, 'p1', 'u1', ?, NULL)").run(await sha256(tokA), Date.now() + 600000);
  env.DB.sql.prepare("INSERT INTO uploads (token_hash, project_id, user_id, expires_at, ws) VALUES (?, 'p1', 'u1', ?, NULL)").run(await sha256(tokB), Date.now() + 600000);

  const sharedHtml = new TextEncoder().encode('<!doctype html><canvas id="shared"></canvas>');
  const aJs = new TextEncoder().encode('console.log("tab-a");');
  const bJs = new TextEncoder().encode('console.log("tab-b");');
  const manA = [{ path: 'index.html', size: sharedHtml.byteLength, sha: shaHex(sharedHtml) }, { path: 'a.js', size: aJs.byteLength, sha: shaHex(aJs) }];
  const manB = [{ path: 'index.html', size: sharedHtml.byteLength, sha: shaHex(sharedHtml) }, { path: 'b.js', size: bJs.byteLength, sha: shaHex(bJs) }];

  // Both tabs plan against revision 0
  const planA = await (await app.fetch(new Request(`https://x/${tokA}/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manA, clean: true }) }), env)).json();
  const planB = await (await app.fetch(new Request(`https://x/${tokB}/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manB, clean: true }) }), env)).json();
  assert.equal(planA.revision, 0);
  assert.equal(planB.revision, 0);

  // Tab B uploads and commits first -> revision becomes 1
  assert.equal((await app.fetch(new Request(`https://x/${tokB}?path=index.html&sha=${shaHex(sharedHtml)}`, { method: 'PUT', headers: { 'content-length': String(sharedHtml.byteLength) }, body: sharedHtml }), env)).status, 200);
  assert.equal((await app.fetch(new Request(`https://x/${tokB}?path=b.js&sha=${shaHex(bJs)}`, { method: 'PUT', headers: { 'content-length': String(bJs.byteLength) }, body: bJs }), env)).status, 200);
  const commitB = await (await app.fetch(new Request(`https://x/${tokB}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manB, clean: true }) }), env)).json();
  assert.equal(commitB.complete, true);
  assert.equal(commitB.revision, 1);

  // Tab A's stale PUT and stale commit are rejected with 409 stale_plan; Tab B's files stay untouched and readable!
  const stalePut = await app.fetch(new Request(`https://x/${tokA}?path=a.js&sha=${shaHex(aJs)}`, { method: 'PUT', headers: { 'content-length': String(aJs.byteLength) }, body: aJs }), env);
  assert.equal(stalePut.status, 409);
  assert.equal((await stalePut.json()).code, 'stale_plan');

  const staleCommit = await app.fetch(new Request(`https://x/${tokA}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files: manA, clean: true }) }), env);
  assert.equal(staleCommit.status, 409);
  assert.equal((await staleCommit.json()).code, 'stale_plan');

  assert.deepEqual((await readFile(env, 'p1', 'b.js')).bytes, bJs, 'Tab B committed file remains readable');
  assert.deepEqual((await readFile(env, 'p1', 'index.html')).bytes, sharedHtml);
});

test('Item 2: over-quota plan distinguishes sufficient temporary headroom from required pre-clear', async () => {
  const { planSync, putStream, clearForPlan, STREAM_FROM } = await import('../src/upload-sync.ts');
  const { env } = await project();
  // Budget 10 MB -> temporary headroom ceiling up to 20 MB
  env.DB.sql.prepare("UPDATE projects SET storage_bytes = ? WHERE id = 'p1'").run(STREAM_FROM * 2.5);
  const { getProject } = await import('../src/projects.ts');
  const game = await getProject(env, 'p1');
  const blob = (n, mult) => { const b = new Uint8Array(STREAM_FROM * mult).fill(n); b.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]); return b; };
  const put = (path, bytes, pending) => putStream(env, game, 'p1', path, new Request('https://x/', { method: 'PUT', body: bytes, headers: { 'content-length': String(bytes.byteLength) }, duplex: 'half' }), shaHex(bytes), pending);

  // Put workspace over 10 MB budget (12 MB total = 6 MB + 6 MB from an unfinished sync)
  const b1 = blob(1, 1.5), b2 = blob(2, 1.5);
  await put('old1.wasm', b1);
  await put('old2.wasm', b2, { bytes: b1.byteLength, files: 1 });

  // Small recovery build (4 MB): 12 + 4 = 16 MB <= 20 MB temp limit -> preclear_required is false, old files kept until commit!
  const small = blob(3, 1);
  const smallPlan = await planSync(env, game, 'p1', [{ path: 'recover.wasm', size: small.byteLength, sha: shaHex(small) }], true);
  assert.equal(smallPlan.over, true);
  assert.equal(smallPlan.temp_space.preclear_required, false);
  assert.equal(smallPlan.temp_space.temp_limit_bytes, STREAM_FROM * 5);
  assert.deepEqual(await clearForPlan(env, 'p1', smallPlan), [], 'no premature deletion when temp space fits');

  // Large recovery build (9 MB): 12 + 9 = 21 MB > 20 MB temp limit -> preclear_required is true, clearForPlan clears leftovers for recovery!
  const big = blob(4, 2.25);
  const bigPlan = await planSync(env, game, 'p1', [{ path: 'big.wasm', size: big.byteLength, sha: shaHex(big) }], true);
  assert.equal(bigPlan.over, true);
  assert.equal(bigPlan.temp_space.preclear_required, true);
  assert.deepEqual((await clearForPlan(env, 'p1', bigPlan)).sort(), ['old1.wasm', 'old2.wasm']);
});

test('a game page may be framed by the platform\'s Creator site too (the console and the Workbench preview), and no other', async () => {
  const parseCsp = (hdr) => {
    const out = new Map();
    for (const part of String(hdr || '').split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length) out.set(tokens[0].toLowerCase(), tokens.slice(1));
    }
    return out;
  };
  const page = '<!doctype html><html><head></head><body></body></html>';
  const split = await served({ 'index.html': page }, { FRAMERS: 'https://creator.hearthcade.com javascript:alert(1) https://creator.hearthcade.com' });
  const r = await split.get('index.html');
  const splitCsp = parseCsp(r.headers.get('content-security-policy'));
  assert.deepEqual(splitCsp.get('frame-ancestors'), ["'self'", 'https://hearthcade.com', 'https://creator.hearthcade.com']);
  assert.deepEqual(splitCsp.get('form-action'), ["'self'"]);
  assert.deepEqual(splitCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(splitCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(splitCsp.get('connect-src'), ["'self'", 'https://hearthcade.com', 'wss://hearthcade.com', 'blob:', 'data:']);
  for (const dir of ['default-src', 'script-src', 'worker-src', 'style-src', 'font-src', 'img-src', 'media-src']) {
    const vals = splitCsp.get(dir) || [];
    assert.ok(vals.includes("'self'") && vals.includes('https://hearthcade.com') && vals.includes('blob:') && vals.includes('data:'), `${dir}: ${vals.join(' ')}`);
  }
  assert.ok((splitCsp.get('script-src') || []).includes("'wasm-unsafe-eval'"));
  assert.match(await r.text(), /"sites":\["https:\/\/hearthcade\.com","https:\/\/creator\.hearthcade\.com"\]/, 'the SDK takes the console\'s requests from there too');
  const one = await (await served({ 'index.html': page })).get('index.html');
  const oneCsp = parseCsp(one.headers.get('content-security-policy'));
  assert.deepEqual(oneCsp.get('frame-ancestors'), ["'self'", 'https://hearthcade.com']);
  assert.deepEqual(oneCsp.get('form-action'), ["'self'"]);
  assert.deepEqual(oneCsp.get('object-src'), ["'none'"]);
  assert.deepEqual(oneCsp.get('base-uri'), ["'self'"]);
  assert.deepEqual(oneCsp.get('connect-src'), ["'self'", 'https://hearthcade.com', 'wss://hearthcade.com', 'blob:', 'data:']);
  // the bindings name the Creator site when the sites are split, nothing when they are not
  const { framerOrigins } = await import('../src/deploy.ts');
  assert.equal(framerOrigins({ PUBLIC_ORIGIN: 'https://hearthcade.com' }, 'https://hearthcade.com'), 'https://creator.hearthcade.com');
  assert.equal(framerOrigins({}, 'http://127.0.0.1:8787'), '');
  // the SDK answers the console (pictures, clips) from either site
  const sdk = readFileSync(new URL('../web/public/sdk/gcp.js', import.meta.url), 'utf8');
  assert.doesNotMatch(sdk, /e\.origin === platformOrigin/);
  assert.match(sdk, /platformOrigins = \[platformOrigin\]\.concat\(Array\.isArray\(cfg\.sites\)/);
});

test('debug source maps are named at deploy as kept from players; minifying is on by default, gcp.json publish.minify is read, and checked', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const html = '<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas><script type="module" src="main.js"></script>';
  const main = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();\n//# sourceMappingURL=main.js.map\n';
  const map = '{"version":3,"sources":["src/main.ts"],"sourcesContent":["secret"],"mappings":"AAAA"}';
  const a = await workspace({ 'index.html': html, 'main.js': main, 'main.js.map': map, 'level1.map': 'tiles', 'gcp.json': '{"publish":{"minify":true}}' });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(r.errors.map((e) => e.message), []);
  const w = r.warnings.find((x) => /debug source map/.test(x.message));
  assert.ok(w && /main\.js\.map/.test(w.message) && !/level1\.map/.test(w.message), w && w.message);
  assert.equal(r.manifest.minify, true);
  const b = await workspace({ 'index.html': html, 'main.js': main, 'gcp.json': '{"publish":{"minify":"yes"}}' });
  assert.ok((await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1')).errors.some((e) => /publish must be an object/.test(e.message)));
  const c = await workspace({ 'index.html': html, 'main.js': main });
  const rc = await checkProject(c.env, c.p, 'https://hearthcade.com', 'p1');
  // minifying is the default for a new version (audit 2026-12-06 F-04); "minify": false turns it off
  assert.equal(rc.manifest.minify, true); assert.ok(!rc.warnings.some((x) => /debug source map/.test(x.message)));
  const d = await workspace({ 'index.html': html, 'main.js': main, 'gcp.json': '{"publish":{"minify":false}}' });
  assert.equal((await checkProject(d.env, d.p, 'https://hearthcade.com', 'p1')).manifest.minify, false);
});

test('a source map under another name is found by its content at deploy and listed for the game host (F-05)', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const { gzipSync } = await import('node:zlib');
  const html = '<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas><script type="module" src="main.js"></script>';
  const main = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();\n';
  const map = JSON.stringify({ version: 3, sources: ['src/main.rs'], sourcesContent: ['fn main() {}'], names: [], mappings: 'AAAA' });
  const a = await workspace({ 'index.html': html, 'main.js': main, 'Build/game.wasm.map': map, 'dist/main.ts.map': ")]}'\n" + map, 'dist/app.bundle.map': map, 'dist/main.map.gz': gzipSync(map), 'levels/world.map': 'tiles 1 2 3', 'levels/data.map': '{"version":3,"tiles":[1,2]}' });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(r.errors.map((e) => e.message), []);
  assert.deepEqual([...r.manifest.debugMaps].sort(), ['Build/game.wasm.map', 'dist/app.bundle.map', 'dist/main.map.gz', 'dist/main.ts.map']);
  assert.ok(r.warnings.some((x) => /debug source map/.test(x.message) && /game\.wasm\.map/.test(x.message)));
});

test('inline source maps are named at deploy: cleaned for players, or to rebuild when an integrity hash pins the file', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const inline = '\n//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=\n';
  const html = '<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas><script type="module" src="main.js"></script><script src="lib.min.js" integrity="sha384-x"></script>';
  const main = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();' + inline;
  const a = await workspace({ 'index.html': html, 'main.js': main, 'lib.min.js': 'var l=1;' + inline });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  const stuck = r.warnings.find((x) => /byte for byte/.test(x.message) && /WITH an inline source map/.test(x.message)), cleaned = r.warnings.find((x) => /Players get it without it/.test(x.message));
  assert.ok(stuck && /lib\.min\.js/.test(stuck.message) && /Rebuild/.test(stuck.hint), JSON.stringify(r.warnings.map((x) => x.message)));
  assert.ok(cleaned && /main\.js/.test(cleaned.message) && !/lib\.min\.js/.test(cleaned.message));
  const c = await workspace({ 'index.html': html, 'main.js': main.replace(inline, ''), 'lib.min.js': 'var l=1;' });
  assert.ok(!(await checkProject(c.env, c.p, 'https://hearthcade.com', 'p1')).warnings.some((x) => /inline source map/.test(x.message)));
});

test('deploy_preview says what the build does: a line-end map is cleaned, a page\'s own inline map is found, one that cannot be taken out is to rebuild', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=';
  const html = `<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas><script type="module">addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();\n${map}\n</script><script src="tail.js"></script>`;
  const a = await workspace({ 'index.html': html, 'tail.js': `var t = 1; ${map}\n` });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  const cleaned = r.warnings.find((x) => /Players get them without it/.test(x.message));
  assert.ok(cleaned && /index\.html/.test(cleaned.message) && /tail\.js/.test(cleaned.message), JSON.stringify(r.warnings.map((x) => x.message)));
  assert.ok(!r.warnings.some((x) => /WITH an inline source map/.test(x.message)));
  const b = await workspace({ 'index.html': html.replace('<script src="tail.js">', '<script src="bad.js">'), 'bad.js': `var = ;\n${map}\n` });
  const rb = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(rb.warnings.some((x) => /WITH an inline source map/.test(x.message) && /bad\.js/.test(x.message)), JSON.stringify(rb.warnings.map((x) => x.message)));
});

test('the static check reads pages as the browser does: a > in a quoted attribute, data-src, and an inline module\'s map', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=';
  const html = `<!doctype html><meta name="viewport" content="width=device-width"><canvas title="score > 0"></canvas>
<script title="a > b" type="module" data-src="src/main.ts">addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();\n${map}\n</script>
<textarea><script>not code (</script></textarea>`;
  const a = await workspace({ 'index.html': html });
  const r = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(r.errors.map((e) => e.message), [], 'no false syntax error, no "Script not found" for data-src');
  assert.ok(r.warnings.some((x) => /inline source map/.test(x.message) && /index\.html/.test(x.message) && /Players get it without it/.test(x.message)), JSON.stringify(r.warnings.map((x) => x.message)));
});

test('the static check resolves against <base href> as the build does, and names maps it cannot keep from players', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const boot = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();';
  const map = '//# sourceMappingURL=data:application/json;base64,eyJzb3VyY2VzQ29udGVudCI6WyJ0eXBlIFQgPSAxIl19';
  const head = '<!doctype html><meta name="viewport" content="width=device-width">';
  // <base href="assets/">: main.js is assets/main.js, as in the browser
  const a = await workspace({ 'index.html': `${head}<base href="assets/"><link rel="stylesheet" href="s.css"><script src="main.js"></script>`, 'assets/main.js': boot, 'assets/s.css': 'b{}' });
  assert.deepEqual((await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1')).errors.map((e) => e.message), []);
  const miss = await workspace({ 'index.html': `${head}<base href="assets/"><script src="main.js"></script>`, 'main.js': boot });
  assert.ok((await checkProject(miss.env, miss.p, 'https://hearthcade.com', 'p1')).errors.some((e) => /Script not found: "main\.js" \(looked for assets\/main\.js\)/.test(e.message)));
  // a data: script and an iframe srcdoc that carry a map: named as reaching players
  const js = `${boot}\n${map}\n`;
  const b = await workspace({ 'index.html': `${head}<script src="data:text/javascript;base64,${Buffer.from(js).toString('base64')}"></script><iframe srcdoc="<script>1;&#10;${map}&#10;</script>"></iframe>` });
  const rb = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(rb.warnings.some((x) => /WITH an inline source map/.test(x.message) && /data: script/.test(x.message) && /srcdoc/.test(x.message)), JSON.stringify(rb.warnings.map((x) => x.message)));
  // a loader that sets integrity at run time: warned, with publish.keep as the fix
  const c = await workspace({ 'index.html': `${head}<script src="main.js"></script>`, 'main.js': `${boot} const s = document.createElement("script"); s.integrity = "sha384-x";\n${map}\n` });
  const rc = await checkProject(c.env, c.p, 'https://hearthcade.com', 'p1');
  assert.ok(rc.warnings.some((x) => /may set an integrity hash at run time/.test(x.message) && /publish/.test(x.hint)), JSON.stringify(rc.warnings.map((x) => x.message)));
  const d = await workspace({ 'index.html': `${head}<script src="main.js"></script>`, 'main.js': `${boot} const s = document.createElement("script"); s.integrity = "sha384-x";`, 'levels/1.js': 'var l1 = 1;', 'gcp.json': '{"publish":{"keep":["levels/*.js"]}}' });
  const rd = await checkProject(d.env, d.p, 'https://hearthcade.com', 'p1');
  assert.deepEqual(rd.manifest.keep, ['levels/*.js']);
  assert.ok(!rd.warnings.some((x) => /at run time/.test(x.message)));
  assert.ok(!rd.errors.some((x) => /publish\.keep/.test(x.message)));
  // a pattern that matches no file is a typo: refused, naming it, and the default protection stays
  const e = await workspace({ 'index.html': `${head}<script src="main.js"></script>`, 'main.js': `${boot} const s = document.createElement("script"); s.integrity = "sha384-x";`, 'levels/1.js': 'var l1 = 1;', 'gcp.json': '{"publish":{"keep":["levels/*.js","level/*.js"]}}' });
  const re = await checkProject(e.env, e.p, 'https://hearthcade.com', 'p1');
  assert.ok(re.errors.some((x) => /publish\.keep/.test(x.message) && /"level\/\*\.js"/.test(x.message) && !/"levels\/\*\.js"/.test(x.message)), JSON.stringify(re.errors));
  assert.ok(re.warnings.some((x) => /may set an integrity hash at run time/.test(x.message)));
});

test('the static check reports a page whose only map is in a data: script, and resolves an inline module against <base>', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const boot = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();';
  const head = '<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas>';
  const js = Buffer.from('var x = 1;\n//# sourceMappingURL=data:application/json;base64,eyJ9\n').toString('base64');
  const a = await workspace({ 'index.html': `${head}<script src="data:text/javascript;base64,${js}"></script><script src="main.js"></script>`, 'main.js': boot });
  const ra = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  assert.ok(ra.warnings.some((x) => /WITH an inline source map/.test(x.message) && /data: script/.test(x.message)), JSON.stringify(ra.warnings.map((x) => x.message)));
  const b = await workspace({ 'index.html': `${head}<base href="game/"><script type="module">import "./main.js";</script>`, 'game/main.js': boot });
  const rb = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(!rb.errors.some((x) => /Import not found/.test(x.message)), JSON.stringify(rb.errors));
  const c = await workspace({ 'index.html': `${head}<base href="game/"><script type="module">import "./main.js";</script>`, 'main.js': boot });
  const rc = await checkProject(c.env, c.p, 'https://hearthcade.com', 'p1');
  assert.ok(rc.errors.some((x) => /Import not found/.test(x.message) && /game\/main\.js/.test(x.message)), JSON.stringify(rc.errors));
});

test('the static check gives one answer per page (partly cleaned), and accepts keep by a compressed file\'s own name', async () => {
  const { checkProject } = await import('../src/projects.ts');
  const { gzipSync } = await import('node:zlib');
  const boot = 'addEventListener("keydown", () => {}); requestAnimationFrame(function f() { requestAnimationFrame(f); }); GCP.ready();';
  const head = '<!doctype html><meta name="viewport" content="width=device-width"><canvas></canvas>';
  const map = '\n//# sourceMappingURL=data:application/json;base64,eyJ9\n';
  const a = await workspace({ 'index.html': `${head}<script>${boot}${map}</script><iframe srcdoc="<script>var s = 1;${map}</script>"></iframe>` });
  const ra = await checkProject(a.env, a.p, 'https://hearthcade.com', 'p1');
  const msgs = ra.warnings.map((x) => x.message);
  assert.ok(msgs.some((m) => /index\.html \(partly cleaned/.test(m) && /srcdoc/.test(m)), JSON.stringify(msgs));
  assert.ok(!msgs.some((m) => /Players get it without it/.test(m)), JSON.stringify(msgs));
  const b = await workspace({ 'index.html': `${head}<script src="main.js"></script><script src="levels/first.js.gz"></script>`, 'main.js': boot, 'levels/first.js.gz': gzipSync('var l = 1;'), 'gcp.json': '{"publish":{"keep":["levels/first.js.gz"]}}' });
  const rb = await checkProject(b.env, b.p, 'https://hearthcade.com', 'p1');
  assert.ok(!rb.errors.some((x) => /publish\.keep/.test(x.message)), JSON.stringify(rb.errors));
});
