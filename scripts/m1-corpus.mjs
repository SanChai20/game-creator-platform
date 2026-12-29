// Deterministic synthetic corpus generator for Milestone 1 (M1-A PNG/image & M1-B JS/HTML/CSS/SRI).
// Zero product-code mutations; shared by scripts/bench-m1.mjs, tests/wasm-m1a.mjs, and tests/wasm-m1b.mjs.
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Pure-JS PNG Encoder (bit depths 1/2/4/8/16, color types 0/2/3/4/6, Adam7)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = data.length;
  const out = new Uint8Array(12 + len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, len);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + len, crc32(out.subarray(4, 8 + len)));
  return out;
}

function samplesPerPixel(colorType) {
  if (colorType === 0 || colorType === 3) return 1;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 6) return 4;
  throw new Error(`Unsupported colorType: ${colorType}`);
}

function packScanline(width, bitDepth, spp, getSample, y, x0 = 0, xStep = 1) {
  const passW = Math.ceil((width - x0) / xStep);
  if (passW <= 0) return new Uint8Array(0);
  const bitsPerRow = passW * spp * bitDepth;
  const rowBytes = Math.ceil(bitsPerRow / 8);
  const row = new Uint8Array(rowBytes);
  if (bitDepth === 8) {
    let p = 0;
    for (let x = x0; x < width; x += xStep) {
      for (let c = 0; c < spp; c++) row[p++] = getSample(x, y, c) & 0xff;
    }
  } else if (bitDepth === 16) {
    let p = 0;
    for (let x = x0; x < width; x += xStep) {
      for (let c = 0; c < spp; c++) {
        const v = getSample(x, y, c) & 0xffff;
        row[p++] = (v >> 8) & 0xff;
        row[p++] = v & 0xff;
      }
    }
  } else {
    // 1, 2, or 4 bits per sample, MSB first
    let bitPos = 0;
    const mask = (1 << bitDepth) - 1;
    for (let x = x0; x < width; x += xStep) {
      for (let c = 0; c < spp; c++) {
        const v = getSample(x, y, c) & mask;
        const byteIdx = bitPos >> 3;
        const shift = 8 - bitDepth - (bitPos & 7);
        row[byteIdx] |= v << shift;
        bitPos += bitDepth;
      }
    }
  }
  return row;
}

const ADAM7 = [
  { x0: 0, y0: 0, xStep: 8, yStep: 8 },
  { x0: 4, y0: 0, xStep: 8, yStep: 8 },
  { x0: 0, y0: 4, xStep: 4, yStep: 8 },
  { x0: 2, y0: 0, xStep: 4, yStep: 4 },
  { x0: 0, y0: 2, xStep: 2, yStep: 4 },
  { x0: 1, y0: 0, xStep: 2, yStep: 2 },
  { x0: 0, y0: 1, xStep: 1, yStep: 2 },
];

function paeth(a, b, c) {
  const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function applyRowFilter(row, prevRow, filterType, bpp) {
  const out = new Uint8Array(row.length + 1);
  out[0] = filterType;
  if (filterType === 0) {
    out.set(row, 1);
  } else if (filterType === 1) {
    for (let i = 0; i < row.length; i++) out[1 + i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  } else if (filterType === 2) {
    for (let i = 0; i < row.length; i++) out[1 + i] = (row[i] - (prevRow ? prevRow[i] : 0)) & 0xff;
  } else if (filterType === 3) {
    for (let i = 0; i < row.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prevRow ? prevRow[i] : 0;
      out[1 + i] = (row[i] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < row.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prevRow ? prevRow[i] : 0;
      const c = i >= bpp && prevRow ? prevRow[i - bpp] : 0;
      out[1 + i] = (row[i] - paeth(a, b, c)) & 0xff;
    }
  }
  return out;
}

export function encodePng({
  width,
  height,
  bitDepth = 8,
  colorType = 2,
  pixels = null,
  getSample = null,
  palette = null,
  trns = null,
  interlace = 0,
  rotateFilters = false,
}) {
  const spp = samplesPerPixel(colorType);
  const sampleFn = getSample || ((x, y, c) => pixels[(y * width + x) * spp + c]);
  const filterBpp = Math.max(1, Math.ceil((spp * bitDepth) / 8));

  const ihdr = new Uint8Array(13);
  const ihdrDv = new DataView(ihdr.buffer);
  ihdrDv.setUint32(0, width);
  ihdrDv.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace ? 1 : 0;

  const rawRows = [];
  if (!interlace) {
    let prev = null;
    for (let y = 0; y < height; y++) {
      const row = packScanline(width, bitDepth, spp, sampleFn, y, 0, 1);
      const f = rotateFilters ? (y % 5) : 0;
      rawRows.push(applyRowFilter(row, prev, f, filterBpp));
      prev = row;
    }
  } else {
    for (const pass of ADAM7) {
      if (pass.x0 >= width || pass.y0 >= height) continue;
      let prev = null;
      for (let y = pass.y0; y < height; y += pass.yStep) {
        const row = packScanline(width, bitDepth, spp, sampleFn, y, pass.x0, pass.xStep);
        rawRows.push(applyRowFilter(row, prev, 0, filterBpp));
        prev = row;
      }
    }
  }

  let totalRaw = 0;
  for (const r of rawRows) totalRaw += r.length;
  const rawBuf = new Uint8Array(totalRaw);
  let off = 0;
  for (const r of rawRows) { rawBuf.set(r, off); off += r.length; }
  const compressed = deflateSync(rawBuf, { level: 6 });

  const chunks = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
  ];
  if (palette) chunks.push(pngChunk('PLTE', palette));
  if (trns) chunks.push(pngChunk('tRNS', trns));
  chunks.push(pngChunk('IDAT', compressed));
  chunks.push(pngChunk('IEND', new Uint8Array(0)));

  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

// ---------------------------------------------------------------------------
// M1-A Corpus: 20 PNGs (960x540 + 1200x1600) + Probes + Spec Edge PNGs + Headers
// ---------------------------------------------------------------------------
function makePixelImage(w, h, bpp, fn) {
  const px = new Uint8Array(w * h * bpp);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * bpp;
      fn(x, y, px, idx);
    }
  }
  return { w, h, bpp, stride: w * bpp, px };
}

function drawRect(img, x0, y0, x1, y1, r, g, b, a = 255) {
  const cx0 = Math.max(0, x0 | 0), cy0 = Math.max(0, y0 | 0);
  const cx1 = Math.min(img.w, x1 | 0), cy1 = Math.min(img.h, y1 | 0);
  for (let y = cy0; y < cy1; y++) {
    for (let x = cx0; x < cx1; x++) {
      const i = (y * img.w + x) * img.bpp;
      img.px[i] = r;
      img.px[i + 1] = g;
      img.px[i + 2] = b;
      if (img.bpp === 4) img.px[i + 3] = a;
    }
  }
}

function paintSceneFrame(w, h, bpp, seed, opts = {}) {
  const rng = mulberry32(seed);
  const {
    heroX = 180,
    heroY = 290,
    ballX = 500,
    ballY = 140,
    paddleY = 200,
    hud = true,
    detail = true,
  } = opts;

  const img = makePixelImage(w, h, bpp, (x, y, px, i) => {
    // Sky-to-ground gradient with subtle deterministic grain
    const t = y / h;
    let r = (24 + t * 55) | 0;
    let g = (40 + t * 90) | 0;
    let b = (92 - t * 35) | 0;
    if (y > h * 0.62) {
      const gt = (y - h * 0.62) / (h * 0.38);
      const wave = detail ? Math.sin(x * 0.08 + y * 0.05) * 22 + ((x ^ y) & 15) : 0;
      r = Math.max(0, Math.min(255, (42 + gt * 45 + wave) | 0));
      g = Math.max(0, Math.min(255, (96 + gt * 35 + wave) | 0));
      b = Math.max(0, Math.min(255, (48 + wave * 0.5) | 0));
    } else if (detail && ((x * 13 + y * 7) % 97 === 0)) {
      r = 230; g = 240; b = 255;
    }
    px[i] = r; px[i + 1] = g; px[i + 2] = b;
    if (bpp === 4) px[i + 3] = 255;
  });

  if (detail) {
    // Textured blocks / foliage / rocks with sharp outlines
    for (let k = 0; k < 28; k++) {
      const bx = (rng() * (w - 80)) | 0;
      const by = ((0.45 + rng() * 0.45) * (h - 60)) | 0;
      const bw = 24 + ((rng() * 48) | 0);
      const bh = 24 + ((rng() * 48) | 0);
      const cr = 40 + ((rng() * 190) | 0);
      const cg = 40 + ((rng() * 190) | 0);
      const cb = 40 + ((rng() * 190) | 0);
      drawRect(img, bx, by, bx + bw, by + bh, 18, 20, 24);
      drawRect(img, bx + 2, by + 2, bx + bw - 2, by + bh - 2, cr, cg, cb);
    }
  }
  // Hero sprite & wandering ball
  drawRect(img, heroX, heroY, heroX + 48, heroY + 64, 245, 195, 50);
  drawRect(img, heroX + 10, heroY + 12, heroX + 38, heroY + 26, 30, 35, 50);
  drawRect(img, ballX, ballY, ballX + 20, ballY + 20, 235, 70, 95);
  // Left paddle
  drawRect(img, 28, paddleY, 46, paddleY + 96, 240, 245, 255);

  if (hud) {
    drawRect(img, 16, 16, 260, 56, 12, 14, 22, 220);
    drawRect(img, 24, 24, 200, 36, 65, 210, 120);
    drawRect(img, w - 180, 16, w - 16, 56, 12, 14, 22, 220);
  }
  return img;
}

export function buildM1ACorpus() {
  const rng = mulberry32(20261229);
  const batch = [];

  const pushImg = (name, img, rotateFilters = false) => {
    const colorType = img.bpp === 4 ? 6 : 2;
    const png = encodePng({ width: img.w, height: img.h, bitDepth: 8, colorType, pixels: img.px, rotateFilters });
    batch.push({ name, width: img.w, height: img.h, bpp: img.bpp, png, img });
  };

  // 00: Flat color
  pushImg('00_flat_sky.png', makePixelImage(960, 540, 3, (_x, _y, px, i) => { px[i] = 48; px[i + 1] = 112; px[i + 2] = 196; }));
  // 01: High-entropy deterministic PRNG noise
  pushImg('01_noise_prng.png', makePixelImage(960, 540, 3, (_x, _y, px, i) => {
    px[i] = (rng() * 256) | 0; px[i + 1] = (rng() * 256) | 0; px[i + 2] = (rng() * 256) | 0;
  }));
  // 02: High-detail procedural game scene (RGBA + rotated PNG filters)
  pushImg('02_high_detail_scene.png', paintSceneFrame(960, 540, 4, 102, { hud: true, detail: true }), true);
  // 03: HUD-heavy dark scene
  pushImg('03_hud_overlay.png', paintSceneFrame(960, 540, 4, 103, { hud: true, detail: false, heroX: 420, heroY: 260 }));
  // 04: Dusk warm-cool gradient
  pushImg('04_gradient_dusk.png', makePixelImage(960, 540, 3, (x, y, px, i) => {
    px[i] = Math.min(255, ((x / 960) * 180 + (y / 540) * 60) | 0);
    px[i + 1] = Math.min(255, (30 + (y / 540) * 110) | 0);
    px[i + 2] = Math.min(255, (170 - (y / 540) * 90) | 0);
  }));
  // 05: Sparse Pong (tests flatPicture == false)
  {
    const sparse = makePixelImage(960, 540, 3, (_x, _y, px, i) => { px[i] = 10; px[i + 1] = 12; px[i + 2] = 18; });
    drawRect(sparse, 40, 180, 58, 300, 240, 240, 240);
    drawRect(sparse, 902, 220, 920, 340, 240, 240, 240);
    drawRect(sparse, 470, 260, 490, 280, 255, 220, 80);
    pushImg('05_sparse_pong.png', sparse);
  }
  // 06-07: Motion pair A/B
  pushImg('06_motion_a.png', paintSceneFrame(960, 540, 4, 200, { heroX: 200, heroY: 300, ballX: 400 }), true);
  pushImg('07_motion_b.png', paintSceneFrame(960, 540, 4, 200, { heroX: 340, heroY: 280, ballX: 520 }), true);
  // 08-17: 10 varied 960x540 scenes (probes & palette diversity)
  for (let k = 0; k < 10; k++) {
    const bpp = k % 2 === 0 ? 3 : 4;
    pushImg(
      `${String(8 + k).padStart(2, '0')}_scene_var_${k}.png`,
      paintSceneFrame(960, 540, bpp, 300 + k, {
        heroX: 120 + k * 68,
        heroY: 220 + ((k * 23) % 120),
        ballX: 200 + ((k * 97) % 600),
        ballY: 80 + ((k * 43) % 300),
        paddleY: 120 + (k % 3) * 110,
      }),
      k % 3 === 0,
    );
  }
  // 18-19: Two 1200x1600 Portrait PNGs (RGB + RGBA)
  pushImg('18_portrait_1200x1600_rgb.png', paintSceneFrame(1200, 1600, 3, 901, { heroX: 500, heroY: 700, hud: false }), true);
  pushImg('19_portrait_1200x1600_rgba.png', paintSceneFrame(1200, 1600, 4, 902, { heroX: 540, heroY: 740, hud: true }), true);

  // Probe sequences at 960x540
  const noveltyRounds = [];
  for (let r = 0; r < 4; r++) {
    const heroX = 140 + r * 90;
    const a = paintSceneFrame(960, 540, 3, 500, { heroX, ballX: 200 + r * 80 });
    const b = paintSceneFrame(960, 540, 3, 500, { heroX, ballX: 260 + r * 80 });
    const e = paintSceneFrame(960, 540, 3, 500, { heroX: heroX + 90, ballX: 320 + r * 80 });
    noveltyRounds.push({
      a, b, e,
      aPng: encodePng({ width: 960, height: 540, bitDepth: 8, colorType: 2, pixels: a.px }),
      bPng: encodePng({ width: 960, height: 540, bitDepth: 8, colorType: 2, pixels: b.px }),
      ePng: encodePng({ width: 960, height: 540, bitDepth: 8, colorType: 2, pixels: e.px }),
    });
  }
  const followAs = [0, 1, 2].map((i) => {
    const img = paintSceneFrame(960, 540, 3, 600, { paddleY: 80, ballX: 220 + i * 140 });
    return { img, png: encodePng({ width: 960, height: 540, bitDepth: 8, colorType: 2, pixels: img.px }) };
  });
  const followBs = [0, 1, 2].map((i) => {
    const img = paintSceneFrame(960, 540, 3, 600, { paddleY: 360, ballX: 290 + i * 140 });
    return { img, png: encodePng({ width: 960, height: 540, bitDepth: 8, colorType: 2, pixels: img.px }) };
  });

  // Spec-coverage PNGs (1/2/4/8/16-bit, grayscale/GA, indexed PLTE+tRNS, Adam7)
  const specPngs = [];
  for (const depth of [1, 2, 4, 8]) {
    const maxV = (1 << depth) - 1;
    const png = encodePng({
      width: 64, height: 64, bitDepth: depth, colorType: 0,
      getSample: (x, y) => ((x + y) >> 2) & maxV,
    });
    specPngs.push({ name: `gray_${depth}bit.png`, width: 64, height: 64, bitDepth: depth, colorType: 0, png });
  }
  specPngs.push({
    name: 'ga_8bit.png', width: 64, height: 64, bitDepth: 8, colorType: 4,
    png: encodePng({
      width: 64, height: 64, bitDepth: 8, colorType: 4,
      getSample: (x, y, c) => (c === 0 ? ((x * 4) & 0xff) : ((y * 4) & 0xff)),
    }),
  });
  specPngs.push({
    name: 'rgb_16bit.png', width: 64, height: 64, bitDepth: 16, colorType: 2,
    png: encodePng({
      width: 64, height: 64, bitDepth: 16, colorType: 2,
      getSample: (x, y, c) => (c === 0 ? x * 1024 : c === 1 ? y * 1024 : ((x + y) * 512) & 0xffff),
    }),
  });
  specPngs.push({
    name: 'rgba_16bit.png', width: 64, height: 64, bitDepth: 16, colorType: 6,
    png: encodePng({
      width: 64, height: 64, bitDepth: 16, colorType: 6,
      getSample: (x, y, c) => (c === 3 ? 0xffff : ((x * 700 + y * 300 + c * 9000) & 0xffff)),
    }),
  });
  {
    const palette = new Uint8Array(16 * 3);
    const trns = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      palette[i * 3] = (i * 17) & 0xff;
      palette[i * 3 + 1] = (255 - i * 15) & 0xff;
      palette[i * 3 + 2] = ((i * 53) % 255) & 0xff;
      trns[i] = i === 0 ? 0 : 255;
    }
    specPngs.push({
      name: 'indexed_4bit_trns.png', width: 64, height: 64, bitDepth: 4, colorType: 3,
      png: encodePng({
        width: 64, height: 64, bitDepth: 4, colorType: 3, palette, trns,
        getSample: (x, y) => ((x >> 2) ^ (y >> 2)) & 0x0f,
      }),
    });
  }
  {
    const palette = new Uint8Array(256 * 3);
    const trns = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      palette[i * 3] = i;
      palette[i * 3 + 1] = (i * 3) & 0xff;
      palette[i * 3 + 2] = (255 - i) & 0xff;
      trns[i] = i < 4 ? i * 64 : 255;
    }
    specPngs.push({
      name: 'indexed_8bit_trns.png', width: 64, height: 64, bitDepth: 8, colorType: 3,
      png: encodePng({
        width: 64, height: 64, bitDepth: 8, colorType: 3, palette, trns,
        getSample: (x, y) => (x * 3 + y * 5) & 0xff,
      }),
    });
  }
  specPngs.push({
    name: 'adam7_rgb_8bit.png', width: 73, height: 57, bitDepth: 8, colorType: 2, interlace: 1,
    png: encodePng({
      width: 73, height: 57, bitDepth: 8, colorType: 2, interlace: 1,
      getSample: (x, y, c) => (c === 0 ? (x * 3) & 0xff : c === 1 ? (y * 4) & 0xff : ((x + y) * 2) & 0xff),
    }),
  });
  specPngs.push({
    name: 'adam7_rgba_8bit.png', width: 73, height: 57, bitDepth: 8, colorType: 6, interlace: 1,
    png: encodePng({
      width: 73, height: 57, bitDepth: 8, colorType: 6, interlace: 1,
      getSample: (x, y, c) => (c === 3 ? (x % 2 === 0 ? 255 : 180) : ((x * 5 + y * 3 + c * 40) & 0xff)),
    }),
  });

  // Cover/portrait header samples for imageSize
  const mkJpegHeader = (w, h) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xdb, 0, 3, 0, 0xff, 0xc0, 0, 11, 8, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 3, 0, 0, 0, 0, 0, 0]);
  const mkWebpX = (w, h) => {
    const b = new Uint8Array(40);
    b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
    b.set([...'WEBPVP8X'].map((c) => c.charCodeAt(0)), 8);
    const W = w - 1, H = h - 1;
    b.set([W & 255, (W >> 8) & 255, W >> 16, H & 255, (H >> 8) & 255, H >> 16], 24);
    return b;
  };
  const headers = [
    { name: 'png_960x540', bytes: batch[0].png.subarray(0, 64), expected: { width: 960, height: 540, type: 'png' } },
    { name: 'png_1200x1600', bytes: batch[18].png.subarray(0, 64), expected: { width: 1200, height: 1600, type: 'png' } },
    { name: 'jpeg_1920x1080', bytes: mkJpegHeader(1920, 1080), expected: { width: 1920, height: 1080, type: 'jpeg' } },
    { name: 'webp_1200x1600', bytes: mkWebpX(1200, 1600), expected: { width: 1200, height: 1600, type: 'webp' } },
  ];

  return { batch, noveltyRounds, followAs, followBs, specPngs, headers };
}

// ---------------------------------------------------------------------------
// M1-B Corpus: 100KB / 1MB / 4MB / 8MB JS + Complex HTML/CSS + SRI + Project
// ---------------------------------------------------------------------------
const HERO_NAMES = [
  'Shadow Knight', 'Ember Blade', 'Starlight Keep', 'Frost Wyrm', 'Iron Bastion',
  'Void Walker', 'Sunfire Crest', 'Storm Herald', 'Moss Golem', 'Ash Warden',
  'Crimson Lantern', 'Silver Sentinel', 'Dusk Ranger', 'Gale Weaver', 'Obsidian Gate',
];

export function makeJsBundle(targetBytes, { inlineMap = false, safariConstructs = false, module = true, seed = null } = {}) {
  const parts = [];
  let len = 0;
  if (module) {
    const hdr = `/*! HearthCade Synthetic Game Bundle, MIT License */\nimport { createStage } from '@gcp/craft.js';\nexport const BUNDLE_TAG = "synthetic-m1b";\n`;
    parts.push(hdr);
    len += hdr.length;
  }
  if (safariConstructs) {
    const sf = [
      'export const reLookbehind = /(?<=\\$)\\d+/;',
      'export class StaticCfg { static { this.seed = 42; } }',
      'export const reV = /[\\p{L}--[a-z]]/v;',
      'export const reMod = /(?i:hello)/;',
      'export function checkUsb() { return typeof navigator !== "undefined" && navigator.usb; }',
      '',
    ].join('\n');
    parts.push(sf);
    len += sf.length;
  }

  const rng = mulberry32((seed ?? targetBytes) ^ (inlineMap ? 1 : 0));
  let i = 0;
  while (len < targetBytes) {
    const hero = HERO_NAMES[i % HERO_NAMES.length];
    const nextHero = HERO_NAMES[(i + 3) % HERO_NAMES.length];
    const kw = module ? 'export ' : '';
    const v = (rng() * 16) | 0;
    const op = ['+', '-', '*', '^', '&', '|', '<<', '>>'][v & 7];
    const cmp = ['>', '<', '>=', '<=', '===', '!=='][(v >> 1) % 6];
    const arrLen = 2 + ((rng() * 8) | 0);
    const arrBody = Array.from({ length: arrLen }, (_, j) => ((i + j * 3) % 97)).join(', ');
    const stmts = [
      `    if (this.posX ${cmp} ${10 + (v * 7)} && inputAxis !== 0) { this.cooldownMs += ${(v % 5) + 1}; } else { this.posY -= 0.5; }`,
      `    while (this.cooldownMs ${cmp} 10) { this.cooldownMs -= ${(v % 4) + 1}; this.healthPoints = this.healthPoints ${op} 1; }`,
      `    switch (this.healthPoints % ${(v % 3) + 2}) { case 0: this.posX *= 1.1; break; case 1: this.posY = this.posY ${op} 2; break; default: this.posX -= 1; }`,
      `    for (let j = 0; j < this.weights.length; j++) { if (this.weights[j] ${cmp} ${v}) this.posX = this.posX ${op} j; }`,
      `    try { if (deltaTime < 0) throw new Error("neg"); } catch (err) { this.cooldownMs = 0; }`,
      `    { const mag = Math.hypot(this.posX, this.posY); if (mag > 0) { this.posX /= mag; this.posY /= mag; } }`,
    ];
    const s1 = stmts[(rng() * stmts.length) | 0];
    const s2 = stmts[(rng() * stmts.length) | 0];
    const s3 = stmts[(rng() * stmts.length) | 0];
    const extraExpr =
      (v % 5) === 0 ? `  return acc ${cmp} 1000 ? acc - 100 : acc ${op} multiplier;` :
      (v % 5) === 1 ? `  return Math.max(0, Math.min(999, acc ${op} (multiplier | 1)));` :
      (v % 5) === 2 ? `  return [acc, unitState.posX, unitState.posY].reduce((p, q) => p ${op} q, 0);` :
      (v % 5) === 3 ? `  return (acc ${op} 1) + (unitState.cooldownMs ?? 0);` :
                      `  return unitState.weights.filter((w) => w ${cmp} ${v}).length + acc;`;
    const block = [
      `// Sector ${i}: pathfinding, combat tick, and entity state for ${hero}`,
      `${kw}class Unit_${i} {`,
      `  constructor(spawnX, spawnY) {`,
      `    this.title = "${hero}";`,
      `    this.rival = "${nextHero}";`,
      `    this.posX = spawnX + ${(i * 7) % 100};`,
      `    this.posY = spawnY + ${(i * 11) % 100};`,
      `    this.healthPoints = ${100 + (i % 50)};`,
      `    this.cooldownMs = 0;`,
      `    this.weights = [${arrBody}];`,
      `  }`,
      `  stepFrame(deltaTime, inputAxis) {`,
      `    const accel = inputAxis !== 0 ? inputAxis * 12.5 : -0.4;`,
      `    this.posX += accel * deltaTime;`,
      s1,
      s2,
      s3,
      `    this.cooldownMs = this.cooldownMs > 0 ? this.cooldownMs - deltaTime : 0;`,
      `    return this.healthPoints > 0 ? Math.round(this.posX + this.posY) : 0;`,
      `  }`,
      `}`,
      `${kw}function scoreUnit_${i}(unitState, multiplier) {`,
      `  if (!unitState || unitState.healthPoints <= 0) return 0;`,
      `  let acc = unitState.posX * multiplier;`,
      `  for (let k = 0; k < unitState.weights.length; k++) acc += unitState.weights[k];`,
      extraExpr,
      `}`,
      '',
    ].join('\n');
    parts.push(block);
    len += block.length;
    i++;
  }

  if (inlineMap) {
    const mapPayload = Buffer.from(JSON.stringify({
      version: 3,
      sources: ['src/synthetic.js'],
      sourcesContent: ['// secret source\nexport const x = 1;'],
      mappings: 'AAAA',
    })).toString('base64');
    parts.push(`//# sourceMappingURL=data:application/json;base64,${mapPayload}\n`);
  }
  return parts.join('');
}

const b64NoPad = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '');
const shaB64 = (algo, bytes) => b64NoPad(createHash(algo).update(bytes).digest());

export function buildM1BCorpus() {
  const jsSizes = {
    '100KB': makeJsBundle(100 * 1024, { inlineMap: true, module: true }),
    '1MB': makeJsBundle(1024 * 1024, { inlineMap: true, module: true }),
    '4MB': makeJsBundle(4 * 1024 * 1024, { inlineMap: true, module: true }),
    '8MB': makeJsBundle(8 * 1024 * 1024, { inlineMap: true, module: true }),
  };

  const inlineMapComment = '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzQ29udGVudCI6WyJzZWNyZXQiXX0=';
  const trapMapComment = '//# sourceMappingURL=data:application/json;base64,eyJ0cmFwIjp0cnVlfQ==';
  const cssMapComment = '/*# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzQ29udGVudCI6WyJjc3MiXX0= */';

  const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const nestedSrcdocLevel2 = `<!doctype html><script src="../pinned-sub.js" integrity="sha384-sub"></script><script>window.sub=1;</script>`;
  const nestedSrcdocLevel1 = `<!doctype html><iframe srcdoc="${escAttr(nestedSrcdocLevel2)}"></iframe><script>window.mid=1;</script>`;
  const dataScriptB64 = Buffer.from(`export const fromData = "Void Herald";\n`).toString('base64');

  const htmlCleanable = [
    '<!doctype html>',
    '<html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<base href="assets/">',
    '<title>Synthetic M1-B Game</title>',
    '<script type="importmap">{"imports":{"three":"/vendor/three.js"},"integrity":{"./pinned-map.js":"sha384-mapHash"}}</script>',
    `<style>body{margin:0;background:#111 url(bg/*ok.png)}\n${cssMapComment}\n.hud{color:#fff}</style>`,
    '</head><body>',
    '<canvas id="game" width="960" height="540"></canvas>',
    `<textarea><script>const fakeTrap = 1;\n${trapMapComment}\n</script></textarea>`,
    `<svg viewBox="0 0 100 100"><script>const svgKeep = 1;</script></svg>`,
    `<iframe srcdoc="${escAttr(nestedSrcdocLevel1)}"></iframe>`,
    `<script src="pinned.js" integrity="sha384-pinnedHash" crossorigin></script>`,
    `<script data-src="editor/ignored.ts" src="main.js" title="1 > 0"></script>`,
    `<script type="module" src="data:text/javascript;base64,${dataScriptB64}"></script>`,
    `<script type="module">\nimport { boot } from './boot.js';\nconst bossTitle = "Void Herald";\nboot(bossTitle);\n${inlineMapComment}\n</script>`,
    `<script type="application/json">{"note":"${trapMapComment}"}</script>`,
    '</body></html>',
  ].join('\n');

  const htmlWithCsp = htmlCleanable.replace(
    '<meta charset="utf-8">',
    '<meta charset="utf-8">\n<meta content="script-src \'sha256-abc123\'" http-equiv="Content-Security-Policy">',
  );

  // Larger ~120 KB HTML for scanHtml & cleanHtml stress
  const htmlLarge = htmlCleanable.replace(
    '</body>',
    `\n${Array.from({ length: 450 }, (_, k) => `<div class="tile" data-id="${k}" title="x > ${k}">Tile ${k}</div>`).join('\n')}\n</body>`,
  );

  const cssCleanable = [
    'body { margin: 0; background: #0d1117; }',
    cssMapComment,
    '.panel { background: url(ui/*frame.png); color: #eee; }',
    '.note::after { content: "/*# sourceMappingURL=data:not-a-map */"; }',
    Array.from({ length: 300 }, (_, k) => `.c${k}{padding:${k % 16}px}`).join('\n'),
  ].join('\n');

  // SRI scan bundle (searchView / dataUrlBodies / digestsIn via planPlayerCopies)
  const sriPinnedJson = Buffer.from('export function pinnedByJson(x) { return x + 1; }\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  const sriPinnedData = Buffer.from('export function pinnedByDataUrl(x) { return x + 2; }\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  const sriPinnedUtf16 = Buffer.from('export function pinnedByUtf16(x) { return x + 3; }\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  const sriFree = Buffer.from('export function freeScript(longArgName) {\n  // removable comment\n  return longArgName * 2;\n}\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  const dJson = shaB64('sha384', sriPinnedJson).replace(/\+/g, '\\u002B').replace(/\//g, '\\/');
  const dData = shaB64('sha256', sriPinnedData);
  const dUtf16 = shaB64('sha512', sriPinnedUtf16);
  const dataNestedB64 = Buffer.from(`{"digest":"sha256-${dData}"}`).toString('base64');
  const sriBytesMap = {
    'index.html': Buffer.from('<!doctype html><script type="module" src="src/free.js"></script><script type="module" src="src/a.js"></script>'),
    'src/a.js': Buffer.from('export const ok = 1;\n'),
    'src/free.js': sriFree,
    'src/pinned-json.js': sriPinnedJson,
    'src/pinned-data.js': sriPinnedData,
    'src/pinned-utf16.js': sriPinnedUtf16,
    'assets/manifest.json': Buffer.from(`{"sri":"sha384-${dJson}","pad":"${'x'.repeat(32 * 1024)}"}`),
    'assets/data-url.txt': Buffer.from(`loader("data:application/json;base64,${dataNestedB64}");\n${'y'.repeat(16 * 1024)}`),
    'assets/utf16.bin': Buffer.from(`prefix sha512-${dUtf16} suffix`, 'utf16le'),
  };
  const sriFiles = Object.entries(sriBytesMap).map(([path, b]) => ({ path, size: b.length }));

  // Device checks corpus (Safari 16.4-26 constructs)
  const deviceFilesRaw = [
    { file: 'src/safari164.js', src: 'const r = /(?<=\\$)\\d+/;\nclass C { static { this.v = 1; } }\n' },
    { file: 'src/safari17.js', src: 'const v = /[\\p{L}--[a-z]]/v;\nimport d from "./d.json" with { type: "json" };\n' },
    { file: 'src/safari26.js', src: 'const m = /(?i:abc)/;\n{ using h = open(); }\nnavigator.requestMIDIAccess();\nnavigator.usb.requestDevice();\n' },
    { file: 'src/clean.js', src: makeJsBundle(32 * 1024, { inlineMap: false, module: true }) },
  ];

  // Mock project for checkProject (src/projects.ts)
  const mainJs = makeJsBundle(48 * 1024, { inlineMap: true, safariConstructs: true, module: true })
    + '\nimport { stepRule } from "../shared/rules.js";\nexport function boot() { window.GCP?.ready(); return stepRule(1); }\n';
  const projFilesMap = {
    'index.html': [
      '<!doctype html><html><head>',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<style>body{margin:0}\n${cssMapComment}</style>`,
      '</head><body>',
      '<canvas id="c"></canvas>',
      '<script type="module" src="src/main.js"></script>',
      '</body></html>',
    ].join('\n'),
    'gcp.json': JSON.stringify({
      title: 'Synthetic M1-B Project',
      publish: { minify: true },
      requirements: { devices: ['desktop', 'mobile', 'tablet'], input: ['keyboard', 'touch'] },
    }),
    'src/main.js': mainJs,
    'src/enemies.js': makeJsBundle(24 * 1024, { inlineMap: false, module: true }),
    'styles/main.css': cssCleanable,
    'shared/rules.js': 'export function stepRule(n) { return n + 1; }\n',
    'server/index.js': 'import { stepRule } from "../shared/rules.js";\nexport default { async fetch() { return new Response(String(stepRule(2))); } };\n',
    'sfx/hit.ogg': 'OggS-mock',
  };

  // Originality bundle texts (~200 KB across 8 files)
  const originalityTexts = [
    { path: 'index.html', text: htmlCleanable },
    ...Array.from({ length: 7 }, (_, k) => ({
      path: `src/mod_${k}.js`,
      text: makeJsBundle(28 * 1024, { inlineMap: false, module: true, seed: 7000 + k * 131 }),
    })),
  ];

  return {
    jsSizes,
    htmlCleanable,
    htmlWithCsp,
    htmlLarge,
    cssCleanable,
    sriFiles,
    sriBytesMap,
    deviceFilesRaw,
    projFilesMap,
    originalityTexts,
  };
}
