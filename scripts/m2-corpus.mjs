// Deterministic synthetic corpus generator for Milestone 2 (Archive Guard: Browser Worker, Server Guard, Windows CLI).
// Generates reproducible corpora on demand into %TEMP%\hc-m2-corpus\ (never bloating the git worktree).
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliCompressSync, createDeflateRaw, deflateRawSync, gzipSync } from 'node:zlib';

export const CORPUS_DIR = process.env.HC_M2_CORPUS_DIR || join(tmpdir(), 'hc-m2-corpus');

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fast deterministic xorshift32 byte buffer generator (fills ~1 GB/s in Node)
export function fillDeterministicBytes(buf, seed) {
  let x = (seed >>> 0) || 0x12345678;
  const n4 = buf.length & ~3;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < n4; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    dv.setUint32(i, x >>> 0, true);
  }
  for (let i = n4; i < buf.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buf[i] = x & 0xff;
  }
  return buf;
}

// Fast repeating compressible game-asset pattern (tilemaps / vertex buffers / JSON-like data)
export function fillCompressibleBytes(buf, seed) {
  const pattern = Buffer.alloc(4096);
  const s = `{"sector":${seed},"tiles":[1,2,3,4,5,6,7,8,0,0,0,0],"alpha":0.75,"tag":"hc_asset_${seed & 0xff}"}\n`;
  for (let off = 0; off < pattern.length; ) {
    const n = pattern.write(s, off, Math.min(s.length, pattern.length - off), 'utf8');
    off += n || 1;
  }
  for (let off = 0; off < buf.length; off += pattern.length) {
    const take = Math.min(pattern.length, buf.length - off);
    buf.set(pattern.subarray(0, take), off);
  }
  return buf;
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3)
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

export function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32(buf) {
  return crc32Update(0, buf);
}

// ---------------------------------------------------------------------------
// Streaming ZIP32 Writer (STORE=0 and DEFLATE=8, low RAM even for 1 GB+ ZIPs)
// ---------------------------------------------------------------------------
function deflateBufferAsync(buf, level = 6) {
  return new Promise((resolve, reject) => {
    const d = createDeflateRaw({ level });
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    d.end(buf);
  });
}

function writeAllSync(fd, buf) {
  let written = 0;
  while (written < buf.length) {
    written += writeSync(fd, buf, written, buf.length - written);
  }
}

/**
 * Streams a ZIP file directly to `outPath`.
 * Each entry in `entries` can provide:
 *   { name: string, compress?: boolean, level?: number, data?: Uint8Array, size?: number, writeChunks?: (push: (chunk: Uint8Array) => void) => void }
 * Note: to keep memory bounded (< 32 MB) for 500 MB / 1 GB archives, entries can use `data` (<= 32 MB)
 * or `writeChunks` with `compress: false` (STORE) / `compress: true` (chunked deflate).
 */
export async function writeStreamingZip(outPath, entries) {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  const fd = openSync(tmpPath, 'w');
  const cdRecords = [];
  let offset = 0;
  let totalUncompressed = 0;

  try {
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const compress = !!entry.compress;
      const method = compress ? 8 : 0;
      const localHeaderOffset = offset;

      // Write placeholder Local File Header (30 + nameLen bytes)
      const lfh = Buffer.alloc(30 + nameBuf.length);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4); // version needed: 2.0
      lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag (bit 11)
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(0, 10); // mod time
      lfh.writeUInt16LE(0x5421, 12); // mod date
      lfh.writeUInt32LE(0, 14); // crc placeholder
      lfh.writeUInt32LE(0, 18); // comp size placeholder
      lfh.writeUInt32LE(0, 22); // uncomp size placeholder
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);
      nameBuf.copy(lfh, 30);

      writeAllSync(fd, lfh);
      offset += lfh.length;

      let crc = 0;
      let uncompSize = 0;
      let compSize = 0;

      if (entry.data != null) {
        const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
        crc = crc32(raw);
        uncompSize = raw.length;
        const payload = compress ? deflateRawSync(raw, { level: entry.level ?? 6 }) : raw;
        compSize = payload.length;
        writeAllSync(fd, payload);
        offset += payload.length;
      } else if (typeof entry.writeChunks === 'function') {
        if (!compress) {
          entry.writeChunks((chunk) => {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            crc = crc32Update(crc, b);
            uncompSize += b.length;
            compSize += b.length;
            writeAllSync(fd, b);
            offset += b.length;
          });
        } else {
          // Stream chunks through deflateRaw
          const d = createDeflateRaw({ level: entry.level ?? 6 });
          const done = new Promise((resolve, reject) => {
            d.on('data', (outChunk) => {
              compSize += outChunk.length;
              writeAllSync(fd, outChunk);
              offset += outChunk.length;
            });
            d.on('error', reject);
            d.on('end', resolve);
          });
          entry.writeChunks((chunk) => {
            // Copy each chunk because callers may reuse a scratch buffer across synchronous push() calls
            // while node:zlib DeflateRaw processes queued chunks asynchronously.
            const b = Buffer.from(chunk);
            crc = crc32Update(crc, b);
            uncompSize += b.length;
            d.write(b);
          });
          d.end();
          await done;
        }
      } else {
        throw new Error(`ZIP entry ${entry.name} missing data or writeChunks`);
      }

      // Patch Local File Header CRC / compressedSize / uncompressedSize
      const patch = Buffer.alloc(12);
      patch.writeUInt32LE(crc >>> 0, 0);
      patch.writeUInt32LE(compSize >>> 0, 4);
      patch.writeUInt32LE(uncompSize >>> 0, 8);
      writeSync(fd, patch, 0, 12, localHeaderOffset + 14);

      totalUncompressed += uncompSize;

      // Central Directory Header (46 + nameLen)
      const cdh = Buffer.alloc(46 + nameBuf.length);
      cdh.writeUInt32LE(0x02014b50, 0);
      cdh.writeUInt16LE(20, 4); // version made by
      cdh.writeUInt16LE(20, 6); // version needed
      cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
      cdh.writeUInt16LE(method, 10);
      cdh.writeUInt16LE(0, 12);
      cdh.writeUInt16LE(0x5421, 14);
      cdh.writeUInt32LE(crc >>> 0, 16);
      cdh.writeUInt32LE(compSize >>> 0, 20);
      cdh.writeUInt32LE(uncompSize >>> 0, 24);
      cdh.writeUInt16LE(nameBuf.length, 28);
      cdh.writeUInt16LE(0, 30);
      cdh.writeUInt16LE(0, 32);
      cdh.writeUInt16LE(0, 34);
      cdh.writeUInt16LE(0, 36);
      cdh.writeUInt32LE(0, 38);
      cdh.writeUInt32LE(localHeaderOffset >>> 0, 42);
      nameBuf.copy(cdh, 46);
      cdRecords.push(cdh);
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const rec of cdRecords) {
      writeAllSync(fd, rec);
      cdSize += rec.length;
      offset += rec.length;
    }

    // End of Central Directory (22 bytes)
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(cdRecords.length, 8);
    eocd.writeUInt16LE(cdRecords.length, 10);
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    writeAllSync(fd, eocd);
    offset += eocd.length;
  } finally {
    closeSync(fd);
  }

  if (existsSync(outPath)) rmSync(outPath, { force: true });
  const fsMod = await import('node:fs/promises');
  await fsMod.rename(tmpPath, outPath);
  return {
    path: outPath,
    zipBytes: offset,
    uncompressedBytes: totalUncompressed,
    entryCount: cdRecords.length,
  };
}

// ---------------------------------------------------------------------------
// Synthetic Multi-Entry Game ZIP Builder (20 MB, 100 MB, 500 MB, 1 GB)
// ---------------------------------------------------------------------------
function makeWebGameEntries(totalBytes, seedBase) {
  const entries = [];
  const indexHtml = Buffer.from(
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Synthetic M2 Export</title><link rel="stylesheet" href="TemplateData/style.css"></head>'
    + '<body><canvas id="canvas"></canvas><script src="Build/game.js"></script><script>GCP.ready();</script></body></html>\n',
  );
  const gcpJson = Buffer.from(JSON.stringify({
    title: 'Synthetic M2 Benchmark Build',
    requirements: { devices: ['desktop', 'mobile'], input: ['keyboard', 'touch'] },
  }));
  const styleCss = Buffer.from('html,body{margin:0;height:100%;background:#111}#canvas{width:100%;height:100%;display:block}\n');
  const bootJs = Buffer.from(
    'window.addEventListener("keydown",()=>{});requestAnimationFrame(function f(){requestAnimationFrame(f);});window.GCP?.ready();\n',
  );

  entries.push({ name: 'index.html', compress: true, data: indexHtml });
  entries.push({ name: 'gcp.json', compress: true, data: gcpJson });
  entries.push({ name: 'TemplateData/style.css', compress: true, data: styleCss });
  entries.push({ name: 'Build/game.js', compress: true, data: bootJs });

  let remaining = Math.max(0, totalBytes - indexHtml.length - gcpJson.length - styleCss.length - bootJs.length);
  const chunkSize = 4 * 1024 * 1024;
  let idx = 0;

  // Mix ~40% compressible game data (DEFLATE level 4) and ~60% random assets (DEFLATE level 1)
  // so every entry exercises real Deflate decompression (like `zip -r`), while keeping zip20mb < 25 MiB,
  // zip500mb < 600 MiB, and zip1gb > 600 MiB on disk.
  while (remaining > 0) {
    const size = Math.min(remaining, totalBytes >= 100 * 1024 * 1024 ? 16 * 1024 * 1024 : 2 * 1024 * 1024);
    const isCompressible = idx % 5 === 1 || idx % 5 === 3;
    const isWasm = idx === 0;
    const name = isWasm
      ? 'Build/game.wasm'
      : isCompressible
        ? `data/level_${String(idx).padStart(3, '0')}.json`
        : idx % 2 === 0
          ? `assets/tex_${String(idx).padStart(3, '0')}.bin`
          : `assets/audio_${String(idx).padStart(3, '0')}.ogg`;
    const entrySeed = seedBase + idx * 101;

    entries.push({
      name,
      compress: true,
      level: isCompressible ? 4 : 1,
      writeChunks: (push) => {
        let left = size;
        let part = 0;
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, size));
        while (left > 0) {
          const n = Math.min(buf.length, left);
          const slice = buf.subarray(0, n);
          if (isCompressible) fillCompressibleBytes(slice, entrySeed + part);
          else fillDeterministicBytes(slice, entrySeed + part);
          if (isWasm && part === 0 && n >= 8) {
            slice.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);
          }
          push(slice);
          left -= n;
          part++;
        }
      },
    });
    remaining -= size;
    idx++;
  }
  return entries;
}

function readCachedMeta(metaPath) {
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

export async function ensureZipCorpus(corpusDir = CORPUS_DIR, { includeLarge = true } = {}) {
  const zipsDir = join(corpusDir, 'zips');
  mkdirSync(zipsDir, { recursive: true });

  const specs = [
    { key: 'zip20mb', file: 'import-20mb.zip', targetUncomp: 20 * 1024 * 1024, seed: 2020 },
    ...(includeLarge
      ? [
          { key: 'zip100mb', file: 'game-100mb.zip', targetUncomp: 100 * 1024 * 1024, seed: 10000 },
          { key: 'zip500mb', file: 'game-500mb.zip', targetUncomp: 500 * 1024 * 1024, seed: 50000 },
          { key: 'zip1gb', file: 'game-1gb.zip', targetUncomp: 1024 * 1024 * 1024, seed: 102400 },
        ]
      : []),
  ];

  const out = {};
  for (const spec of specs) {
    const zipPath = join(zipsDir, spec.file);
    const metaPath = `${zipPath}.meta.json`;
    const cached = readCachedMeta(metaPath);
    if (
      cached
      && cached.corpusVersion === 3
      && existsSync(zipPath)
      && statSync(zipPath).size === cached.zipBytes
      && cached.targetUncomp === spec.targetUncomp
      && cached.seed === spec.seed
    ) {
      out[spec.key] = cached;
      continue;
    }
    const info = await writeStreamingZip(zipPath, makeWebGameEntries(spec.targetUncomp, spec.seed));
    const meta = { corpusVersion: 3, ...info, targetUncomp: spec.targetUncomp, seed: spec.seed };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
    out[spec.key] = meta;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1,200-File Synthetic Engine Export Folder (~35-45 MB)
// ---------------------------------------------------------------------------
export function ensureEngineExportFolder(corpusDir = CORPUS_DIR) {
  const folder = join(corpusDir, 'engine-export-1200');
  const markerPath = join(corpusDir, 'engine-export-1200.meta.json');
  const EXPECTED_FILES = 1200;
  const cached = readCachedMeta(markerPath);
  if (cached && cached.fileCount === EXPECTED_FILES && existsSync(join(folder, 'index.html'))) {
    return cached;
  }

  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });

  const writeEntry = (rel, buf) => {
    const full = join(folder, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
    return buf.length;
  };

  let count = 0;
  let totalBytes = 0;
  const add = (rel, buf) => {
    totalBytes += writeEntry(rel, buf);
    count++;
  };

  // Core 10 files (including engine runtime blobs)
  add('index.html', Buffer.from(
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Engine Export 1200</title><link rel="stylesheet" href="TemplateData/style.css"></head>'
    + '<body><canvas id="canvas"></canvas><script src="Build/Web.loader.js"></script><script>GCP.ready();</script></body></html>\n',
  ));
  add('gcp.json', Buffer.from('{"title":"Engine Export 1200","requirements":{"devices":["desktop","mobile"],"input":["keyboard","touch"]}}\n'));
  add('TemplateData/style.css', Buffer.from('html,body{margin:0;height:100%;background:#0e1116}#canvas{width:100%;height:100%;display:block}\n'));
  add('Build/Web.loader.js', Buffer.from('export function createEngine(c){return Promise.resolve(c);}\n'));
  add('Build/Web.framework.js', Buffer.from('export const frameworkVersion="4.3";\n' + '/* pad */\n'.repeat(2000)));

  const wasmBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
  fillDeterministicBytes(wasmBuf, 7701);
  wasmBuf.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);
  add('Build/Web.wasm', wasmBuf);

  const dataBuf = Buffer.allocUnsafe(8 * 1024 * 1024);
  fillDeterministicBytes(dataBuf, 7702);
  add('Build/Web.data', dataBuf);

  const pckBuf = Buffer.allocUnsafe(2 * 1024 * 1024);
  fillDeterministicBytes(pckBuf, 7703);
  pckBuf.write('GDPC', 0, 'ascii');
  add('Build/Web.pck', pckBuf);

  add('TemplateData/favicon.ico', Buffer.from([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 40, 0, 0, 0]));
  add('assets/i18n/café_manifest.json'.normalize('NFC'), Buffer.from('{"locale":"fr","title":"Café Quest"}\n'));

  // Remaining 1,190 files across JS, JSON, CSS, PNG-like, OGG-like
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const oggSig = Buffer.from('OggS\x00\x02', 'latin1');

  for (let i = 0; i < 350; i++) {
    const js = `export const MOD_${i} = ${i};\nexport function tick_${i}(dt){return dt*${(i % 7) + 1};}\n` + `// line ${i}\n`.repeat(120);
    add(`src/modules/mod_${String(i).padStart(3, '0')}.js`, Buffer.from(js));
  }
  for (let i = 0; i < 250; i++) {
    const json = JSON.stringify({
      level: i,
      tiles: Array.from({ length: 120 }, (_, k) => (i + k) % 16),
      spawns: [{ x: i % 32, y: (i * 3) % 32 }],
    });
    add(`data/levels/lvl_${String(i).padStart(3, '0')}.json`, Buffer.from(json));
  }
  for (let i = 0; i < 310; i++) {
    const sz = 24 * 1024 + (i % 8) * 2048;
    const b = Buffer.allocUnsafe(sz);
    fillDeterministicBytes(b, 8000 + i);
    pngSig.copy(b, 0);
    add(`assets/textures/tex_${String(i).padStart(3, '0')}.png`, b);
  }
  for (let i = 0; i < 220; i++) {
    const sz = 28 * 1024 + (i % 8) * 2048;
    const b = Buffer.allocUnsafe(sz);
    fillDeterministicBytes(b, 9000 + i);
    oggSig.copy(b, 0);
    add(`assets/audio/sfx_${String(i).padStart(3, '0')}.ogg`, b);
  }
  for (let i = 0; i < 60; i++) {
    const css = `.ui-${i}{padding:${i % 12}px;color:#${((i * 111) & 0xffffff).toString(16).padStart(6, '0')}}\n`.repeat(40);
    add(`styles/part_${String(i).padStart(2, '0')}.css`, Buffer.from(css));
  }

  const meta = { folder, fileCount: count, totalBytes };
  writeFileSync(markerPath, JSON.stringify(meta, null, 2) + '\n');
  return meta;
}

// ---------------------------------------------------------------------------
// Adversarial ZIP Bomb & Security Corpus
// ---------------------------------------------------------------------------
class BitWriter {
  constructor() {
    this.bytes = [];
    this.cur = 0;
    this.bit = 0;
  }
  push(val, n) {
    for (let i = 0; i < n; i++) {
      this.cur |= ((val >>> i) & 1) << this.bit++;
      if (this.bit === 8) {
        this.bytes.push(this.cur);
        this.cur = 0;
        this.bit = 0;
      }
    }
  }
  align() {
    if (this.bit > 0) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.bit = 0;
    }
  }
}

/** Valid RFC 7932 Brotli stream with a 70,000-byte metadata block (0 output in first 64 KB) followed by MZ payload. */
export function buildPaddedBrotliBomb(padBytes = 70000) {
  const bw1 = new BitWriter();
  bw1.push(0, 1); // WBITS = 16
  bw1.push(0, 1); // ISLAST = 0
  bw1.push(3, 2); // MNIBBLES = 0 (metadata block)
  bw1.push(0, 1); // reserved = 0
  bw1.push(3, 2); // MSKIPLEN = 3 bytes
  bw1.push(padBytes - 1, 24);
  bw1.align();

  const bw2 = new BitWriter();
  bw2.push(0, 1); // ISLAST = 0
  bw2.push(0, 2); // MNIBBLES = 4
  const payLen = 512;
  bw2.push(payLen - 1, 16);
  bw2.push(1, 1); // ISUNCOMPRESSED = 1
  bw2.align();

  const pay = Buffer.alloc(payLen, 0x41);
  pay[0] = 0x4d; // 'M'
  pay[1] = 0x5a; // 'Z'

  const bw3 = new BitWriter();
  bw3.push(1, 1); // ISLAST = 1
  bw3.push(1, 1); // ISLASTEMPTY = 1
  bw3.align();

  return new Uint8Array(Buffer.concat([
    Buffer.from(bw1.bytes),
    Buffer.alloc(padBytes, 0x61),
    Buffer.from(bw2.bytes),
    pay,
    Buffer.from(bw3.bytes),
  ]));
}

export async function ensureAdversarialCorpus(corpusDir = CORPUS_DIR) {
  const advDir = join(corpusDir, 'adversarial');
  const markerPath = join(advDir, 'manifest.json');
  const cached = readCachedMeta(markerPath);
  if (cached && cached.corpusVersion === 2 && existsSync(cached.files?.bomb100mb) && existsSync(cached.files?.paddedBr)) {
    return cached;
  }

  mkdirSync(advDir, { recursive: true });
  const files = {};

  // 1. 100 MB zeros high compression-ratio ZIP bomb
  const bombPath = join(advDir, 'bomb-100mb-zeros.zip');
  await writeStreamingZip(bombPath, [
    { name: 'index.html', compress: true, data: Buffer.from('<!doctype html><canvas></canvas>') },
    {
      name: 'bomb.data',
      compress: true,
      level: 9,
      writeChunks: (push) => {
        const zeroChunk = Buffer.alloc(1024 * 1024, 0);
        for (let i = 0; i < 100; i++) push(zeroChunk);
      },
    },
  ]);
  files.bomb100mb = bombPath;

  // 2. Declared-vs-actual originalSize mismatch in Central Directory:
  //    - understated.js: CD/LFH declare 100 B, actual deflate stream is 8192 B (fflate silently truncates to 100!)
  //    - overstated.js: CD/LFH declare 8192 B, actual deflate stream is 100 B (caught by got !== sizes[n])
  const mismatchPath = join(advDir, 'size-mismatch.zip');
  await writeStreamingZip(mismatchPath, [
    { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
    { name: 'understated.js', compress: true, data: Buffer.alloc(8192, 0x41) },
    { name: 'overstated.js', compress: true, data: Buffer.alloc(100, 0x42) },
  ]);
  {
    const buf = readFileSync(mismatchPath);
    const cdOffsets = [];
    for (let pos = 0; (pos = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), pos)) >= 0; pos += 4) cdOffsets.push(pos);
    const lfOffsets = [];
    for (let pos = 0; (pos = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), pos)) >= 0; pos += 4) lfOffsets.push(pos);
    if (cdOffsets.length >= 3 && lfOffsets.length >= 3) {
      buf.writeUInt32LE(100, cdOffsets[1] + 24);
      buf.writeUInt32LE(100, lfOffsets[1] + 22);
      buf.writeUInt32LE(8192, cdOffsets[2] + 24);
      buf.writeUInt32LE(8192, lfOffsets[2] + 22);
    }
    writeFileSync(mismatchPath, buf);
  }
  files.sizeMismatch = mismatchPath;

  // 3. Duplicate raw name (two entries both named aaaa.js: 200 KB vs 1 byte)
  const dupeRawPath = join(advDir, 'dupe-raw.zip');
  await writeStreamingZip(dupeRawPath, [
    { name: 'aaaa.js', compress: true, level: 9, data: Buffer.alloc(200000, 0x78) },
    { name: 'bbbb.js', compress: true, level: 9, data: Buffer.from('y') },
  ]);
  {
    const buf = readFileSync(dupeRawPath);
    for (let i = buf.indexOf('bbbb.js'); i >= 0; i = buf.indexOf('bbbb.js', i + 1)) {
      buf.write('aaaa.js', i, 'utf8');
    }
    writeFileSync(dupeRawPath, buf);
  }
  files.dupeRaw = dupeRawPath;

  // 4. Duplicate NFC vs NFD paths
  const dupeNfcPath = join(advDir, 'dupe-nfc-nfd.zip');
  await writeStreamingZip(dupeNfcPath, [
    { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
    { name: 'caf\u00e9.png', compress: false, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]) },
    { name: 'cafe\u0301.png', compress: false, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]) },
  ]);
  files.dupeNfcNfd = dupeNfcPath;

  // 5. Duplicate backslash & case-colliding paths
  const dupeSlashCasePath = join(advDir, 'dupe-backslash-case.zip');
  await writeStreamingZip(dupeSlashCasePath, [
    { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
    { name: 'js/main.js', compress: true, data: Buffer.from('export const a=1;') },
    { name: 'js\\main.js', compress: true, data: Buffer.from('export const a=2;') },
    { name: './js/sub.js', compress: true, data: Buffer.from('export const b=1;') },
    { name: 'js/sub.js', compress: true, data: Buffer.from('export const b=2;') },
    { name: 'Assets/Logo.png', compress: false, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]) },
    { name: 'assets/logo.png', compress: false, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 4]) },
  ]);
  files.dupeBackslashCase = dupeSlashCasePath;

  // 6. .exe (MZ) disguised as .bin.gz, .data.gz, .data.br, and double-gzip .unityweb
  const mzExe = Buffer.alloc(4096, 0x01);
  mzExe[0] = 0x4d;
  mzExe[1] = 0x5a;
  mzExe[2] = 0x90;
  mzExe[3] = 0x00;

  const exeBinGz = gzipSync(mzExe);
  files.disguisedExeBinGz = join(advDir, 'disguised-exe.bin.gz');
  writeFileSync(files.disguisedExeBinGz, exeBinGz);

  files.disguisedExeDataGz = join(advDir, 'disguised-exe.data.gz');
  writeFileSync(files.disguisedExeDataGz, exeBinGz);

  files.disguisedExeDataBr = join(advDir, 'disguised-exe.data.br');
  writeFileSync(files.disguisedExeDataBr, brotliCompressSync(mzExe));

  files.doubleGzipUnityweb = join(advDir, 'double-gzip.data.unityweb');
  writeFileSync(files.doubleGzipUnityweb, gzipSync(exeBinGz));

  // 7. Padding-prefixed .br bomb (0 output after 64 KB input) & padding-prefixed .gz
  files.paddedBr = join(advDir, 'padded-64k.br');
  writeFileSync(files.paddedBr, buildPaddedBrotliBomb(70000));

  const gzHdr = Buffer.from(exeBinGz.subarray(0, 10));
  gzHdr[3] |= 0x08; // FNAME flag
  files.paddedGz = join(advDir, 'padded-64k.gz');
  writeFileSync(files.paddedGz, Buffer.concat([gzHdr, Buffer.alloc(70000, 0x61), Buffer.from([0]), exeBinGz.subarray(10)]));

  // 8. nonWebTail trailer payload (DMG koly trailer at length - 512)
  const dmgBuf = Buffer.alloc(1024 * 1024 + 512, 0x22);
  dmgBuf.write('koly', dmgBuf.length - 512, 'ascii');
  files.dmgTail = join(advDir, 'dmg-tail-payload.data');
  writeFileSync(files.dmgTail, dmgBuf);

  const meta = { corpusVersion: 2, dir: advDir, files };
  writeFileSync(markerPath, JSON.stringify(meta, null, 2) + '\n');
  return meta;
}

// ---------------------------------------------------------------------------
// Compressed upload-check Benchmark Payloads (64 KB heads & 512 KB texts)
// ---------------------------------------------------------------------------
export function buildUploadCheckPayloads() {
  const wasm = new Uint8Array(300_000);
  fillDeterministicBytes(wasm, 31337);
  wasm.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);

  const validWasmBrHead = new Uint8Array(brotliCompressSync(wasm)).subarray(0, 65536);
  const validWasmGzHead = new Uint8Array(gzipSync(wasm)).subarray(0, 65536);

  const mz = new Uint8Array(4096).fill(1);
  mz.set([0x4d, 0x5a, 0x90, 0x00], 0);
  const disguisedExeGz = new Uint8Array(gzipSync(mz));
  const disguisedExeBr = new Uint8Array(brotliCompressSync(mz));
  const paddedBrHead = buildPaddedBrotliBomb(70000).subarray(0, 65536);

  // 64 MB zero gzip bomb (compressed to ~64 KB)
  const bomb64Mb = new Uint8Array(gzipSync(new Uint8Array(64 * 1024 * 1024), { level: 9 }));
  const bomb64MbHead = bomb64Mb.subarray(0, Math.min(65536, bomb64Mb.length));

  // 512 KB JS text for inflateText
  const jsBuf = Buffer.alloc(512 * 1024);
  const line = 'export function step(x){return (x*1.01)+0.5;} // deterministic payload\n';
  for (let off = 0; off < jsBuf.length; ) {
    const n = jsBuf.write(line, off, Math.min(line.length, jsBuf.length - off), 'utf8');
    off += n || 1;
  }
  const text512KbStr = jsBuf.toString('utf8');
  const text512KbBr = new Uint8Array(brotliCompressSync(jsBuf));
  const text512KbGz = new Uint8Array(gzipSync(jsBuf));
  const expectedTextSha = createHash('sha256').update(jsBuf).digest('hex');

  return {
    validWasmBrHead,
    validWasmGzHead,
    disguisedExeGz,
    disguisedExeBr,
    paddedBrHead,
    bomb64MbHead,
    text512KbStr,
    text512KbBr,
    text512KbGz,
    expectedTextSha,
  };
}

export async function buildAllM2Corpora(opts = {}) {
  const corpusDir = opts.corpusDir || CORPUS_DIR;
  const zips = await ensureZipCorpus(corpusDir, { includeLarge: opts.includeLarge ?? true });
  const engineExport = ensureEngineExportFolder(corpusDir);
  const adversarial = await ensureAdversarialCorpus(corpusDir);
  const uploadCheck = buildUploadCheckPayloads();
  return { corpusDir, zips, engineExport, adversarial, uploadCheck };
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  const t0 = performance.now();
  const res = await buildAllM2Corpora({ includeLarge: !process.argv.includes('--skip-large') });
  console.log(`Generated M2 corpus in ${res.corpusDir} (${((performance.now() - t0) / 1000).toFixed(2)}s):`);
  for (const [k, v] of Object.entries(res.zips)) {
    console.log(`  ${k}: ${(v.zipBytes / 1048576).toFixed(1)} MiB zip / ${(v.uncompressedBytes / 1048576).toFixed(1)} MiB uncomp (${v.entryCount} entries)`);
  }
  console.log(`  engineExport: ${res.engineExport.fileCount} files (${(res.engineExport.totalBytes / 1048576).toFixed(1)} MiB)`);
  console.log(`  adversarial: ${Object.keys(res.adversarial.files).length} files`);
}
