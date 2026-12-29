// M1 Before/After Benchmark Runner & Synthetic Corpus Driver (SPEC.md §4 M1 & §5).
//
// Usage:
//   node --expose-gc scripts/bench-m1.mjs --phase before --out path/to/m1-before-bench.json
//   node --expose-gc scripts/bench-m1.mjs --phase after  --out path/to/m1-after-bench.json
//   node --expose-gc scripts/bench-m1.mjs --phase after --live-sandbox --out path/to/m1-live-bench.json
//
// Options:
//   --phase before|after   Benchmark phase label & runner mode (default: before)
//   --out <path>           Write structured JSON report to <path>
//   --iters <n>            Measured iterations after warmup (default: 30)
//   --heavy-iters <n>      Override iterations for >1s multi-MB terser benchmarks (default: --iters)
//   --warmup <n>           Warmup iterations (default: 3; capped to 1 for >1s benchmarks)
//   --live-sandbox         Benchmark live Sandbox /__sandbox/compute-bench endpoint over COMPUTE binding
//   --sandbox-url <url>    Sandbox origin (default: SANDBOX_URL env or https://sandbox.hearthcade.com)
//   --only <substr>        Run only benchmarks matching comma-separated substring(s)
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';

import { buildM1ACorpus, buildM1BCorpus } from './m1-corpus.mjs';
import { decodePng, imageMetrics, motionBetween } from '../src/craft-review.js';
import { followCells, noveltyCells, pngStats } from '../src/verify-core.js';
import { bundlePrints, contentNames, fingerprints, lookOf, tokens } from '../src/originality.js';
import { imageSize } from '../src/cover-spec.js';
import { cleanInlineMaps, minifyScript, planPlayerCopies } from '../src/player-build.js';
import { scanHtml } from '../src/html-scan.js';
import { deviceIssues } from '../src/device-checks.js';
import { analyzePngLocalSync, hasLocalComputeWasm, imageSizeLocalSync } from '../src/compute-client.js';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const wranglerBin = join(ROOT, 'node_modules/wrangler/bin/wrangler.js');

function parseArgs(argv) {
  const opts = {
    phase: 'before',
    out: null,
    iters: 30,
    heavyIters: null,
    warmup: 3,
    liveSandbox: false,
    sandboxUrl: process.env.SANDBOX_URL || 'https://sandbox.hearthcade.com',
    only: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--phase' && argv[i + 1]) opts.phase = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--iters' && argv[i + 1]) opts.iters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--heavy-iters' && argv[i + 1]) opts.heavyIters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--warmup' && argv[i + 1]) opts.warmup = Math.max(0, parseInt(argv[++i], 10));
    else if (a === '--live-sandbox') opts.liveSandbox = true;
    else if (a === '--sandbox-url' && argv[i + 1]) opts.sandboxUrl = argv[++i];
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (opts.heavyIters == null) opts.heavyIters = opts.iters;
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

async function runBench(name, fn, { iters = 30, warmup = 3 } = {}) {
  let lastResult = null;
  for (let w = 0; w < warmup; w++) {
    lastResult = await fn();
  }
  if (typeof globalThis.gc === 'function') globalThis.gc();

  const memStart = process.memoryUsage();
  let peakHeap = memStart.heapUsed;
  const times = [];
  const iterDeltas = [];

  for (let i = 0; i < iters; i++) {
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    lastResult = await fn();
    const dt = performance.now() - t0;
    const h1 = process.memoryUsage().heapUsed;
    if (h1 > peakHeap) peakHeap = h1;
    times.push(dt);
    iterDeltas.push(h1 - h0);
  }

  const memEnd = process.memoryUsage();
  const sorted = [...times].sort((a, b) => a - b);
  const sum = times.reduce((a, b) => a + b, 0);
  const meanIterDelta = iterDeltas.reduce((a, b) => a + b, 0) / iterDeltas.length;

  const stats = {
    name,
    iterations: iters,
    warmup,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    meanMs: round(sum / times.length),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
    heapUsedStartBytes: memStart.heapUsed,
    heapUsedEndBytes: memEnd.heapUsed,
    heapDeltaBytes: memEnd.heapUsed - memStart.heapUsed,
    meanIterHeapDeltaBytes: Math.round(meanIterDelta),
    peakHeapDeltaBytes: peakHeap - memStart.heapUsed,
    rssBytes: memEnd.rss,
  };
  console.log(
    `  [bench] ${name.padEnd(42)} iters=${String(iters).padStart(2)} `
    + `p50=${stats.p50Ms.toFixed(2)}ms p95=${stats.p95Ms.toFixed(2)}ms p99=${stats.p99Ms.toFixed(2)}ms `
    + `heapDelta=${(stats.heapDeltaBytes / 1024 / 1024).toFixed(2)}MB`,
  );
  return { stats, lastResult };
}

function walkDir(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkDir(p, out);
    else out.push(p);
  }
  return out;
}

function measureWranglerBundle(configRel) {
  const outDir = mkdtempSync(join(tmpdir(), 'hc-m1-bundle-'));
  try {
    const t0 = performance.now();
    const res = spawnSync(
      process.execPath,
      [wranglerBin, 'deploy', '--dry-run', '--outdir', outDir, '--config', configRel],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } },
    );
    const dryRunMs = round(performance.now() - t0);
    if (res.status !== 0) {
      throw new Error(`wrangler dry-run failed for ${configRel} (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
    }
    const allFiles = walkDir(outDir);
    const jsFiles = allFiles.filter((f) => /\.(?:m?js|cjs)$/.test(f));
    const wasmFiles = allFiles.filter((f) => /\.wasm$/i.test(f));
    let rawBytes = 0;
    let gzipBytes = 0;
    const files = [];
    for (const f of allFiles) {
      const buf = readFileSync(f);
      const gz = gzipSync(buf, { level: 9 }).length;
      rawBytes += buf.length;
      gzipBytes += gz;
      files.push({
        file: f.slice(outDir.length + 1).replace(/\\/g, '/'),
        rawBytes: buf.length,
        gzipBytes: gz,
      });
    }
    return {
      config: configRel,
      dryRunMs,
      totalFiles: allFiles.length,
      jsFileCount: jsFiles.length,
      wasmFileCount: wasmFiles.length,
      rawBytes,
      gzipBytes,
      files,
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

async function loadProjectsModule(tmpDir) {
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
  const outfile = join(tmpDir, 'projects.mjs');
  await esbuild.build({
    entryPoints: [join(ROOT, 'src/projects.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    mainFields: ['module', 'main'],
    outfile,
    logLevel: 'silent',
    plugins: [workersShim],
  });
  return import(pathToFileURL(outfile).href + '?' + Date.now());
}

function makeMockProjectEnv(projFilesMap) {
  const entries = Object.entries(projFilesMap).map(([path, content]) => {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    return { path, bytes, size: bytes.length, sha: 'deadbeef' };
  });
  const byKey = new Map(entries.map((e) => [`ws/bench-m1b/${e.path}`, e.bytes]));
  const fakeDb = {
    prepare(sql) {
      const st = {
        bind() { return st; },
        async all() {
          if (/FROM files/i.test(sql)) {
            return { results: entries.map((e) => ({ path: e.path, size: e.size, sha: e.sha, ctype: '', updated_at: 0 })) };
          }
          if (/FROM settings/i.test(sql)) return { results: [] };
          return { results: [] };
        },
        async first() { return null; },
        async run() { return { meta: {} }; },
      };
      return st;
    },
    async batch() { return []; },
  };
  const fakeFiles = {
    async get(key, opts) {
      const b = byKey.get(key);
      if (!b) return null;
      const slice = opts?.range ? b.subarray(opts.range.offset || 0, (opts.range.offset || 0) + (opts.range.length || b.length)) : b;
      return {
        size: slice.length,
        httpEtag: '"bench"',
        httpMetadata: {},
        text: async () => Buffer.from(slice).toString('utf8'),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    },
  };
  return {
    DB: fakeDb,
    FILES: fakeFiles,
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
  };
}

async function runLiveSandboxBench(opts, m1a, m1b) {
  const token = process.env.SANDBOX_CONTROL_TOKEN;
  if (!token) {
    throw new Error('--live-sandbox requires SANDBOX_CONTROL_TOKEN in environment');
  }
  const url = `${opts.sandboxUrl.replace(/\/+$/, '')}/__sandbox/compute-bench`;
  const payload = {
    iters: Math.min(opts.iters, 30),
    m1aSampleB64: Buffer.from(m1a.batch[2].png).toString('base64'),
    m1aPortraitB64: Buffer.from(m1a.batch[18].png).toString('base64'),
    m1bJs100Kb: m1b.jsSizes['100KB'],
    m1bJs1Mb: m1b.jsSizes['1MB'],
    m1bHtml: m1b.htmlCleanable,
  };
  const cfHeaders = process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
    ? {
        'cf-access-client-id': process.env.CF_ACCESS_CLIENT_ID,
        'cf-access-client-secret': process.env.CF_ACCESS_CLIENT_SECRET,
      }
    : {};
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...cfHeaders,
      'authorization': `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Live sandbox compute-bench returned ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const shouldRun = (name) => !opts.only || opts.only.some((tok) => name.includes(tok));

  console.log(`Generating deterministic M1-A & M1-B synthetic corpora (phase=${opts.phase}, iters=${opts.iters}, heavyIters=${opts.heavyIters})...`);
  const tGen = performance.now();
  const m1a = buildM1ACorpus();
  const m1b = buildM1BCorpus();
  const genMs = round(performance.now() - tGen);
  console.log(`Corpus ready in ${genMs} ms (M1-A: ${m1a.batch.length} batch PNGs + ${m1a.specPngs.length} spec PNGs; M1-B JS: 100KB/1MB/4MB/8MB).`);

  const tmpDir = mkdtempSync(join(tmpdir(), 'hc-bench-m1-'));
  const metrics = {};
  const referenceDigests = {};
  let projectsMod = null;
  let acornParse = null;

  try {
    if (shouldRun('m1b.checkProject')) {
      projectsMod = await loadProjectsModule(tmpDir);
    }
    if (shouldRun('m1b.deviceIssues')) {
      try { ({ parse: acornParse } = await import('acorn')); } catch { acornParse = null; }
    }

    const record = async (key, fn, customOpts = {}) => {
      if (!shouldRun(key)) return null;
      const { stats, lastResult } = await runBench(key, fn, {
        iters: customOpts.iters ?? opts.iters,
        warmup: customOpts.warmup ?? opts.warmup,
      });
      metrics[key] = stats;
      return lastResult;
    };

    // -------------------- M1-A Benchmarks --------------------
    console.log('\n=== M1-A Image / PNG Benchmarks ===');
    const singlePng = m1a.batch[2].png; // 960x540 high-detail RGBA
    const singlePngA = m1a.batch[6].png;
    const singlePngB = m1a.batch[7].png;

    const singleMetrics = await record('m1a.decodePng_imageMetrics_960x540', () => {
      const img = decodePng(singlePng);
      return imageMetrics(img);
    });
    if (singleMetrics) referenceDigests.singleMetrics = singleMetrics;

    const batchMetrics = await record('m1a.decodePng_imageMetrics_batch20', () => {
      return m1a.batch.map((item) => imageMetrics(decodePng(item.png)));
    });
    if (batchMetrics) {
      referenceDigests.batch20MetricsCount = batchMetrics.length;
      referenceDigests.portraitMetrics = batchMetrics[18];
    }

    const singleStats = await record('m1a.pngStats_960x540', () => {
      const st = pngStats(singlePng);
      return { w: st.w, h: st.h, ok: st.ok, top: st.top, other: st.other, colors: st.colors, hash: st.hash };
    });
    if (singleStats) referenceDigests.singleStats = singleStats;

    await record('m1a.pngStats_batch20', () => {
      return m1a.batch.map((item) => {
        const st = pngStats(item.png);
        return { w: st.w, h: st.h, ok: st.ok, top: st.top, other: st.other, colors: st.colors, hash: st.hash };
      });
    });

    const motionVal = await record('m1a.motionBetween_960x540', () => {
      return motionBetween(decodePng(singlePngA), decodePng(singlePngB));
    });
    if (motionVal != null) referenceDigests.motionBetween = motionVal;

    const noveltyVal = await record('m1a.noveltyCells_4rounds_960x540', () => {
      const rounds = m1a.noveltyRounds.map((r) => ({
        a: decodePng(r.aPng),
        b: decodePng(r.bPng),
        e: decodePng(r.ePng),
      }));
      return noveltyCells(rounds);
    });
    if (noveltyVal) referenceDigests.noveltyCells = noveltyVal;

    const followVal = await record('m1a.followCells_3x3_960x540', () => {
      const as = m1a.followAs.map((x) => decodePng(x.png));
      const bs = m1a.followBs.map((x) => decodePng(x.png));
      return followCells(as, bs);
    });
    if (followVal != null) referenceDigests.followCells = followVal;

    const singleLook = await record('m1a.lookOf_960x540', () => lookOf(decodePng(singlePng)));
    if (singleLook) referenceDigests.singleLook = singleLook;

    const batchLook = await record('m1a.lookOf_batch20', () => m1a.batch.map((item) => lookOf(decodePng(item.png))));
    if (batchLook) referenceDigests.portraitLook = batchLook[18];

    const headerSizes = await record('m1a.imageSize_4headers', () => (
      opts.phase === 'after' && hasLocalComputeWasm()
        ? m1a.headers.map((h) => imageSizeLocalSync(h.bytes))
        : m1a.headers.map((h) => imageSize(h.bytes))
    ));
    if (headerSizes) referenceDigests.headerSizes = headerSizes;
    if (opts.phase === 'after') {
      await record('m1a.imageSize_js_4headers', () => m1a.headers.map((h) => imageSize(h.bytes)));
    }

    // Record PNG spec support matrix (1/2/4/8/16-bit, indexed, Adam7)
    const specSupport = {};
    const wasmSpecSupport = {};
    const wasmReady = hasLocalComputeWasm();
    for (const sp of m1a.specPngs) {
      let decoded = null;
      let err = null;
      try { decoded = decodePng(sp.png); } catch (e) { err = String(e.message || e); }
      specSupport[sp.name] = {
        width: sp.width,
        height: sp.height,
        bitDepth: sp.bitDepth,
        colorType: sp.colorType,
        decoded: Boolean(decoded && decoded.w === sp.width && decoded.h === sp.height),
        error: err,
      };
      if (wasmReady) {
        let wDecoded = false;
        let wErr = null;
        try {
          const r = analyzePngLocalSync(sp.png, { mode: 'all', strict_8bit_rgb_rgba: false });
          wDecoded = Boolean(r?.stats?.ok && r.stats.w === sp.width && r.stats.h === sp.height);
        } catch (e) {
          wErr = String(e.message || e);
        }
        wasmSpecSupport[sp.name] = {
          width: sp.width,
          height: sp.height,
          bitDepth: sp.bitDepth,
          colorType: sp.colorType,
          decoded: wDecoded,
          error: wErr,
        };
      }
    }

    // -------------------- M1-B Benchmarks --------------------
    console.log('\n=== M1-B JS / HTML / CSS / SRI / Originality Benchmarks ===');
    for (const [label, src] of Object.entries(m1b.jsSizes)) {
      const isHeavy = label === '4MB' || label === '8MB';
      const minOut = await record(`m1b.minifyScript_${label}`, () => minifyScript(src), {
        iters: isHeavy ? opts.heavyIters : opts.iters,
        warmup: isHeavy ? Math.min(1, opts.warmup) : opts.warmup,
      });
      if (minOut) {
        referenceDigests[`minify_${label}_inBytes`] = src.length;
        referenceDigests[`minify_${label}_outBytes`] = minOut.length;
      }
    }

    const cleanHtmlRes = await record('m1b.cleanHtml_complex', () => cleanInlineMaps(m1b.htmlCleanable, 'html'));
    if (cleanHtmlRes) referenceDigests.cleanHtmlFound = cleanHtmlRes.found;

    await record('m1b.cleanHtml_large', () => cleanInlineMaps(m1b.htmlLarge, 'html'));

    const cleanJsRes = await record('m1b.cleanInlineMaps_js_100KB', () => cleanInlineMaps(m1b.jsSizes['100KB'], 'js'));
    if (cleanJsRes) referenceDigests.cleanJsFound = cleanJsRes.found;

    const cleanCssRes = await record('m1b.cleanInlineMaps_css', () => cleanInlineMaps(m1b.cssCleanable, 'css'));
    if (cleanCssRes) referenceDigests.cleanCssFound = cleanCssRes.found;

    const sriPlan = await record('m1b.searchView_sri_planPlayerCopies', () => planPlayerCopies(
      m1b.sriFiles,
      async (p) => new Uint8Array(m1b.sriBytesMap[p]),
      { minify: false },
    ));
    if (sriPlan) {
      referenceDigests.sriWork = sriPlan.work.map((w) => w.path).sort();
      referenceDigests.sriKept = sriPlan.kept.map((k) => k.path).sort();
    }

    const scanRes = await record('m1b.scanHtml_complex', () => scanHtml(m1b.htmlCleanable));
    if (scanRes) referenceDigests.scanHtmlComplexCount = scanRes.length;

    const scanLargeRes = await record('m1b.scanHtml_large', () => scanHtml(m1b.htmlLarge));
    if (scanLargeRes) referenceDigests.scanHtmlLargeCount = scanLargeRes.length;

    if (opts.phase === 'after' && hasLocalComputeWasm()) {
      const wasmInputs = m1b.deviceFilesRaw.map((f) => ({ file: f.file, src: f.src }));
      const devRes = await record('m1b.deviceIssues_fullParseAndCheck', () => deviceIssues(wasmInputs, ['index.html', 'sfx/hit.ogg']));
      if (devRes) referenceDigests.deviceIssues = devRes;
      if (acornParse) {
        const devPreparsed = m1b.deviceFilesRaw.map((f) => ({
          file: f.file,
          src: f.src,
          ast: acornParse(f.src, { ecmaVersion: 'latest', sourceType: 'module', locations: true }),
        }));
        await record('m1b.deviceIssues_walkOnly', () => deviceIssues(devPreparsed, ['index.html', 'sfx/hit.ogg']));
      }
    } else if (acornParse) {
      const devPreparsed = m1b.deviceFilesRaw.map((f) => ({
        file: f.file,
        src: f.src,
        ast: acornParse(f.src, { ecmaVersion: 'latest', sourceType: 'module', locations: true }),
      }));
      const devRes = await record('m1b.deviceIssues_fullParseAndCheck', () => {
        const parsed = m1b.deviceFilesRaw.map((f) => ({
          file: f.file,
          src: f.src,
          ast: acornParse(f.src, { ecmaVersion: 'latest', sourceType: 'module', locations: true }),
        }));
        return deviceIssues(parsed, ['index.html', 'sfx/hit.ogg']);
      });
      await record('m1b.deviceIssues_walkOnly', () => deviceIssues(devPreparsed, ['index.html', 'sfx/hit.ogg']));
      if (devRes) referenceDigests.deviceIssues = devRes;
    }

    if (projectsMod) {
      const mockEnv = makeMockProjectEnv(m1b.projFilesMap);
      const projRes = await record('m1b.checkProject_mock', () => projectsMod.checkProject(
        mockEnv,
        { id: 'bench-m1b' },
        'https://sandbox.hearthcade.com',
      ));
      if (projRes) {
        referenceDigests.checkProjectSummary = {
          ok: projRes.ok,
          errors: projRes.errors.length,
          warnings: projRes.warnings.length,
          files: projRes.files,
          minSafari: projRes.manifest?.minSafari ?? null,
        };
      }
    }

    const tokRes = await record('m1b.originality_tokens_100KB', () => tokens(m1b.jsSizes['100KB']));
    if (tokRes) referenceDigests.tokens100KbCount = tokRes.length;

    const fpRes = await record('m1b.originality_fingerprints_100KB', () => fingerprints(m1b.jsSizes['100KB']));
    if (fpRes) referenceDigests.fingerprints100KbCount = fpRes.size;

    const bpRes = await record('m1b.originality_bundlePrints_200KB', () => bundlePrints(m1b.originalityTexts));
    if (bpRes) referenceDigests.bundlePrintsCount = bpRes.length;

    const cnRes = await record('m1b.originality_contentNames_200KB', () => contentNames(m1b.originalityTexts));
    if (cnRes) referenceDigests.contentNames = cnRes;

    // -------------------- Bundle Size Dry-Run --------------------
    let wranglerBundle = null;
    let wranglerBundles = null;
    if (shouldRun('bundle.wrangler_sandbox_dry_run')) {
      console.log('\n=== Wrangler Bundle Size (wrangler.sandbox.jsonc + wrangler.jsonc + compute/wrangler.sandbox.jsonc dry-run) ===');
      wranglerBundle = measureWranglerBundle('wrangler.sandbox.jsonc');
      const prodBundle = measureWranglerBundle('wrangler.jsonc');
      const computeBundle = existsSync(join(ROOT, 'compute/wrangler.sandbox.jsonc'))
        ? measureWranglerBundle('compute/wrangler.sandbox.jsonc')
        : null;
      wranglerBundles = {
        sandboxPlatform: wranglerBundle,
        prodPlatform: prodBundle,
        computeSandbox: computeBundle,
      };
      for (const b of [wranglerBundle, prodBundle, computeBundle].filter(Boolean)) {
        console.log(
          `  [bundle] ${b.config}: ${b.totalFiles} files, `
          + `wasm=${b.wasmFileCount}, raw=${(b.rawBytes / 1024).toFixed(1)} KB, `
          + `gzip=${(b.gzipBytes / 1024).toFixed(1)} KB (${b.dryRunMs}ms)`,
        );
      }
    }

    // -------------------- Optional Live Sandbox RPC Bench --------------------
    let liveSandbox = null;
    if (opts.liveSandbox) {
      console.log(`\n=== Live Sandbox COMPUTE Benchmark (${opts.sandboxUrl}) ===`);
      liveSandbox = await runLiveSandboxBench(opts, m1a, m1b);
    }

    const report = {
      schemaVersion: 1,
      milestone: 'M1',
      phase: opts.phase,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      exposeGc: typeof globalThis.gc === 'function',
      corpusGenMs: genMs,
      config: {
        iters: opts.iters,
        heavyIters: opts.heavyIters,
        warmup: opts.warmup,
        liveSandbox: opts.liveSandbox,
      },
      metrics,
      specPngSupport: specSupport,
      wasmSpecPngSupport: Object.keys(wasmSpecSupport).length ? wasmSpecSupport : null,
      wranglerBundle,
      wranglerBundles,
      liveSandbox,
      referenceDigests,
    };

    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`\nWrote M1 ${opts.phase} benchmark report to: ${opts.out}`);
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
