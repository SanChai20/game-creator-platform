import wasmMod from '../wasm/hc_compute_wasm.wasm';

declare const __HC_STAGE__: string;

interface ComputeEnv {
  FILES?: R2Bucket;
}

interface ComputeWasmExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  last_error_ptr(): number;
  last_error_len(): number;
  m1a_png_analyze(inPtr: number, inLen: number, outLenPtr: number): number;
  m1a_png_motion(inPtr: number, inLen: number, outLenPtr: number): number;
  m1a_png_probes(inPtr: number, inLen: number, outLenPtr: number): number;
  m1a_image_size(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_check_bundle(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_minify_clean(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_sri_scan(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_fingerprint_bundle(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_scan_html(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_clean_html(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_clean_inline_maps(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_device_issues(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_tokens(inPtr: number, inLen: number, outLenPtr: number): number;
  m1b_integrity_use(inPtr: number, inLen: number, outLenPtr: number): number;
  m2_non_web_upload(inPtr: number, inLen: number, outLenPtr: number): number;
  m2_inflate(inPtr: number, inLen: number, outLenPtr: number): number;
  m2_zip_inspect(inPtr: number, inLen: number, outLenPtr: number): number;
  m2_zip_extract(inPtr: number, inLen: number, outLenPtr: number): number;
  m3_compile_index(inPtr: number, inLen: number, outLenPtr: number): number;
  m3_load_index(inPtr: number, inLen: number, outLenPtr: number): number;
  m3_screen_batch(inPtr: number, inLen: number, outLenPtr: number): number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// High-watermark for general compute instance (M1-A / M1-B / M2).
// Wasm linear memory grows monotonically; recycling the pre-compiled WebAssembly.Module instance (<0.5 ms)
// after heavy one-shot ops (e.g. 1-8 MB oxc minify) keeps long-lived Worker RSS well below CF's 128 MB cap.
const GENERAL_WASM_HIGH_WATER_BYTES = 24 * 1024 * 1024;

let instance: WebAssembly.Instance | null = null;
let exportsCache: ComputeWasmExports | null = null;

// Dedicated persistent Wasm instance solely for M3 cached HCSX index & zero-alloc screening (~9.4 MiB steady).
// Isolates M3 screening memory from M1-A PNGs, M1-B oxc minification, and daily M3 CSV compilation.
let m3Instance: WebAssembly.Instance | null = null;
let m3ExportsCache: ComputeWasmExports | null = null;

let cachedM3Status: {
  loaded: boolean;
  versionHash: string;
  entryCount: number;
  nameCount: number;
  indexBytes: number;
  wasmMemoryBytes: number;
} | null = null;

function getWasm(): ComputeWasmExports {
  if (!exportsCache) {
    instance = new WebAssembly.Instance(wasmMod, {});
    exportsCache = instance.exports as unknown as ComputeWasmExports;
  }
  return exportsCache;
}

function resetWasm(): void {
  instance = null;
  exportsCache = null;
}

function getM3Wasm(): ComputeWasmExports {
  if (!m3ExportsCache) {
    m3Instance = new WebAssembly.Instance(wasmMod, {});
    m3ExportsCache = m3Instance.exports as unknown as ComputeWasmExports;
  }
  return m3ExportsCache;
}

function resetM3Wasm(): void {
  m3Instance = null;
  m3ExportsCache = null;
  cachedM3Status = null;
}

export class WasmInputError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'bad_input', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function parseJson(raw: string, label = 'JSON'): unknown {
  if (typeof raw !== 'string') {
    throw new WasmInputError(`invalid ${label}: expected string`, 'bad_input', 400);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new WasmInputError(`invalid ${label}: ${detail}`, 'bad_input', 400);
  }
}

function parseJsonObject(raw: string, label = 'JSON'): Record<string, unknown> {
  const val = parseJson(raw, label);
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    throw new WasmInputError(`invalid ${label}: expected JSON object`, 'bad_input', 400);
  }
  return val as Record<string, unknown>;
}

function readLastError(wasm: ComputeWasmExports): string {
  const ptr = wasm.last_error_ptr() >>> 0;
  const len = wasm.last_error_len() >>> 0;
  if (!ptr || !len) return 'unknown wasm error';
  const bytes = new Uint8Array(wasm.memory.buffer, ptr, len);
  return textDecoder.decode(bytes);
}

function invokeOnWasm(
  wasm: ComputeWasmExports,
  onFatal: () => void,
  fn: (wasm: ComputeWasmExports, inPtr: number, inLen: number, outLenPtr: number) => number,
  parts: Uint8Array[],
): Uint8Array {
  let totalLen = 0;
  for (const p of parts) totalLen += p.byteLength;

  const inPtr = wasm.alloc(totalLen) >>> 0;
  if (!inPtr) {
    throw new Error('wasm out of memory allocating input buffer');
  }
  const outLenPtr = wasm.alloc(4) >>> 0;
  if (!outLenPtr) {
    wasm.dealloc(inPtr, totalLen);
    throw new Error('wasm out of memory allocating outLenPtr');
  }

  let outPtr = 0;
  let outLen = 0;
  try {
    if (totalLen > 0) {
      const mem = new Uint8Array(wasm.memory.buffer);
      let off = inPtr;
      for (const p of parts) {
        mem.set(p, off);
        off += p.byteLength;
      }
    }
    new DataView(wasm.memory.buffer).setUint32(outLenPtr, 0, true);

    outPtr = fn(wasm, inPtr, totalLen, outLenPtr) >>> 0;
    outLen = new DataView(wasm.memory.buffer).getUint32(outLenPtr, true) >>> 0;

    if (!outPtr) {
      const msg = readLastError(wasm);
      throw new WasmInputError(msg, 'bad_input');
    }

    const outCopy = new Uint8Array(outLen);
    if (outLen > 0) {
      outCopy.set(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
    }
    return outCopy;
  } catch (err) {
    if (!(err instanceof WasmInputError)) {
      onFatal();
    }
    throw err;
  } finally {
    if (outPtr) {
      try { wasm.dealloc(outPtr, outLen); } catch { /* onFatal handled */ }
    }
    try { wasm.dealloc(outLenPtr, 4); } catch { /* ignore */ }
    try { wasm.dealloc(inPtr, totalLen); } catch { /* ignore */ }
  }
}

function callWasm(
  fn: (wasm: ComputeWasmExports, inPtr: number, inLen: number, outLenPtr: number) => number,
  parts: Uint8Array[],
): Uint8Array {
  const wasm = getWasm();
  try {
    return invokeOnWasm(wasm, resetWasm, fn, parts);
  } finally {
    if (exportsCache && exportsCache.memory.buffer.byteLength > GENERAL_WASM_HIGH_WATER_BYTES) {
      resetWasm();
    }
  }
}

function callM3Wasm(
  fn: (wasm: ComputeWasmExports, inPtr: number, inLen: number, outLenPtr: number) => number,
  parts: Uint8Array[],
): Uint8Array {
  const wasm = getM3Wasm();
  return invokeOnWasm(wasm, resetM3Wasm, fn, parts);
}

/** Runs a heavy one-shot op (e.g. daily M3 CSV compilation) in a fresh ephemeral Wasm instance so its peak memory is immediately GC-reclaimable. */
function callEphemeralWasm(
  fn: (wasm: ComputeWasmExports, inPtr: number, inLen: number, outLenPtr: number) => number,
  parts: Uint8Array[],
): Uint8Array {
  const tempInst = new WebAssembly.Instance(wasmMod, {});
  const tempWasm = tempInst.exports as unknown as ComputeWasmExports;
  return invokeOnWasm(tempWasm, () => {}, fn, parts);
}

function u32Le(val: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, true);
  return b;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function jsonBytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(bytes, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function binaryBytesResponse(bytes: Uint8Array, status = 200): Response {
  return new Response(bytes, {
    status,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

export function b64ToU8(b64: string): Uint8Array {
  if (typeof b64 !== 'string') {
    throw new WasmInputError('invalid base64: expected string', 'bad_input', 400);
  }
  let bin: string;
  try {
    bin = atob(b64);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new WasmInputError(`invalid base64: ${detail}`, 'bad_input', 400);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function u8ToB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function decodeFramed(buf: Uint8Array): { header: Record<string, unknown>; payload: Uint8Array } {
  if (!(buf instanceof Uint8Array) || buf.byteLength < 4) {
    throw new WasmInputError('framed payload too short', 'bad_input', 400);
  }
  const hdrLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, true);
  const start = 4 + hdrLen;
  if (start > buf.byteLength) {
    throw new WasmInputError('framed header overflow', 'bad_input', 400);
  }
  const header = hdrLen > 0 ? parseJsonObject(textDecoder.decode(buf.subarray(4, start)), 'framed header') : {};
  return { header, payload: buf.subarray(start) };
}

export function decodeMotionFramed(buf: Uint8Array): { pngA: Uint8Array; pngB: Uint8Array } {
  if (!(buf instanceof Uint8Array) || buf.byteLength < 4) {
    throw new WasmInputError('motion framed payload too short', 'bad_input', 400);
  }
  const lenA = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0, true);
  const split = 4 + lenA;
  if (split > buf.byteLength) {
    throw new WasmInputError('motion framed lenA overflow', 'bad_input', 400);
  }
  return { pngA: buf.subarray(4, split), pngB: buf.subarray(split) };
}

function encodeFramed(headerObj: unknown, payload?: Uint8Array): Uint8Array {
  const hdrBytes = headerObj == null ? new Uint8Array(0) : textEncoder.encode(JSON.stringify(headerObj));
  const pay = payload ?? new Uint8Array(0);
  const out = new Uint8Array(4 + hdrBytes.byteLength + pay.byteLength);
  new DataView(out.buffer).setUint32(0, hdrBytes.byteLength >>> 0, true);
  if (hdrBytes.byteLength > 0) out.set(hdrBytes, 4);
  if (pay.byteLength > 0) out.set(pay, 4 + hdrBytes.byteLength);
  return out;
}

function queryM3CacheStatus(): {
  loaded: boolean;
  versionHash: string;
  entryCount: number;
  nameCount: number;
  indexBytes: number;
  wasmMemoryBytes: number;
} {
  const out = callM3Wasm((w, p, l, op) => w.m3_load_index(p, l, op), []);
  const status = JSON.parse(textDecoder.decode(out)) as {
    loaded: boolean;
    versionHash: string;
    entryCount: number;
    nameCount: number;
    indexBytes: number;
    wasmMemoryBytes: number;
  };
  cachedM3Status = status.loaded ? status : null;
  return status;
}

async function loadM3IndexFromR2(
  env: ComputeEnv,
  r2Key: string,
  expectedVersionHash?: string,
): Promise<{
  loaded: boolean;
  skippedReload: boolean;
  versionHash: string;
  entryCount: number;
  nameCount: number;
  indexBytes: number;
  wasmMemoryBytes: number;
  r2Key: string;
}> {
  const cur = cachedM3Status?.loaded ? cachedM3Status : queryM3CacheStatus();
  if (cur.loaded && expectedVersionHash && cur.versionHash === expectedVersionHash) {
    return { ...cur, skippedReload: true, r2Key };
  }
  if (!env?.FILES) {
    throw new WasmInputError('FILES R2 bucket is not bound on compute worker', 'r2_unavailable', 503);
  }
  const obj = await env.FILES.get(r2Key);
  if (!obj) {
    throw new WasmInputError(`sanctions index not found in R2 at "${r2Key}"`, 'index_not_found', 404);
  }
  const metaHash = obj.customMetadata?.versionHash;
  if (cur.loaded && metaHash && cur.versionHash === metaHash) {
    return { ...cur, skippedReload: true, r2Key };
  }
  const indexBytes = new Uint8Array(await obj.arrayBuffer());
  const out = callM3Wasm((w, p, l, op) => w.m3_load_index(p, l, op), [indexBytes]);
  const res = JSON.parse(textDecoder.decode(out)) as {
    loaded: boolean;
    skippedReload: boolean;
    versionHash: string;
    entryCount: number;
    nameCount: number;
    indexBytes: number;
    wasmMemoryBytes: number;
  };
  if (res.loaded) {
    cachedM3Status = {
      loaded: true,
      versionHash: res.versionHash,
      entryCount: res.entryCount,
      nameCount: res.nameCount,
      indexBytes: res.indexBytes,
      wasmMemoryBytes: res.wasmMemoryBytes,
    };
  }
  return { ...res, r2Key };
}

export default {
  async fetch(request: Request, env: ComputeEnv = {}): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      const wasm = getWasm();
      const stage = typeof __HC_STAGE__ === 'string' ? __HC_STAGE__ : 'sandbox';
      return jsonResponse({
        ok: true,
        worker: stage === 'production' ? 'hearthcade-compute' : 'hearthcade-compute-sandbox',
        stage,
        wasmPages: wasm.memory.buffer.byteLength >>> 16,
        m3WasmPages: m3ExportsCache ? m3ExportsCache.memory.buffer.byteLength >>> 16 : 0,
      });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method not allowed', code: 'method_not_allowed' }, 405);
    }

    try {
      switch (url.pathname) {
        case '/v1/m1a/png-analyze': {
          const body = new Uint8Array(await request.arrayBuffer());
          const isFramed = request.headers.get('x-hc-framed') === '1' || url.searchParams.get('framed') === '1';
          let out: Uint8Array;
          if (isFramed) {
            decodeFramed(body);
            out = callWasm((w, p, l, op) => w.m1a_png_analyze(p, l, op), [body]);
          } else {
            const mode = url.searchParams.get('mode') || request.headers.get('x-hc-mode') || 'all';
            const strictRaw = url.searchParams.get('strict') ?? request.headers.get('x-hc-strict') ?? '';
            const strict = strictRaw === '1' || strictRaw === 'true';
            const hdrBytes = textEncoder.encode(JSON.stringify({ mode, strict_8bit_rgb_rgba: strict }));
            out = callWasm(
              (w, p, l, op) => w.m1a_png_analyze(p, l, op),
              [u32Le(hdrBytes.byteLength), hdrBytes, body],
            );
          }
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1a/png-motion': {
          const body = new Uint8Array(await request.arrayBuffer());
          decodeMotionFramed(body);
          const out = callWasm((w, p, l, op) => w.m1a_png_motion(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1a/png-probes': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1a_png_probes(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1a/image-size': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1a_image_size(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/check-bundle': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_check_bundle(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/minify-clean': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_minify_clean(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/sri-scan': {
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          let out: Uint8Array;
          if (ct.includes('application/json')) {
            const parsed = parseJsonObject(await request.text(), 'sri-scan JSON') as {
              digests?: string[];
              depthBudgetBytes?: number;
              files?: { path: string; text?: string; b64?: string }[];
            };
            if (parsed.files !== undefined && !Array.isArray(parsed.files)) {
              throw new WasmInputError('invalid sri-scan JSON: files must be an array', 'bad_input', 400);
            }
            if (parsed.digests !== undefined && !Array.isArray(parsed.digests)) {
              throw new WasmInputError('invalid sri-scan JSON: digests must be an array', 'bad_input', 400);
            }
            const parts: Uint8Array[] = [];
            const metaFiles: { path: string; len: number }[] = [];
            for (const f of parsed.files || []) {
              if (!f || typeof f !== 'object' || Array.isArray(f)) {
                throw new WasmInputError('invalid sri-scan JSON: file entry must be an object', 'bad_input', 400);
              }
              let bytes: Uint8Array;
              if (typeof f.text === 'string') {
                bytes = textEncoder.encode(f.text);
              } else if (f.b64 !== undefined && f.b64 !== null) {
                bytes = b64ToU8(f.b64);
              } else {
                bytes = new Uint8Array(0);
              }
              metaFiles.push({ path: typeof f.path === 'string' ? f.path : String(f.path ?? ''), len: bytes.byteLength });
              parts.push(bytes);
            }
            const hdrBytes = textEncoder.encode(
              JSON.stringify({
                digests: parsed.digests || [],
                depthBudgetBytes: parsed.depthBudgetBytes,
                files: metaFiles,
              }),
            );
            out = callWasm(
              (w, p, l, op) => w.m1b_sri_scan(p, l, op),
              [u32Le(hdrBytes.byteLength), hdrBytes, ...parts],
            );
          } else {
            const body = new Uint8Array(await request.arrayBuffer());
            out = callWasm((w, p, l, op) => w.m1b_sri_scan(p, l, op), [body]);
          }
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/fingerprint-bundle': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_fingerprint_bundle(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/scan-html': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_scan_html(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/clean-html': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_clean_html(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/clean-inline-maps': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_clean_inline_maps(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/device-issues': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_device_issues(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/tokens': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_tokens(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m1b/integrity-use': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m1b_integrity_use(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m2/non-web-upload': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m2_non_web_upload(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m2/inflate': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m2_inflate(p, l, op), [body]);
          return binaryBytesResponse(out, 200);
        }

        case '/v1/m2/zip-inspect': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m2_zip_inspect(p, l, op), [body]);
          return jsonBytesResponse(out, 200);
        }

        case '/v1/m2/zip-extract': {
          const body = new Uint8Array(await request.arrayBuffer());
          const out = callWasm((w, p, l, op) => w.m2_zip_extract(p, l, op), [body]);
          return binaryBytesResponse(out, 200);
        }

        case '/v1/m3/compile-index': {
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          let storeR2Key = url.searchParams.get('storeR2Key') || '';
          let returnBinary = url.searchParams.get('returnBinary') === '1' || request.headers.get('x-hc-return-binary') === '1';
          let returnBase64 = url.searchParams.get('returnBase64') === '1';
          let wantLoadIntoCache = true;
          let wasmInParts: Uint8Array[];

          if (ct.includes('application/json')) {
            const parsed = parseJsonObject(await request.text(), 'compile-index JSON') as {
              csv?: string;
              csvB64?: string;
              source?: string;
              storeR2Key?: string;
              loadIntoCache?: boolean;
              returnBinary?: boolean;
              returnBase64?: boolean;
              sdn?: unknown;
              cons?: unknown;
            };
            if (typeof parsed.storeR2Key === 'string') storeR2Key = parsed.storeR2Key;
            if (parsed.returnBinary !== undefined) returnBinary = Boolean(parsed.returnBinary);
            if (parsed.returnBase64 !== undefined) returnBase64 = Boolean(parsed.returnBase64);
            wantLoadIntoCache = parsed.loadIntoCache !== false;
            const csvBytes = typeof parsed.csv === 'string'
              ? textEncoder.encode(parsed.csv)
              : parsed.csvB64 !== undefined && parsed.csvB64 !== null
                ? b64ToU8(parsed.csvB64)
                : new Uint8Array(0);
            // Compile in an ephemeral Wasm instance (loadIntoCache: false) so temporary CSV parse memory is freed immediately;
            // if wantLoadIntoCache is true, load only the compact compiled index.bin into the dedicated M3 Wasm instance.
            const hdrObj = {
              source: parsed.source || 'csl',
              loadIntoCache: false,
              returnBinary: Boolean(wantLoadIntoCache || returnBinary || returnBase64 || storeR2Key),
              ...(parsed.sdn ? { sdn: parsed.sdn } : {}),
              ...(parsed.cons ? { cons: parsed.cons } : {}),
            };
            const hdrBytes = textEncoder.encode(JSON.stringify(hdrObj));
            wasmInParts = [u32Le(hdrBytes.byteLength), hdrBytes, csvBytes];
          } else if (request.headers.get('x-hc-framed') === '1' || url.searchParams.get('framed') === '1') {
            const body = new Uint8Array(await request.arrayBuffer());
            const { header, payload } = decodeFramed(body);
            if (typeof header.storeR2Key === 'string') storeR2Key = header.storeR2Key;
            if (header.returnBinary !== undefined) returnBinary = Boolean(header.returnBinary);
            if (header.returnBase64 !== undefined) returnBase64 = Boolean(header.returnBase64);
            wantLoadIntoCache = header.loadIntoCache !== false;
            const patchedHdr = textEncoder.encode(JSON.stringify({
              ...header,
              loadIntoCache: false,
              returnBinary: Boolean(wantLoadIntoCache || returnBinary || returnBase64 || storeR2Key),
            }));
            wasmInParts = [u32Le(patchedHdr.byteLength), patchedHdr, payload];
          } else {
            const rawCsv = new Uint8Array(await request.arrayBuffer());
            const source = url.searchParams.get('source') || 'csl';
            wantLoadIntoCache = url.searchParams.get('loadIntoCache') !== '0';
            const hdrBytes = textEncoder.encode(JSON.stringify({
              source,
              loadIntoCache: false,
              returnBinary: Boolean(wantLoadIntoCache || returnBinary || returnBase64 || storeR2Key),
            }));
            wasmInParts = [u32Le(hdrBytes.byteLength), hdrBytes, rawCsv];
          }

          const out = callEphemeralWasm((w, p, l, op) => w.m3_compile_index(p, l, op), wasmInParts);
          const { header: meta, payload: indexBin } = decodeFramed(out);
          meta.compilePeakWasmMemoryBytes = Number(meta.wasmMemoryBytes || 0);
          if (wantLoadIntoCache && indexBin.byteLength > 0) {
            const loadOut = callM3Wasm((w, p, l, op) => w.m3_load_index(p, l, op), [indexBin]);
            const loadRes = JSON.parse(textDecoder.decode(loadOut)) as {
              loaded: boolean;
              versionHash: string;
              entryCount: number;
              nameCount: number;
              indexBytes: number;
              wasmMemoryBytes: number;
            };
            meta.loaded = loadRes.loaded;
            meta.wasmMemoryBytes = loadRes.wasmMemoryBytes;
            if (loadRes.loaded) {
              cachedM3Status = {
                loaded: true,
                versionHash: loadRes.versionHash,
                entryCount: loadRes.entryCount,
                nameCount: loadRes.nameCount,
                indexBytes: loadRes.indexBytes,
                wasmMemoryBytes: loadRes.wasmMemoryBytes,
              };
            }
          }
          if (storeR2Key) {
            if (!env?.FILES) {
              throw new WasmInputError('FILES R2 bucket is not bound on compute worker', 'r2_unavailable', 503);
            }
            await env.FILES.put(storeR2Key, indexBin, {
              httpMetadata: { contentType: 'application/octet-stream' },
              customMetadata: {
                versionHash: String(meta.versionHash || ''),
                entryCount: String(meta.entryCount || 0),
                nameCount: String(meta.nameCount || 0),
              },
            });
            meta.storedR2Key = storeR2Key;
          }
          if (returnBinary) {
            return binaryBytesResponse(encodeFramed(meta, indexBin), 200);
          }
          if (returnBase64) {
            meta.indexB64 = u8ToB64(indexBin);
          }
          return jsonResponse(meta, 200);
        }

        case '/v1/m3/load-index': {
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('application/json')) {
            const parsed = parseJsonObject(await request.text(), 'load-index JSON') as {
              r2Key?: string;
              indexB64?: string;
              versionHash?: string;
            };
            if (parsed.indexB64 !== undefined && parsed.indexB64 !== null && parsed.indexB64 !== '') {
              const cur = cachedM3Status?.loaded ? cachedM3Status : queryM3CacheStatus();
              const versionHash = typeof parsed.versionHash === 'string' ? parsed.versionHash : undefined;
              if (cur.loaded && versionHash && cur.versionHash === versionHash) {
                return jsonResponse({ ...cur, skippedReload: true }, 200);
              }
              const bytes = b64ToU8(parsed.indexB64);
              const out = callM3Wasm((w, p, l, op) => w.m3_load_index(p, l, op), [bytes]);
              const res = JSON.parse(textDecoder.decode(out)) as {
                loaded: boolean;
                skippedReload: boolean;
                versionHash: string;
                entryCount: number;
                nameCount: number;
                indexBytes: number;
                wasmMemoryBytes: number;
              };
              if (res.loaded) {
                cachedM3Status = {
                  loaded: true,
                  versionHash: res.versionHash,
                  entryCount: res.entryCount,
                  nameCount: res.nameCount,
                  indexBytes: res.indexBytes,
                  wasmMemoryBytes: res.wasmMemoryBytes,
                };
              }
              return jsonResponse(res, 200);
            }
            const r2Key = typeof parsed.r2Key === 'string' && parsed.r2Key ? parsed.r2Key : 'sanctions/index.bin';
            const versionHash = typeof parsed.versionHash === 'string' ? parsed.versionHash : undefined;
            const res = await loadM3IndexFromR2(env, r2Key, versionHash);
            return jsonResponse(res, 200);
          }

          const body = new Uint8Array(await request.arrayBuffer());
          const expectedHash = url.searchParams.get('versionHash') || request.headers.get('x-hc-version-hash') || undefined;
          if (body.byteLength === 0) {
            const r2Key = url.searchParams.get('r2Key') || 'sanctions/index.bin';
            const res = await loadM3IndexFromR2(env, r2Key, expectedHash);
            return jsonResponse(res, 200);
          }
          const cur = cachedM3Status?.loaded ? cachedM3Status : queryM3CacheStatus();
          if (cur.loaded && expectedHash && cur.versionHash === expectedHash) {
            return jsonResponse({ ...cur, skippedReload: true }, 200);
          }
          const out = callM3Wasm((w, p, l, op) => w.m3_load_index(p, l, op), [body]);
          const res = JSON.parse(textDecoder.decode(out)) as {
            loaded: boolean;
            skippedReload: boolean;
            versionHash: string;
            entryCount: number;
            nameCount: number;
            indexBytes: number;
            wasmMemoryBytes: number;
          };
          if (res.loaded) {
            cachedM3Status = {
              loaded: true,
              versionHash: res.versionHash,
              entryCount: res.entryCount,
              nameCount: res.nameCount,
              indexBytes: res.indexBytes,
              wasmMemoryBytes: res.wasmMemoryBytes,
            };
          }
          return jsonResponse(res, 200);
        }

        case '/v1/m3/screen-batch': {
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          let r2Key = url.searchParams.get('r2Key') || 'sanctions/index.bin';
          let wasmInput: Uint8Array;
          let hasInline = false;

          if (ct.includes('application/json')) {
            const rawText = await request.text();
            const parsed = parseJsonObject(rawText, 'screen-batch JSON') as { r2Key?: string; indexB64?: string };
            if (typeof parsed.r2Key === 'string' && parsed.r2Key) r2Key = parsed.r2Key;
            hasInline = typeof parsed.indexB64 === 'string' && parsed.indexB64.length > 0;
            wasmInput = textEncoder.encode(rawText);
          } else {
            wasmInput = new Uint8Array(await request.arrayBuffer());
            if (wasmInput.byteLength > 0 && wasmInput[0] !== 0x7b) {
              const { header, payload } = decodeFramed(wasmInput);
              if (typeof header.r2Key === 'string' && header.r2Key) r2Key = header.r2Key;
              hasInline = payload.byteLength > 0 || (typeof header.indexB64 === 'string' && header.indexB64.length > 0);
            }
          }

          if (!hasInline) {
            const cur = cachedM3Status?.loaded ? cachedM3Status : queryM3CacheStatus();
            if (!cur.loaded) {
              await loadM3IndexFromR2(env, r2Key);
            }
          }

          const out = callM3Wasm((w, p, l, op) => w.m3_screen_batch(p, l, op), [wasmInput]);
          if (hasInline) {
            const parsedOut = JSON.parse(textDecoder.decode(out)) as {
              versionHash?: string;
              entryCount?: number;
              nameCount?: number;
              wasmMemoryBytes?: number;
            };
            if (parsedOut.versionHash) {
              cachedM3Status = {
                loaded: true,
                versionHash: parsedOut.versionHash,
                entryCount: Number(parsedOut.entryCount || 0),
                nameCount: Number(parsedOut.nameCount || 0),
                indexBytes: cachedM3Status?.indexBytes || 0,
                wasmMemoryBytes: Number(parsedOut.wasmMemoryBytes || 0),
              };
            }
          }
          return jsonBytesResponse(out, 200);
        }

        default:
          return jsonResponse({ error: 'not found', code: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof WasmInputError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status);
      }
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse({ error: message, code: 'internal_error' }, 500);
    }
  },
};
