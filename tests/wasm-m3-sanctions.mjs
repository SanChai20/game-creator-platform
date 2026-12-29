// M3 Sanctions Index & Zero-Alloc Wasm Screening Equivalence + Control Plane Tests (SPEC.md §4 M3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const shim = 'data:text/javascript,' + encodeURIComponent(
  'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } ' +
  'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
);
const computeWasmPath = join(fileURLToPath(new URL('..', import.meta.url)), 'compute/wasm/hc_compute_wasm.wasm');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) {
  if (u.startsWith('file:') && u.endsWith('.wasm')) {
    return { format: 'module', source: 'import { readFileSync } from "node:fs"; const mod = new WebAssembly.Module(readFileSync(new URL(' + JSON.stringify(u) + '))); export default mod;', shortCircuit: true };
  }
  if (u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type) {
    return { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true };
  }
  return n(u, c);
}`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

import { CSL_HEADER, SDN_SRC, cslRow, ensureM3Corpus } from '../scripts/m3-corpus.mjs';
import {
  encodeFramed,
  hasLocalComputeWasm,
  m3CompileIndexLocalSync,
  m3LoadIndexLocalSync,
  m3ScreenBatchLocalSync,
} from '../src/compute-client.js';

const { compileSanctionsIndex, loadSanctionsIndex, screenCreatorsBatch } = await import('../src/sanctions-screen.ts');
const { handleSandboxRoute } = await import('../src/sandbox/control.ts');
const { default: computeWorker } = await import('../compute/src/index.ts');

const EXPECTED_BATCH300_SHA256 = 'b7d9cb6ea148acc934ac4ac207f724495d9a6de85d0c87a4fb04963aba416702';

function makeMockR2() {
  const store = new Map();
  return {
    store,
    put: async (key, value, opts = {}) => {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(String(value));
      store.set(key, { bytes, httpMetadata: opts.httpMetadata, customMetadata: opts.customMetadata || {} });
    },
    get: async (key) => {
      const item = store.get(key);
      if (!item) return null;
      return {
        body: item.bytes,
        size: item.bytes.byteLength,
        customMetadata: item.customMetadata,
        httpMetadata: item.httpMetadata,
        arrayBuffer: async () => item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength),
        text: async () => new TextDecoder().decode(item.bytes),
      };
    },
  };
}

test('M3 local Wasm module is present with 0 host imports', () => {
  assert.equal(hasLocalComputeWasm(), true);
  const mod = new WebAssembly.Module(readFileSync(computeWasmPath));
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
  const exports = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  assert.ok(exports.has('m3_compile_index'));
  assert.ok(exports.has('m3_load_index'));
  assert.ok(exports.has('m3_screen_batch'));
});

test('M3 Wasm compiles OFAC & small CSL vectors and matches reference screening cases', () => {
  const corpus = ensureM3Corpus();
  const vecs = corpus.vectors;

  // 1. OFAC list compilation & screening
  const enc = new TextEncoder();
  const prim = enc.encode(vecs.ofacBaseFiles.prim);
  const alt = enc.encode(vecs.ofacBaseFiles.alt);
  const add = enc.encode(vecs.ofacBaseFiles.add);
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
  assert.equal(ofacCompiled.loaded, true);
  assert.equal(ofacCompiled.entryCount, 7);
  assert.equal(new TextDecoder().decode(ofacCompiled.indexBin.subarray(0, 4)), 'HCSX');

  const ofacScreen = m3ScreenBatchLocalSync({
    creators: vecs.ofacScreenCases.map((sc, i) => ({
      id: `ofac_${i}`,
      names: [sc.name],
      countries: sc.countries,
      etype: sc.etype,
    })),
    expandNonLatin: false,
  });
  assert.equal(ofacScreen.results.length, vecs.ofacScreenCases.length);
  for (let i = 0; i < vecs.ofacScreenCases.length; i++) {
    const sc = vecs.ofacScreenCases[i];
    const got = ofacScreen.results[i].matches;
    assert.equal(got.length, sc.expectedCount, `ofac case ${sc.name}`);
    if (sc.expectedLevel) assert.equal(got[0].level, sc.expectedLevel);
  }

  // 2. Small CSL CSV compilation & screening
  const smallCsl = m3CompileIndexLocalSync(vecs.cslVectors.smallCslCsv, {
    source: 'csl',
    loadIntoCache: true,
    returnBinary: true,
  });
  assert.equal(smallCsl.compiled, true);
  assert.equal(smallCsl.counts.sdn, 2);
  assert.equal(smallCsl.counts.cons, 1);
  assert.equal(smallCsl.counts.el, 1);
  assert.equal(smallCsl.counts.dpl, 1);

  const cslScreen = m3ScreenBatchLocalSync({
    creators: vecs.cslVectors.screenCases.map((sc, i) => ({
      id: `csl_${i}`,
      names: [sc.name],
      countries: sc.countries,
      etype: sc.etype,
    })),
    expandNonLatin: false,
  });
  for (let i = 0; i < vecs.cslVectors.screenCases.length; i++) {
    const sc = vecs.cslVectors.screenCases[i];
    const got = cslScreen.results[i].matches;
    if (sc.expectedCount === 0) {
      assert.equal(got.length, 0, `csl expected 0 for ${sc.name}`);
    } else {
      assert.ok(got.some((m) => m.name.list === sc.expectedList && m.level === sc.expectedLevel));
    }
  }
});

test('M3 15,000-entry CSL HCSX index & 300-creator screening achieves 100% SHA-256 digest equivalence', async () => {
  const corpus = ensureM3Corpus();

  const compiled = await compileSanctionsIndex(undefined, {
    csv: corpus.csvText,
    source: 'csl',
    loadIntoCache: true,
    returnBinary: true,
  });
  assert.equal(compiled.compiled, true);
  assert.equal(compiled.loaded, true);
  assert.equal(compiled.entryCount, 15000);
  assert.equal(compiled.nameCount, 22471);
  assert.deepEqual(compiled.counts, { sdn: 6500, cons: 2000, el: 4500, dpl: 2000 });
  assert.ok(compiled.indexBin instanceof Uint8Array);
  assert.equal(compiled.indexBin.byteLength, compiled.indexBytes);

  // Reloading same versionHash skips redundant copy
  const reload = await loadSanctionsIndex(undefined, { indexBin: compiled.indexBin });
  assert.equal(reload.loaded, true);
  assert.equal(reload.skippedReload, true);
  assert.equal(reload.versionHash, compiled.versionHash);

  const screened = await screenCreatorsBatch(
    undefined,
    corpus.batch.map((c) => ({ id: c.id, names: c.names, countries: c.countries, etype: c.etype })),
    { expandNonLatin: true },
  );
  assert.equal(screened.screenedCount, 300);
  assert.equal(screened.hitCreators, 120);
  assert.equal(screened.reviewCreators, 97);
  assert.equal(screened.loggedOnlyCreators, 23);
  assert.equal(screened.totalMatches, 1196);

  const compactRecords = screened.results.map((r) => ({
    id: r.id,
    matches: r.matches.map((m) => ({
      uid: m.name.uid,
      list: m.name.list,
      norm: m.name.norm,
      score: m.score,
      countryMatch: m.countryMatch,
      level: m.level,
      screened: m.screened,
    })),
  }));
  const digest = createHash('sha256').update(JSON.stringify(compactRecords)).digest('hex');
  assert.equal(digest, EXPECTED_BATCH300_SHA256);
});

test('M3 Compute Worker R2 flow & /__sandbox/sanctions-screen control route', async () => {
  const corpus = ensureM3Corpus();
  const r2 = makeMockR2();
  const computeBinding = {
    fetch: (req) => computeWorker.fetch(req, { FILES: r2 }),
  };

  const sbxToken = 'test-sbx-control-token';
  const env = {
    SANDBOX_CONTROL_TOKEN: sbxToken,
    COMPUTE: computeBinding,
    FILES: r2,
  };
  const authHdrs = { authorization: `Bearer ${sbxToken}`, 'content-type': 'application/json' };
  const hooks = {
    grantLicense: async () => {},
    markPaid: async () => {},
    dispatchCron: async () => {},
  };

  globalThis.__HC_STAGE__ = 'sandbox';
  try {
    // 1. Unauthenticated request rejected with 401
    const unauth = await handleSandboxRoute(
      new Request('https://sandbox.hearthcade.com/__sandbox/sanctions-screen', { method: 'POST', body: '{}' }),
      env,
      {},
      hooks,
    );
    assert.equal(unauth.status, 401);

    // 2. Compile & store to R2 sanctions/index.bin via COMPUTE
    const compileRes = await handleSandboxRoute(
      new Request('https://sandbox.hearthcade.com/__sandbox/sanctions-screen', {
        method: 'POST',
        headers: authHdrs,
        body: JSON.stringify({
          action: 'compile',
          csv: corpus.vectors.cslVectors.smallCslCsv,
          r2Key: 'sanctions/test-index.bin',
        }),
      }),
      env,
      {},
      hooks,
    );
    assert.equal(compileRes.status, 200, await compileRes.clone().text());
    const compileData = await compileRes.json();
    assert.equal(compileData.ok, true);
    assert.equal(compileData.compiled, true);
    assert.equal(compileData.storedR2Key, 'sanctions/test-index.bin');
    assert.ok(r2.store.has('sanctions/test-index.bin'));

    // 3. Load from R2 skips redundant reload when versionHash matches
    const loadRes = await handleSandboxRoute(
      new Request('https://sandbox.hearthcade.com/__sandbox/sanctions-screen', {
        method: 'POST',
        headers: authHdrs,
        body: JSON.stringify({
          action: 'load',
          r2Key: 'sanctions/test-index.bin',
          versionHash: compileData.versionHash,
        }),
      }),
      env,
      {},
      hooks,
    );
    assert.equal(loadRes.status, 200);
    const loadData = await loadRes.json();
    assert.equal(loadData.loaded, true);
    assert.equal(loadData.skippedReload, true);

    // 4. Screen & Bench via COMPUTE
    const screenRes = await handleSandboxRoute(
      new Request('https://sandbox.hearthcade.com/__sandbox/sanctions-screen', {
        method: 'POST',
        headers: authHdrs,
        body: JSON.stringify({
          action: 'screen',
          r2Key: 'sanctions/test-index.bin',
          creators: [
            { id: 'c1', names: ['John Smythe'], countries: ['SY'], etype: 'individual' },
            { id: 'c2', names: ['Minghua Chen'], countries: ['GB'], etype: 'individual' },
          ],
        }),
      }),
      env,
      {},
      hooks,
    );
    assert.equal(screenRes.status, 200);
    const screenData = await screenRes.json();
    assert.equal(screenData.hitCreators, 2);
    assert.equal(screenData.reviewCreators, 1);
    assert.equal(screenData.loggedOnlyCreators, 1);

    const benchRes = await handleSandboxRoute(
      new Request('https://sandbox.hearthcade.com/__sandbox/sanctions-screen', {
        method: 'POST',
        headers: authHdrs,
        body: JSON.stringify({
          action: 'bench',
          iters: 3,
          r2Key: 'sanctions/test-index.bin',
          creators: [{ id: 'c1', names: ['John Smythe'], countries: ['SY'], etype: 'individual' }],
        }),
      }),
      env,
      {},
      hooks,
    );
    assert.equal(benchRes.status, 200);
    const benchData = await benchRes.json();
    assert.equal(benchData.ok, true);
    assert.equal(benchData.timing.iterations, 3);
    assert.equal(benchData.summary.hitCreators, 1);
  } finally {
    delete globalThis.__HC_STAGE__;
  }
});

function mutateIndex(base, fn) {
  const copy = new Uint8Array(base);
  fn(copy, new DataView(copy.buffer));
  return copy;
}

test('M3 corrupt/malformed HCSX index.bin payloads fail with HTTP 400 and 0 Wasm traps, then recover cleanly', async () => {
  const edgeCsv = [
    CSL_HEADER,
    cslRow({ _id: '1', source: SDN_SRC, entity_number: '101', type: 'Individual', name: 'PETROV, Ivan', alt_names: '陈明华 CHEN; PETROFF, Ivan', nationalities: 'RU' }),
    cslRow({ _id: '2', source: SDN_SRC, entity_number: '102', type: 'Individual', name: 'SMYTHE, John', nationalities: 'SY' }),
  ].join('\n') + '\n';

  const compiled = m3CompileIndexLocalSync(edgeCsv, { source: 'csl', loadIntoCache: true, returnBinary: true });
  const validBin = compiled.indexBin;
  const dvRef = new DataView(validBin.buffer, validBin.byteOffset, validBin.byteLength);
  const hdr = {
    nameCount: dvRef.getUint32(20, true),
    tokenCount: dvRef.getUint32(24, true),
    stringPoolLen: dvRef.getUint32(44, true),
    recordsOff: dvRef.getUint32(48, true),
    tokensOff: dvRef.getUint32(52, true),
    prefixBucketsOff: dvRef.getUint32(56, true),
    prefixPostingsOff: dvRef.getUint32(60, true),
    phoneticBucketsOff: dvRef.getUint32(64, true),
    phoneticPostingsOff: dvRef.getUint32(68, true),
    stringPoolOff: dvRef.getUint32(72, true),
  };
  const poolStr = new TextDecoder().decode(validBin.subarray(hdr.stringPoolOff, hdr.stringPoolOff + hdr.stringPoolLen));
  const utf8CharPos = poolStr.indexOf('陈');
  assert.ok(utf8CharPos >= 0);
  const utf8ByteOff = new TextEncoder().encode(poolStr.slice(0, utf8CharPos)).byteLength;

  const badPayloads = [
    ['truncated_1', validBin.subarray(0, 1)],
    ['truncated_79', validBin.subarray(0, 79)],
    ['truncated_80_nonzero_counts', validBin.subarray(0, 80)],
    ['truncated_minus_1', validBin.subarray(0, validBin.byteLength - 1)],
    ['bad_magic', mutateIndex(validBin, (b) => { b[0] = 0x42; b[1] = 0x41; b[2] = 0x44; b[3] = 0x58; })],
    ['bad_version_0', mutateIndex(validBin, (_, dv) => { dv.setUint32(4, 0, true); })],
    ['bad_version_2', mutateIndex(validBin, (_, dv) => { dv.setUint32(4, 2, true); })],
    ['overflow_records_off', mutateIndex(validBin, (_, dv) => { dv.setUint32(48, 0xffffffff, true); })],
    ['overflow_tokens_off', mutateIndex(validBin, (_, dv) => { dv.setUint32(52, 0xffffffff, true); })],
    ['overflow_prefix_buckets_off', mutateIndex(validBin, (_, dv) => { dv.setUint32(56, 0xffffffff, true); })],
    ['overflow_phonetic_buckets_off', mutateIndex(validBin, (_, dv) => { dv.setUint32(64, 0xffffffff, true); })],
    ['overflow_string_pool_off', mutateIndex(validBin, (_, dv) => { dv.setUint32(72, 0xffffffff, true); })],
    ['overflow_name_count_mul', mutateIndex(validBin, (_, dv) => { dv.setUint32(20, 0x10000000, true); })],
    ['phonetic_b_len_7', mutateIndex(validBin, (b) => { b[hdr.phoneticBucketsOff + 6] = 7; })],
    ['phonetic_b_len_255', mutateIndex(validBin, (b) => { b[hdr.phoneticBucketsOff + 6] = 255; })],
    ['token_ph_len_7', mutateIndex(validBin, (b) => { b[hdr.tokensOff + 12] = 7; })],
    ['prefix_rec_idx_oob', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.prefixPostingsOff, hdr.nameCount, true); })],
    ['phonetic_rec_idx_oob', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.phoneticPostingsOff, hdr.nameCount, true); })],
    ['tok_span_oob', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.recordsOff + 38, hdr.tokenCount, true); dv.setUint16(hdr.recordsOff + 42, 1, true); })],
    ['tok_span_overflow', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.recordsOff + 38, 0xffffffff, true); dv.setUint16(hdr.recordsOff + 42, 1, true); })],
    ['unsorted_prefix_buckets', mutateIndex(validBin, (b) => {
      const off = hdr.prefixBucketsOff;
      const b0 = b.slice(off, off + 12);
      const b1 = b.slice(off + 12, off + 24);
      b.set(b1, off);
      b.set(b0, off + 12);
    })],
    ['unsorted_phonetic_buckets', mutateIndex(validBin, (b) => {
      const off = hdr.phoneticBucketsOff;
      const b0 = b.slice(off, off + 16);
      const b1 = b.slice(off + 16, off + 32);
      b.set(b1, off);
      b.set(b0, off + 16);
    })],
    ['utf8_non_boundary_start', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.recordsOff + 8, utf8ByteOff + 1, true); dv.setUint16(hdr.recordsOff + 12, 2, true); })],
    ['utf8_non_boundary_end', mutateIndex(validBin, (_, dv) => { dv.setUint32(hdr.recordsOff + 8, utf8ByteOff, true); dv.setUint16(hdr.recordsOff + 12, 2, true); })],
    ['invalid_utf8_in_pool', mutateIndex(validBin, (b) => { b[hdr.stringPoolOff + utf8ByteOff] = 0xff; })],
  ];

  // Direct local Wasm: zero WebAssembly.RuntimeError traps across load & screen
  for (const [label, payload] of badPayloads) {
    assert.throws(
      () => m3LoadIndexLocalSync(payload),
      (err) => !(err instanceof WebAssembly.RuntimeError),
      `m3LoadIndexLocalSync(${label}) must not trap`,
    );
    assert.throws(
      () => m3ScreenBatchLocalSync({ creators: [{ id: 'x', names: ['Ivan Petrov'], countries: ['RU'] }], indexBin: payload }),
      (err) => !(err instanceof WebAssembly.RuntimeError),
      `m3ScreenBatchLocalSync(${label}) must not trap`,
    );
  }
  // Subsequent valid load & screen succeed on local Wasm
  const localReload = m3LoadIndexLocalSync(validBin);
  assert.equal(localReload.loaded, true);
  const localAfter = m3ScreenBatchLocalSync({ creators: [{ id: 'ok', names: ['Ivan Petrov'], countries: ['RU'] }] });
  assert.equal(localAfter.hitCreators, 1);

  // Compute Worker HTTP endpoints: return 400 (never 500) and preserve/recover valid index
  const r2 = makeMockR2();
  const env = { FILES: r2 };
  assert.equal((await computeWorker.fetch(new Request('https://compute.internal/v1/m3/load-index', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: validBin,
  }), env)).status, 200);

  for (const [label, payload] of badPayloads) {
    const b64 = Buffer.from(payload).toString('base64');
    const resLoadBin = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/load-index', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: payload,
    }), env);
    assert.equal(resLoadBin.status, 400, `/v1/m3/load-index binary (${label}) status`);

    const resLoadB64 = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/load-index', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ indexB64: b64 }),
    }), env);
    assert.equal(resLoadB64.status, 400, `/v1/m3/load-index b64 (${label}) status`);

    const resScrFramed = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: encodeFramed({ creators: [{ id: 'x', names: ['Ivan Petrov'], countries: ['RU'] }] }, payload),
    }), env);
    assert.equal(resScrFramed.status, 400, `/v1/m3/screen-batch framed (${label}) status`);

    const resScrB64 = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ creators: [{ id: 'x', names: ['Ivan Petrov'], countries: ['RU'] }], indexB64: b64 }),
    }), env);
    assert.equal(resScrB64.status, 400, `/v1/m3/screen-batch b64 (${label}) status`);
  }

  // Prior valid cache intact & subsequent valid load/screen succeeds
  const afterBadScr = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creators: [{ id: 'ok', names: ['John Smythe'], countries: ['SY'] }] }),
  }), env);
  assert.equal(afterBadScr.status, 200);
  assert.equal((await afterBadScr.json()).hitCreators, 1);
});

test('M3 empty 0-entry CSV, screening boundary rules, non-Latin scripts, and versionHash cache invalidation', async () => {
  const corpus = ensureM3Corpus();

  // 1. Empty / header-only / vessel-only CSV compiles, loads, screens 300 creators with 0 hits
  for (const csv of [
    '',
    CSL_HEADER + '\n',
    CSL_HEADER + '\n' + cslRow({ _id: 'v1', source: SDN_SRC, entity_number: '9', type: 'Vessel', name: 'SEA STAR' }) + '\n',
  ]) {
    const comp = m3CompileIndexLocalSync(csv, { source: 'csl', loadIntoCache: true, returnBinary: true });
    assert.equal(comp.entryCount, 0);
    assert.equal(comp.nameCount, 0);
    const loaded = m3LoadIndexLocalSync(comp.indexBin);
    assert.equal(loaded.loaded, true);
    const scr = m3ScreenBatchLocalSync({
      creators: corpus.batch.map((c) => ({ id: c.id, names: c.names, countries: c.countries, etype: c.etype })),
      expandNonLatin: true,
    });
    assert.equal(scr.screenedCount, 300);
    assert.equal(scr.hitCreators, 0);
    assert.equal(scr.totalMatches, 0);
  }

  // 2. Boundary rules: 1-word exact-only, PARTICLES keep/drop, NOISE_DROP, non-Latin scripts, remarkCountries
  const edgeCsv = [
    CSL_HEADER,
    cslRow({ _id: '1', source: SDN_SRC, entity_number: '101', type: 'Individual', name: 'PETROV, Ivan', alt_names: 'PETROFF, Ivan', nationalities: 'RU' }),
    cslRow({ _id: '1b', source: SDN_SRC, entity_number: '110', type: 'Individual', name: 'CHEN, Minghua', nationalities: 'CN' }),
    cslRow({ _id: '2', source: SDN_SRC, entity_number: '102', type: 'Individual', name: 'IVAN', nationalities: 'RU' }),
    cslRow({ _id: '3', source: SDN_SRC, entity_number: '103', type: 'Individual', name: 'AL-ASSAD, Bashar Hafez', nationalities: 'SY' }),
    cslRow({ _id: '4', source: SDN_SRC, entity_number: '104', type: 'Individual', name: 'LE, Van An', nationalities: 'VN' }),
    cslRow({ _id: '5', source: SDN_SRC, entity_number: '105', type: 'Individual', name: 'TANAKA, Kenji', alt_names: 'HATTORI, Hanzou; SAPPORO, Taro', nationalities: 'JP' }),
    cslRow({ _id: '6', source: SDN_SRC, entity_number: '106', type: 'Individual', name: 'GIM, Cheolsu', nationalities: 'KP' }),
    cslRow({ _id: '7', source: SDN_SRC, entity_number: '107', type: 'Individual', name: 'PAPADOPOULOS, Georgios', nationalities: 'GR' }),
    cslRow({ _id: '8', source: SDN_SRC, entity_number: '108', type: 'Entity', name: 'ACME TRADING HOLDING CO LLC', remarks: 'registration country: Iran; POB Tehran, Iran' }),
    cslRow({ _id: '9', source: SDN_SRC, entity_number: '109', type: 'Individual', name: 'DE LA CRUZ, Juan', nationalities: 'VE' }),
  ].join('\n') + '\n';
  m3CompileIndexLocalSync(edgeCsv, { source: 'csl', loadIntoCache: true, returnBinary: false });

  const edgeCases = [
    { id: '1w_fuzzy', names: ['Ivana'], countries: ['RU'], etype: 'individual', expectHits: 0 },
    { id: '1w_exact', names: ['Ivan'], countries: ['RU'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: '1w_short', names: ['Le'], countries: ['VN'], etype: 'individual', expectHits: 0 },
    { id: 'part_drop_al', names: ['Bashar Assad'], countries: ['SY'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'part_drop_de_la', names: ['Juan Cruz'], countries: ['VE'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'part_keep_hit', names: ['Le Van An'], countries: ['VN'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'part_keep_miss', names: ['An'], countries: ['VN'], etype: 'individual', expectHits: 0 },
    { id: 'noise_drop_remark_cc', names: ['Acme Trading'], countries: ['IR'], etype: 'entity', expectHits: 1, expectLevel: 'review' },
    { id: 'noise_only', names: ['Holding Co LLC'], countries: ['IR'], etype: 'entity', expectHits: 0 },
    { id: 'han', names: ['陈明华'], countries: ['CN'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'hangul', names: ['김철수'], countries: ['KP'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'kana_sokuon_1', names: ['ハットリ ハンゾウ'], countries: ['JP'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'kana_sokuon_2', names: ['サッポロ タロウ'], countries: ['JP'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'cyrillic', names: ['Петров Иван'], countries: ['RU'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'greek', names: ['Γεώργιος Παπαδόπουλος'], countries: ['GR'], etype: 'individual', expectHits: 1, expectLevel: 'review' },
    { id: 'country_miss', names: ['Kenji Tanaka'], countries: ['US'], etype: 'individual', expectHits: 1, expectLevel: 'logged' },
  ];
  const edgeRes = m3ScreenBatchLocalSync({
    creators: edgeCases.map((c) => ({ id: c.id, names: c.names, countries: c.countries, etype: c.etype })),
    expandNonLatin: true,
  });
  for (let i = 0; i < edgeCases.length; i++) {
    const tc = edgeCases[i];
    const got = edgeRes.results[i].matches;
    assert.equal(got.length, tc.expectHits, `edgeCase ${tc.id} hits`);
    if (tc.expectLevel) assert.equal(got[0].level, tc.expectLevel, `edgeCase ${tc.id} level`);
  }

  // 3. Cache invalidation when versionHash changes between cslA and cslB via R2
  const cslA = [CSL_HEADER, cslRow({ _id: 'a1', source: SDN_SRC, entity_number: '11', type: 'Individual', name: 'ALPHA, Victor', nationalities: 'RU' })].join('\n') + '\n';
  const cslB = [CSL_HEADER, cslRow({ _id: 'b1', source: SDN_SRC, entity_number: '22', type: 'Individual', name: 'BRAVO, Hector', nationalities: 'IR' })].join('\n') + '\n';
  const r2 = makeMockR2();
  const env = { FILES: r2 };

  const compA = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/compile-index', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ csv: cslA, source: 'csl', storeR2Key: 'sanctions/index.bin', loadIntoCache: true }),
  }), env)).json();
  const scrA = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creators: [{ id: 'a', names: ['Victor Alpha'], countries: ['RU'] }, { id: 'b', names: ['Hector Bravo'], countries: ['IR'] }] }),
  }), env)).json();
  assert.equal(scrA.versionHash, compA.versionHash);
  assert.equal(scrA.results[0].matches.length, 1);
  assert.equal(scrA.results[1].matches.length, 0);

  const compB = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/compile-index', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ csv: cslB, source: 'csl', storeR2Key: 'sanctions/index.bin', loadIntoCache: false }),
  }), env)).json();
  assert.notEqual(compB.versionHash, compA.versionHash);

  const loadB = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/load-index', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ r2Key: 'sanctions/index.bin' }),
  }), env)).json();
  assert.equal(loadB.loaded, true);
  assert.equal(loadB.skippedReload, false);
  assert.equal(loadB.versionHash, compB.versionHash);

  const scrB = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creators: [{ id: 'a', names: ['Victor Alpha'], countries: ['RU'] }, { id: 'b', names: ['Hector Bravo'], countries: ['IR'] }] }),
  }), env)).json();
  assert.equal(scrB.versionHash, compB.versionHash);
  assert.equal(scrB.results[0].matches.length, 0);
  assert.equal(scrB.results[1].matches.length, 1);
});

test('M3 Wasm linear memory stays constant across repeated screen_batch calls', () => {
  const corpus = ensureM3Corpus();
  m3CompileIndexLocalSync(corpus.csvText, { source: 'csl', loadIntoCache: true, returnBinary: false });
  const req = {
    creators: corpus.batch.map((c) => ({ id: c.id, names: c.names, countries: c.countries, etype: c.etype })),
    expandNonLatin: true,
  };
  // Warmup
  m3ScreenBatchLocalSync(req);
  const baseMem = m3ScreenBatchLocalSync(req).wasmMemoryBytes;
  for (let i = 0; i < 15; i++) {
    const res = m3ScreenBatchLocalSync(req);
    assert.equal(res.wasmMemoryBytes, baseMem, `linear memory grew on iteration ${i}`);
  }
});

test('Compute Worker malformed JSON, invalid base64, non-object JSON, and truncated/overflowing framing return HTTP 400 (bad_input) and 0 HTTP 500s', async () => {
  const r2 = makeMockR2();
  const env = { FILES: r2 };
  const enc = new TextEncoder();

  // Seed a valid index in cache & R2 so /v1/m3/screen-batch exercises request parsing rather than R2 lookup.
  const seedRes = await computeWorker.fetch(new Request('https://compute.internal/v1/m3/compile-index', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      csv: `${CSL_HEADER}\n${cslRow({ _id: '1', source: SDN_SRC, entity_number: '1', type: 'Individual', name: 'DOE, John', nationalities: 'RU' })}\n`,
      source: 'csl',
      storeR2Key: 'sanctions/index.bin',
      loadIntoCache: true,
    }),
  }), env);
  assert.equal(seedRes.status, 200);

  async function assertBadInput400(label, path, headers, body) {
    const res = await computeWorker.fetch(new Request(`https://compute.internal${path}`, {
      method: 'POST',
      headers,
      body,
    }), env);
    assert.notEqual(res.status, 500, `${label} (${path}) must never return 500`);
    assert.equal(res.status, 400, `${label} (${path}) expected 400, got ${res.status}`);
    const data = await res.json();
    assert.equal(data.code, 'bad_input', `${label} (${path}) expected bad_input code, got ${JSON.stringify(data)}`);
  }

  // 1. Malformed JSON & non-object JSON (null, [], primitives) on JSON endpoints
  const jsonEndpoints = [
    '/v1/m1b/sri-scan',
    '/v1/m3/compile-index',
    '/v1/m3/load-index',
    '/v1/m3/screen-batch',
  ];
  const badJsonBodies = [
    ['empty_json', ''],
    ['malformed_brace', '{'],
    ['malformed_trailing_comma', '{"a":1,}'],
    ['non_object_null', 'null'],
    ['non_object_array', '[]'],
    ['non_object_number', '42'],
    ['non_object_string', '"hello"'],
    ['non_object_bool', 'true'],
  ];
  for (const ep of jsonEndpoints) {
    for (const [label, body] of badJsonBodies) {
      await assertBadInput400(label, ep, { 'content-type': 'application/json' }, body);
    }
  }

  // 2. Invalid base64 & invalid JSON field shapes
  const specificBadJson = [
    ['/v1/m1b/sri-scan', 'sri_bad_b64', JSON.stringify({ files: [{ path: 'a.js', b64: '!!!not-b64!!!' }] })],
    ['/v1/m1b/sri-scan', 'sri_b64_odd_len', JSON.stringify({ files: [{ path: 'a.js', b64: 'A' }] })],
    ['/v1/m1b/sri-scan', 'sri_b64_num', JSON.stringify({ files: [{ path: 'a.js', b64: 123 }] })],
    ['/v1/m1b/sri-scan', 'sri_files_not_array', JSON.stringify({ files: 'bad' })],
    ['/v1/m1b/sri-scan', 'sri_files_null_elem', JSON.stringify({ files: [null] })],
    ['/v1/m1b/sri-scan', 'sri_digests_not_array', JSON.stringify({ digests: 'bad' })],
    ['/v1/m3/compile-index', 'compile_bad_b64', JSON.stringify({ csvB64: '!!!not-b64!!!' })],
    ['/v1/m3/compile-index', 'compile_b64_odd_len', JSON.stringify({ csvB64: 'A' })],
    ['/v1/m3/compile-index', 'compile_b64_num', JSON.stringify({ csvB64: 123 })],
    ['/v1/m3/load-index', 'load_bad_b64', JSON.stringify({ indexB64: '!!!not-b64!!!' })],
    ['/v1/m3/load-index', 'load_b64_odd_len', JSON.stringify({ indexB64: 'A' })],
    ['/v1/m3/load-index', 'load_b64_num', JSON.stringify({ indexB64: 123 })],
    ['/v1/m3/screen-batch', 'screen_bad_b64', JSON.stringify({ creators: [{ id: '1', names: ['John Doe'] }], indexB64: '!!!not-b64!!!' })],
    ['/v1/m3/screen-batch', 'screen_b64_num', JSON.stringify({ creators: [{ id: '1', names: ['John Doe'] }], indexB64: 123 })],
    ['/v1/m3/screen-batch', 'screen_creators_not_array', JSON.stringify({ creators: 'bad' })],
    ['/v1/m3/screen-batch', 'screen_creators_null_elem', JSON.stringify({ creators: [null] })],
  ];
  for (const [ep, label, body] of specificBadJson) {
    await assertBadInput400(label, ep, { 'content-type': 'application/json' }, body);
  }

  // 3. Truncated / overflowing binary framing & malformed framed JSON headers across /v1/m1a/*, /v1/m1b/*, /v1/m2/*, /v1/m3/*
  const rawFrame = (hdrBytes, payload = new Uint8Array(0)) => {
    const out = new Uint8Array(4 + hdrBytes.byteLength + payload.byteLength);
    new DataView(out.buffer).setUint32(0, hdrBytes.byteLength, true);
    out.set(hdrBytes, 4);
    out.set(payload, 4 + hdrBytes.byteLength);
    return out;
  };
  const u32 = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return b;
  };
  const binaryBadFrames = [
    ['trunc_1', new Uint8Array([0x01])],
    ['trunc_2', new Uint8Array([0x05, 0x00])],
    ['trunc_3', new Uint8Array([0x05, 0x00, 0x00])],
    ['hdr_overflow_max', u32(0xffffffff)],
    ['hdr_overflow_0x7fffffff', u32(0x7fffffff)],
    ['hdr_overflow_offby1', new Uint8Array([2, 0, 0, 0, 0x7b])],
    ['hdr_malformed_json', rawFrame(enc.encode('{bad'))],
    ['hdr_null', rawFrame(enc.encode('null'))],
    ['hdr_array', rawFrame(enc.encode('[]'))],
    ['hdr_number', rawFrame(enc.encode('123'))],
    ['hdr_bad_utf8', rawFrame(new Uint8Array([0xff, 0xfe, 0xfd]))],
  ];
  const framedEndpoints = [
    '/v1/m1a/png-analyze?framed=1',
    '/v1/m1a/png-motion',
    '/v1/m1a/png-probes',
    '/v1/m1b/check-bundle',
    '/v1/m1b/minify-clean',
    '/v1/m1b/sri-scan',
    '/v1/m1b/fingerprint-bundle',
    '/v1/m1b/clean-inline-maps',
    '/v1/m1b/device-issues',
    '/v1/m2/non-web-upload',
    '/v1/m2/inflate',
    '/v1/m2/zip-inspect',
    '/v1/m2/zip-extract',
    '/v1/m3/compile-index?framed=1',
    '/v1/m3/load-index',
    '/v1/m3/screen-batch',
  ];
  for (const ep of framedEndpoints) {
    const hdrs = { 'content-type': 'application/octet-stream' };
    if (ep.includes('framed=1')) hdrs['x-hc-framed'] = '1';
    if (ep !== '/v1/m3/load-index') {
      await assertBadInput400('empty_frame', ep, hdrs, new Uint8Array(0));
    }
    for (const [label, payload] of binaryBadFrames) {
      await assertBadInput400(`bin_${label}`, ep, hdrs, payload);
    }
  }
});

test('Compute Worker isolates persistent M3 Wasm instance (~9.4 MiB) and recycles general Wasm instance after heavy M1-B minify', async () => {
  const corpus = ensureM3Corpus();
  const { buildM1BCorpus } = await import('../scripts/m1-corpus.mjs');
  const m1b = buildM1BCorpus();
  const js1m = typeof m1b.jsSizes['1MB'] === 'string' ? m1b.jsSizes['1MB'] : m1b.jsSizes['1MB'].code;

  // 1. Run heavy 1 MB JS minify -> general Wasm instance exceeds 32 MiB high-water and recycles back to baseline
  const minRes = await computeWorker.fetch(new Request('https://compute.internal/v1/m1b/minify-clean', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files: [{ path: 'big.js', text: js1m, kind: 'js', minify: true, cleanInlineMap: true }] }),
  }), {});
  assert.equal(minRes.status, 200);
  const minJson = await minRes.json();
  assert.equal(minJson.results[0].minified, true);
  assert.ok(minJson.results[0].text.length < js1m.length);

  const healthAfterMinify = await (await computeWorker.fetch(new Request('https://compute.internal/health'), {})).json();
  assert.ok(healthAfterMinify.wasmPages <= 64, `general wasmPages should recycle to baseline (<= 64 pages / 4 MiB), got ${healthAfterMinify.wasmPages}`);

  // 2. Compile 15k CSL in ephemeral instance + load compact HCSX into dedicated persistent M3 instance
  const compRes = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/compile-index', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ csv: corpus.csvText, source: 'csl', loadIntoCache: true }),
  }), {})).json();
  assert.equal(compRes.compiled, true);
  assert.equal(compRes.loaded, true);
  assert.ok(compRes.wasmMemoryBytes <= 12 * 1024 * 1024, `persistent M3 memory must stay <= 12 MiB, got ${compRes.wasmMemoryBytes}`);

  // 3. Screen 300 creators -> M3 memory stays flat and unaffected by general instance activity
  const scrRes = await (await computeWorker.fetch(new Request('https://compute.internal/v1/m3/screen-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creators: corpus.batch.map((c) => ({ id: c.id, names: c.names, countries: c.countries, etype: c.etype })), expandNonLatin: true }),
  }), {})).json();
  assert.equal(scrRes.screenedCount, 300);
  assert.equal(scrRes.wasmMemoryBytes, compRes.wasmMemoryBytes);
  const healthFinal = await (await computeWorker.fetch(new Request('https://compute.internal/health'), {})).json();
  assert.ok(healthFinal.m3WasmPages > 0 && healthFinal.m3WasmPages <= 192, `m3WasmPages should stay <= 192 (12 MiB), got ${healthFinal.m3WasmPages}`);
});

test('src/sanctions.ts refreshSanctions + screenCreator uses env.COMPUTE R2 binary index and falls back cleanly when absent', async () => {
  const { readdirSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const X = await import('../src/sanctions.ts');
  const P = await import('../src/payouts.ts');

  const sql = new DatabaseSync(':memory:');
  const migDir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(f, migDir), 'utf8'));
  }
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_m3', 'm3@studio.test', 'Maker', '', 'user', 'active', 0)");
  let sanctionsNamesReads = 0;
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => {
      if (q.includes('FROM sanctions_names')) sanctionsNamesReads++;
      return { results: sql.prepare(q).all(...args) };
    },
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  const DB = {
    prepare: (q) => stmt(q),
    batch: async (list) => {
      sql.exec('BEGIN');
      try {
        const out = [];
        for (const s of list) out.push(await s.run());
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    sql,
  };
  const r2 = makeMockR2();
  const computeCalls = [];
  const COMPUTE = {
    fetch: (req) => {
      computeCalls.push(new URL(req.url).pathname);
      return computeWorker.fetch(req, { FILES: r2 });
    },
  };
  const env = { DB, FILES: r2, COMPUTE, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };

  const corpus = ensureM3Corpus();
  const cslFetcher = async (url) => (url === X.CSL_URL
    ? { ok: true, status: 200, text: async () => corpus.csvText }
    : { ok: false, status: 404, text: async () => '' });

  const ref = await X.refreshSanctions(env, { fetcher: cslFetcher });
  assert.equal(ref.result, 'changed');
  assert.ok(r2.store.has(`sanctions/index-${ref.version}.bin`), 'refreshSanctions compiled & stored versioned HCSX index in R2');
  assert.ok(computeCalls.includes('/v1/m3/compile-index'));

  await P.seedFixtureCreator(env, 'admin', 'u_m3');
  const sampleHit = corpus.batch.find((c) => c.expectHit && c.expectLevel === 'review') || { names: ['John Smith'], countries: ['SY'] };
  sql.prepare("UPDATE payout_profiles SET legal_name = ?, country = ? WHERE user_id = 'u_m3'").run(sampleHit.names[0], sampleHit.countries[0] || 'SY');

  sanctionsNamesReads = 0;
  computeCalls.length = 0;
  const wasmScr = await X.screenCreator(env, 'u_m3', 'admin');
  assert.equal(wasmScr.screened, true);
  assert.equal(sanctionsNamesReads, 0, 'COMPUTE path must NOT pull 15k sanctions_names rows from D1');
  assert.ok(computeCalls.includes('/v1/m3/screen-batch'));

  // Remove versioned R2 key to verify zero-downtime fallback to D1 currentList
  r2.store.delete(`sanctions/index-${ref.version}.bin`);
  // Reset M3 cache in computeWorker by loading nothing/forcing 404 via fresh version key
  sql.prepare("UPDATE sanctions_lists SET version = 'v_missing_r2' WHERE current = 1").run();
  sql.prepare("UPDATE sanctions_names SET version = 'v_missing_r2'").run();
  const fbScr = await X.screenCreator(env, 'u_m3', 'admin');
  assert.equal(fbScr.screened, true);
  assert.equal(fbScr.status, wasmScr.status, 'D1 fallback must match Wasm screening status');
});
