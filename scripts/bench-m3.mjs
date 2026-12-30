// M3 Before/After Benchmark Runner & Equivalence Driver (SPEC.md §4 M3 & §5).
//
// Usage:
//   node --expose-gc scripts/bench-m3.mjs --phase before --out path/to/m3-before-bench.json
//   node --expose-gc scripts/bench-m3.mjs --phase after  --out path/to/m3-after-bench.json
//
// Options:
//   --phase before|after   Benchmark phase label & runner mode (default: before)
//   --out <path>           Write structured JSON report to <path>
//   --iters <n>            Measured iterations for screening/translit benchmarks (default: 30)
//   --index-iters <n>      Measured iterations for 15k CSL parse & index benchmarks (default: 15)
//   --warmup <n>           Warmup iterations (default: 3)
//   --only <substr>        Run only benchmarks matching comma-separated substring(s)
//   --refresh-corpus       Regenerate %TEMP%\hc-m3-corpus\ before running
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ensureM3Corpus } from './m3-corpus.mjs';
import {
  hasLocalComputeWasm,
  m3CompileIndexLocalSync,
  m3LoadIndexLocalSync,
  m3ScreenBatchLocalSync,
  resolveComputeWasmPath,
} from '../src/compute-client.js';

const EXPECTED_BATCH300_SHA256 = 'b7d9cb6ea148acc934ac4ac207f724495d9a6de85d0c87a4fb04963aba416702';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REF_DIR = process.env.HC_M3_REF_DIR || join(tmpdir(), 'hc-m3-ref');

function parseArgs(argv) {
  const opts = {
    phase: 'before',
    out: null,
    iters: 30,
    indexIters: 15,
    warmup: 3,
    only: null,
    refreshCorpus: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--phase' && argv[i + 1]) opts.phase = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--iters' && argv[i + 1]) opts.iters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--index-iters' && argv[i + 1]) opts.indexIters = Math.max(1, parseInt(argv[++i], 10));
    else if (a === '--warmup' && argv[i + 1]) opts.warmup = Math.max(0, parseInt(argv[++i], 10));
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--refresh-corpus') opts.refreshCorpus = true;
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

function forceGc() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
  }
}

async function runBench(name, fn, { iters = 30, warmup = 3 } = {}) {
  let lastResult = null;
  for (let w = 0; w < warmup; w++) {
    lastResult = await fn();
  }
  forceGc();

  const memStart = process.memoryUsage();
  let peakHeap = memStart.heapUsed;
  let peakExt = memStart.external;
  let peakAb = memStart.arrayBuffers;
  let peakRss = memStart.rss;
  const times = [];
  const iterDeltas = [];

  for (let i = 0; i < iters; i++) {
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    lastResult = await fn();
    const dt = performance.now() - t0;
    const m = process.memoryUsage();
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    if (m.external > peakExt) peakExt = m.external;
    if (m.arrayBuffers > peakAb) peakAb = m.arrayBuffers;
    if (m.rss > peakRss) peakRss = m.rss;
    times.push(dt);
    iterDeltas.push(m.heapUsed - h0);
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
    peakArrayBuffersDeltaBytes: peakAb - memStart.arrayBuffers,
    peakExternalDeltaBytes: peakExt - memStart.external,
    peakRssBytes: peakRss,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  };
  console.log(
    `  [bench] ${name.padEnd(44)} iters=${String(iters).padStart(2)} `
    + `p50=${stats.p50Ms.toFixed(2)}ms p95=${stats.p95Ms.toFixed(2)}ms p99=${stats.p99Ms.toFixed(2)}ms `
    + `heapDelta=${(stats.heapDeltaBytes / 1048576).toFixed(2)}MB peakHeapΔ=${(stats.peakHeapDeltaBytes / 1048576).toFixed(2)}MB`,
  );
  return { stats, lastResult };
}

// ---------------------------------------------------------------------------
// Load unmodified origin/main:src/sanctions-core.ts strictly in %TEMP%
// ---------------------------------------------------------------------------
async function loadOriginMainSanctionsCore(tmpWorkDir) {
  mkdirSync(REF_DIR, { recursive: true });
  const refTsPath = join(REF_DIR, 'sanctions-core.ts');
  if (!existsSync(refTsPath)) {
    const tsSrc = execFileSync('git', ['show', 'origin/main:src/sanctions-core.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    writeFileSync(refTsPath, tsSrc, 'utf8');
  }
  const esbuild = require('esbuild');
  const outJsPath = join(tmpWorkDir, 'origin-main-sanctions-core.mjs');
  await esbuild.build({
    entryPoints: [refTsPath],
    bundle: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: outJsPath,
    logLevel: 'silent',
  });
  return import(pathToFileURL(outJsPath).href + '?v=' + Date.now());
}

// ---------------------------------------------------------------------------
// Chunked CSL Parse Helper (matches origin/main:src/sanctions.ts fetchCsl)
// ---------------------------------------------------------------------------
function parseCslTextChunked(core, csvText, chunkChars = 65536) {
  const csv = new core.CsvReader();
  const csl = new core.CslReader();
  for (let i = 0; i < csvText.length; i += chunkChars) {
    csl.rows(csv.push(csvText.slice(i, i + chunkChars)));
  }
  csl.rows(csv.finish());
  return { entries: csl.entries, ...core.cslNames(csl.entries) };
}

function expandCreatorNames(core, creator) {
  const screenNames = [...creator.names];
  for (const n of creator.names) {
    if (core.hasNonLatin(n)) {
      for (const v of core.transliterationVariants(n)) {
        screenNames.push(v);
      }
    }
  }
  return { names: screenNames, countries: creator.countries, etype: creator.etype };
}

// ---------------------------------------------------------------------------
// Verify all ported origin/main:tests/sanctions.mjs reference vectors
// ---------------------------------------------------------------------------
function verifyReferenceVectors(core, vectors) {
  let checks = 0;

  // 1. nameScore
  for (const tc of vectors.nameScoreCases) {
    const score = core.nameScore(core.tokens(core.normalize(tc.a)), core.tokens(core.normalize(tc.b)));
    if (tc.op === 'eq') assert.equal(score, tc.expected, `nameScore(${tc.a}, ${tc.b}): ${tc.note || ''}`);
    else if (tc.op === 'gte') assert.ok(score >= tc.expected, `nameScore(${tc.a}, ${tc.b})=${score} < ${tc.expected}: ${tc.note || ''}`);
    checks++;
  }

  // 2. remarkCountries & countryCode
  for (const rc of vectors.remarkCountriesCases) {
    assert.deepEqual(core.remarkCountries(rc.remarks).sort(), rc.expected);
    checks++;
  }
  for (const cc of vectors.countryCodeCases) {
    assert.equal(core.countryCode(cc.name), cc.expected, `countryCode(${cc.name})`);
    checks++;
  }

  // 3. OFAC parseList + screen cases
  const { names: ofacNames } = core.parseList('SDN', vectors.ofacBaseFiles);
  for (const sc of vectors.ofacScreenCases) {
    const m = core.screen(ofacNames, { names: [sc.name], countries: sc.countries, etype: sc.etype });
    assert.equal(m.length, sc.expectedCount, `ofac screen(${sc.name}, ${sc.countries}, ${sc.etype})`);
    if (sc.expectedLevel) assert.equal(m[0].level, sc.expectedLevel, `ofac level(${sc.name})`);
    checks++;
  }
  for (const cn of vectors.commonNamesLoggedOnly) {
    const m = core.screen(ofacNames, { names: [cn], countries: ['GB'], etype: 'individual' });
    assert.ok(m.every((x) => x.level === 'logged'), `common name ${cn} must only be logged`);
    checks++;
  }

  // 4. CSV edge cases & vessel filtering & chunk invariance
  const edgeRows = core.parseCsv(vectors.csvParseVectors.ofacEdgeCsv);
  assert.deepEqual(edgeRows[1].slice(0, 3), vectors.csvParseVectors.expectedRow1Slice3);
  checks++;

  const vf = core.parseList('SDN', vectors.csvParseVectors.vesselFilterFiles);
  assert.equal(vf.entries, vectors.csvParseVectors.expectedVesselFilteredEntries);
  assert.deepEqual(vf.names.map((x) => x.name), vectors.csvParseVectors.expectedVesselFilteredNames);
  checks++;

  const wholeRows = core.parseCsv(vectors.csvParseVectors.chunkedCsvText);
  assert.deepEqual(wholeRows, vectors.csvParseVectors.expectedChunkedRows);
  for (const size of vectors.csvParseVectors.chunkPieceSizes) {
    const r = new core.CsvReader();
    const rows = [];
    for (let i = 0; i < vectors.csvParseVectors.chunkedCsvText.length; i += size) {
      rows.push(...r.push(vectors.csvParseVectors.chunkedCsvText.slice(i, i + size)));
    }
    rows.push(...r.finish());
    assert.deepEqual(rows, wholeRows, `CsvReader chunk size ${size}`);
    checks++;
  }

  // 5. CSL parsing + screening cases
  const parsedCsl = parseCslTextChunked(core, vectors.cslVectors.smallCslCsv, 777);
  const byName = new Map(parsedCsl.names.map((n) => [n.name, n]));
  for (const [name, exp] of Object.entries(vectors.cslVectors.expectedRows)) {
    const got = byName.get(name);
    assert.ok(got, `expected CSL name ${name}`);
    for (const [k, v] of Object.entries(exp)) {
      assert.equal(got[k], v, `CSL ${name}.${k}`);
    }
    checks++;
  }
  for (const ex of vectors.cslVectors.excludedNames) {
    assert.equal(byName.has(ex), false, `CSL excluded ${ex}`);
    checks++;
  }
  const cslIx = core.indexList(parsedCsl.names);
  for (const sc of vectors.cslVectors.screenCases) {
    const m = core.screen(cslIx, { names: [sc.name], countries: sc.countries, etype: sc.etype });
    if (sc.expectedCount === 0) {
      assert.equal(m.length, 0, `csl screen(${sc.name}) expected 0`);
    } else {
      assert.ok(m.some((x) => x.name.list === sc.expectedList && x.level === sc.expectedLevel),
        `csl screen(${sc.name}, ${sc.countries}) expected ${sc.expectedList}/${sc.expectedLevel}, got ${JSON.stringify(m)}`);
    }
    checks++;
  }

  // 6. Transliteration snapshot
  const transliterationResults = vectors.transliterationInputs.map((input) => ({
    input,
    result: core.transliterateToLatin(input),
    variants: core.transliterationVariants(input),
  }));

  return { checksPassed: checks, transliterationResults };
}

function summarizeBatch300Results(batch, resultsByCreator) {
  let creatorsWithHits = 0;
  let creatorsWithReview = 0;
  let creatorsLoggedOnly = 0;
  let totalMatches = 0;
  let totalReviewMatches = 0;
  let totalLoggedMatches = 0;
  const byCategory = {};
  const compactRecords = [];

  for (let i = 0; i < batch.length; i++) {
    const c = batch[i];
    const matches = resultsByCreator[i];
    if (!byCategory[c.category]) {
      byCategory[c.category] = { creators: 0, withHits: 0, withReview: 0, totalMatches: 0 };
    }
    const cat = byCategory[c.category];
    cat.creators++;

    let hasReview = false;
    let hasLogged = false;
    for (const m of matches) {
      totalMatches++;
      cat.totalMatches++;
      if (m.level === 'review') { totalReviewMatches++; hasReview = true; }
      else { totalLoggedMatches++; hasLogged = true; }
    }
    if (matches.length > 0) { creatorsWithHits++; cat.withHits++; }
    if (hasReview) { creatorsWithReview++; cat.withReview++; }
    else if (hasLogged) creatorsLoggedOnly++;

    compactRecords.push({
      id: c.id,
      matches: matches.map((m) => ({
        uid: m.name.uid,
        list: m.name.list,
        norm: m.name.norm,
        score: m.score,
        countryMatch: m.countryMatch,
        level: m.level,
        screened: m.screened,
      })),
    });
  }

  const digest = createHash('sha256').update(JSON.stringify(compactRecords)).digest('hex');
  return {
    creatorCount: batch.length,
    creatorsWithHits,
    creatorsWithReview,
    creatorsLoggedOnly,
    cleanCreators: batch.length - creatorsWithHits,
    totalMatches,
    totalReviewMatches,
    totalLoggedMatches,
    byCategory,
    resultsSha256: digest,
  };
}

function verifyWasmReferenceVectors(vectors) {
  let checks = 0;

  // 1. OFAC list compilation & screening via Wasm
  const enc = new TextEncoder();
  const prim = enc.encode(vectors.ofacBaseFiles.prim);
  const alt = enc.encode(vectors.ofacBaseFiles.alt);
  const add = enc.encode(vectors.ofacBaseFiles.add);
  const ofacPayload = new Uint8Array(prim.byteLength + alt.byteLength + add.byteLength);
  ofacPayload.set(prim, 0);
  ofacPayload.set(alt, prim.byteLength);
  ofacPayload.set(add, prim.byteLength + alt.byteLength);

  const ofacCompiled = m3CompileIndexLocalSync(ofacPayload, {
    source: 'ofac',
    loadIntoCache: true,
    returnBinary: true,
    sdn: { primLen: prim.byteLength, altLen: alt.byteLength, addLen: add.byteLength },
  });
  assert.equal(ofacCompiled.compiled, true);
  assert.equal(ofacCompiled.entryCount, 7);

  const ofacBatch = m3ScreenBatchLocalSync({
    creators: [
      ...vectors.ofacScreenCases.map((sc, i) => ({
        id: `ofac_${i}`,
        names: [sc.name],
        countries: sc.countries,
        etype: sc.etype,
      })),
      ...vectors.commonNamesLoggedOnly.map((cn, i) => ({
        id: `common_${i}`,
        names: [cn],
        countries: ['GB'],
        etype: 'individual',
      })),
    ],
    expandNonLatin: false,
  });
  for (let i = 0; i < vectors.ofacScreenCases.length; i++) {
    const sc = vectors.ofacScreenCases[i];
    const got = ofacBatch.results[i].matches;
    assert.equal(got.length, sc.expectedCount, `wasm ofac screen(${sc.name})`);
    if (sc.expectedLevel) assert.equal(got[0].level, sc.expectedLevel);
    checks++;
  }
  for (let i = 0; i < vectors.commonNamesLoggedOnly.length; i++) {
    const cn = vectors.commonNamesLoggedOnly[i];
    const got = ofacBatch.results[vectors.ofacScreenCases.length + i].matches;
    assert.ok(got.every((m) => m.level === 'logged'), `wasm common name ${cn} must only be logged`);
    checks++;
  }

  // 2. Small CSL compilation & screening via Wasm
  const smallCsl = m3CompileIndexLocalSync(vectors.cslVectors.smallCslCsv, {
    source: 'csl',
    loadIntoCache: true,
    returnBinary: true,
  });
  assert.equal(smallCsl.compiled, true);
  assert.deepEqual(smallCsl.counts, { sdn: 2, cons: 1, el: 1, dpl: 1 });

  const cslBatch = m3ScreenBatchLocalSync({
    creators: vectors.cslVectors.screenCases.map((sc, i) => ({
      id: `csl_${i}`,
      names: [sc.name],
      countries: sc.countries,
      etype: sc.etype,
    })),
    expandNonLatin: false,
  });
  for (let i = 0; i < vectors.cslVectors.screenCases.length; i++) {
    const sc = vectors.cslVectors.screenCases[i];
    const got = cslBatch.results[i].matches;
    if (sc.expectedCount === 0) {
      assert.equal(got.length, 0, `wasm csl expected 0 for ${sc.name}`);
    } else {
      assert.ok(
        got.some((m) => m.name.list === sc.expectedList && m.level === sc.expectedLevel),
        `wasm csl screen(${sc.name})`,
      );
    }
    checks++;
  }

  return { checksPassed: checks, smallIndexBin: smallCsl.indexBin };
}

function callFreshWasmLoadIndex(wasmModule, indexBin) {
  const inst = new WebAssembly.Instance(wasmModule, {});
  const w = inst.exports;
  const memBefore = w.memory.buffer.byteLength;
  const inPtr = w.alloc(indexBin.byteLength) >>> 0;
  const outLenPtr = w.alloc(4) >>> 0;
  try {
    new Uint8Array(w.memory.buffer).set(indexBin, inPtr);
    new DataView(w.memory.buffer).setUint32(outLenPtr, 0, true);
    const tLoad0 = performance.now();
    const outPtr = w.m3_load_index(inPtr, indexBin.byteLength, outLenPtr) >>> 0;
    const loadOnlyMs = performance.now() - tLoad0;
    const outLen = new DataView(w.memory.buffer).getUint32(outLenPtr, true) >>> 0;
    const outJson = JSON.parse(new TextDecoder().decode(new Uint8Array(w.memory.buffer, outPtr, outLen)));
    w.dealloc(outPtr, outLen);
    return {
      ...outJson,
      loadOnlyMs,
      wasmMemoryBeforeBytes: memBefore,
      wasmMemoryAfterBytes: w.memory.buffer.byteLength,
      wasmMemoryDeltaBytes: w.memory.buffer.byteLength - memBefore,
    };
  } finally {
    w.dealloc(outLenPtr, 4);
    w.dealloc(inPtr, indexBin.byteLength);
  }
}

async function runAfterPhase(opts, corpus, corpusPrepMs, shouldRun) {
  assert.equal(hasLocalComputeWasm(), true, 'local hc_compute_wasm.wasm must be present for --phase after');
  const wasmPath = resolveComputeWasmPath();
  const wasmModule = new WebAssembly.Module(readFileSync(wasmPath));

  console.log('\n=== M3 After (Rust/Wasm HCSX v1) Vector Equivalence ===');
  const vecSummary = verifyWasmReferenceVectors(corpus.vectors);
  console.log(`  [vectors] ${vecSummary.checksPassed} OFAC + CSL Wasm vector assertions passed.`);

  const metrics = {};
  const record = async (key, fn, customOpts = {}) => {
    if (!shouldRun(key)) return null;
    const { stats, lastResult } = await runBench(key, fn, {
      iters: customOpts.iters ?? opts.iters,
      warmup: customOpts.warmup ?? opts.warmup,
    });
    if (customOpts.extraStats) {
      Object.assign(stats, customOpts.extraStats(lastResult));
    }
    metrics[key] = stats;
    return lastResult;
  };

  console.log('\n=== M3 After (Rust/Wasm hc_compute_wasm.wasm) Benchmarks ===');

  // 1. Measure single cold compile + binary index footprint
  forceGc();
  const mBeforeCompile = process.memoryUsage();
  const tComp0 = performance.now();
  const firstCompiled = m3CompileIndexLocalSync({
    csv: corpus.csvText,
    source: 'csl',
    loadIntoCache: true,
    returnBinary: true,
  });
  const singleCompileMs = round(performance.now() - tComp0);
  forceGc();
  const mAfterCompile = process.memoryUsage();

  assert.equal(firstCompiled.compiled, true);
  assert.equal(firstCompiled.loaded, true);
  assert.equal(firstCompiled.entryCount, 15000);
  assert.equal(firstCompiled.nameCount, 22471);
  assert.deepEqual(firstCompiled.counts, { sdn: 6500, cons: 2000, el: 4500, dpl: 2000 });
  const indexBin = firstCompiled.indexBin;

  const indexFootprint = {
    entryCount: firstCompiled.entryCount,
    nameCount: firstCompiled.nameCount,
    versionHash: firstCompiled.versionHash,
    indexBytes: firstCompiled.indexBytes,
    wasmMemoryBytes: firstCompiled.wasmMemoryBytes,
    singleCompileMs,
    retainedHeapDeltaBytes: mAfterCompile.heapUsed - mBeforeCompile.heapUsed,
    retainedExternalDeltaBytes: mAfterCompile.external - mBeforeCompile.external,
    retainedRssBytes: mAfterCompile.rss,
    rssDeltaBytes: mAfterCompile.rss - mBeforeCompile.rss,
  };
  console.log(
    `  [footprint] HCSX index.bin=${(indexFootprint.indexBytes / 1048576).toFixed(2)}MB `
    + `(${indexFootprint.indexBytes} B), wasmMem=${(indexFootprint.wasmMemoryBytes / 1048576).toFixed(2)}MB, `
    + `singleCompile=${singleCompileMs}ms, vhash=${indexFootprint.versionHash}`,
  );

  // 2. Compile 15,000-entry CSL CSV -> HCSX v1 binary index
  await record('m3.compile_index_15000', () => m3CompileIndexLocalSync({
    csv: corpus.csvText,
    source: 'csl',
    loadIntoCache: true,
    returnBinary: true,
  }), {
    iters: opts.indexIters,
    warmup: opts.warmup,
    extraStats: (r) => r ? {
      indexBytes: r.indexBytes,
      wasmMemoryBytes: r.wasmMemoryBytes,
      versionHash: r.versionHash,
    } : {},
  });

  // 3. Cold load of precompiled index.bin (overwrite cache with small index before each measured reload)
  let lastColdLoadRes = null;
  if (shouldRun('m3.cold_load_index_15000')) {
    const smallBin = vecSummary.smallIndexBin;
    for (let w = 0; w < opts.warmup; w++) {
      m3LoadIndexLocalSync(smallBin);
      lastColdLoadRes = m3LoadIndexLocalSync(indexBin);
      assert.equal(lastColdLoadRes.skippedReload, false);
    }
    forceGc();
    const memStart = process.memoryUsage();
    let peakHeap = memStart.heapUsed;
    let peakExt = memStart.external;
    let peakAb = memStart.arrayBuffers;
    let peakRss = memStart.rss;
    const times = [];
    for (let i = 0; i < opts.iters; i++) {
      m3LoadIndexLocalSync(smallBin);
      const t0 = performance.now();
      lastColdLoadRes = m3LoadIndexLocalSync(indexBin);
      const dt = performance.now() - t0;
      assert.equal(lastColdLoadRes.loaded, true);
      assert.equal(lastColdLoadRes.skippedReload, false);
      const m = process.memoryUsage();
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      if (m.external > peakExt) peakExt = m.external;
      if (m.arrayBuffers > peakAb) peakAb = m.arrayBuffers;
      if (m.rss > peakRss) peakRss = m.rss;
      times.push(dt);
    }
    const memEnd = process.memoryUsage();
    const sorted = [...times].sort((a, b) => a - b);
    const sum = times.reduce((a, b) => a + b, 0);
    metrics['m3.cold_load_index_15000'] = {
      name: 'm3.cold_load_index_15000',
      iterations: opts.iters,
      warmup: opts.warmup,
      p50Ms: round(percentile(sorted, 0.5)),
      p95Ms: round(percentile(sorted, 0.95)),
      p99Ms: round(percentile(sorted, 0.99)),
      meanMs: round(sum / times.length),
      minMs: round(sorted[0]),
      maxMs: round(sorted[sorted.length - 1]),
      heapUsedStartBytes: memStart.heapUsed,
      heapUsedEndBytes: memEnd.heapUsed,
      heapDeltaBytes: memEnd.heapUsed - memStart.heapUsed,
      peakHeapDeltaBytes: peakHeap - memStart.heapUsed,
      peakArrayBuffersDeltaBytes: peakAb - memStart.arrayBuffers,
      peakExternalDeltaBytes: peakExt - memStart.external,
      peakRssBytes: peakRss,
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
      indexBytes: indexBin.byteLength,
      wasmMemoryBytes: lastColdLoadRes.wasmMemoryBytes,
      skippedReload: false,
    };
    const s = metrics['m3.cold_load_index_15000'];
    console.log(
      `  [bench] ${s.name.padEnd(44)} iters=${String(opts.iters).padStart(2)} `
      + `p50=${s.p50Ms.toFixed(2)}ms p95=${s.p95Ms.toFixed(2)}ms p99=${s.p99Ms.toFixed(2)}ms `
      + `wasmMem=${(s.wasmMemoryBytes / 1048576).toFixed(2)}MB peakHeapΔ=${(s.peakHeapDeltaBytes / 1048576).toFixed(2)}MB`,
    );
  }

  // 4. Fresh Wasm instance cold load (new WebAssembly.Instance + m3_load_index)
  await record('m3.fresh_wasm_cold_load_index_15000', () => callFreshWasmLoadIndex(wasmModule, indexBin), {
    iters: opts.iters,
    warmup: opts.warmup,
    extraStats: (r) => r ? {
      wasmMemoryBeforeBytes: r.wasmMemoryBeforeBytes,
      wasmMemoryAfterBytes: r.wasmMemoryAfterBytes,
      wasmMemoryDeltaBytes: r.wasmMemoryDeltaBytes,
    } : {},
  });

  // 5. Warm load skip (when versionHash matches cached index)
  m3LoadIndexLocalSync(indexBin);
  await record('m3.warm_load_skip_15000', () => {
    const res = m3LoadIndexLocalSync(indexBin);
    assert.equal(res.loaded, true);
    assert.equal(res.skippedReload, true);
    return res;
  }, {
    iters: opts.iters,
    warmup: opts.warmup,
    extraStats: (r) => r ? {
      skippedReload: r.skippedReload,
      wasmMemoryBytes: r.wasmMemoryBytes,
    } : {},
  });

  // 6. Screen 300 creators (with built-in non-Latin transliteration expansion)
  const batchInputs = corpus.batch.map((c) => ({
    id: c.id,
    names: c.names,
    countries: c.countries,
    etype: c.etype,
  }));
  const wasmMemBeforeScreen = m3LoadIndexLocalSync().wasmMemoryBytes;
  const screenRes = await record('m3.screen_batch_300', () => m3ScreenBatchLocalSync({
    creators: batchInputs,
    expandNonLatin: true,
  }), {
    iters: opts.iters,
    warmup: opts.warmup,
    extraStats: (r) => r ? {
      wasmMemoryBytesStart: wasmMemBeforeScreen,
      wasmMemoryBytesEnd: r.wasmMemoryBytes,
      wasmMemoryDeltaBytes: r.wasmMemoryBytes - wasmMemBeforeScreen,
    } : {},
  }) || m3ScreenBatchLocalSync({ creators: batchInputs, expandNonLatin: true });

  // 7. Screen 300 creators without non-Latin transliteration expansion (measures pure index lookup + translit delta)
  await record('m3.screen_batch_300_no_expand', () => m3ScreenBatchLocalSync({
    creators: batchInputs,
    expandNonLatin: false,
  }), {
    iters: opts.iters,
    warmup: opts.warmup,
    extraStats: (r) => r ? {
      wasmMemoryBytes: r.wasmMemoryBytes,
    } : {},
  });

  const batch300Summary = summarizeBatch300Results(
    corpus.batch,
    screenRes.results.map((r) => r.matches),
  );
  assert.equal(batch300Summary.creatorsWithHits, 120, 'hitCreators must be 120');
  assert.equal(batch300Summary.creatorsWithReview, 97, 'reviewCreators must be 97');
  assert.equal(batch300Summary.creatorsLoggedOnly, 23, 'loggedOnlyCreators must be 23');
  assert.equal(batch300Summary.totalMatches, 1196, 'totalMatches must be 1196');
  assert.equal(batch300Summary.resultsSha256, EXPECTED_BATCH300_SHA256, 'batch-300 SHA-256 mismatch!');

  console.log(
    `  [summary] 300-creator screening: hits=${batch300Summary.creatorsWithHits} `
    + `(review=${batch300Summary.creatorsWithReview}, loggedOnly=${batch300Summary.creatorsLoggedOnly}, `
    + `clean=${batch300Summary.cleanCreators}), totalMatches=${batch300Summary.totalMatches}, `
    + `sha256=${batch300Summary.resultsSha256} (EXACT MATCH)`,
  );

  const report = {
    schemaVersion: 1,
    milestone: 'M3',
    phase: opts.phase,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    exposeGc: typeof globalThis.gc === 'function',
    corpusDir: corpus.corpusDir,
    corpusPrepMs,
    corpusMeta: corpus.meta,
    cslParsedCounts: {
      entries: firstCompiled.entryCount,
      names: firstCompiled.nameCount,
      sdn: firstCompiled.counts.sdn,
      cons: firstCompiled.counts.cons,
      el: firstCompiled.counts.el,
      dpl: firstCompiled.counts.dpl,
    },
    config: {
      iters: opts.iters,
      indexIters: opts.indexIters,
      warmup: opts.warmup,
    },
    transliterationNote: 'Non-Latin transliteration expansion runs inside m3_screen_batch when expandNonLatin=true (coarse-grained boundary; no standalone RPC). Compare m3.screen_batch_300 vs m3.screen_batch_300_no_expand.',
    indexFootprint,
    metrics,
    referenceDigests: {
      vectorChecksPassed: vecSummary.checksPassed,
      batch300Summary,
    },
  };

  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\nWrote M3 ${opts.phase} benchmark report to: ${opts.out}`);
  } else {
    console.log('\nBenchmark complete (pass --out <path> to save JSON report).');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const shouldRun = (name) => !opts.only || opts.only.some((tok) => name.includes(tok));

  if (opts.phase !== 'before' && opts.phase !== 'after') {
    throw new Error(`Unsupported phase "${opts.phase}" (expected "before" or "after").`);
  }

  console.log(`Preparing deterministic M3 corpus in %TEMP%\\hc-m3-corpus (phase=${opts.phase}, iters=${opts.iters}, indexIters=${opts.indexIters})...`);
  const tCorpus = performance.now();
  const corpus = ensureM3Corpus({ force: opts.refreshCorpus });
  const corpusPrepMs = round(performance.now() - tCorpus);
  console.log(`Corpus ready in ${corpusPrepMs} ms: ${corpus.meta.csl.keptEntries} kept CSL entries (${(corpus.meta.csl.csvBytes / 1048576).toFixed(2)} MB CSV), ${corpus.batch.length} creators.`);

  if (opts.phase === 'after') {
    await runAfterPhase(opts, corpus, corpusPrepMs, shouldRun);
    return;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'hc-bench-m3-'));
  const metrics = {};

  try {
    const core = await loadOriginMainSanctionsCore(tmpDir);

    console.log('\n=== Reference Vector Verification (origin/main:tests/sanctions.mjs) ===');
    const vecSummary = verifyReferenceVectors(core, corpus.vectors);
    console.log(`  [vectors] ${vecSummary.checksPassed} algorithmic vector assertions passed.`);

    const record = async (key, fn, customOpts = {}) => {
      if (!shouldRun(key)) return null;
      const { stats, lastResult } = await runBench(key, fn, {
        iters: customOpts.iters ?? opts.iters,
        warmup: customOpts.warmup ?? opts.warmup,
      });
      metrics[key] = stats;
      return lastResult;
    };

    console.log('\n=== M3 Before (JS/TS origin/main:src/sanctions-core.ts) Benchmarks ===');

    // 1. Parse 15,000-entry CSL CSV (64 KB streaming chunks)
    const parsedCsl = await record('m3.csl_parse_15000', () => parseCslTextChunked(core, corpus.csvText, 65536), {
      iters: opts.indexIters,
      warmup: Math.min(2, opts.warmup),
    }) || parseCslTextChunked(core, corpus.csvText, 65536);

    const listedNames = parsedCsl.names;
    console.log(`  [info] Parsed ${parsedCsl.entries.length} kept CSL entries -> ${listedNames.length} ListedName records (SDN=${parsedCsl.sdn}, CONS=${parsedCsl.cons}, EL=${parsedCsl.el}, DPL=${parsedCsl.dpl})`);

    // 2. Measure retained heap footprint of indexList() on 15,000 entries
    forceGc();
    const mBeforeIx = process.memoryUsage();
    const tIx0 = performance.now();
    const retainedIndex = core.indexList(listedNames);
    const singleIndexBuildMs = round(performance.now() - tIx0);
    forceGc();
    const mAfterIx = process.memoryUsage();

    const indexFootprint = {
      entryCount: parsedCsl.entries.length,
      listedNameCount: listedNames.length,
      wordsArrayLength: retainedIndex.words.length,
      byPrefixKeys: retainedIndex.byPrefix.size,
      byPhoneticKeys: retainedIndex.byPhonetic ? retainedIndex.byPhonetic.size : 0,
      singleBuildMs: singleIndexBuildMs,
      retainedHeapDeltaBytes: mAfterIx.heapUsed - mBeforeIx.heapUsed,
      retainedExternalDeltaBytes: mAfterIx.external - mBeforeIx.external,
      retainedRssBytes: mAfterIx.rss,
      rssDeltaBytes: mAfterIx.rss - mBeforeIx.rss,
    };
    console.log(
      `  [footprint] indexList retained heapΔ=${(indexFootprint.retainedHeapDeltaBytes / 1048576).toFixed(2)}MB, `
      + `byPrefix=${indexFootprint.byPrefixKeys} keys, byPhonetic=${indexFootprint.byPhoneticKeys} keys, `
      + `singleBuild=${singleIndexBuildMs}ms`,
    );

    // 3. indexList() latency across repeated iterations
    await record('m3.index_build_15000', () => core.indexList(listedNames), {
      iters: opts.indexIters,
      warmup: Math.min(2, opts.warmup),
    });

    // 4. Full cold-start (CSL parse + cslNames + indexList)
    await record('m3.cold_start_parse_and_index_15000', () => {
      const p = parseCslTextChunked(core, corpus.csvText, 65536);
      return core.indexList(p.names);
    }, {
      iters: opts.indexIters,
      warmup: Math.min(2, opts.warmup),
    });

    // 5. 300-creator screening batch (including non-Latin transliterationVariants expansion)
    const batchResults = await record('m3.screen_batch_300', () => {
      return corpus.batch.map((c) => core.screen(retainedIndex, expandCreatorNames(core, c)));
    }, {
      iters: opts.iters,
      warmup: opts.warmup,
    }) || corpus.batch.map((c) => core.screen(retainedIndex, expandCreatorNames(core, c)));

    // 6. 300-creator screening batch with pre-expanded names (pure index lookup + scoring)
    const preExpanded = corpus.batch.map((c) => expandCreatorNames(core, c));
    await record('m3.screen_batch_300_pretransliterated', () => {
      return preExpanded.map((who) => core.screen(retainedIndex, who));
    }, {
      iters: opts.iters,
      warmup: opts.warmup,
    });

    // 7. Standalone non-Latin transliteration batch
    const nonLatinInputs = [
      ...corpus.vectors.transliterationInputs,
      ...corpus.batch.filter((c) => c.localName).map((c) => c.localName),
    ];
    await record('m3.transliterate_non_latin_batch', () => {
      return nonLatinInputs.map((s) => core.transliterationVariants(s));
    }, {
      iters: opts.iters,
      warmup: opts.warmup,
    });

    const batch300Summary = summarizeBatch300Results(corpus.batch, batchResults);
    console.log(
      `  [summary] 300-creator screening: hits=${batch300Summary.creatorsWithHits} `
      + `(review=${batch300Summary.creatorsWithReview}, loggedOnly=${batch300Summary.creatorsLoggedOnly}, `
      + `clean=${batch300Summary.cleanCreators}), totalMatches=${batch300Summary.totalMatches}, `
      + `sha256=${batch300Summary.resultsSha256.slice(0, 16)}...`,
    );

    const report = {
      schemaVersion: 1,
      milestone: 'M3',
      phase: opts.phase,
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      exposeGc: typeof globalThis.gc === 'function',
      corpusDir: corpus.corpusDir,
      corpusPrepMs,
      corpusMeta: corpus.meta,
      cslParsedCounts: {
        entries: parsedCsl.entries.length,
        names: listedNames.length,
        sdn: parsedCsl.sdn,
        cons: parsedCsl.cons,
        el: parsedCsl.el,
        dpl: parsedCsl.dpl,
      },
      config: {
        iters: opts.iters,
        indexIters: opts.indexIters,
        warmup: opts.warmup,
      },
      indexFootprint,
      metrics,
      referenceDigests: {
        vectorChecksPassed: vecSummary.checksPassed,
        transliterationResults: vecSummary.transliterationResults,
        batch300Summary,
      },
    };

    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`\nWrote M3 ${opts.phase} benchmark report to: ${opts.out}`);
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
