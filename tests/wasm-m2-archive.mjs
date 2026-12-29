// M2 Archive-Guard Verification: Server Streaming Guard, Browser Web Worker Wasm & Windows Native CLI
// (SPEC.md §4 M2 & §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, gzipSync } from 'node:zlib';

import {
  buildUploadCheckPayloads,
  CORPUS_DIR,
  crc32,
  ensureAdversarialCorpus,
  ensureEngineExportFolder,
  fillDeterministicBytes,
  writeStreamingZip,
} from '../scripts/m2-corpus.mjs';
import { inflateStart, inflateText, nonWebUpload } from '../src/upload-check.js';
import { nonWebTail } from '../src/web-only.js';
import {
  hasLocalComputeWasm,
  zipExtractLocalSync,
  zipInspectLocalSync,
} from '../src/compute-client.js';

const shim = 'data:text/javascript,' + encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}',
);
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BROWSER_WASM_PATH = join(ROOT, 'web/public/wasm/archive_guard_bg.wasm');

const tools = await import('../src/mcp/tools.ts');
const workerMod = await import('../web/src/upload-worker.ts');

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function createSharedSqlTemplate() {
  const sql = new DatabaseSync(':memory:');
  const { readdirSync } = requireFs();
  const migDir = join(ROOT, 'migrations');
  for (const f of readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(join(migDir, f), 'utf8'));
  }
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@x.test', 'U', '', 'user', 'active', 0)");
  sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, storage_bytes, created_at, updated_at) VALUES ('p1', 'u1', 'p1', 'P', 'draft', 104857600, 0, 0)");
  return sql;
}

let sharedSql = null;

function makeMockImportEnv({ storageBytes = 104857600 } = {}) {
  if (!sharedSql) sharedSql = createSharedSqlTemplate();
  const sql = sharedSql;
  sql.exec("DELETE FROM files WHERE project_id = 'p1'");
  sql.exec(`UPDATE projects SET storage_bytes = ${Number(storageBytes)} WHERE id = 'p1'`);

  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    exec: () => sql.prepare(q).run(...args),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  const store = new Map();
  return {
    DB: { prepare: (q) => stmt(q), batch: async (l) => l.map((s) => s.exec()), sql },
    FILES: {
      put: async (k, v, o) => {
        store.set(k, { bytes: new Uint8Array(v), meta: o?.httpMetadata });
      },
      get: async (k) => {
        const o = store.get(k);
        return o
          ? {
              body: o.bytes,
              size: o.bytes.byteLength,
              text: async () => new TextDecoder().decode(o.bytes),
              arrayBuffer: async () => o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength),
              httpMetadata: o.meta,
            }
          : null;
      },
      delete: async (k) => { store.delete(k); },
    },
    store,
    project: sql.prepare("SELECT * FROM projects WHERE id = 'p1'").get(),
  };
}

function requireFs() {
  return process.getBuiltinModule('node:fs');
}

function findHearthcadeExe() {
  const candidates = [];
  if (process.env.HC_CLI_BIN) candidates.push(process.env.HC_CLI_BIN);
  if (process.env.CARGO_TARGET_DIR) {
    candidates.push(join(process.env.CARGO_TARGET_DIR, 'x86_64-pc-windows-msvc', 'release', 'hearthcade.exe'));
    candidates.push(join(process.env.CARGO_TARGET_DIR, 'release', 'hearthcade.exe'));
  }
  if (process.platform === 'win32') {
    candidates.push('D:\\Cargo\\target\\x86_64-pc-windows-msvc\\release\\hearthcade.exe');
  }
  candidates.push(
    join(ROOT, 'target/x86_64-pc-windows-msvc/release/hearthcade.exe'),
    join(ROOT, 'cli/target/x86_64-pc-windows-msvc/release/hearthcade.exe'),
  );
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

function openDiskSliceable(filePath) {
  const fd = openSync(filePath, 'r');
  const size = statSync(filePath).size;
  return {
    size,
    slice(start = 0, end = size) {
      const s = Math.max(0, Math.min(size, start));
      const e = Math.max(s, Math.min(size, end));
      const len = e - s;
      return {
        async arrayBuffer() {
          const buf = Buffer.allocUnsafe(len);
          let off = 0;
          while (off < len) {
            const n = readSync(fd, buf, off, len - off, s + off);
            if (n <= 0) break;
            off += n;
          }
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + off);
        },
      };
    },
    close() { closeSync(fd); },
  };
}

/**
 * Builds an in-memory virtual SliceableFile representing a valid multi-entry ZIP of arbitrary size (e.g. 512 MiB
 * or 1 GiB) with zero 1 GB disk/RAM allocation: `slice(start, end)` synthesizes exact deterministic bytes on demand.
 */
function createVirtualLargeZip({ entryCount = 64, entryBytes = 16 * 1024 * 1024 } = {}) {
  const indexHtml = Buffer.from('<!doctype html><html><body><canvas></canvas></body></html>\n');
  const blockUnit = Buffer.allocUnsafe(256 * 1024);
  fillDeterministicBytes(blockUnit, 0x5151_2026);
  // Precompute CRC32 of a full `entryBytes` repeating `blockUnit` entry
  let unitCrc = 0;
  for (let off = 0; off < entryBytes; off += blockUnit.length) {
    const take = Math.min(blockUnit.length, entryBytes - off);
    unitCrc = crc32UpdateBuf(unitCrc, blockUnit.subarray(0, take));
  }

  const segments = []; // { start, end, kind, data?, entryBytes? }
  const cdRecords = [];
  let offset = 0;

  const pushSegment = (buf) => {
    segments.push({ start: offset, end: offset + buf.length, kind: 'buf', data: buf });
    offset += buf.length;
  };

  const addEntry = (name, size, crc, dataBuf) => {
    const nameBuf = Buffer.from(name, 'utf8');
    const localHeaderOffset = offset;
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(size >>> 0, 18);
    lfh.writeUInt32LE(size >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);
    pushSegment(lfh);

    if (dataBuf) {
      pushSegment(dataBuf);
    } else {
      segments.push({ start: offset, end: offset + size, kind: 'repeat', entryBytes: size });
      offset += size;
    }

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc >>> 0, 16);
    cdh.writeUInt32LE(size >>> 0, 20);
    cdh.writeUInt32LE(size >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(localHeaderOffset >>> 0, 42);
    nameBuf.copy(cdh, 46);
    cdRecords.push(cdh);
  };

  addEntry('index.html', indexHtml.length, crc32(indexHtml), indexHtml);
  for (let i = 0; i < entryCount; i++) {
    addEntry(`assets/chunk_${String(i).padStart(3, '0')}.bin`, entryBytes, unitCrc, null);
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cdRecords);
  pushSegment(cdBuf);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(cdRecords.length, 8);
  eocd.writeUInt16LE(cdRecords.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  pushSegment(eocd);

  const totalSize = offset;
  const findSeg = (pos) => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const seg = segments[mid];
      if (pos < seg.start) hi = mid - 1;
      else if (pos >= seg.end) lo = mid + 1;
      else return seg;
    }
    return null;
  };

  return {
    size: totalSize,
    entryCount: cdRecords.length,
    slice(start = 0, end = totalSize) {
      const s = Math.max(0, Math.min(totalSize, start));
      const e = Math.max(s, Math.min(totalSize, end));
      const outLen = e - s;
      return {
        async arrayBuffer() {
          const out = Buffer.allocUnsafe(outLen);
          let cur = s;
          let outOff = 0;
          while (cur < e) {
            const seg = findSeg(cur);
            if (!seg) break;
            const segOff = cur - seg.start;
            const take = Math.min(e - cur, seg.end - cur);
            if (seg.kind === 'buf') {
              seg.data.copy(out, outOff, segOff, segOff + take);
            } else {
              let rem = take;
              let p = segOff;
              let dst = outOff;
              while (rem > 0) {
                const mod = p % blockUnit.length;
                const copyN = Math.min(rem, blockUnit.length - mod);
                blockUnit.copy(out, dst, mod, mod + copyN);
                p += copyN;
                dst += copyN;
                rem -= copyN;
              }
            }
            cur += take;
            outOff += take;
          }
          return out.buffer.slice(out.byteOffset, out.byteOffset + outLen);
        },
      };
    },
  };
}

function crc32UpdateBuf(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    let x = (c ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) x = (x & 1) ? (0xedb88320 ^ (x >>> 1)) : (x >>> 1);
    c = x ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function inspectWasmBinaryForSimd(wasmBytes) {
  let i = 8;
  const readLeb = () => {
    let r = 0;
    let s = 0;
    while (true) {
      const byte = wasmBytes[i++];
      r |= (byte & 0x7f) << s;
      if (!(byte & 0x80)) return r >>> 0;
      s += 7;
    }
  };
  let v128Types = 0;
  let v128Globals = 0;
  let v128Locals = 0;
  while (i < wasmBytes.length) {
    const id = wasmBytes[i++];
    const len = readLeb();
    const end = i + len;
    if (id === 1) {
      const n = readLeb();
      for (let t = 0; t < n; t++) {
        i++; // form 0x60
        const pc = readLeb();
        for (let k = 0; k < pc; k++) if (wasmBytes[i++] === 0x7b) v128Types++;
        const rc = readLeb();
        for (let k = 0; k < rc; k++) if (wasmBytes[i++] === 0x7b) v128Types++;
      }
    } else if (id === 6) {
      const n = readLeb();
      for (let g = 0; g < n; g++) {
        if (wasmBytes[i++] === 0x7b) v128Globals++;
        i++; // mut
        while (i < end && wasmBytes[i++] !== 0x0b) { /* skip init_expr */ }
      }
    } else if (id === 10) {
      const n = readLeb();
      for (let f = 0; f < n; f++) {
        const fsize = readLeb();
        const fend = i + fsize;
        const ldecl = readLeb();
        for (let l = 0; l < ldecl; l++) {
          readLeb();
          if (wasmBytes[i++] === 0x7b) v128Locals++;
        }
        i = fend;
      }
    }
    i = end;
  }
  return { v128Types, v128Globals, v128Locals };
}

// ===========================================================================
// 1. Server upload-check.js & importZip Adversarial Corpus Tests
// ===========================================================================
test('M2 Server Guard: upload-check.js (nonWebUpload / inflateStart / inflateText) against adversarial payloads via Wasm', async () => {
  assert.equal(hasLocalComputeWasm(), true, 'hc_compute_wasm.wasm must be present');

  const tmpCorpus = mkdtempSync(join(tmpdir(), 'hc-m2-adv-test-'));
  try {
    const adv = await ensureAdversarialCorpus(tmpCorpus);
    const uc = buildUploadCheckPayloads();

    // Legitimate compressed WASM head passes
    assert.equal(await nonWebUpload(uc.validWasmBrHead, 'Build/Web.wasm.br', false), null);
    assert.equal(await nonWebUpload(uc.validWasmGzHead, 'Build/Web.wasm.gz', false), null);

    // Adversarial disguised binaries & padding bombs
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeBinGz)), 'Build/Web.bin.gz', true),
      'a Windows program (exe or dll), compressed with gzip',
    );
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataGz)), 'Build/Web.data.gz', true),
      'a Windows program (exe or dll), compressed with gzip',
    );
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataBr)), 'Build/Web.data.br', true),
      'a Windows program (exe or dll), compressed with Brotli',
    );
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.doubleGzipUnityweb)), 'Build/Web.data.unityweb', true),
      'a compressed archive (rar, 7z, xz, bzip2 or gzip), compressed with gzip',
    );
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedBr)).subarray(0, 65536), 'Build/Web.data.br', false),
      'Brotli data whose first 64 KB decompress to nothing, so what it holds cannot be checked',
    );
    assert.equal(
      await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedGz)).subarray(0, 65536), 'Build/Web.data.gz', false),
      'gzip data whose first 64 KB decompress to nothing, so what it holds cannot be checked',
    );

    // Multi-member gzip where member 1 ends on an exact 256-byte chunk boundary and member 2 holds MZ\x90\x00
    const emptyGz = gzipSync(Buffer.alloc(0));
    const m1 = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0x03]),
      Buffer.alloc(235, 0x61),
      Buffer.from([0x00]),
      emptyGz.subarray(10),
    ]);
    assert.equal(m1.length, 256);
    const m2 = gzipSync(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
    const multiGz = new Uint8Array(Buffer.concat([m1, m2]));
    const multiTrue = await inflateStart(multiGz, 'gzip', { want: 512, whole: true, step: 256 });
    assert.equal(multiTrue.error, null);
    assert.equal(multiTrue.ended, true);
    assert.deepEqual(Buffer.from(multiTrue.bytes), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
    const multiFalse = await inflateStart(multiGz, 'gzip', { want: 512, whole: false, step: 256 });
    assert.equal(multiFalse.error, null);
    assert.deepEqual(Buffer.from(multiFalse.bytes), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
    assert.equal(
      await nonWebUpload(multiGz, 'Build/Web.data.gz', true),
      'a Windows program (exe or dll), compressed with gzip',
    );
    assert.equal(
      await nonWebUpload(multiGz, 'Build/Web.data.gz', false),
      'a Windows program (exe or dll), compressed with gzip',
    );

    // Whole padded .br bomb rejected via inflateStart & nonWebUpload(whole=true)
    const paddedBrFull = new Uint8Array(readFileSync(adv.files.paddedBr));
    const paddedBrInf = await inflateStart(paddedBrFull, 'br', { want: 512, whole: true });
    assert.match(paddedBrInf.error || '', /padding bomb/);
    assert.ok(await nonWebUpload(paddedBrFull, 'Build/Web.data.br', true));

    // DMG tail detection
    const dmg = new Uint8Array(readFileSync(adv.files.dmgTail));
    assert.equal(nonWebTail(dmg.subarray(-512)), 'a macOS disk image (dmg)');

    // Bounded inflateStart on 64 MB gzip bomb (stops strictly at 512 bytes)
    const bombRes = await inflateStart(uc.bomb64MbHead, 'gzip', { want: 512, whole: false });
    assert.equal(bombRes.error, null);
    assert.equal(bombRes.full, true);
    assert.equal(bombRes.bytes.byteLength, 512);
    assert.ok(bombRes.bytes.every((b) => b === 0));

    // inflateText exact parity + cap overflow returns null
    const txtBr = await inflateText(uc.text512KbBr, 'br', 1048576);
    const txtGz = await inflateText(uc.text512KbGz, 'gzip', 1048576);
    assert.equal(txtBr, uc.text512KbStr);
    assert.equal(txtGz, uc.text512KbStr);
    assert.equal(sha256Hex(Buffer.from(txtBr, 'utf8')), uc.expectedTextSha);
    assert.equal(await inflateText(uc.text512KbBr, 'br', 1024), null, 'exceeding cap must return null');
    assert.equal(await inflateText(uc.text512KbGz, 'gzip', 1024), null, 'exceeding cap must return null');
  } finally {
    rmSync(tmpCorpus, { recursive: true, force: true });
  }
});

test('M2 Server Guard: importZip & zipInspect/zipExtract reject bomb, BOTH understated & overstated sizes, dupes, NFC/backslash conflicts, and DMG tail', async () => {
  const tmpCorpus = mkdtempSync(join(tmpdir(), 'hc-m2-zip-test-'));
  try {
    const adv = await ensureAdversarialCorpus(tmpCorpus);

    // 1. 100 MB zeros ZIP bomb: zipInspect reads CD without inflating bomb; importZip rejects before writing
    const bombBytes = new Uint8Array(readFileSync(adv.files.bomb100mb));
    const bombIns = zipInspectLocalSync(bombBytes);
    assert.equal(bombIns.entries.length, 2);
    assert.equal(bombIns.entries[1].originalSize, 100 * 1024 * 1024);
    const bombEnv = makeMockImportEnv({ storageBytes: 50 * 1024 * 1024 });
    await assert.rejects(
      () => tools.importZip(bombEnv, bombEnv.project, bombBytes, true, 'p1'),
      /room|limit|fit|storage|space|MB/i,
    );
    assert.equal(bombEnv.store.size, 0, '100MB bomb must be rejected before any R2 write');

    // 2. size-mismatch.zip: rejects BOTH understated (100B declared, 8192B stream) AND overstated (8192B declared, 100B stream)
    const mismatchBytes = new Uint8Array(readFileSync(adv.files.sizeMismatch));
    const misIns = zipInspectLocalSync(mismatchBytes);
    const understatedEntry = misIns.entries.find((e) => e.rawName === 'understated.js');
    const overstatedEntry = misIns.entries.find((e) => e.rawName === 'overstated.js');
    assert.ok(understatedEntry && overstatedEntry);

    assert.throws(
      () => zipExtractLocalSync(
        [{
          rawName: understatedEntry.rawName,
          cleanPath: 'understated.js',
          method: understatedEntry.method,
          originalSize: understatedEntry.originalSize,
          crc32: understatedEntry.crc32,
          sliceOffset: 0,
          compressedSize: understatedEntry.compressedSize,
          checkNonWeb: true,
        }],
        mismatchBytes.subarray(understatedEntry.dataOffset, understatedEntry.dataOffset + understatedEntry.compressedSize),
      ),
      /unpacks to more than|100 bytes/,
    );
    assert.throws(
      () => zipExtractLocalSync(
        [{
          rawName: overstatedEntry.rawName,
          cleanPath: 'overstated.js',
          method: overstatedEntry.method,
          originalSize: overstatedEntry.originalSize,
          crc32: overstatedEntry.crc32,
          sliceOffset: 0,
          compressedSize: overstatedEntry.compressedSize,
          checkNonWeb: true,
        }],
        mismatchBytes.subarray(overstatedEntry.dataOffset, overstatedEntry.dataOffset + overstatedEntry.compressedSize),
      ),
      /unpacks to 100 bytes, not the 8192 bytes/,
    );

    const misEnv = makeMockImportEnv();
    await assert.rejects(
      () => tools.importZip(misEnv, misEnv.project, mismatchBytes, true, 'p1'),
      /unpacks to/,
    );

    // Also test an isolated overstated-only ZIP through importZip
    const overstatedOnlyPath = join(tmpCorpus, 'overstated-only.zip');
    await writeStreamingZip(overstatedOnlyPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
      { name: 'overstated.js', compress: true, data: Buffer.alloc(100, 0x42) },
    ]);
    {
      const buf = Buffer.from(readFileSync(overstatedOnlyPath));
      const cdOff = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 4);
      const lfOff = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04])) + 4);
      buf.writeUInt32LE(8192, cdOff + 24);
      buf.writeUInt32LE(8192, lfOff + 22);
      const overEnv = makeMockImportEnv();
      await assert.rejects(
        () => tools.importZip(overEnv, overEnv.project, new Uint8Array(buf), true, 'p1'),
        /unpacks to 100 bytes, not the 8192 bytes/,
      );
    }

    // 3. Duplicate raw name, NFC/NFD collision, backslash & dot conflicts
    for (const [label, filePath, re] of [
      ['dupe-raw', adv.files.dupeRaw, /more than once/],
      ['dupe-nfc-nfd', adv.files.dupeNfcNfd, /more than one file for.*café\.png/],
      ['dupe-backslash-case', adv.files.dupeBackslashCase, /more than one file for/],
    ]) {
      const env = makeMockImportEnv();
      const bytes = new Uint8Array(readFileSync(filePath));
      await assert.rejects(
        () => tools.importZip(env, env.project, bytes, true, 'p1'),
        re,
        `${label} must be rejected`,
      );
      assert.equal(env.store.size, 0, `${label} must write 0 files`);
    }

    // Case-colliding paths stay distinct in planZip
    const slashIns = zipInspectLocalSync(new Uint8Array(readFileSync(adv.files.dupeBackslashCase)));
    assert.deepEqual(slashIns.conflicts.sort(), ['js/main.js', 'js/sub.js']);

    // 4. DMG tail payload inside a ZIP is rejected by importZip
    const dmgZipPath = join(tmpCorpus, 'dmg-in-zip.zip');
    await writeStreamingZip(dmgZipPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
      { name: 'assets/disk.data', compress: false, data: readFileSync(adv.files.dmgTail) },
    ]);
    const dmgEnv = makeMockImportEnv();
    await assert.rejects(
      () => tools.importZip(dmgEnv, dmgEnv.project, new Uint8Array(readFileSync(dmgZipPath)), true, 'p1'),
      /macOS disk image \(dmg\)/,
    );

    // 5. Disguised .exe.data.gz inside a ZIP is rejected by importZip
    const exeZipPath = join(tmpCorpus, 'exe-in-zip.zip');
    await writeStreamingZip(exeZipPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
      { name: 'Build/Web.data.gz', compress: false, data: readFileSync(adv.files.disguisedExeDataGz) },
    ]);
    const exeEnv = makeMockImportEnv();
    await assert.rejects(
      () => tools.importZip(exeEnv, exeEnv.project, new Uint8Array(readFileSync(exeZipPath)), true, 'p1'),
      /Windows program \(exe or dll\), compressed with gzip/,
    );

    // 6. Path traversal (../evil.js, \..\evil.js, sub/../../evil3.js) & NUL byte filenames skipped without writing
    const travZipPath = join(tmpCorpus, 'traversal-nul.zip');
    await writeStreamingZip(travZipPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>ok') },
      { name: '../evil.js', compress: true, data: Buffer.from('alert(1)') },
      { name: '\\..\\evil2.js', compress: true, data: Buffer.from('alert(2)') },
      { name: 'sub/../../evil3.js', compress: true, data: Buffer.from('alert(3)') },
      { name: 'foo\0bar.js', compress: true, data: Buffer.from('alert(4)') },
    ]);
    const travEnv = makeMockImportEnv();
    const travRes = await tools.importZip(travEnv, travEnv.project, new Uint8Array(readFileSync(travZipPath)), true, 'p1');
    assert.deepEqual(travRes.written, ['index.html']);
    assert.deepEqual([...travEnv.store.keys()], ['ws/p1/index.html']);
    assert.equal(travRes.skipped.length, 4);

    // 7. Distinct-case paths stay distinct (no false collision)
    const caseZipPath = join(tmpCorpus, 'distinct-case.zip');
    await writeStreamingZip(caseZipPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
      { name: 'Assets/Logo.png', compress: false, data: Buffer.from('PNG1') },
      { name: 'Assets/logo.png', compress: false, data: Buffer.from('PNG2') },
    ]);
    const caseEnv = makeMockImportEnv();
    const caseRes = await tools.importZip(caseEnv, caseEnv.project, new Uint8Array(readFileSync(caseZipPath)), true, 'p1');
    assert.deepEqual(caseRes.written.sort(), ['Assets/Logo.png', 'Assets/logo.png', 'index.html']);

    // 8. CRC32 bitflip corruption rejected on both STORE and DEFLATE
    for (const compress of [false, true]) {
      const crcZipPath = join(tmpCorpus, `bad-crc-${compress ? 'deflate' : 'store'}.zip`);
      await writeStreamingZip(crcZipPath, [
        { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
        { name: 'app.js', compress, data: Buffer.from('console.log("crc32");') },
      ]);
      const buf = Buffer.from(readFileSync(crcZipPath));
      const cd2 = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 4);
      buf.writeUInt32LE((buf.readUInt32LE(cd2 + 16) ^ 1) >>> 0, cd2 + 16);
      const crcEnv = makeMockImportEnv();
      await assert.rejects(
        () => tools.importZip(crcEnv, crcEnv.project, new Uint8Array(buf), true, 'p1'),
        /CRC32 mismatch/,
      );
    }

    // 9. Clean multi-entry ZIP round-trip (STORE + DEFLATE + top-level folder strip + SHA parity)
    const okZipPath = join(tmpCorpus, 'clean-roundtrip.zip');
    const jsPayload = Buffer.alloc(700 * 1024);
    fillDeterministicBytes(jsPayload, 9911);
    const cssPayload = Buffer.from('body{margin:0;background:#111}');
    await writeStreamingZip(okZipPath, [
      { name: 'Export/index.html', compress: true, data: Buffer.from('<!doctype html><script src="app.js"></script>') },
      { name: 'Export/app.js', compress: true, data: jsPayload },
      { name: 'Export/style.css', compress: false, data: cssPayload },
    ]);
    const okEnv = makeMockImportEnv();
    const res = await tools.importZip(okEnv, okEnv.project, new Uint8Array(readFileSync(okZipPath)), true, 'p1');
    assert.deepEqual(res.written.sort(), ['app.js', 'index.html', 'style.css']);
    assert.equal(sha256Hex(okEnv.store.get('ws/p1/app.js').bytes), sha256Hex(jsPayload));
    assert.equal(sha256Hex(okEnv.store.get('ws/p1/style.css').bytes), sha256Hex(cssPayload));
  } finally {
    rmSync(tmpCorpus, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Browser Web Worker Wasm (web/src/upload-worker.ts + archive_guard_bg.wasm)
// ===========================================================================
test('M2 Browser Wasm binary invariants: < 350 KB gzip, 0 host imports, 0 SIMD128, and 0 FCP/TTI leakage in dist/', () => {
  assert.equal(existsSync(BROWSER_WASM_PATH), true, 'web/public/wasm/archive_guard_bg.wasm must exist');
  const wasmBytes = readFileSync(BROWSER_WASM_PATH);
  const gzBytes = gzipSync(wasmBytes, { level: 9 }).length;
  assert.ok(gzBytes < 350 * 1024, `archive_guard_bg.wasm gzip size ${gzBytes} must be < 350 KB`);

  const mod = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'browser Wasm must have 0 host imports');
  const simd = inspectWasmBinaryForSimd(wasmBytes);
  assert.deepEqual(simd, { v128Types: 0, v128Globals: 0, v128Locals: 0 }, 'Safari-16 browser Wasm must have 0 SIMD128 v128 usage');

  const distIndex = join(ROOT, 'dist/index.html');
  if (existsSync(distIndex)) {
    const html = readFileSync(distIndex, 'utf8');
    const initialRefs = [
      ...[...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]),
      ...[...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => m[1]),
      ...[...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1]),
    ];
    for (const ref of initialRefs) {
      assert.ok(!/upload-worker|archive_guard|wasm/i.test(ref), `FCP/TTI ref must not include worker/wasm: ${ref}`);
      const full = join(ROOT, 'dist', ref.replace(/^\/+/, ''));
      if (existsSync(full) && ref.endsWith('.js')) {
        const text = readFileSync(full, 'utf8');
        assert.ok(!text.includes('archive_guard_bg.wasm'), `initial FCP chunk ${ref} must not reference archive_guard_bg.wasm`);
        assert.ok(!text.includes('unzipSync'), `initial FCP chunk ${ref} must not bundle unzipSync`);
      }
    }
    assert.equal(existsSync(join(ROOT, 'dist/wasm/archive_guard_bg.wasm')), true, 'dist/wasm/archive_guard_bg.wasm must be staged');
  }
});

test('M2 Browser Worker Pass 1 + Pass 2 multi-chunk round-trip, hashFolderFiles, and adversarial rejections', async () => {
  const wasm = await workerMod.loadArchiveGuardWasm(new Uint8Array(readFileSync(BROWSER_WASM_PATH)));
  const tmpDir = mkdtempSync(join(tmpdir(), 'hc-m2-worker-'));
  try {
    // Multi-chunk (> 256 KB) STORE and DEFLATE entries inside a top-level folder + __MACOSX skip
    const bigDeflate = Buffer.allocUnsafe(780 * 1024);
    fillDeterministicBytes(bigDeflate, 4242);
    const bigStore = Buffer.allocUnsafe(640 * 1024);
    fillDeterministicBytes(bigStore, 4343);
    const htmlBuf = Buffer.from('<!doctype html><script src="main.js"></script>');

    const zipPath = join(tmpDir, 'multi-chunk.zip');
    await writeStreamingZip(zipPath, [
      { name: 'MyGame/index.html', compress: true, data: htmlBuf },
      { name: 'MyGame/main.js', compress: true, data: bigDeflate },
      { name: 'MyGame/assets/raw.bin', compress: false, data: bigStore },
      { name: '__MACOSX/MyGame/._index.html', compress: true, data: Buffer.from('junk') },
    ]);

    const sliceable = openDiskSliceable(zipPath);
    try {
      const p1 = await workerMod.inspectAndHashZip(wasm, sliceable, {
        maxBytes: 1024 * 1024 * 1024,
        chunkSize: 256 * 1024,
      });
      assert.equal(p1.root, 'MyGame/');
      assert.deepEqual(p1.entries.map((e) => e.path), ['index.html', 'main.js', 'assets/raw.bin']);
      assert.equal(p1.entries[1].sha, sha256Hex(bigDeflate));
      assert.equal(p1.entries[2].sha, sha256Hex(bigStore));

      // Pass 2: materialize ONLY selected entries in plan.upload
      for (const [entry, expected] of [
        [p1.entries[0], htmlBuf],
        [p1.entries[1], bigDeflate],
        [p1.entries[2], bigStore],
      ]) {
        const blob = await workerMod.materializeZipEntryBlob(wasm, sliceable, entry, 256 * 1024);
        const got = Buffer.from(await blob.arrayBuffer());
        assert.equal(got.length, expected.length, `${entry.path} Pass 2 size`);
        assert.equal(sha256Hex(got), sha256Hex(expected), `${entry.path} Pass 2 SHA-256`);
      }
    } finally {
      sliceable.close();
    }

    // Folder multi-chunk hashing + disguised .exe refusal
    const folderOk = await workerMod.hashFolderFiles(wasm, [
      {
        path: 'index.html',
        size: htmlBuf.length,
        file: { size: htmlBuf.length, slice: (a = 0, b = htmlBuf.length) => ({ async arrayBuffer() { return htmlBuf.subarray(a, b).buffer.slice(htmlBuf.byteOffset + a, htmlBuf.byteOffset + b); } }) },
      },
      {
        path: 'Build/game.bin',
        size: bigDeflate.length,
        file: { size: bigDeflate.length, slice: (a = 0, b = bigDeflate.length) => ({ async arrayBuffer() { return bigDeflate.subarray(a, b).buffer.slice(bigDeflate.byteOffset + a, bigDeflate.byteOffset + b); } }) },
      },
    ], { chunkSize: 256 * 1024 });
    assert.equal(folderOk[0].sha, sha256Hex(htmlBuf));
    assert.equal(folderOk[1].sha, sha256Hex(bigDeflate));

    const badExeGz = gzipSync(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3, 4]));
    await assert.rejects(
      () => workerMod.hashFolderFiles(wasm, [{
        path: 'Build/Web.data.gz',
        size: badExeGz.length,
        file: { size: badExeGz.length, slice: (a = 0, b = badExeGz.length) => ({ async arrayBuffer() { return badExeGz.subarray(a, b).buffer.slice(badExeGz.byteOffset + a, badExeGz.byteOffset + b); } }) },
      }]),
      /Windows program \(exe or dll\), compressed with gzip/,
    );

    // Adversarial ZIP rejections inside upload-worker
    const adv = await ensureAdversarialCorpus(tmpDir);
    for (const [label, path, re] of [
      ['size-mismatch', adv.files.sizeMismatch, /unpacks to/],
      ['dupe-raw', adv.files.dupeRaw, /Duplicate zip entries/],
      ['dupe-nfc-nfd', adv.files.dupeNfcNfd, /Conflicting paths/],
      ['dupe-backslash-case', adv.files.dupeBackslashCase, /Conflicting paths/],
    ]) {
      const s = openDiskSliceable(path);
      try {
        await assert.rejects(
          () => workerMod.inspectAndHashZip(wasm, s, { maxBytes: 1024 * 1024 * 1024 }),
          re,
          `upload-worker must reject ${label}`,
        );
      } finally {
        s.close();
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2 Browser Worker adversarial boundary cases: ag_find_eocd small fileSize / >4GiB forged offset, virtual >4 GiB ZIP64, CRC32 bitflip, traversal, padded .br & 256B multi-member gz', async () => {
  const wasm = await workerMod.loadArchiveGuardWasm(new Uint8Array(readFileSync(BROWSER_WASM_PATH)));

  // 1. ag_find_eocd with fileSize < tail.len() rejects cleanly with zero Wasm trap
  for (const fs of [0, 10, 21, 22, 63]) {
    assert.throws(() => wasm.findEocd(new Uint8Array(64), fs), /too small|exceeds file size/);
  }
  assert.equal(wasm.nonWebUpload(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), 'game.exe', true).ok, false);

  // 2. ag_find_eocd forged zip64_eocd_offset = tail_start + (1n << 32n) (zero 32-bit wraparound)
  {
    const tail = Buffer.alloc(128);
    tail.writeUInt32LE(0x06064b50, 0);
    tail.writeBigUInt64LE(44n, 4);
    const fileSize = 1024;
    const tailStart = BigInt(fileSize - tail.length);
    const forgedOffset = tailStart + (1n << 32n);
    const eocdPos = tail.length - 22;
    const locPos = eocdPos - 20;
    tail.writeUInt32LE(0x07064b50, locPos);
    tail.writeBigUInt64LE(forgedOffset, locPos + 8);
    tail.writeUInt32LE(1, locPos + 16);
    tail.writeUInt32LE(0x06054b50, eocdPos);
    tail.writeUInt16LE(0xffff, eocdPos + 10);
    tail.writeUInt32LE(0xffffffff, eocdPos + 12);
    tail.writeUInt32LE(0xffffffff, eocdPos + 16);

    const lookup = wasm.findEocd(new Uint8Array(tail), fileSize);
    assert.equal(lookup.status, 'need_zip64');
    assert.equal(BigInt(lookup.zip64_eocd_offset), forgedOffset);

    const fakeFile = {
      size: fileSize,
      slice(s = 0, e = fileSize) {
        return {
          async arrayBuffer() {
            if (s === 0 && e === fileSize) return tail.buffer.slice(tail.byteOffset, tail.byteOffset + tail.length);
            return new ArrayBuffer(0);
          },
        };
      },
    };
    await assert.rejects(() => workerMod.inspectAndHashZip(wasm, fakeFile), /invalid ZIP64 end of central directory/);
  }

  // 3. Virtual > 4 GiB (4.50 GiB) ZIP64 archive Pass 1 + Pass 2
  {
    const indexHtml = Buffer.from('<!doctype html><html><body>zip64</body></html>');
    const scriptJs = Buffer.from('console.log("zip64 > 4GiB");');
    const indexComp = deflateRawSync(indexHtml);
    const scriptComp = deflateRawSync(scriptJs);
    const BIG_BASE = 4_831_838_208;
    const makeLfh = (name, comp, origLen, crc, method) => {
      const nb = Buffer.from(name, 'utf8');
      const b = Buffer.alloc(30 + nb.length);
      b.writeUInt32LE(0x04034b50, 0);
      b.writeUInt16LE(20, 4);
      b.writeUInt16LE(0x0800, 6);
      b.writeUInt16LE(method, 8);
      b.writeUInt32LE(crc, 14);
      b.writeUInt32LE(comp.length, 18);
      b.writeUInt32LE(origLen, 22);
      b.writeUInt16LE(nb.length, 26);
      nb.copy(b, 30);
      return Buffer.concat([b, comp]);
    };
    const e0Block = makeLfh('index.html', indexComp, indexHtml.length, crc32(indexHtml), 8);
    const e1Off = BIG_BASE;
    const e1Block = makeLfh('app.js', scriptComp, scriptJs.length, crc32(scriptJs), 8);
    const makeCd = (name, compLen, origLen, crc, method, localOff) => {
      const nb = Buffer.from(name, 'utf8');
      const useZ64 = localOff >= 0xffffffff;
      const extra = useZ64 ? Buffer.alloc(12) : Buffer.alloc(0);
      if (useZ64) {
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(8, 2);
        extra.writeBigUInt64LE(BigInt(localOff), 4);
      }
      const cd = Buffer.alloc(46 + nb.length + extra.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(45, 4);
      cd.writeUInt16LE(45, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(compLen, 20);
      cd.writeUInt32LE(origLen, 24);
      cd.writeUInt16LE(nb.length, 28);
      cd.writeUInt16LE(extra.length, 30);
      cd.writeUInt32LE(useZ64 ? 0xffffffff : localOff, 42);
      nb.copy(cd, 46);
      extra.copy(cd, 46 + nb.length);
      return cd;
    };
    const cdOff = e1Off + e1Block.length;
    const cdBuf = Buffer.concat([
      makeCd('index.html', indexComp.length, indexHtml.length, crc32(indexHtml), 8, 0),
      makeCd('app.js', scriptComp.length, scriptJs.length, crc32(scriptJs), 8, e1Off),
    ]);
    const z64Off = cdOff + cdBuf.length;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeBigUInt64LE(2n, 24);
    z64.writeBigUInt64LE(2n, 32);
    z64.writeBigUInt64LE(BigInt(cdBuf.length), 40);
    z64.writeBigUInt64LE(BigInt(cdOff), 48);
    const locOff = z64Off + z64.length;
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(z64Off), 8);
    loc.writeUInt32LE(1, 16);
    const eocdOff = locOff + loc.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    const totalSize = eocdOff + eocd.length;
    const regions = [
      { start: 0, buf: e0Block },
      { start: e1Off, buf: e1Block },
      { start: cdOff, buf: cdBuf },
      { start: z64Off, buf: z64 },
      { start: locOff, buf: loc },
      { start: eocdOff, buf: eocd },
    ];
    const vZip64 = {
      size: totalSize,
      slice(s = 0, e = totalSize) {
        const a = Math.max(0, Math.min(totalSize, s));
        const b = Math.max(a, Math.min(totalSize, e));
        return {
          async arrayBuffer() {
            const out = Buffer.alloc(b - a);
            for (const r of regions) {
              const rs = r.start, re = r.start + r.buf.length;
              const os = Math.max(a, rs), oe = Math.min(b, re);
              if (os < oe) r.buf.copy(out, os - a, os - rs, oe - rs);
            }
            return out.buffer.slice(out.byteOffset, out.byteOffset + out.length);
          },
        };
      },
    };
    const p1 = await workerMod.inspectAndHashZip(wasm, vZip64, { maxBytes: 5 * 1024 * 1024 * 1024 });
    assert.deepEqual(p1.entries.map((e) => e.path), ['index.html', 'app.js']);
    assert.equal(p1.entries[1].localHeaderOffset, e1Off);
    const blob = await workerMod.materializeZipEntryBlob(wasm, vZip64, p1.entries[1]);
    assert.equal(Buffer.from(await blob.arrayBuffer()).toString('utf8'), scriptJs.toString('utf8'));
  }

  // 4. CRC32 bitflip (STORE & DEFLATE), path traversal skip, multi-member 256B gzip & padded .br bomb in browser Wasm
  const tmpDir = mkdtempSync(join(tmpdir(), 'hc-m2-worker-adv-'));
  try {
    const adv = await ensureAdversarialCorpus(tmpDir);
    assert.equal(wasm.nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedBr)).subarray(0, 65536), 'Build/Web.data.br', false).ok, false);

    const emptyGz = gzipSync(Buffer.alloc(0));
    const m1 = Buffer.concat([
      Buffer.from([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0x03]),
      Buffer.alloc(235, 0x61),
      Buffer.from([0x00]),
      emptyGz.subarray(10),
    ]);
    const m2 = gzipSync(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]));
    const multiRes = wasm.nonWebUpload(new Uint8Array(Buffer.concat([m1, m2])), 'Build/Web.data.gz', true);
    assert.equal(multiRes.ok, false);
    assert.match(multiRes.reason || '', /Windows program/);

    for (const compress of [false, true]) {
      const crcPath = join(tmpDir, `crc-${compress}.zip`);
      await writeStreamingZip(crcPath, [
        { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
        { name: 'app.js', compress, data: Buffer.from('console.log("crc");') },
      ]);
      const buf = Buffer.from(readFileSync(crcPath));
      const cd2 = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 4);
      buf.writeUInt32LE((buf.readUInt32LE(cd2 + 16) ^ 1) >>> 0, cd2 + 16);
      const s = {
        size: buf.length,
        slice(a = 0, b = buf.length) {
          return { async arrayBuffer() { return buf.buffer.slice(buf.byteOffset + a, buf.byteOffset + b); } };
        },
      };
      await assert.rejects(() => workerMod.inspectAndHashZip(wasm, s), /CRC32 mismatch/);
    }

    const travPath = join(tmpDir, 'worker-trav.zip');
    await writeStreamingZip(travPath, [
      { name: 'index.html', compress: true, data: Buffer.from('<!doctype html>') },
      { name: '../evil.js', compress: true, data: Buffer.from('alert(1)') },
      { name: '\\..\\evil2.js', compress: true, data: Buffer.from('alert(2)') },
    ]);
    const st = openDiskSliceable(travPath);
    try {
      const res = await workerMod.inspectAndHashZip(wasm, st);
      assert.deepEqual(res.entries.map((e) => e.path), ['index.html']);
    } finally {
      st.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M2 Browser Worker bounded memory (< 16 MB Wasm + JS heap delta) on 500 MB / 1 GB streaming ZIPs', async () => {
  const wasm = await workerMod.loadArchiveGuardWasm(new Uint8Array(readFileSync(BROWSER_WASM_PATH)));

  // 1) Virtual 1 GiB deterministic streaming ZIP (works on both Windows and Rust-free Ubuntu CI in ~1s with 0 disk I/O)
  const v1Gb = createVirtualLargeZip({ entryCount: 64, entryBytes: 16 * 1024 * 1024 }); // 1024 MiB + index.html
  assert.ok(v1Gb.size > 1024 * 1024 * 1024, 'virtual ZIP > 1 GiB');
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const wasmBefore = wasm.ex.memory.buffer.byteLength;
  const res1Gb = await workerMod.inspectAndHashZip(wasm, v1Gb, { maxBytes: 1100 * 1024 * 1024 });
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapAfter = process.memoryUsage().heapUsed;
  const wasmAfter = wasm.ex.memory.buffer.byteLength;

  assert.equal(res1Gb.entries.length, 65);
  assert.ok(wasmAfter < 16 * 1024 * 1024, `Wasm linear memory ${(wasmAfter / 1048576).toFixed(2)} MB must stay < 16 MB`);
  assert.ok(wasmAfter - wasmBefore < 16 * 1024 * 1024, `Wasm memory delta must stay < 16 MB`);
  assert.ok(heapAfter - heapBefore < 16 * 1024 * 1024, `JS heap delta ${((heapAfter - heapBefore) / 1048576).toFixed(2)} MB must stay < 16 MB`);

  // 2) If real 500 MB corpus ZIP is cached on disk (e.g., D:\Temp\hc-m2-corpus), also verify streaming Pass 1 on it
  const disk500 = join(CORPUS_DIR, 'zips/game-500mb.zip');
  if (existsSync(disk500)) {
    const f500 = openDiskSliceable(disk500);
    try {
      const w0 = wasm.ex.memory.buffer.byteLength;
      const h0 = process.memoryUsage().heapUsed;
      const r500 = await workerMod.inspectAndHashZip(wasm, f500, { maxBytes: 1024 * 1024 * 1024 });
      const w1 = wasm.ex.memory.buffer.byteLength;
      const h1 = process.memoryUsage().heapUsed;
      assert.equal(r500.entries.length, 36);
      assert.ok(w1 < 16 * 1024 * 1024, `500MB Wasm linear memory ${(w1 / 1048576).toFixed(2)} MB < 16 MB`);
      assert.ok(w1 - w0 < 16 * 1024 * 1024);
      assert.ok(h1 - h0 < 16 * 1024 * 1024);
    } finally {
      f500.close();
    }
  }
});

// ===========================================================================
// 3. Windows Native hearthcade.exe CLI Parity & 1,200-File Upload Tests
// ===========================================================================
const cliExe = findHearthcadeExe();

test('M2 Windows CLI: version, help, disguised .exe preflight refusal, and 1,200-file SHA-256 parity vs sync.mjs', {
  skip: !cliExe && 'hearthcade.exe not built (non-Windows or Rust-free CI)',
}, async () => {
  // 1. version & help (flags & subcommands)
  for (const args of [['version'], ['--version'], ['-V']]) {
    const ver = spawnSync(cliExe, args, { encoding: 'utf8' });
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  }
  for (const args of [['help'], ['--help'], ['-h']]) {
    const help = spawnSync(cliExe, args, { encoding: 'utf8' });
    assert.equal(help.status, 0);
    for (const cmd of ['login', 'init', 'deploy', 'status', 'sync', 'logout']) {
      assert.ok(help.stdout.includes(cmd), `help output must mention ${cmd}`);
    }
  }

  // 2. Local disguised .exe, raw .exe, and padded .br bomb preflight refusals (never make network PUTs)
  const tmpBadDir = mkdtempSync(join(tmpdir(), 'hc-m2-cli-bad-'));
  try {
    writeFileSync(join(tmpBadDir, 'index.html'), '<!doctype html>');
    mkdirSync(join(tmpBadDir, 'Build'), { recursive: true });
    writeFileSync(join(tmpBadDir, 'Build/Web.data.gz'), gzipSync(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3, 4])));
    const badSync = spawnSync(cliExe, ['sync', tmpBadDir, 'http://127.0.0.1:1/api/upload/bad', '--clean'], { encoding: 'utf8' });
    assert.notEqual(badSync.status, 0);
    assert.match(badSync.stderr + badSync.stdout, /refused.*Windows program/i);

    const adv = await ensureAdversarialCorpus(tmpBadDir);
    const brDir = join(tmpBadDir, 'br-bomb');
    mkdirSync(join(brDir, 'Build'), { recursive: true });
    writeFileSync(join(brDir, 'index.html'), '<!doctype html>');
    writeFileSync(join(brDir, 'Build/Web.data.br'), readFileSync(adv.files.paddedBr));
    const brSync = spawnSync(cliExe, ['sync', brDir, 'http://127.0.0.1:1/api/upload/bad', '--clean'], { encoding: 'utf8' });
    assert.notEqual(brSync.status, 0);
    assert.match(brSync.stderr + brSync.stdout, /refused\s+Build\/Web\.data\.br/i);
  } finally {
    rmSync(tmpBadDir, { recursive: true, force: true });
  }

  // 3. 1,200-file mock server upload + SHA-256 parity between hearthcade.exe and node web/public/cli/sync.mjs
  const exportMeta = ensureEngineExportFolder(CORPUS_DIR);
  assert.equal(exportMeta.fileCount, 1200);

  const captures = { rust: null, node: null };
  let active = 'rust';
  const state = () => ({ planFiles: new Map(), putBodySha: new Map(), committed: false });
  const runs = { rust: state(), node: state() };

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const st = runs[active];
    if (req.method === 'POST' && u.pathname.endsWith('/plan')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        for (const f of body.files || []) st.planFiles.set(f.path, { size: f.size, sha: f.sha });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          upload: (body.files || []).map((f) => f.path),
          skip: [],
          delete: [],
          rejected: [],
          bytes_to_upload: (body.files || []).reduce((s, f) => s + Number(f.size || 0), 0),
          max_concurrency: 6,
        }));
      });
      return;
    }
    if (req.method === 'PUT') {
      const pathParam = u.searchParams.get('path') || '';
      const h = createHash('sha256');
      req.on('data', (c) => h.update(c));
      req.on('end', () => {
        st.putBodySha.set(pathParam, h.digest('hex'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
      return;
    }
    if (req.method === 'POST' && u.pathname.endsWith('/commit')) {
      req.on('data', () => {});
      req.on('end', () => {
        st.committed = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"complete":true,"missing":[],"differs":[],"removed":[],"next":"ok"}');
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/upload/bench`;
    const runSpawn = (cmd, args) => new Promise((ok, no) => {
      const p = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.on('error', no);
      p.on('close', (code) => {
        if (code === 0) ok(out);
        else no(new Error(`${cmd} failed (${code}): ${out}\n${err}`));
      });
    });

    active = 'rust';
    await runSpawn(cliExe, ['sync', exportMeta.folder, baseUrl, '--clean']);
    captures.rust = runs.rust;

    active = 'node';
    await runSpawn(process.execPath, [join(ROOT, 'web/public/cli/sync.mjs'), exportMeta.folder, baseUrl, '--clean']);
    captures.node = runs.node;

    assert.equal(captures.rust.committed, true);
    assert.equal(captures.node.committed, true);
    assert.equal(captures.rust.planFiles.size, 1200);
    assert.equal(captures.node.planFiles.size, 1200);
    assert.equal(captures.rust.putBodySha.size, 1200);
    assert.equal(captures.node.putBodySha.size, 1200);

    for (const [path, nodeMeta] of captures.node.planFiles.entries()) {
      const rustMeta = captures.rust.planFiles.get(path);
      assert.ok(rustMeta, `hearthcade.exe missing path ${path}`);
      assert.equal(rustMeta.size, nodeMeta.size, `size mismatch for ${path}`);
      assert.equal(rustMeta.sha, nodeMeta.sha, `manifest sha mismatch for ${path}`);
      assert.equal(captures.rust.putBodySha.get(path), nodeMeta.sha, `rust PUT body sha mismatch for ${path}`);
      assert.equal(captures.node.putBodySha.get(path), nodeMeta.sha, `node PUT body sha mismatch for ${path}`);
    }
  } finally {
    await new Promise((r) => server.close(r));
  }

  // 4. sync --clean deletion plan vs keep mode, plus server-injected traversal path skip
  const tmpCleanDir = mkdtempSync(join(tmpdir(), 'hc-m2-cli-clean-'));
  try {
    const gameDir = join(tmpCleanDir, 'game');
    mkdirSync(gameDir, { recursive: true });
    writeFileSync(join(gameDir, 'index.html'), '<!doctype html>');
    writeFileSync(join(tmpCleanDir, 'outside.txt'), 'OUTSIDE');

    const observed = { planClean: null, commitClean: null, putPaths: [] };
    const cleanSrv = createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && u.pathname.endsWith('/plan')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          observed.planClean = body.clean;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            upload: ['index.html', '../outside.txt', '..\\outside.txt'],
            skip: [],
            delete: ['stale.js'],
            rejected: [],
            bytes_to_upload: 15,
            max_concurrency: 2,
          }));
          return;
        }
        if (req.method === 'PUT') {
          observed.putPaths.push(u.searchParams.get('path'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (req.method === 'POST' && u.pathname.endsWith('/commit')) {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          observed.commitClean = body.clean;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            complete: true,
            missing: [],
            differs: [],
            removed: ['stale.js'],
            next: 'ok',
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => cleanSrv.listen(0, '127.0.0.1', r));
    try {
      const cleanUrl = `http://127.0.0.1:${cleanSrv.address().port}/api/upload/clean`;
      const runCli = (args) => new Promise((ok, no) => {
        const p = spawn(cliExe, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        p.stdout.on('data', (c) => { out += c; });
        p.stderr.on('data', (c) => { err += c; });
        p.on('error', no);
        p.on('close', (code) => (code === 0 ? ok(out) : no(new Error(`exit ${code}: ${out}\n${err}`))));
      });

      const outClean = await runCli(['sync', gameDir, cleanUrl, '--clean']);
      assert.equal(observed.planClean, true);
      assert.equal(observed.commitClean, true);
      assert.deepEqual(observed.putPaths, ['index.html']);
      assert.match(outClean, /1 to delete/);
      assert.match(outClean, /deleted\s+stale\.js/);
      assert.match(outClean, /skipped\s+\.\.\/outside\.txt/);

      observed.putPaths = [];
      await runCli(['sync', gameDir, cleanUrl]);
      assert.equal(observed.planClean, false);
      assert.equal(observed.commitClean, false);
    } finally {
      await new Promise((r) => cleanSrv.close(r));
    }
  } finally {
    rmSync(tmpCleanDir, { recursive: true, force: true });
  }
});
