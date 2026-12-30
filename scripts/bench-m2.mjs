// M2 Before/After Benchmark Runner & Synthetic Corpus Driver (SPEC.md §4 M2 & §5).
//
// Usage:
//   node --expose-gc scripts/bench-m2.mjs --phase before --out path/to/m2-before-bench.json
//   node --expose-gc scripts/bench-m2.mjs --phase after  --out path/to/m2-after-bench.json
//
// Options:
//   --phase before|after   Benchmark phase label (default: before)
//   --out <path>           Write structured JSON report to <path>
//   --iters <n>            Measured iterations for fast server/upload-check benchmarks (default: 30)
//   --heavy-iters <n>      Measured iterations for multi-MB ZIP benchmarks (default: 3)
//   --cli-iters <n>        Measured iterations for 1,200-file CLI sync benchmarks (default: 5)
//   --warmup <n>           Warmup iterations (default: 3)
//   --only <substr>        Run only benchmarks matching comma-separated substring(s)
//   --skip-1gb-raw         Skip unconstrained raw 1 GB fflate.unzipSync stress probe
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';

import { buildAllM2Corpora } from './m2-corpus.mjs';
import { inflateStart, inflateText, nonWebUpload } from '../src/upload-check.js';
import { nonWebTail } from '../src/web-only.js';
import { hasLocalComputeWasm, zipExtractLocalSync, zipInspectLocalSync } from '../src/compute-client.js';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const opts = {
    phase: 'before',
    out: null,
    iters: 30,
    heavyIters: 3,
    cliIters: 5,
    warmup: 3,
    only: null,
    skip1gbRaw: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--phase' && argv[i + 1]) opts.phase = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--iters' && argv[i + 1]) opts.iters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--heavy-iters' && argv[i + 1]) opts.heavyIters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--cli-iters' && argv[i + 1]) opts.cliIters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--warmup' && argv[i + 1]) opts.warmup = Math.max(0, parseInt(argv[++i], 10));
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--skip-1gb-raw') opts.skip1gbRaw = true;
  }
  return opts;
}

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

function round(n, digits = 3) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function summarizeTimes(name, times, extra = {}) {
  const sorted = [...times].sort((a, b) => a - b);
  const sum = times.reduce((a, b) => a + b, 0);
  return {
    name,
    iterations: times.length,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    meanMs: round(sum / times.length),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    ...extra,
  };
}

async function runBench(name, fn, { iters = 30, warmup = 3 } = {}) {
  let lastResult = null;
  for (let w = 0; w < warmup; w++) {
    lastResult = await fn();
  }
  if (typeof globalThis.gc === 'function') globalThis.gc();

  const memStart = process.memoryUsage();
  let peakHeap = memStart.heapUsed;
  let peakExt = memStart.external;
  let peakAb = memStart.arrayBuffers;
  let peakRss = memStart.rss;
  const times = [];

  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    lastResult = await fn();
    const dt = performance.now() - t0;
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    if (m.external > peakExt) peakExt = m.external;
    if (m.arrayBuffers > peakAb) peakAb = m.arrayBuffers;
    if (m.rss > peakRss) peakRss = m.rss;
    times.push(dt);
  }

  const memEnd = process.memoryUsage();
  const stats = summarizeTimes(name, times, {
    warmup,
    heapUsedStartBytes: memStart.heapUsed,
    heapUsedEndBytes: memEnd.heapUsed,
    heapDeltaBytes: memEnd.heapUsed - memStart.heapUsed,
    peakHeapDeltaBytes: peakHeap - memStart.heapUsed,
    peakArrayBuffersDeltaBytes: peakAb - memStart.arrayBuffers,
    peakExternalDeltaBytes: peakExt - memStart.external,
    peakRssBytes: peakRss,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  });

  console.log(
    `  [bench] ${name.padEnd(46)} iters=${String(iters).padStart(2)} `
    + `p50=${stats.p50Ms.toFixed(2)}ms p95=${stats.p95Ms.toFixed(2)}ms p99=${stats.p99Ms.toFixed(2)}ms `
    + `peakHeapΔ=${(stats.peakHeapDeltaBytes / 1048576).toFixed(2)}MB peakABΔ=${(stats.peakArrayBuffersDeltaBytes / 1048576).toFixed(2)}MB`,
  );
  return { stats, lastResult };
}

// ---------------------------------------------------------------------------
// Load TS modules (tools.ts, upload-files.ts) via esbuild (matching bench-m1.mjs)
// ---------------------------------------------------------------------------
async function loadToolsModule(tmpDir) {
  if (!existsSync(join(ROOT, 'src/generated/runtime-source.ts'))) {
    execFileSync(process.execPath, [join(ROOT, 'scripts/prepare.mjs')], { cwd: ROOT, stdio: 'inherit' });
  }
  const esbuild = require('esbuild');
  const workersShim = {
    name: 'cloudflare-workers-shim',
    setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', namespace: 'shim' }));
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}',
        loader: 'js',
      }));
    },
  };
  const toolsOut = join(tmpDir, 'tools.mjs');
  const uploadFilesOut = join(tmpDir, 'upload-files.mjs');
  await esbuild.build({
    entryPoints: [join(ROOT, 'src/mcp/tools.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    mainFields: ['module', 'main'],
    outfile: toolsOut,
    logLevel: 'silent',
    plugins: [workersShim],
  });
  await esbuild.build({
    entryPoints: [join(ROOT, 'web/src/upload-files.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: uploadFilesOut,
    logLevel: 'silent',
  });
  const workerOut = join(tmpDir, 'upload-worker.mjs');
  await esbuild.build({
    entryPoints: [join(ROOT, 'web/src/upload-worker.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: workerOut,
    logLevel: 'silent',
  });
  const tools = await import(pathToFileURL(toolsOut).href + '?' + Date.now());
  const uploadFiles = await import(pathToFileURL(uploadFilesOut).href + '?' + Date.now());
  return { tools, uploadFiles, workerBundlePath: workerOut };
}

function makeMockImportEnv() {
  const sql = new DatabaseSync(':memory:');
  const migDir = join(ROOT, 'migrations');
  for (const f of readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(join(migDir, f), 'utf8'));
  }
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@x.test', 'U', '', 'user', 'active', 0)");
  sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, storage_bytes, created_at, updated_at) VALUES ('p1', 'u1', 'p1', 'P', 'draft', 104857600, 0, 0)");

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
        store.set(k, { bytes: v instanceof Uint8Array ? v : new Uint8Array(v), meta: o?.httpMetadata });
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
    resetWorkspace: () => {
      sql.exec("DELETE FROM files WHERE project_id = 'p1'");
      store.clear();
    },
    project: sql.prepare("SELECT * FROM projects WHERE id = 'p1'").get(),
  };
}

// ---------------------------------------------------------------------------
// Browser-Baseline Subprocess Probe (100 MB / 500 MB / 1 GB fflate.unzipSync)
// ---------------------------------------------------------------------------
function runBrowserZipSubprocess({ zipPath, zipMaxBytes, bypassSizeCheck = false, maxOldSpaceMb = null }) {
  const fflateUrl = pathToFileURL(join(ROOT, 'node_modules/fflate/esm/browser.js')).href;
  const script = `
    import { readFileSync } from 'node:fs';
    import { unzipSync } from ${JSON.stringify(fflateUrl)};
    const SKIP = /(^|\\/)(\\.[^/]*|__MACOSX|Thumbs\\.db|desktop\\.ini|node_modules)(\\/|$)|\\.(pdb|dSYM)$/i;
    function zipFilter(max) {
      let total = 0;
      return (e) => {
        if (e.name.endsWith('/') || SKIP.test(e.name)) return false;
        total += e.originalSize || 0;
        if (total > max) throw new Error('too_large');
        return true;
      };
    }
    const zipPath = process.env.HC_ZIP_PATH;
    const maxBytes = Number(process.env.HC_ZIP_MAX_BYTES);
    const bypass = process.env.HC_BYPASS_LIMIT === '1';
    const t0 = performance.now();
    try {
      const buf = readFileSync(zipPath);
      if (!bypass && buf.byteLength > maxBytes) {
        console.log(JSON.stringify({
          ok: false,
          rejectedByLimit: true,
          error: 'too_large',
          zipBytes: buf.byteLength,
          limitBytes: maxBytes,
          elapsedMs: performance.now() - t0,
          mem: process.memoryUsage(),
          maxRssBytes: process.resourceUsage().maxRSS * 1024,
        }));
        process.exit(0);
      }
      const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const entries = unzipSync(u8, bypass ? undefined : { filter: zipFilter(maxBytes) });
      let entryCount = 0;
      let totalUncompressed = 0;
      const picked = [];
      for (const [name, data] of Object.entries(entries)) {
        entryCount++;
        totalUncompressed += data.byteLength;
        picked.push({ path: name, size: data.byteLength, blob: new Blob([data]) });
      }
      const shas = [];
      for (const p of picked) {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await p.blob.arrayBuffer()));
        shas.push([p.path, digest[0]]);
      }
      console.log(JSON.stringify({
        ok: true,
        rejectedByLimit: false,
        zipBytes: buf.byteLength,
        entryCount,
        totalUncompressed,
        elapsedMs: performance.now() - t0,
        mem: process.memoryUsage(),
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
      }));
    } catch (err) {
      console.log(JSON.stringify({
        ok: false,
        rejectedByLimit: String(err?.message || err) === 'too_large',
        error: String(err?.stack || err?.message || err),
        elapsedMs: performance.now() - t0,
        mem: process.memoryUsage(),
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
      }));
    }
  `;

  const nodeArgs = ['--input-type=module'];
  if (maxOldSpaceMb) nodeArgs.push(`--max-old-space-size=${maxOldSpaceMb}`);
  nodeArgs.push('-e', script);

  const t0 = performance.now();
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      HC_ZIP_PATH: zipPath,
      HC_ZIP_MAX_BYTES: String(zipMaxBytes),
      HC_BYPASS_LIMIT: bypassSizeCheck ? '1' : '0',
    },
  });
  const wallMs = round(performance.now() - t0);

  if (res.status === 0 && res.stdout.trim()) {
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
    return { ...parsed, wallMs, exitCode: res.status, signal: res.signal };
  }
  return {
    ok: false,
    rejectedByLimit: false,
    oomOrCrash: true,
    exitCode: res.status,
    signal: res.signal,
    wallMs,
    error: (res.stderr || res.stdout || `exit=${res.status} signal=${res.signal}`).slice(0, 1200),
  };
}

// ---------------------------------------------------------------------------
// Browser-After Wasm Streaming Subprocess Probe (upload-worker.ts two-pass)
// ---------------------------------------------------------------------------
function runBrowserWasmSubprocess({ workerBundlePath, wasmPath, zipPath, maxBytes, materializeSample = false }) {
  const workerUrl = pathToFileURL(workerBundlePath).href;
  const script = `
    import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
    import { loadArchiveGuardWasm, inspectAndHashZip, materializeZipEntryBlob } from ${JSON.stringify(workerUrl)};

    function openSliceable(p) {
      const fd = openSync(p, 'r');
      const size = statSync(p).size;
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

    const zipPath = process.env.HC_ZIP_PATH;
    const wasmPath = process.env.HC_WASM_PATH;
    const maxBytes = Number(process.env.HC_ZIP_MAX_BYTES);
    const doPass2 = process.env.HC_DO_PASS2 === '1';
    const wasm = await loadArchiveGuardWasm(new Uint8Array(readFileSync(wasmPath)));
    if (typeof globalThis.gc === 'function') globalThis.gc();
    const memBefore = process.memoryUsage();
    const wasmBefore = wasm.ex.memory.buffer.byteLength;
    let peakHeap = memBefore.heapUsed;
    let peakAb = memBefore.arrayBuffers;
    let peakWasm = wasmBefore;

    const sample = () => {
      const m = process.memoryUsage();
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      if (m.arrayBuffers > peakAb) peakAb = m.arrayBuffers;
      const wb = wasm.ex.memory.buffer.byteLength;
      if (wb > peakWasm) peakWasm = wb;
    };

    const file = openSliceable(zipPath);
    const t0 = performance.now();
    try {
      const p1 = await inspectAndHashZip(wasm, file, {
        maxBytes,
        onProgress: () => sample(),
      });
      sample();
      const pass1Ms = performance.now() - t0;
      let pass2Ms = 0;
      let pass2EntryBytes = 0;
      if (doPass2 && p1.entries.length > 0) {
        const target = p1.entries.find((e) => e.path === 'Build/game.wasm') || p1.entries[0];
        const t2 = performance.now();
        const blob = await materializeZipEntryBlob(wasm, file, target);
        pass2EntryBytes = blob.size;
        sample();
        pass2Ms = performance.now() - t2;
      }
      if (typeof globalThis.gc === 'function') globalThis.gc();
      const memAfter = process.memoryUsage();
      sample();
      console.log(JSON.stringify({
        ok: true,
        rejectedByLimit: false,
        zipBytes: file.size,
        entryCount: p1.entries.length,
        totalUncompressed: p1.entries.reduce((s, e) => s + e.uncompressedSize, 0),
        elapsedMs: performance.now() - t0,
        pass1Ms,
        pass2Ms,
        pass2EntryBytes,
        wasmMemStartBytes: wasmBefore,
        peakWasmMemBytes: peakWasm,
        wasmMemDeltaBytes: peakWasm - wasmBefore,
        heapUsedStartBytes: memBefore.heapUsed,
        heapUsedEndBytes: memAfter.heapUsed,
        heapDeltaBytes: memAfter.heapUsed - memBefore.heapUsed,
        peakHeapDeltaBytes: peakHeap - memBefore.heapUsed,
        peakHeapBytes: peakHeap,
        peakArrayBuffersBytes: peakAb,
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
      }));
    } catch (err) {
      console.log(JSON.stringify({
        ok: false,
        rejectedByLimit: String(err?.message || err) === 'too_large',
        error: String(err?.stack || err?.message || err),
        elapsedMs: performance.now() - t0,
        peakWasmMemBytes: wasm.ex.memory.buffer.byteLength,
        mem: process.memoryUsage(),
        maxRssBytes: process.resourceUsage().maxRSS * 1024,
      }));
    } finally {
      file.close();
    }
  `;

  const t0 = performance.now();
  const res = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      HC_ZIP_PATH: zipPath,
      HC_WASM_PATH: wasmPath,
      HC_ZIP_MAX_BYTES: String(maxBytes),
      HC_DO_PASS2: materializeSample ? '1' : '0',
    },
  });
  const wallMs = round(performance.now() - t0);
  if (res.status === 0 && res.stdout.trim()) {
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop());
    return { ...parsed, wallMs, exitCode: res.status, signal: res.signal };
  }
  return {
    ok: false,
    rejectedByLimit: false,
    oomOrCrash: true,
    exitCode: res.status,
    signal: res.signal,
    wallMs,
    error: (res.stderr || res.stdout || `exit=${res.status} signal=${res.signal}`).slice(0, 1200),
  };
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

function runRustCliSubprocess(cliExe, folder, baseUrl) {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = performance.now();
    const child = spawn(cliExe, ['sync', folder, baseUrl, '--clean'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', rejectRun);
    child.on('close', (code) => {
      const wallMs = performance.now() - t0;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        rejectRun(new Error(`hearthcade.exe sync failed (exit ${code}):\n${stdout.slice(-1000)}\n${stderr.slice(-1000)}`));
        return;
      }
      resolveRun({ wallMs, stdout });
    });
  });
}

// ---------------------------------------------------------------------------
// Initial dist/ Bundle FCP/TTI & Lazy Upload Chunk Size Analysis
// ---------------------------------------------------------------------------
function measureDistBundle() {
  const distDir = join(ROOT, 'dist');
  const indexPath = join(distDir, 'index.html');
  if (!existsSync(indexPath)) {
    return { available: false, reason: 'dist/index.html missing (run npm run build)' };
  }
  const html = readFileSync(indexPath);
  const htmlStr = html.toString('utf8');

  const refSet = new Set();
  const initialScripts = [];
  const initialPreloads = [];
  const initialStyles = [];

  for (const m of htmlStr.matchAll(/<script[^>]+src="([^"]+)"/g)) {
    refSet.add(m[1]);
    initialScripts.push(m[1]);
  }
  for (const m of htmlStr.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)) {
    refSet.add(m[1]);
    initialPreloads.push(m[1]);
  }
  for (const m of htmlStr.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)) {
    refSet.add(m[1]);
    initialStyles.push(m[1]);
  }

  const statAsset = (relUrl) => {
    const clean = relUrl.replace(/^\/+/, '');
    const full = join(distDir, clean);
    if (!existsSync(full)) return null;
    const buf = readFileSync(full);
    return {
      path: clean,
      rawBytes: buf.length,
      gzipBytes: gzipSync(buf, { level: 9 }).length,
    };
  };

  const fcpAssets = [
    { path: 'index.html', rawBytes: html.length, gzipBytes: gzipSync(html, { level: 9 }).length },
    ...[...refSet].map(statAsset).filter(Boolean),
  ];
  const fcpTotals = fcpAssets.reduce(
    (acc, a) => ({ rawBytes: acc.rawBytes + a.rawBytes, gzipBytes: acc.gzipBytes + a.gzipBytes }),
    { rawBytes: 0, gzipBytes: 0 },
  );

  // Inspect assets for Project chunk, fflate browser chunk, upload worker, and any .wasm
  const assetsDir = join(distDir, 'assets');
  const assetFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
  const uploadRelatedChunks = [];
  for (const name of assetFiles) {
    if (!/\.(?:js|wasm)$/.test(name)) continue;
    const full = join(assetsDir, name);
    const buf = readFileSync(full);
    const text = name.endsWith('.js') ? buf.toString('utf8') : '';
    const isRelevant = (
      name.startsWith('Project-')
      || name.startsWith('index-')
      || name.startsWith('upload-worker-')
      || name.endsWith('.wasm')
      || text.includes('unzipSync')
      || text.includes('Choose export folder')
      || text.includes('archive_guard')
    );
    if (isRelevant) {
      uploadRelatedChunks.push({
        file: `assets/${name}`,
        rawBytes: buf.length,
        gzipBytes: gzipSync(buf, { level: 9 }).length,
        containsUnzipSync: text.includes('unzipSync'),
        containsUploadBuildCard: text.includes('Choose export folder'),
        containsArchiveGuard: text.includes('archive_guard'),
      });
    }
  }

  const wasmDir = join(distDir, 'wasm');
  const publicWasm = existsSync(wasmDir)
    ? readdirSync(wasmDir).map((f) => {
        const buf = readFileSync(join(wasmDir, f));
        return { file: `wasm/${f}`, rawBytes: buf.length, gzipBytes: gzipSync(buf, { level: 9 }).length };
      })
    : [];

  const fcpLeaks = [];
  for (const a of fcpAssets) {
    if (/upload-worker|archive_guard|wasm/i.test(a.path)) fcpLeaks.push(a.path);
    if (a.path.endsWith('.js')) {
      const txt = readFileSync(join(distDir, a.path), 'utf8');
      if (txt.includes('archive_guard_bg.wasm') || txt.includes('unzipSync')) fcpLeaks.push(`${a.path}:content`);
    }
  }

  return {
    available: true,
    initialScripts,
    initialPreloads,
    initialStyles,
    fcpAssets,
    fcpTotals,
    fcpLeaks,
    uploadRelatedChunks,
    publicWasm,
  };
}

// ---------------------------------------------------------------------------
// Ephemeral Local HTTP Mock Upload Server & CLI Subprocess Runner
// ---------------------------------------------------------------------------
async function startMockUploadServer() {
  let mode = 'full'; // 'full' | 'noop'
  let putCount = 0;
  let putBytes = 0;
  let planCount = 0;
  let commitCount = 0;
  const receivedPaths = new Set();

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname.endsWith('/plan')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        planCount++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const files = body.files || [];
        if (mode === 'noop') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            upload: [],
            skip: files.map((f) => f.path),
            delete: [],
            rejected: [],
            bytes_to_upload: 0,
            max_concurrency: 6,
          }));
          return;
        }
        const total = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          upload: files.map((f) => f.path),
          skip: [],
          delete: [],
          rejected: [],
          bytes_to_upload: total,
          max_concurrency: 6,
        }));
      });
      return;
    }

    if (req.method === 'PUT') {
      const pathParam = u.searchParams.get('path') || '';
      let bytes = 0;
      req.on('data', (c) => { bytes += c.length; });
      req.on('end', () => {
        putCount++;
        putBytes += bytes;
        receivedPaths.add(pathParam);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, size: bytes }));
      });
      return;
    }

    if (req.method === 'POST' && u.pathname.endsWith('/commit')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        commitCount++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          complete: true,
          missing: [],
          differs: [],
          removed: [],
          next: 'ok',
        }));
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });
  server.keepAliveTimeout = 30_000;

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/upload/bench`,
    setMode(m) {
      mode = m;
      putCount = 0;
      putBytes = 0;
      planCount = 0;
      commitCount = 0;
      receivedPaths.clear();
    },
    stats() {
      return { planCount, putCount, putBytes, commitCount, uniquePaths: receivedPaths.size };
    },
    close() {
      return new Promise((r) => server.close(r));
    },
  };
}

function runNodeSyncCliSubprocess(folder, baseUrl) {
  const syncPath = join(ROOT, 'web/public/cli/sync.mjs');
  const syncUrl = pathToFileURL(syncPath).href;
  const runner = `
    process.argv = [process.execPath, ${JSON.stringify(syncPath)}, ${JSON.stringify(folder)}, ${JSON.stringify(baseUrl)}, '--clean'];
    const t0 = performance.now();
    await import(${JSON.stringify(syncUrl)});
    const dt = performance.now() - t0;
    console.log('__HC_CLI_META__:' + JSON.stringify({ elapsedMs: dt, maxRssBytes: process.resourceUsage().maxRSS * 1024 }));
  `;
  return new Promise((resolveRun, rejectRun) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, ['--input-type=module', '-e', runner], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', rejectRun);
    child.on('close', (code) => {
      const wallMs = performance.now() - t0;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        rejectRun(new Error(`Node sync.mjs failed (exit ${code}):\n${stdout.slice(-1000)}\n${stderr.slice(-1000)}`));
        return;
      }
      const metaLine = stdout.split('\n').find((l) => l.startsWith('__HC_CLI_META__:'));
      const meta = metaLine ? JSON.parse(metaLine.slice('__HC_CLI_META__:'.length)) : { elapsedMs: wallMs, maxRssBytes: null };
      resolveRun({ wallMs, innerMs: meta.elapsedMs, maxRssBytes: meta.maxRssBytes });
    });
  });
}

const CLI_SKIP = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i;
async function walkAndHashFolderNode(folder) {
  const fsP = await import('node:fs/promises');
  const { createReadStream } = await import('node:fs');
  const out = [];
  async function walk(dir) {
    for (const e of await fsP.readdir(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const rel = relative(folder, full).split(sep).join('/');
      if (CLI_SKIP.test(rel)) continue;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push({ full, path: rel });
    }
  }
  await walk(folder);
  const shaOf = (file) => new Promise((ok, no) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', no).on('end', () => ok(h.digest('hex')));
  });
  const manifest = [];
  for (const f of out) {
    manifest.push({ path: f.path, size: (await fsP.stat(f.full)).size, sha: await shaOf(f.full) });
  }
  return manifest;
}

// ---------------------------------------------------------------------------
// Adversarial Corpus Verification Summary
// ---------------------------------------------------------------------------
async function evaluateAdversarialBefore(adv, tools) {
  const results = {};

  // 1. 100 MB zeros bomb: directory scan vs full unzipSync
  {
    const bombBytes = new Uint8Array(readFileSync(adv.files.bomb100mb));
    let dirEntries = 0;
    let totalDeclared = 0;
    unzipSync(bombBytes, {
      filter: (f) => {
        dirEntries++;
        totalDeclared += f.originalSize;
        return false;
      },
    });
    results.bomb100mb = {
      zipBytes: bombBytes.byteLength,
      dirEntries,
      totalDeclaredBytes: totalDeclared,
      compressionRatio: round(totalDeclared / bombBytes.byteLength, 1),
    };
  }

  // 2. Central Directory size-mismatch
  {
    const mismatchBytes = new Uint8Array(readFileSync(adv.files.sizeMismatch));
    const sizes = {};
    unzipSync(mismatchBytes, {
      filter: (f) => {
        sizes[f.name] = f.originalSize;
        return false;
      },
    });
    const unpacked = unzipSync(mismatchBytes);
    results.sizeMismatch = {
      understatedDeclared: sizes['understated.js'],
      understatedFflateLen: unpacked['understated.js']?.byteLength ?? -1,
      understatedActualStreamLen: 8192,
      fflateSilentlyTruncatedUnderstated: (unpacked['understated.js']?.byteLength ?? -1) === sizes['understated.js'],
      overstatedDeclared: sizes['overstated.js'],
      overstatedFflateLen: unpacked['overstated.js']?.byteLength ?? -1,
      overstatedCaughtByGotCheck: (unpacked['overstated.js']?.byteLength ?? -1) !== sizes['overstated.js'],
    };
  }

  // 3. Duplicate raw name
  {
    const dupeRaw = new Uint8Array(readFileSync(adv.files.dupeRaw));
    const seen = new Set();
    const dupes = new Set();
    unzipSync(dupeRaw, {
      filter: (f) => {
        if (seen.has(f.name)) dupes.add(f.name);
        seen.add(f.name);
        return false;
      },
    });
    results.dupeRaw = { dupes: [...dupes], rejected: dupes.size > 0 };
  }

  // 4. Duplicate NFC vs NFD & backslash/case
  {
    const nfcBytes = new Uint8Array(readFileSync(adv.files.dupeNfcNfd));
    const nfcNames = [];
    unzipSync(nfcBytes, { filter: (f) => { nfcNames.push(f.name); return false; } });
    const nfcPlan = tools.planZip(nfcNames);

    const slashBytes = new Uint8Array(readFileSync(adv.files.dupeBackslashCase));
    const slashNames = [];
    unzipSync(slashBytes, { filter: (f) => { slashNames.push(f.name); return false; } });
    const slashPlan = tools.planZip(slashNames);

    results.pathNormalization = {
      nfcNfdConflicts: nfcPlan.conflicts,
      backslashAndDotConflicts: slashPlan.conflicts,
      caseCollidingAcceptedSeparately: [...slashPlan.target.values()].filter((p) => /logo\.png/i.test(p)),
    };
  }

  // 5. Disguised exe & padding bombs & DMG tail
  results.uploadCheckSecurity = {
    disguisedExeBinGz: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeBinGz)), 'Build/Web.bin.gz', true),
    disguisedExeDataGz: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataGz)), 'Build/Web.data.gz', true),
    disguisedExeDataBr: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataBr)), 'Build/Web.data.br', true),
    doubleGzipUnityweb: await nonWebUpload(new Uint8Array(readFileSync(adv.files.doubleGzipUnityweb)), 'Build/Web.data.unityweb', true),
    paddedBrHead64K: await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedBr)).subarray(0, 65536), 'Build/Web.data.br', false),
    paddedGzHead64K: await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedGz)).subarray(0, 65536), 'Build/Web.data.gz', false),
    dmgTail: nonWebTail(new Uint8Array(readFileSync(adv.files.dmgTail)).subarray(-512)),
  };

  return results;
}

async function evaluateAdversarialAfter(adv, tools) {
  const results = {};

  // 1. 100 MB zeros bomb: Wasm zipInspect reads CD without decompressing + importZip rejects before writing
  {
    const bombBytes = new Uint8Array(readFileSync(adv.files.bomb100mb));
    const ins = zipInspectLocalSync(bombBytes);
    const bombEnv = makeMockImportEnv();
    let bombRejected = false;
    try {
      await tools.importZip(bombEnv, bombEnv.project, bombBytes, true, 'p1');
    } catch {
      bombRejected = true;
    }
    results.bomb100mb = {
      zipBytes: bombBytes.byteLength,
      dirEntries: ins.entries.length,
      totalDeclaredBytes: ins.totalUncompressed,
      compressionRatio: round(ins.totalUncompressed / bombBytes.byteLength, 1),
      importZipRejected: bombRejected,
    };
  }

  // 2. Central Directory size-mismatch: Wasm rejects BOTH understated & overstated
  {
    const mismatchBytes = new Uint8Array(readFileSync(adv.files.sizeMismatch));
    const ins = zipInspectLocalSync(mismatchBytes);
    const under = ins.entries.find((e) => e.rawName === 'understated.js');
    const over = ins.entries.find((e) => e.rawName === 'overstated.js');
    let underErr = null;
    try {
      zipExtractLocalSync(
        [{ rawName: under.rawName, cleanPath: 'understated.js', method: under.method, originalSize: under.originalSize, crc32: under.crc32, sliceOffset: 0, compressedSize: under.compressedSize, checkNonWeb: true }],
        mismatchBytes.subarray(under.dataOffset, under.dataOffset + under.compressedSize),
      );
    } catch (e) { underErr = String(e?.message || e); }
    let overErr = null;
    try {
      zipExtractLocalSync(
        [{ rawName: over.rawName, cleanPath: 'overstated.js', method: over.method, originalSize: over.originalSize, crc32: over.crc32, sliceOffset: 0, compressedSize: over.compressedSize, checkNonWeb: true }],
        mismatchBytes.subarray(over.dataOffset, over.dataOffset + over.compressedSize),
      );
    } catch (e) { overErr = String(e?.message || e); }
    results.sizeMismatch = {
      understatedDeclared: under.originalSize,
      understatedRejected: !!underErr,
      understatedError: underErr,
      overstatedDeclared: over.originalSize,
      overstatedRejected: !!overErr,
      overstatedError: overErr,
    };
  }

  // 3. Duplicate raw name & NFC/NFD & backslash/case
  {
    const dupeRaw = new Uint8Array(readFileSync(adv.files.dupeRaw));
    const dupeIns = zipInspectLocalSync(dupeRaw);
    const nfcIns = zipInspectLocalSync(new Uint8Array(readFileSync(adv.files.dupeNfcNfd)));
    const slashIns = zipInspectLocalSync(new Uint8Array(readFileSync(adv.files.dupeBackslashCase)));
    results.dupeRaw = { dupes: dupeIns.dupes, rejected: dupeIns.dupes.length > 0 };
    results.pathNormalization = {
      nfcNfdConflicts: nfcIns.conflicts,
      backslashAndDotConflicts: slashIns.conflicts,
      caseCollidingAcceptedSeparately: slashIns.entries.map((e) => e.cleanPath).filter((p) => p && /logo\.png/i.test(p)),
    };
  }

  // 4. Disguised exe & padding bombs & DMG tail (via Wasm upload-check)
  results.uploadCheckSecurity = {
    disguisedExeBinGz: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeBinGz)), 'Build/Web.bin.gz', true),
    disguisedExeDataGz: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataGz)), 'Build/Web.data.gz', true),
    disguisedExeDataBr: await nonWebUpload(new Uint8Array(readFileSync(adv.files.disguisedExeDataBr)), 'Build/Web.data.br', true),
    doubleGzipUnityweb: await nonWebUpload(new Uint8Array(readFileSync(adv.files.doubleGzipUnityweb)), 'Build/Web.data.unityweb', true),
    paddedBrHead64K: await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedBr)).subarray(0, 65536), 'Build/Web.data.br', false),
    paddedGzHead64K: await nonWebUpload(new Uint8Array(readFileSync(adv.files.paddedGz)).subarray(0, 65536), 'Build/Web.data.gz', false),
    dmgTail: nonWebTail(new Uint8Array(readFileSync(adv.files.dmgTail)).subarray(-512)),
  };

  return results;
}

// ---------------------------------------------------------------------------
// Main Benchmark Orchestration
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const shouldRun = (name) => !opts.only || opts.only.some((tok) => name.includes(tok));

  console.log(`Preparing deterministic M2 corpora (phase=${opts.phase}, iters=${opts.iters}, heavyIters=${opts.heavyIters}, cliIters=${opts.cliIters})...`);
  const tPrep = performance.now();
  const corpus = await buildAllM2Corpora({ includeLarge: true });
  const prepMs = round(performance.now() - tPrep);
  console.log(`M2 corpus ready in ${prepMs} ms at ${corpus.corpusDir}`);

  const tmpDir = mkdtempSync(join(tmpdir(), 'hc-bench-m2-'));
  const metrics = {};
  const referenceDigests = {};

  try {
    const { tools, uploadFiles, workerBundlePath } = await loadToolsModule(tmpDir);
    const isAfter = opts.phase === 'after';
    const browserWasmPath = join(ROOT, 'web/public/wasm/archive_guard_bg.wasm');

    const record = async (key, fn, customOpts = {}) => {
      if (!shouldRun(key)) return null;
      const { stats, lastResult } = await runBench(key, fn, {
        iters: customOpts.iters ?? opts.iters,
        warmup: customOpts.warmup ?? opts.warmup,
      });
      metrics[key] = stats;
      return lastResult;
    };

    // -------------------- 1. Server upload-check.js --------------------
    console.log('\n=== M2-Server: upload-check.js (nonWebUpload / inflateStart / inflateText) ===');
    const uc = corpus.uploadCheck;

    const rBr = await record('m2.uploadCheck.nonWebUpload_valid_wasm_br_64KB', () => nonWebUpload(uc.validWasmBrHead, 'Build/Web.wasm.br', false));
    const rGz = await record('m2.uploadCheck.nonWebUpload_valid_wasm_gz_64KB', () => nonWebUpload(uc.validWasmGzHead, 'Build/Web.wasm.gz', false));
    const rExeGz = await record('m2.uploadCheck.nonWebUpload_disguised_exe_gz', () => nonWebUpload(uc.disguisedExeGz, 'Build/Web.data.gz', true));
    const rExeBr = await record('m2.uploadCheck.nonWebUpload_disguised_exe_br', () => nonWebUpload(uc.disguisedExeBr, 'Build/Web.data.br', true));
    const rPadBr = await record('m2.uploadCheck.nonWebUpload_padded_br_64KB', () => nonWebUpload(uc.paddedBrHead, 'Build/Web.data.br', false));
    const rBomb = await record('m2.uploadCheck.inflateStart_gzip_bomb_64KB', () => inflateStart(uc.bomb64MbHead, 'gzip', { want: 512, whole: false }));
    const rTxtBr = await record('m2.uploadCheck.inflateText_512KB_br', () => inflateText(uc.text512KbBr, 'br', 1048576));
    const rTxtGz = await record('m2.uploadCheck.inflateText_512KB_gz', () => inflateText(uc.text512KbGz, 'gzip', 1048576));

    referenceDigests.uploadCheck = {
      validWasmBr: rBr,
      validWasmGz: rGz,
      disguisedExeGz: rExeGz,
      disguisedExeBr: rExeBr,
      paddedBr: rPadBr,
      bombStartBytes: rBomb?.bytes?.byteLength ?? null,
      bombFull: rBomb?.full ?? null,
      textBrLen: rTxtBr?.length ?? null,
      textGzLen: rTxtGz?.length ?? null,
      textEqual: rTxtBr === uc.text512KbStr && rTxtGz === uc.text512KbStr,
    };

    // -------------------- 2. Server importZip (20 MB) --------------------
    console.log(`\n=== M2-Server: importZip (20 MB multi-file ZIP, ${isAfter ? 'Wasm zip-inspect + slice zip-extract' : 'fflate.unzipSync x2'}) ===`);
    const zip20Bytes = new Uint8Array(readFileSync(corpus.zips.zip20mb.path));

    const unzip2Res = isAfter
      ? await record(
          'm2.server.wasm_zipInspect_zipExtract_20MB',
          () => {
            const inspected = zipInspectLocalSync(zip20Bytes);
            const sizes = {};
            const entryMap = new Map();
            const dupes = new Set(inspected.dupes || []);
            for (const e of inspected.entries) {
              if (Object.prototype.hasOwnProperty.call(sizes, e.rawName)) dupes.add(e.rawName);
              sizes[e.rawName] = e.originalSize;
              if (!entryMap.has(e.rawName)) entryMap.set(e.rawName, e);
            }
            if (dupes.size) throw new Error('dupes');
            const { target, conflicts } = tools.planZip(Object.keys(sizes));
            if (conflicts.length) throw new Error('conflicts');
            let unpackedBytes = 0;
            let unpackedFiles = 0;
            for (const batch of tools.zipBatches([...target.keys()], sizes)) {
              const batchEntries = [];
              const sliceParts = [];
              let sliceOffset = 0;
              for (const name of batch) {
                const f = entryMap.get(name);
                const slice = zip20Bytes.subarray(f.dataOffset, f.dataOffset + f.compressedSize);
                batchEntries.push({
                  rawName: f.rawName,
                  cleanPath: target.get(f.rawName),
                  method: f.method,
                  originalSize: f.originalSize,
                  crc32: f.crc32,
                  sliceOffset,
                  compressedSize: f.compressedSize,
                  checkNonWeb: true,
                });
                sliceParts.push(slice);
                sliceOffset += slice.byteLength;
              }
              const packed = new Uint8Array(sliceOffset);
              let off = 0;
              for (const part of sliceParts) { packed.set(part, off); off += part.byteLength; }
              const extracted = zipExtractLocalSync(batchEntries, packed);
              for (const r of extracted.results) {
                if (r.bad) throw new Error(r.bad);
                if (r.len !== sizes[r.rawName]) throw new Error(`size mismatch for ${r.rawName}`);
                unpackedBytes += r.len;
                unpackedFiles++;
              }
            }
            return { unpackedFiles, unpackedBytes };
          },
          { iters: Math.min(opts.iters, 20), warmup: Math.min(opts.warmup, 2) },
        )
      : await record(
          'm2.server.unzipSync_x2_importZip_style_20MB',
          () => {
            const sizes = {};
            const dupes = new Set();
            unzipSync(zip20Bytes, {
              filter: (f) => {
                if (Object.prototype.hasOwnProperty.call(sizes, f.name)) dupes.add(f.name);
                sizes[f.name] = f.originalSize;
                return false;
              },
            });
            if (dupes.size) throw new Error('dupes');
            const { target, conflicts } = tools.planZip(Object.keys(sizes));
            if (conflicts.length) throw new Error('conflicts');
            let unpackedBytes = 0;
            let unpackedFiles = 0;
            for (const batch of tools.zipBatches([...target.keys()], sizes)) {
              const want = new Set(batch);
              const taken = new Set();
              const entries = unzipSync(zip20Bytes, {
                filter: (f) => {
                  if (!want.has(f.name)) return false;
                  if (taken.has(f.name) || f.originalSize !== sizes[f.name]) throw new Error('mismatch');
                  taken.add(f.name);
                  return true;
                },
              });
              for (const n of batch) {
                const got = entries[n]?.byteLength ?? -1;
                if (got !== sizes[n]) throw new Error(`size mismatch for ${n}`);
                unpackedBytes += got;
                unpackedFiles++;
                delete entries[n];
              }
            }
            return { unpackedFiles, unpackedBytes };
          },
          { iters: Math.min(opts.iters, 20), warmup: Math.min(opts.warmup, 2) },
        );
    if (unzip2Res) referenceDigests.serverUnzip20MB = unzip2Res;

    if (shouldRun('m2.server.importZip_e2e_mock_20MB')) {
      const mockEnv = makeMockImportEnv();
      const impRes = await record(
        'm2.server.importZip_e2e_mock_20MB',
        async () => {
          mockEnv.resetWorkspace();
          return tools.importZip(mockEnv, mockEnv.project, zip20Bytes, true, 'p1');
        },
        { iters: Math.min(opts.iters, 10), warmup: 1 },
      );
      if (impRes) {
        referenceDigests.importZip20MB = {
          writtenCount: impRes.written?.length,
          skippedCount: impRes.skipped?.length,
        };
      }
    }

    // -------------------- 3. Browser (100 MB / 500 MB / 1 GB) --------------------
    console.log(`\n=== M2-Browser: ${isAfter ? 'upload-worker.ts Two-Pass Wasm Streaming' : 'fflate.unzipSync + whole-file crypto.subtle.digest Baseline'} ===`);
    const browserBaseline = {};
    if (isAfter) {
      for (const [key, zipMeta, pass2] of [
        ['m2.browser.zip_100MB', corpus.zips.zip100mb, true],
        ['m2.browser.zip_500MB', corpus.zips.zip500mb, false],
        ['m2.browser.zip_1GB', corpus.zips.zip1gb, false],
      ]) {
        if (!shouldRun(key)) continue;
        const runs = [];
        // warmup 1
        runBrowserWasmSubprocess({
          workerBundlePath,
          wasmPath: browserWasmPath,
          zipPath: zipMeta.path,
          maxBytes: uploadFiles.ZIP_MAX_BYTES,
          materializeSample: pass2,
        });
        const count = Math.min(opts.heavyIters, 3);
        for (let i = 0; i < count; i++) {
          runs.push(runBrowserWasmSubprocess({
            workerBundlePath,
            wasmPath: browserWasmPath,
            zipPath: zipMeta.path,
            maxBytes: uploadFiles.ZIP_MAX_BYTES,
            materializeSample: pass2,
          }));
        }
        const okRuns = runs.filter((r) => r.ok);
        const peakRss = Math.max(...runs.map((r) => r.maxRssBytes || 0));
        const peakWasm = Math.max(...runs.map((r) => r.peakWasmMemBytes || 0));
        const peakWasmDelta = Math.max(...runs.map((r) => r.wasmMemDeltaBytes || 0));
        const peakHeap = Math.max(...runs.map((r) => r.peakHeapBytes || 0));
        const peakHeapDelta = Math.max(...runs.map((r) => r.peakHeapDeltaBytes || 0));
        const peakAb = Math.max(...runs.map((r) => r.peakArrayBuffersBytes || 0));
        const summary = summarizeTimes(
          key,
          okRuns.map((r) => round(r.elapsedMs)),
          {
            allSucceeded: okRuns.length === runs.length,
            succeededCount: okRuns.length,
            failedCount: runs.length - okRuns.length,
            entryCount: okRuns[0]?.entryCount,
            zipBytes: zipMeta.zipBytes,
            uncompressedBytes: zipMeta.uncompressedBytes,
            zipMaxBytes: uploadFiles.ZIP_MAX_BYTES,
            pass1P50Ms: round(percentile(okRuns.map((r) => r.pass1Ms || 0).sort((a, b) => a - b), 0.5)),
            ...(pass2 ? { pass2SampleP50Ms: round(percentile(okRuns.map((r) => r.pass2Ms || 0).sort((a, b) => a - b), 0.5)), pass2EntryBytes: okRuns[0]?.pass2EntryBytes } : {}),
            peakWasmMemBytes: peakWasm,
            wasmMemDeltaBytes: peakWasmDelta,
            peakHeapBytes: peakHeap,
            peakHeapDeltaBytes: peakHeapDelta,
            peakArrayBuffersBytes: peakAb,
            maxRssBytes: peakRss,
            failures: runs.filter((r) => !r.ok).map((r) => r.error),
          },
        );
        metrics[key] = summary;
        const shortKey = key.endsWith('100MB') ? 'zip100mb' : key.endsWith('500MB') ? 'zip500mb' : 'zip1gb';
        browserBaseline[shortKey] = summary;
        console.log(
          `  [bench] ${key.padEnd(46)} ok=${okRuns.length}/${runs.length} `
          + `p50=${(summary.p50Ms ?? 0).toFixed(2)}ms wasmMem=${(peakWasm / 1048576).toFixed(2)}MB `
          + `heapΔ=${(peakHeapDelta / 1048576).toFixed(2)}MB maxRSS=${(peakRss / 1048576).toFixed(1)}MB`,
        );
      }
    } else {
    if (shouldRun('m2.browser.zip_100MB')) {
      const runs100 = [];
      // warmup 1
      runBrowserZipSubprocess({ zipPath: corpus.zips.zip100mb.path, zipMaxBytes: uploadFiles.ZIP_MAX_BYTES });
      for (let i = 0; i < opts.heavyIters; i++) {
        const r = runBrowserZipSubprocess({ zipPath: corpus.zips.zip100mb.path, zipMaxBytes: uploadFiles.ZIP_MAX_BYTES });
        runs100.push(r);
      }
      const peakRss = Math.max(...runs100.map((r) => r.maxRssBytes || 0));
      const peakHeap = Math.max(...runs100.map((r) => r.mem?.heapUsed || 0));
      const peakAb = Math.max(...runs100.map((r) => r.mem?.arrayBuffers || 0));
      metrics['m2.browser.zip_100MB'] = summarizeTimes(
        'm2.browser.zip_100MB',
        runs100.map((r) => round(r.elapsedMs)),
        {
          allSucceeded: runs100.every((r) => r.ok),
          entryCount: runs100[0]?.entryCount,
          zipBytes: corpus.zips.zip100mb.zipBytes,
          uncompressedBytes: corpus.zips.zip100mb.uncompressedBytes,
          peakHeapBytes: peakHeap,
          peakArrayBuffersBytes: peakAb,
          maxRssBytes: peakRss,
        },
      );
      browserBaseline.zip100mb = metrics['m2.browser.zip_100MB'];
      console.log(
        `  [bench] ${'m2.browser.zip_100MB'.padEnd(46)} ok=${browserBaseline.zip100mb.allSucceeded} `
        + `p50=${browserBaseline.zip100mb.p50Ms.toFixed(2)}ms maxRSS=${(peakRss / 1048576).toFixed(1)}MB `
        + `arrayBufs=${(peakAb / 1048576).toFixed(1)}MB`,
      );
    }

    if (shouldRun('m2.browser.zip_500MB')) {
      const runs500 = [];
      const count500 = Math.min(opts.heavyIters, 3);
      for (let i = 0; i < count500; i++) {
        const r = runBrowserZipSubprocess({ zipPath: corpus.zips.zip500mb.path, zipMaxBytes: uploadFiles.ZIP_MAX_BYTES });
        runs500.push(r);
      }
      const okRuns = runs500.filter((r) => r.ok);
      const peakRss = Math.max(...runs500.map((r) => r.maxRssBytes || 0));
      const peakHeap = Math.max(...runs500.map((r) => r.mem?.heapUsed || 0));
      const peakAb = Math.max(...runs500.map((r) => r.mem?.arrayBuffers || 0));
      metrics['m2.browser.zip_500MB'] = okRuns.length
        ? summarizeTimes(
            'm2.browser.zip_500MB',
            okRuns.map((r) => round(r.elapsedMs)),
            {
              succeededCount: okRuns.length,
              failedCount: runs500.length - okRuns.length,
              zipBytes: corpus.zips.zip500mb.zipBytes,
              uncompressedBytes: corpus.zips.zip500mb.uncompressedBytes,
              entryCount: okRuns[0]?.entryCount,
              peakHeapBytes: peakHeap,
              peakArrayBuffersBytes: peakAb,
              maxRssBytes: peakRss,
              failures: runs500.filter((r) => !r.ok).map((r) => r.error),
            },
          )
        : {
            name: 'm2.browser.zip_500MB',
            iterations: runs500.length,
            succeededCount: 0,
            failedCount: runs500.length,
            zipBytes: corpus.zips.zip500mb.zipBytes,
            uncompressedBytes: corpus.zips.zip500mb.uncompressedBytes,
            maxRssBytes: peakRss,
            failures: runs500.map((r) => r.error),
          };
      browserBaseline.zip500mb = metrics['m2.browser.zip_500MB'];
      console.log(
        `  [bench] ${'m2.browser.zip_500MB'.padEnd(46)} ok=${okRuns.length}/${runs500.length} `
        + `p50=${(browserBaseline.zip500mb.p50Ms ?? 0).toFixed(2)}ms maxRSS=${(peakRss / 1048576).toFixed(1)}MB `
        + `arrayBufs=${(peakAb / 1048576).toFixed(1)}MB`,
      );
    }

    if (shouldRun('m2.browser.zip_1GB')) {
      // 1) Current ZIP_MAX_BYTES (600 MiB) check
      const limitCheck = runBrowserZipSubprocess({
        zipPath: corpus.zips.zip1gb.path,
        zipMaxBytes: uploadFiles.ZIP_MAX_BYTES,
        bypassSizeCheck: false,
      });
      // 2) Bypassing ZIP_MAX_BYTES under browser-tab-like 1.5 GB V8 cap, and unconstrained
      const raw1GbCapped = opts.skip1gbRaw
        ? { skipped: true }
        : runBrowserZipSubprocess({
            zipPath: corpus.zips.zip1gb.path,
            zipMaxBytes: 2 * 1024 * 1024 * 1024,
            bypassSizeCheck: true,
            maxOldSpaceMb: 1536,
          });
      const raw1GbDefault = opts.skip1gbRaw
        ? { skipped: true }
        : runBrowserZipSubprocess({
            zipPath: corpus.zips.zip1gb.path,
            zipMaxBytes: 2 * 1024 * 1024 * 1024,
            bypassSizeCheck: true,
          });
      browserBaseline.zip1gb = {
        currentZipMaxBytes: uploadFiles.ZIP_MAX_BYTES,
        zipBytes: corpus.zips.zip1gb.zipBytes,
        uncompressedBytes: corpus.zips.zip1gb.uncompressedBytes,
        withZipMaxLimit: limitCheck,
        bypassLimit1536MbCap: raw1GbCapped,
        bypassLimitDefaultHeap: raw1GbDefault,
      };
      console.log(
        `  [bench] ${'m2.browser.zip_1GB'.padEnd(46)} limitRejected=${limitCheck.rejectedByLimit} `
        + `raw1.5GB=${raw1GbCapped.ok ? `ok(${raw1GbCapped.elapsedMs?.toFixed(0)}ms, rss=${((raw1GbCapped.maxRssBytes || 0) / 1048576).toFixed(0)}MB)` : `FAILED(${(raw1GbCapped.error || '').slice(0, 80)})`} `
        + `rawDefault=${raw1GbDefault.ok ? `ok(${raw1GbDefault.elapsedMs?.toFixed(0)}ms, rss=${((raw1GbDefault.maxRssBytes || 0) / 1048576).toFixed(0)}MB)` : `FAILED(${(raw1GbDefault.error || '').slice(0, 80)})`}`,
      );
    }
    }

    // -------------------- 4. dist/ Bundle FCP/TTI Baseline --------------------
    console.log('\n=== M2-Browser: dist/ Bundle FCP/TTI & Upload Chunk Sizes ===');
    const distBundle = measureDistBundle();
    if (distBundle.available) {
      console.log(
        `  [dist] FCP/TTI initial assets: ${distBundle.fcpAssets.length} files, `
        + `raw=${(distBundle.fcpTotals.rawBytes / 1024).toFixed(1)} KB, `
        + `gzip=${(distBundle.fcpTotals.gzipBytes / 1024).toFixed(1)} KB`,
      );
      for (const ch of distBundle.uploadRelatedChunks) {
        console.log(
          `  [dist] chunk ${ch.file}: raw=${(ch.rawBytes / 1024).toFixed(1)} KB, `
          + `gzip=${(ch.gzipBytes / 1024).toFixed(1)} KB (unzipSync=${ch.containsUnzipSync}, UploadBuildCard=${ch.containsUploadBuildCard})`,
        );
      }
      console.log(`  [dist] public/wasm files: ${distBundle.publicWasm.length}`);
    } else {
      console.log(`  [dist] ${distBundle.reason}`);
    }

    // -------------------- 5. CLI (1,200-file engine export) --------------------
    console.log(`\n=== M2-CLI: node web/public/cli/sync.mjs${isAfter ? ' vs hearthcade.exe' : ''} on 1,200-file engine export ===`);
    const cliSummary = {};
    const cliExe = isAfter ? findHearthcadeExe() : null;
    if (cliExe) {
      cliSummary.rustExePath = cliExe;
      cliSummary.rustExeBytes = statSync(cliExe).size;
      console.log(`  [cli] hearthcade.exe: ${cliExe} (${(cliSummary.rustExeBytes / 1024).toFixed(1)} KB)`);
    }
    if (shouldRun('m2.cli.node_walk_stat_sha_1200files')) {
      const preflightRes = await record(
        'm2.cli.node_walk_stat_sha_1200files',
        () => walkAndHashFolderNode(corpus.engineExport.folder),
        { iters: opts.cliIters, warmup: 1 },
      );
      if (preflightRes) {
        cliSummary.preflightFileCount = preflightRes.length;
        cliSummary.preflightTotalBytes = preflightRes.reduce((s, f) => s + f.size, 0);
      }
    }

    if (shouldRun('m2.cli.node_sync_full_1200files') || shouldRun('m2.cli.node_sync_noop_1200files') || shouldRun('m2.cli.rust_sync')) {
      const mockSrv = await startMockUploadServer();
      try {
        if (shouldRun('m2.cli.node_sync_full_1200files')) {
          mockSrv.setMode('full');
          // 1 warmup
          await runNodeSyncCliSubprocess(corpus.engineExport.folder, mockSrv.baseUrl);
          const wallTimes = [];
          const innerTimes = [];
          let peakRss = 0;
          let lastSrvStats = null;
          for (let i = 0; i < opts.cliIters; i++) {
            mockSrv.setMode('full');
            const r = await runNodeSyncCliSubprocess(corpus.engineExport.folder, mockSrv.baseUrl);
            wallTimes.push(round(r.wallMs));
            innerTimes.push(round(r.innerMs));
            if (r.maxRssBytes > peakRss) peakRss = r.maxRssBytes;
            lastSrvStats = mockSrv.stats();
          }
          metrics['m2.cli.node_sync_full_1200files'] = summarizeTimes('m2.cli.node_sync_full_1200files', wallTimes, {
            innerP50Ms: round(percentile([...innerTimes].sort((a, b) => a - b), 0.5)),
            innerMeanMs: round(innerTimes.reduce((a, b) => a + b, 0) / innerTimes.length),
            maxRssBytes: peakRss,
            fileCount: corpus.engineExport.fileCount,
            totalBytes: corpus.engineExport.totalBytes,
            serverVerified: lastSrvStats,
          });
          cliSummary.fullSync = metrics['m2.cli.node_sync_full_1200files'];
          console.log(
            `  [bench] ${'m2.cli.node_sync_full_1200files'.padEnd(46)} iters=${opts.cliIters} `
            + `p50=${cliSummary.fullSync.p50Ms.toFixed(2)}ms p95=${cliSummary.fullSync.p95Ms.toFixed(2)}ms `
            + `maxRSS=${(peakRss / 1048576).toFixed(1)}MB puts=${lastSrvStats?.putCount}`,
          );
        }

        if (shouldRun('m2.cli.node_sync_noop_1200files')) {
          mockSrv.setMode('noop');
          await runNodeSyncCliSubprocess(corpus.engineExport.folder, mockSrv.baseUrl);
          const wallTimes = [];
          const innerTimes = [];
          let peakRss = 0;
          let lastSrvStats = null;
          for (let i = 0; i < opts.cliIters; i++) {
            mockSrv.setMode('noop');
            const r = await runNodeSyncCliSubprocess(corpus.engineExport.folder, mockSrv.baseUrl);
            wallTimes.push(round(r.wallMs));
            innerTimes.push(round(r.innerMs));
            if (r.maxRssBytes > peakRss) peakRss = r.maxRssBytes;
            lastSrvStats = mockSrv.stats();
          }
          metrics['m2.cli.node_sync_noop_1200files'] = summarizeTimes('m2.cli.node_sync_noop_1200files', wallTimes, {
            innerP50Ms: round(percentile([...innerTimes].sort((a, b) => a - b), 0.5)),
            innerMeanMs: round(innerTimes.reduce((a, b) => a + b, 0) / innerTimes.length),
            maxRssBytes: peakRss,
            fileCount: corpus.engineExport.fileCount,
            totalBytes: corpus.engineExport.totalBytes,
            serverVerified: lastSrvStats,
          });
          cliSummary.noopSync = metrics['m2.cli.node_sync_noop_1200files'];
          console.log(
            `  [bench] ${'m2.cli.node_sync_noop_1200files'.padEnd(46)} iters=${opts.cliIters} `
            + `p50=${cliSummary.noopSync.p50Ms.toFixed(2)}ms p95=${cliSummary.noopSync.p95Ms.toFixed(2)}ms `
            + `maxRSS=${(peakRss / 1048576).toFixed(1)}MB puts=${lastSrvStats?.putCount}`,
          );
        }

        if (cliExe && shouldRun('m2.cli.rust_sync_full_1200files')) {
          mockSrv.setMode('full');
          await runRustCliSubprocess(cliExe, corpus.engineExport.folder, mockSrv.baseUrl);
          const wallTimes = [];
          let lastSrvStats = null;
          for (let i = 0; i < opts.cliIters; i++) {
            mockSrv.setMode('full');
            const r = await runRustCliSubprocess(cliExe, corpus.engineExport.folder, mockSrv.baseUrl);
            wallTimes.push(round(r.wallMs));
            lastSrvStats = mockSrv.stats();
          }
          metrics['m2.cli.rust_sync_full_1200files'] = summarizeTimes('m2.cli.rust_sync_full_1200files', wallTimes, {
            fileCount: corpus.engineExport.fileCount,
            totalBytes: corpus.engineExport.totalBytes,
            serverVerified: lastSrvStats,
          });
          cliSummary.rustFullSync = metrics['m2.cli.rust_sync_full_1200files'];
          console.log(
            `  [bench] ${'m2.cli.rust_sync_full_1200files'.padEnd(46)} iters=${opts.cliIters} `
            + `p50=${cliSummary.rustFullSync.p50Ms.toFixed(2)}ms p95=${cliSummary.rustFullSync.p95Ms.toFixed(2)}ms `
            + `puts=${lastSrvStats?.putCount}`,
          );
        }

        if (cliExe && shouldRun('m2.cli.rust_sync_noop_1200files')) {
          mockSrv.setMode('noop');
          await runRustCliSubprocess(cliExe, corpus.engineExport.folder, mockSrv.baseUrl);
          const wallTimes = [];
          let lastSrvStats = null;
          for (let i = 0; i < opts.cliIters; i++) {
            mockSrv.setMode('noop');
            const r = await runRustCliSubprocess(cliExe, corpus.engineExport.folder, mockSrv.baseUrl);
            wallTimes.push(round(r.wallMs));
            lastSrvStats = mockSrv.stats();
          }
          metrics['m2.cli.rust_sync_noop_1200files'] = summarizeTimes('m2.cli.rust_sync_noop_1200files', wallTimes, {
            fileCount: corpus.engineExport.fileCount,
            totalBytes: corpus.engineExport.totalBytes,
            serverVerified: lastSrvStats,
          });
          cliSummary.rustNoopSync = metrics['m2.cli.rust_sync_noop_1200files'];
          console.log(
            `  [bench] ${'m2.cli.rust_sync_noop_1200files'.padEnd(46)} iters=${opts.cliIters} `
            + `p50=${cliSummary.rustNoopSync.p50Ms.toFixed(2)}ms p95=${cliSummary.rustNoopSync.p95Ms.toFixed(2)}ms `
            + `puts=${lastSrvStats?.putCount}`,
          );
        }
      } finally {
        await mockSrv.close();
      }
    }

    // -------------------- 6. Adversarial Corpus Check --------------------
    console.log('\n=== M2-Security: Adversarial ZIP Bomb & Magic/Path Corpus Check ===');
    const adversarialBaseline = isAfter
      ? await evaluateAdversarialAfter(corpus.adversarial, tools)
      : await evaluateAdversarialBefore(corpus.adversarial, tools);
    console.log(`  [adv] 100MB bomb compressed=${adversarialBaseline.bomb100mb.zipBytes}B ratio=${adversarialBaseline.bomb100mb.compressionRatio}x`);
    if (isAfter) {
      console.log(`  [adv] sizeMismatch understatedRejected=${adversarialBaseline.sizeMismatch.understatedRejected} overstatedRejected=${adversarialBaseline.sizeMismatch.overstatedRejected}`);
    } else {
      console.log(`  [adv] sizeMismatch understated=${adversarialBaseline.sizeMismatch.understatedDeclared}B->${adversarialBaseline.sizeMismatch.understatedFflateLen}B(actual=${adversarialBaseline.sizeMismatch.understatedActualStreamLen}B) overstated=${adversarialBaseline.sizeMismatch.overstatedDeclared}B->${adversarialBaseline.sizeMismatch.overstatedFflateLen}B`);
    }
    console.log(`  [adv] nfc/nfd conflicts=${JSON.stringify(adversarialBaseline.pathNormalization.nfcNfdConflicts)} slash/dot=${JSON.stringify(adversarialBaseline.pathNormalization.backslashAndDotConflicts)}`);

    const report = {
      schemaVersion: 1,
      milestone: 'M2',
      phase: opts.phase,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      exposeGc: typeof globalThis.gc === 'function',
      corpusDir: corpus.corpusDir,
      corpusPrepMs: prepMs,
      corpusInventory: {
        zips: Object.fromEntries(
          Object.entries(corpus.zips).map(([k, v]) => [
            k,
            { zipBytes: v.zipBytes, uncompressedBytes: v.uncompressedBytes, entryCount: v.entryCount },
          ]),
        ),
        engineExport: {
          fileCount: corpus.engineExport.fileCount,
          totalBytes: corpus.engineExport.totalBytes,
        },
        adversarialFiles: Object.keys(corpus.adversarial.files),
      },
      config: {
        iters: opts.iters,
        heavyIters: opts.heavyIters,
        cliIters: opts.cliIters,
        warmup: opts.warmup,
      },
      metrics,
      browserBaseline,
      distBundle,
      cliSummary,
      adversarialBaseline,
      referenceDigests,
    };

    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`\nWrote M2 ${opts.phase} benchmark report to: ${opts.out}`);
    } else {
      console.log('\nBenchmark complete (pass --out <path> to save JSON report).');
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
