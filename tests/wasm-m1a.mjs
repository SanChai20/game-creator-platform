// M1-A PNG / Image Reference & Wasm Differential Parity Tests (SPEC.md §4 M1-A & §5).
// Runs cleanly against JS reference before M1-A lands; activates Wasm-vs-JS differential checks once
// compute/wasm/hc_compute_wasm.wasm and src/compute-client.js are present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { buildM1ACorpus, encodePng } from '../scripts/m1-corpus.mjs';
import { decodePng, imageMetrics, motionBetween } from '../src/craft-review.js';
import { flatPicture, followCells, noveltyCells, pixelChange, pngStats } from '../src/verify-core.js';
import { lookDistance, lookOf } from '../src/originality.js';
import { imageSize } from '../src/cover-spec.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM_PATH = join(ROOT, 'compute/wasm/hc_compute_wasm.wasm');
const CLIENT_PATH = join(ROOT, 'src/compute-client.js');

const corpus = buildM1ACorpus();

test('M1-A deterministic corpus: all 20 PNGs (incl. 1200x1600 Portrait) decode and satisfy reference invariants', () => {
  assert.equal(corpus.batch.length, 20);
  const decoded = corpus.batch.map((item) => {
    const img = decodePng(item.png);
    assert.ok(img, `${item.name} decoded`);
    assert.equal(img.w, item.width);
    assert.equal(img.h, item.height);
    assert.equal(img.bpp, item.bpp);
    assert.equal(img.px.length, item.width * item.height * item.bpp);
    return { item, img, metrics: imageMetrics(img), stats: pngStats(item.png), look: lookOf(img) };
  });

  // 00: flat sky
  const flat = decoded[0];
  assert.ok(flat.metrics.flat > 0.99);
  assert.equal(flat.metrics.detail, 0);
  assert.equal(flat.metrics.range, 0);
  assert.equal(flatPicture(flat.stats), true);

  // 01: PRNG noise
  const noise = decoded[1];
  assert.ok(noise.metrics.detail > 0.9);
  assert.equal(noise.metrics.flat, 0);
  assert.ok(noise.metrics.edges > 0.5);
  assert.equal(flatPicture(noise.stats), false);

  // 02: high-detail scene
  const detail = decoded[2];
  assert.ok(detail.metrics.hues >= 3);
  assert.ok(detail.metrics.detail > 0.05);
  assert.ok(detail.metrics.edges > 0.01);

  // 05: sparse Pong is NOT flat
  assert.equal(flatPicture(decoded[5].stats), false);
  assert.ok(decoded[5].stats.other >= 200);
  assert.ok(decoded[5].stats.colors >= 2);

  // 06 vs 07: motion pair
  const mot = motionBetween(decoded[6].img, decoded[7].img);
  assert.ok(mot > 0.01 && mot < 0.5, `motionBetween=${mot}`);
  assert.ok(pixelChange(decoded[6].img, decoded[7].img) > 0.005);

  // 18-19: 1200x1600 Portraits
  assert.equal(decoded[18].img.w, 1200);
  assert.equal(decoded[18].img.h, 1600);
  assert.equal(decoded[19].img.w, 1200);
  assert.equal(decoded[19].img.h, 1600);
  assert.match(decoded[18].look.dhash, /^[0-9a-f]{16}$/);
  assert.ok(decoded[18].look.palette.length >= 1 && decoded[18].look.palette.length <= 8);
  assert.equal(lookDistance(decoded[18].look, decoded[18].look), 0);
});

test('M1-A deterministic probe sequences & header imageSize invariants', () => {
  const novelty = corpus.noveltyRounds.map((r) => ({
    a: decodePng(r.aPng),
    b: decodePng(r.bPng),
    e: decodePng(r.ePng),
  }));
  const nov = noveltyCells(novelty);
  assert.ok(Math.min(...nov.inputs) > nov.idle2 * 3 + 3, JSON.stringify(nov));

  const as = corpus.followAs.map((x) => decodePng(x.png));
  const bs = corpus.followBs.map((x) => decodePng(x.png));
  const fol = followCells(as, bs);
  assert.ok(fol >= 2, `followCells=${fol}`);

  for (const h of corpus.headers) {
    assert.deepEqual(imageSize(h.bytes), h.expected, h.name);
  }
});

const hasWasm = existsSync(WASM_PATH) && existsSync(CLIENT_PATH);

// Strip non-enumerable `_png` so JS functions (imageMetrics, lookOf, motionBetween, pixelChange,
// noveltyCells, followCells) execute their pure-JS pixel loops instead of short-circuiting to Wasm.
const stripPng = (img) => ({ w: img.w, h: img.h, bpp: img.bpp, stride: img.stride, px: img.px });

// Pure-JS reference implementation of pngStats operating solely on raw pixels `{ w, h, bpp, stride, px }`.
function refPngStats({ w, h, bpp, stride, px }) {
  const counts = new Uint32Array(32768);
  const cells = new Uint32Array(64);
  const cellN = new Uint32Array(64);
  const n = w * h;
  for (let y = 0; y < h; y++) {
    const cy = Math.min(7, (y * 8 / h) | 0) * 8;
    for (let x = 0; x < w; x++) {
      const i = y * stride + x * bpp;
      counts[((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3)]++;
      const cell = cy + Math.min(7, (x * 8 / w) | 0);
      cells[cell] += px[i] + px[i + 1] + px[i + 2];
      cellN[cell]++;
    }
  }
  let top = 0;
  let colors = 0;
  for (let i = 0; i < 32768; i++) {
    if (counts[i]) colors++;
    if (counts[i] > top) top = counts[i];
  }
  let hash = '';
  for (let i = 0; i < 64; i++) hash += ((cells[i] / Math.max(1, cellN[i]) / 48) | 0).toString(16);
  return { w, h, ok: true, top: top / n, other: n - top, colors, hash };
}

test('M1-A Wasm-vs-JS differential parity across 20 PNGs, probes, headers, and 1/2/4/8/16-bit/indexed/Adam7 spec PNGs', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);
  const closeTo = (a, b, eps = 1e-6, label = '') => {
    assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${a} ~= ${b} (diff=${Math.abs(a - b)})`);
  };

  // Differential parity on all 20 batch PNGs
  for (const item of corpus.batch) {
    const img = stripPng(decodePng(item.png));
    assert.equal(img._png, undefined, `${item.name} stripped _png`);
    const refMetrics = imageMetrics(img);
    const refStats = refPngStats(img);
    const refLook = lookOf(img);

    const got = await client.analyzePngLocal(item.png, 'all');
    assert.equal(got.metrics.w, refMetrics.w, item.name);
    assert.equal(got.metrics.h, refMetrics.h, item.name);
    assert.equal(got.metrics.range, refMetrics.range, item.name);
    assert.equal(got.metrics.hues, refMetrics.hues, item.name);
    for (const k of ['detail', 'flat', 'sat', 'edges', 'lum']) {
      closeTo(got.metrics[k], refMetrics[k], 1e-6, `${item.name}.metrics.${k}`);
    }

    const directStats = pngStats(item.png);
    for (const [tag, stats] of [['analyzePngLocal.stats', got.stats], ['pngStats', directStats]]) {
      assert.equal(stats.w, refStats.w, `${item.name}.${tag}.w`);
      assert.equal(stats.h, refStats.h, `${item.name}.${tag}.h`);
      assert.equal(stats.ok, refStats.ok, `${item.name}.${tag}.ok`);
      assert.equal(stats.other, refStats.other, `${item.name}.${tag}.other`);
      assert.equal(stats.colors, refStats.colors, `${item.name}.${tag}.colors`);
      assert.equal(stats.hash, refStats.hash, `${item.name}.${tag}.hash`);
      closeTo(stats.top, refStats.top, 1e-6, `${item.name}.${tag}.top`);
    }

    assert.equal(got.look.dhash, refLook.dhash, item.name);
    assert.deepEqual(got.look.palette, refLook.palette, item.name);
  }

  // Differential parity on motion & probes (all reference images stripped of `_png`)
  const motA = stripPng(decodePng(corpus.batch[6].png));
  const motB = stripPng(decodePng(corpus.batch[7].png));
  const refMotion = motionBetween(motA, motB);
  const refPixChange = pixelChange(motA, motB);
  const gotMotion = await client.pngMotionLocal(corpus.batch[6].png, corpus.batch[7].png);
  closeTo(gotMotion.motionBetween, refMotion, 1e-6, 'motionBetween');
  closeTo(gotMotion.pixelChange, refPixChange, 1e-6, 'pixelChange');

  const refNov = noveltyCells(corpus.noveltyRounds.map((r) => ({
    a: stripPng(decodePng(r.aPng)),
    b: stripPng(decodePng(r.bPng)),
    e: stripPng(decodePng(r.ePng)),
  })));
  const gotNov = await client.pngProbesLocal('novelty', corpus.noveltyRounds.flatMap((r) => [r.aPng, r.bPng, r.ePng]));
  assert.deepEqual(gotNov, refNov);

  const refFol = followCells(
    corpus.followAs.map((x) => stripPng(decodePng(x.png))),
    corpus.followBs.map((x) => stripPng(decodePng(x.png))),
  );
  const gotFol = await client.pngProbesLocal('follow', [...corpus.followAs.map((x) => x.png), ...corpus.followBs.map((x) => x.png)], { aCount: corpus.followAs.length });
  assert.equal(gotFol, refFol);

  // Full PNG spec decoding (1/2/4/8/16-bit, grayscale/GA, indexed PLTE+tRNS, Adam7)
  for (const sp of corpus.specPngs) {
    const got = await client.analyzePngLocal(sp.png, 'all');
    assert.equal(got.metrics.w, sp.width, `${sp.name} width`);
    assert.equal(got.metrics.h, sp.height, `${sp.name} height`);
    assert.equal(got.stats.ok, true, `${sp.name} ok`);
    assert.match(got.look.dhash, /^[0-9a-f]{16}$/, `${sp.name} dhash`);
  }
});

test('M1-A SIMD channel-order guard: 16x16 RGBA pure-Red, pure-Green, pure-Blue, and mixed Wasm-vs-JS parity', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);
  const closeTo = (a, b, eps = 1e-6, label = '') => {
    assert.ok(Math.abs(a - b) <= eps, `${label}: expected ${a} ~= ${b} (diff=${Math.abs(a - b)})`);
  };

  const make16x16Rgba = (colorAt) => {
    const w = 16, h = 16, bpp = 4, stride = w * bpp;
    const px = new Uint8Array(w * h * bpp);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const [r, g, b, a] = colorAt(x, y);
        const i = y * stride + x * bpp;
        px[i] = r;
        px[i + 1] = g;
        px[i + 2] = b;
        px[i + 3] = a;
      }
    }
    const png = encodePng({ width: w, height: h, bitDepth: 8, colorType: 6, pixels: px });
    return { plain: { w, h, bpp, stride, px }, png };
  };

  const cases = [
    {
      name: 'pure-red-16x16',
      ...make16x16Rgba(() => [255, 0, 0, 255]),
      expectedLum: (255 * 77) >> 8, // 76
      expectedHues: 1,
      expectedSat: 1,
    },
    {
      name: 'pure-green-16x16',
      ...make16x16Rgba(() => [0, 255, 0, 255]),
      expectedLum: (255 * 150) >> 8, // 149
      expectedHues: 1,
      expectedSat: 1,
    },
    {
      name: 'pure-blue-16x16',
      ...make16x16Rgba(() => [0, 0, 255, 255]),
      expectedLum: (255 * 29) >> 8, // 28
      expectedHues: 1,
      expectedSat: 1,
    },
    {
      name: 'mixed-rgb-gray-16x16',
      ...make16x16Rgba((x, y) => {
        if (x < 8 && y < 8) return [255, 0, 0, 255];
        if (x >= 8 && y < 8) return [0, 255, 0, 255];
        if (x < 8 && y >= 8) return [0, 0, 255, 255];
        return [128, 128, 128, 255];
      }),
      expectedLum: null,
      expectedHues: 3,
      expectedSat: 0.75,
    },
  ];

  for (const c of cases) {
    const refMetrics = imageMetrics(c.plain);
    const refStats = refPngStats(c.plain);
    const refLook = lookOf(c.plain);

    if (c.expectedLum != null) closeTo(refMetrics.lum, c.expectedLum, 1e-9, `${c.name}.ref.lum`);
    assert.equal(refMetrics.hues, c.expectedHues, `${c.name}.ref.hues`);
    closeTo(refMetrics.sat, c.expectedSat, 1e-9, `${c.name}.ref.sat`);

    const got = await client.analyzePngLocal(c.png, 'all');
    assert.equal(got.metrics.hues, refMetrics.hues, `${c.name}.wasm.hues`);
    closeTo(got.metrics.lum, refMetrics.lum, 1e-6, `${c.name}.wasm.lum`);
    closeTo(got.metrics.sat, refMetrics.sat, 1e-6, `${c.name}.wasm.sat`);
    closeTo(got.metrics.detail, refMetrics.detail, 1e-6, `${c.name}.wasm.detail`);
    closeTo(got.metrics.flat, refMetrics.flat, 1e-6, `${c.name}.wasm.flat`);
    closeTo(got.metrics.edges, refMetrics.edges, 1e-6, `${c.name}.wasm.edges`);
    assert.equal(got.metrics.range, refMetrics.range, `${c.name}.wasm.range`);

    assert.equal(got.stats.hash, refStats.hash, `${c.name}.wasm.stats.hash`);
    assert.equal(got.stats.colors, refStats.colors, `${c.name}.wasm.stats.colors`);
    assert.deepEqual(got.look.palette, refLook.palette, `${c.name}.wasm.look.palette`);
    assert.equal(got.look.dhash, refLook.dhash, `${c.name}.wasm.look.dhash`);
  }
});

test('M1-A boundary & adversarial probes: 0 host imports, malformed/OOM PNGs, SIMD tail widths, multi-IDAT filters, and trap recovery', { skip: !hasWasm && 'compute/wasm/hc_compute_wasm.wasm not built yet' }, async () => {
  const { readFileSync, writeFileSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { deflateSync } = await import('node:zlib');
  const client = await import(new URL('../src/compute-client.js', import.meta.url).href);

  // 1. Zero host imports in hc_compute_wasm.wasm
  const mod = new WebAssembly.Module(readFileSync(WASM_PATH));
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'hc_compute_wasm.wasm must have 0 host imports');

  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const pngChunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 4, 'ascii');
    data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const makeRawPng = (w, h, bitDepth, colorType, rawScanlines, extra = []) => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w >>> 0, 0);
    ihdr.writeUInt32BE(h >>> 0, 4);
    ihdr[8] = bitDepth;
    ihdr[9] = colorType;
    return Buffer.concat([sig, pngChunk('IHDR', ihdr), ...extra, pngChunk('IDAT', deflateSync(rawScanlines)), pngChunk('IEND', Buffer.alloc(0))]);
  };

  // 2. Malformed, truncated, corrupt zlib, 0x0, and overflow/OOM IHDRs fail cleanly without trapping Wasm
  const badInputs = [
    Buffer.alloc(0),
    Buffer.from('not-a-png'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0])),
      pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xff, 0x00])),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  ];
  for (const [w, h] of [[0, 0], [0, 10], [10, 0], [0xffffffff, 0xffffffff], [16385, 16385], [16384, 16384]]) {
    badInputs.push(makeRawPng(w, h, 8, 6, Buffer.from([0, 0, 0, 0, 0])));
  }
  for (let i = 0; i < badInputs.length; i++) {
    assert.throws(
      () => client.analyzePngLocalSync(badInputs[i], 'all'),
      (err) => !(err instanceof WebAssembly.RuntimeError),
      `badInputs[${i}] must not trap Wasm`,
    );
  }

  // 3. SIMD tail widths (17x13, 31x19, 1x1, 7x7), alpha=0, and multi-IDAT + Sub/Up/Avg/Paeth filters
  const closeTo = (a, b, eps = 1e-6, label = '') => {
    assert.ok(Math.abs(a - b) <= eps, `${label}: ${a} vs ${b}`);
  };
  for (const [w, h, bpp] of [[17, 13, 4], [31, 19, 4], [17, 13, 3]]) {
    const raw = Buffer.alloc(h * (1 + w * bpp));
    const px = new Uint8Array(w * h * bpp);
    for (let y = 0; y < h; y++) {
      raw[y * (1 + w * bpp)] = 0;
      for (let x = 0; x < w; x++) {
        const r = (x * 37 + y * 13) & 255;
        const g = (x * 11 + y * 53) & 255;
        const b = (x * 29 + y * 7) & 255;
        const a = (x + y) % 3 === 0 ? 0 : 255;
        const si = y * (1 + w * bpp) + 1 + x * bpp;
        const di = (y * w + x) * bpp;
        raw[si] = px[di] = r;
        raw[si + 1] = px[di + 1] = g;
        raw[si + 2] = px[di + 2] = b;
        if (bpp === 4) raw[si + 3] = px[di + 3] = a;
      }
    }
    const png = makeRawPng(w, h, 8, bpp === 4 ? 6 : 2, raw);
    const plain = { w, h, bpp, stride: w * bpp, px };
    const refM = imageMetrics(plain);
    const refL = lookOf(plain);
    const got = client.analyzePngLocalSync(png, 'all');
    for (const k of ['detail', 'flat', 'sat', 'edges', 'lum']) {
      closeTo(got.metrics[k], refM[k], 1e-6, `${w}x${h}x${bpp}.${k}`);
    }
    assert.equal(got.look.dhash, refL.dhash);
    assert.deepEqual(got.look.palette, refL.palette);
  }
  for (const [w, h] of [[1, 1], [7, 7]]) {
    const got = client.analyzePngLocalSync(makeRawPng(w, h, 8, 6, Buffer.alloc(h * (1 + w * 4), 0)), 'all');
    assert.equal(got.ok, true);
    assert.equal(Number.isFinite(got.metrics.detail), true);
    assert.equal(Number.isFinite(got.metrics.edges), true);
  }

  // Multi-IDAT + PNG filters 1..4
  {
    const w = 24, h = 24, bpp = 4, stride = w * bpp;
    const px = new Uint8Array(w * h * bpp);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * stride + x * bpp;
        px[i] = (x * 19 + y * 31) & 255;
        px[i + 1] = (x * 43 + y * 7) & 255;
        px[i + 2] = (x * 13 + y * 59) & 255;
        px[i + 3] = 255;
      }
    }
    const raw = Buffer.alloc(h * (1 + stride));
    for (let y = 0; y < h; y++) {
      const f = (y % 4) + 1;
      const rowOff = y * (1 + stride);
      raw[rowOff] = f;
      for (let x = 0; x < stride; x++) {
        const cur = px[y * stride + x];
        const a = x >= bpp ? px[y * stride + x - bpp] : 0;
        const b = y > 0 ? px[(y - 1) * stride + x] : 0;
        const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        raw[rowOff + 1 + x] = (cur - pred) & 255;
      }
    }
    const z = deflateSync(raw);
    const mid = Math.floor(z.length / 2);
    const multiPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, w, 0, 0, 0, h, 8, 6, 0, 0, 0])),
      pngChunk('IDAT', z.subarray(0, mid)),
      pngChunk('IDAT', z.subarray(mid)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    assert.deepEqual(decodePng(multiPng).px, px);
    const got = client.analyzePngLocalSync(multiPng, 'all');
    const refM = imageMetrics({ w, h, bpp, stride, px });
    for (const k of ['detail', 'flat', 'sat', 'edges', 'lum']) closeTo(got.metrics[k], refM[k], 1e-6, `multiIdat.${k}`);
  }

  // 4. strict_8bit_rgb_rgba vs full PNG spec (1-bit grayscale, 2-bit indexed PLTE+tRNS) & motion/probes boundaries
  const g1 = makeRawPng(8, 8, 1, 0, Buffer.from([0, 0xaa, 0, 0x55, 0, 0xaa, 0, 0x55, 0, 0xaa, 0, 0x55, 0, 0xaa, 0, 0x55]));
  assert.equal(pngStats(g1).ok, false);
  assert.equal(client.analyzePngLocalSync(g1, { mode: 'all', strict_8bit_rgb_rgba: false }).stats.colors, 2);

  const idx2 = makeRawPng(
    4, 4, 2, 3,
    Buffer.from([0, 0x1b, 0, 0xe4, 0, 0x1b, 0, 0xe4]),
    [pngChunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0])), pngChunk('tRNS', Buffer.from([255, 128, 64, 0]))],
  );
  assert.equal(pngStats(idx2).ok, false);
  assert.equal(client.analyzePngLocalSync(idx2, { mode: 'all', strict_8bit_rgb_rgba: false }).stats.colors, 4);

  const makeSolidPng = (w, h, bpp, val) => {
    const raw = Buffer.alloc(h * (1 + w * bpp));
    for (let y = 0; y < h; y++) {
      raw[y * (1 + w * bpp)] = 0;
      raw.fill(val, y * (1 + w * bpp) + 1, (y + 1) * (1 + w * bpp));
    }
    return makeRawPng(w, h, 8, bpp === 4 ? 6 : 2, raw);
  };
  const rgb16 = makeSolidPng(16, 16, 3, 10);
  const rgba32 = makeSolidPng(32, 32, 4, 200);
  assert.deepEqual(client.pngMotionLocalSync(rgb16, rgba32), { motionBetween: 0, pixelChange: 0 });
  assert.deepEqual(client.pngProbesLocalSync('novelty', [rgb16, rgb16, rgb16], { cell: 24 }), { idle: 0, idle2: 0, input: 0, inputs: [] });
  assert.deepEqual(client.pngProbesLocalSync('novelty', [rgb16, rgb16, rgb16, rgb16, rgb16, rgb16], { cell: 0 }), { idle: 0, idle2: 0, input: 0, inputs: [] });
  assert.equal(client.pngProbesLocalSync('follow', [rgb16, rgb16, rgba32, rgba32], { aCount: 2 }), 0);

  // 5. Trap recovery in src/compute-client.js using an isolated Wasm module that traps once
  const tmp = mkdtempSync(join(tmpdir(), 'hc-wasm-trap-'));
  try {
    const leb = (n) => {
      const o = [];
      do { let b = n & 0x7f; n >>>= 7; if (n !== 0) b |= 0x80; o.push(b); } while (n !== 0);
      return o;
    };
    const sec = (id, b) => [id, ...leb(b.length), ...b];
    const str = (s) => { const b = [...Buffer.from(s, 'utf8')]; return [...leb(b.length), ...b]; };
    const fnB = (b) => [...leb(b.length), ...b];
    const trapWasm = Buffer.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...sec(1, [4, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0, 0x60, 0, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f]),
      ...sec(3, [5, 0, 1, 2, 2, 3]),
      ...sec(5, [1, 0, 1]),
      ...sec(7, [6, ...str('memory'), 2, 0, ...str('alloc'), 0, 0, ...str('dealloc'), 0, 1, ...str('last_error_ptr'), 0, 2, ...str('last_error_len'), 0, 3, ...str('m1a_image_size'), 0, 4]),
      ...sec(10, [5, ...fnB([0, 0x41, 0x80, 0x08, 0x0b]), ...fnB([0, 0x0b]), ...fnB([0, 0x41, 0x00, 0x0b]), ...fnB([0, 0x41, 0x00, 0x0b]), ...fnB([0, 0x20, 0x01, 0x41, 0x01, 0x46, 0x04, 0x40, 0x00, 0x0b, 0x20, 0x02, 0x41, 0x04, 0x36, 0x02, 0x00, 0x41, 0x80, 0x10, 0x0b])]),
      ...sec(11, [1, 0, 0x41, 0x80, 0x10, 0x0b, 4, 0x6e, 0x75, 0x6c, 0x6c]),
    ]);
    const trapPath = join(tmp, 'trap.wasm');
    writeFileSync(trapPath, trapWasm);
    const script = join(tmp, 'run.mjs');
    writeFileSync(
      script,
      `import assert from 'node:assert/strict';\n`
      + `import { imageSizeLocalSync } from ${JSON.stringify(new URL('../src/compute-client.js', import.meta.url).href)};\n`
      + `assert.throws(() => imageSizeLocalSync(new Uint8Array([0xff])), (e) => e instanceof WebAssembly.RuntimeError);\n`
      + `assert.equal(imageSizeLocalSync(new Uint8Array([1, 2])), null);\n`,
      'utf8',
    );
    execFileSync(process.execPath, [script], { env: { ...process.env, HC_COMPUTE_WASM_PATH: trapPath } });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
