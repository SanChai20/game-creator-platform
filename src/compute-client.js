// Shared adapter for the isolated Rust/Wasm compute Worker (`env.COMPUTE` in Cloudflare Workers)
// and synchronous local Wasm execution in Node.js (`tests/*.mjs`, `scripts/*`, esbuild tmpdir harnesses).
//
// CRITICAL: Zero static `node:*` imports so Wrangler / esbuild Worker bundles remain 100% pure ESM with 0 `.wasm` files.

const COMPUTE_ORIGIN = 'https://compute.internal';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const getBuiltin = (name) => {
  try {
    return typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule(name)
      : null;
  } catch {
    return null;
  }
};

export function u32Le(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, true);
  return b;
}

export function encodeFramed(headerObj, ...payloads) {
  const hdrBytes = headerObj == null
    ? new Uint8Array(0)
    : textEncoder.encode(typeof headerObj === 'string' ? headerObj : JSON.stringify(headerObj));
  let total = 4 + hdrBytes.byteLength;
  for (const p of payloads) total += p ? p.byteLength : 0;
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, hdrBytes.byteLength >>> 0, true);
  let off = 4;
  if (hdrBytes.byteLength > 0) {
    out.set(hdrBytes, off);
    off += hdrBytes.byteLength;
  }
  for (const p of payloads) {
    if (p && p.byteLength > 0) {
      out.set(p instanceof Uint8Array ? p : new Uint8Array(p), off);
      off += p.byteLength;
    }
  }
  return out;
}

export function encodeMotionFramed(pngA, pngB) {
  const a = toU8(pngA);
  const b = toU8(pngB);
  const out = new Uint8Array(4 + a.byteLength + b.byteLength);
  new DataView(out.buffer).setUint32(0, a.byteLength >>> 0, true);
  out.set(a, 4);
  out.set(b, 4 + a.byteLength);
  return out;
}

function toU8(buf) {
  if (buf instanceof Uint8Array) return buf;
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------------------
// Node.js Local Wasm Loader (zero static `node:fs` / `node:path` / `node:url`)
// ---------------------------------------------------------------------------
let resolvedWasmPathCache;
let localWasmExportsCache = null;
let localWasmInitAttempted = false;

export function resolveComputeWasmPath() {
  if (resolvedWasmPathCache !== undefined) return resolvedWasmPathCache;
  const fs = getBuiltin('node:fs');
  const pathMod = getBuiltin('node:path');
  const urlMod = getBuiltin('node:url');
  if (!fs || typeof fs.existsSync !== 'function' || !pathMod) {
    resolvedWasmPathCache = null;
    return null;
  }

  // 1. Explicit env override
  const envPath = typeof process !== 'undefined' && process.env ? process.env.HC_COMPUTE_WASM_PATH : '';
  if (envPath && fs.existsSync(envPath)) {
    resolvedWasmPathCache = envPath;
    return envPath;
  }

  // 2. import.meta.url relative (`../compute/wasm/hc_compute_wasm.wasm`)
  try {
    const relUrl = new URL('../compute/wasm/hc_compute_wasm.wasm', import.meta.url);
    const relPath = urlMod && typeof urlMod.fileURLToPath === 'function'
      ? urlMod.fileURLToPath(relUrl)
      : decodeURIComponent(relUrl.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    if (fs.existsSync(relPath)) {
      resolvedWasmPathCache = relPath;
      return relPath;
    }
  } catch { /* ignore invalid import.meta.url */ }

  // 3. process.cwd() + ancestor directory walk (handles esbuild os.tmpdir() harnesses)
  try {
    let dir = typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '';
    const relCandidates = [
      pathMod.join('compute', 'wasm', 'hc_compute_wasm.wasm'),
      pathMod.join('target', 'wasm32-unknown-unknown', 'release', 'hc_compute_wasm.wasm'),
    ];
    for (let depth = 0; depth < 12 && dir; depth++) {
      for (const rel of relCandidates) {
        const candidate = pathMod.join(dir, rel);
        if (fs.existsSync(candidate)) {
          resolvedWasmPathCache = candidate;
          return candidate;
        }
      }
      const parent = pathMod.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  } catch { /* ignore */ }

  resolvedWasmPathCache = null;
  return null;
}

function getLocalWasm() {
  if (localWasmExportsCache) return localWasmExportsCache;
  if (localWasmInitAttempted) return null;
  localWasmInitAttempted = true;

  if (typeof WebAssembly === 'undefined') return null;
  const fs = getBuiltin('node:fs');
  if (!fs || typeof fs.readFileSync !== 'function') return null;
  const wasmPath = resolveComputeWasmPath();
  if (!wasmPath) return null;

  try {
    const wasmBytes = fs.readFileSync(wasmPath);
    const mod = new WebAssembly.Module(wasmBytes);
    const inst = new WebAssembly.Instance(mod, {});
    localWasmExportsCache = inst.exports;
    return localWasmExportsCache;
  } catch {
    localWasmExportsCache = null;
    return null;
  }
}

export function hasLocalComputeWasm() {
  return getLocalWasm() !== null;
}

function readLastError(wasm) {
  const ptr = wasm.last_error_ptr() >>> 0;
  const len = wasm.last_error_len() >>> 0;
  if (!ptr || !len) return 'unknown wasm error';
  return textDecoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function callLocalWasmRaw(fnName, inputBytes) {
  const wasm = getLocalWasm();
  if (!wasm) throw new Error('local hc_compute_wasm.wasm is not available');
  const bytes = toU8(inputBytes);
  const inLen = bytes.byteLength;
  let inPtr = 0;
  let outLenPtr = 0;
  let outPtr = 0;
  let outLen = 0;
  try {
    inPtr = wasm.alloc(inLen) >>> 0;
    if (!inPtr) throw new Error('wasm out of memory allocating input buffer');
    outLenPtr = wasm.alloc(4) >>> 0;
    if (!outLenPtr) throw new Error('wasm out of memory allocating outLenPtr');
    if (inLen > 0) {
      new Uint8Array(wasm.memory.buffer).set(bytes, inPtr);
    }
    new DataView(wasm.memory.buffer).setUint32(outLenPtr, 0, true);
    try {
      outPtr = wasm[fnName](inPtr, inLen, outLenPtr) >>> 0;
    } catch (err) {
      localWasmExportsCache = null;
      localWasmInitAttempted = false;
      throw err;
    }
    outLen = new DataView(wasm.memory.buffer).getUint32(outLenPtr, true) >>> 0;
    if (!outPtr) {
      throw new Error(readLastError(wasm));
    }
    const outCopy = new Uint8Array(outLen);
    if (outLen > 0) {
      outCopy.set(new Uint8Array(wasm.memory.buffer, outPtr, outLen));
    }
    return outCopy;
  } catch (err) {
    if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) {
      localWasmExportsCache = null;
      localWasmInitAttempted = false;
    }
    throw err;
  } finally {
    if (outPtr) {
      try { wasm.dealloc(outPtr, outLen); } catch { /* ignore */ }
    }
    if (outLenPtr) {
      try { wasm.dealloc(outLenPtr, 4); } catch { /* ignore */ }
    }
    if (inPtr) {
      try { wasm.dealloc(inPtr, inLen); } catch { /* ignore */ }
    }
  }
}

function callLocalWasm(fnName, inputBytes) {
  return JSON.parse(textDecoder.decode(callLocalWasmRaw(fnName, inputBytes)));
}

function decodeBinaryResponse(bytes) {
  const u = toU8(bytes);
  if (u.byteLength < 4) throw new Error('compute binary response too short');
  const hdrLen = new DataView(u.buffer, u.byteOffset, u.byteLength).getUint32(0, true);
  const start = 4 + hdrLen;
  if (start > u.byteLength) throw new Error('compute binary response header overflow');
  const header = JSON.parse(textDecoder.decode(u.subarray(4, start)));
  const payload = u.subarray(start);
  return { header, payload };
}

async function fetchComputeBinary(compute, path, body, headers = {}) {
  const res = await compute.fetch(new Request(`${COMPUTE_ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...headers },
    body,
  }));
  if (!res.ok) {
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    const err = new Error(data?.error || `COMPUTE ${path} failed (${res.status}): ${text.slice(0, 200)}`);
    err.status = res.status;
    err.code = data?.code || 'compute_error';
    throw err;
  }
  return decodeBinaryResponse(new Uint8Array(await res.arrayBuffer()));
}

// ---------------------------------------------------------------------------
// Local Synchronous Wasm Calls (for Node tests & sync fallbacks)
// ---------------------------------------------------------------------------

export function analyzePngLocalSync(pngBytes, opts = {}) {
  const mode = typeof opts === 'string' ? opts : (opts.mode || 'all');
  const strict = typeof opts === 'object' && opts !== null ? Boolean(opts.strict_8bit_rgb_rgba ?? opts.strict) : false;
  const framed = encodeFramed({ mode, strict_8bit_rgb_rgba: strict }, toU8(pngBytes));
  return callLocalWasm('m1a_png_analyze', framed);
}

export async function analyzePngLocal(pngBytes, modeOrOpts = 'all', maybeOpts = {}) {
  const opts = typeof modeOrOpts === 'string' ? { ...maybeOpts, mode: modeOrOpts } : modeOrOpts;
  return analyzePngLocalSync(pngBytes, opts);
}

export function pngMotionLocalSync(pngA, pngB) {
  return callLocalWasm('m1a_png_motion', encodeMotionFramed(pngA, pngB));
}

export async function pngMotionLocal(pngA, pngB) {
  return pngMotionLocalSync(pngA, pngB);
}

export function buildProbesPayload(mode, pngs, opts = {}) {
  const list = pngs.map((p) => (p ? toU8(p) : new Uint8Array(0)));
  const header = {
    mode,
    ...(opts.cell != null ? { cell: opts.cell } : {}),
    ...(opts.moved != null ? { moved: opts.moved } : {}),
    ...(opts.same != null ? { same: opts.same } : {}),
    ...(opts.differ != null ? { differ: opts.differ } : {}),
    asCount: opts.asCount ?? opts.aCount ?? 0,
    lengths: list.map((b) => b.byteLength),
  };
  return encodeFramed(header, ...list);
}

export function pngProbesLocalSync(mode, pngs, opts = {}) {
  return callLocalWasm('m1a_png_probes', buildProbesPayload(mode, pngs, opts));
}

export async function pngProbesLocal(mode, pngs, opts = {}) {
  return pngProbesLocalSync(mode, pngs, opts);
}

export function imageSizeLocalSync(bytes) {
  return callLocalWasm('m1a_image_size', toU8(bytes));
}

// ---------------------------------------------------------------------------
// Async Service Binding `COMPUTE` RPC Calls (with local Wasm fallback in Node)
// ---------------------------------------------------------------------------

async function fetchComputeJson(compute, path, body, headers = {}) {
  const res = await compute.fetch(new Request(`${COMPUTE_ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...headers },
    body,
  }));
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`COMPUTE ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const err = new Error(data?.error || `COMPUTE ${path} failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code || 'compute_error';
    throw err;
  }
  return data;
}

export async function computePngAnalyze(compute, pngBytes, opts = {}) {
  const mode = typeof opts === 'string' ? opts : (opts.mode || 'all');
  const strict = typeof opts === 'object' && opts !== null ? Boolean(opts.strict_8bit_rgb_rgba ?? opts.strict) : false;
  if (compute && typeof compute.fetch === 'function') {
    const framed = encodeFramed({ mode, strict_8bit_rgb_rgba: strict }, toU8(pngBytes));
    return fetchComputeJson(compute, '/v1/m1a/png-analyze', framed, { 'x-hc-framed': '1' });
  }
  return analyzePngLocalSync(pngBytes, { mode, strict_8bit_rgb_rgba: strict });
}

export async function computePngMotion(compute, pngA, pngB) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1a/png-motion', encodeMotionFramed(pngA, pngB));
  }
  return pngMotionLocalSync(pngA, pngB);
}

export async function computePngProbes(compute, mode, pngs, opts = {}) {
  const payload = buildProbesPayload(mode, pngs, opts);
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1a/png-probes', payload);
  }
  return callLocalWasm('m1a_png_probes', payload);
}

export async function computeImageSize(compute, bytes) {
  const u = toU8(bytes);
  const head = u.byteLength > 65536 ? u.subarray(0, 65536) : u;
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1a/image-size', head);
  }
  return imageSizeLocalSync(head);
}

export async function wasmAnalyzePngBatch(compute, pngList, opts = {}) {
  return Promise.all(
    (pngList || []).map((p) => (p ? computePngAnalyze(compute, p, opts) : Promise.resolve(null))),
  );
}

// ---------------------------------------------------------------------------
// PNG Pixel Decoding (zero `fflate` / zero static `node:zlib` imports)
// ---------------------------------------------------------------------------

function inflateZlibSync(bytes) {
  const zlib = getBuiltin('node:zlib');
  if (zlib && typeof zlib.inflateSync === 'function') {
    return new Uint8Array(zlib.inflateSync(bytes));
  }
  throw new Error('synchronous zlib inflate is unavailable in this runtime');
}

function decodePngPixelsSync(u, w, h, bpp, idatChunks) {
  const stride = w * bpp;
  let total = 0;
  for (const c of idatChunks) total += c.length;
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of idatChunks) { all.set(c, off); off += c.length; }
  const raw = inflateZlibSync(all);
  const px = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y ? px[dst - stride + x] : 0;
      const c = x >= bpp && y ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v;
    }
  }
  return px;
}

/**
 * Decodes an 8-bit RGB/RGBA PNG to `{ w, h, bpp, stride, px }` (with lazy `px` decoding so
 * Wasm callers passing the result to `imageMetrics`/`motionBetween`/`lookOf` avoid double-decoding).
 * Returns `null` for non-8-bit, indexed, grayscale, interlaced, or malformed PNG headers.
 */
export function wasmDecodePng(buf) {
  if (!buf) return null;
  const u = toU8(buf);
  if (u.length < 33) return null;
  if (u[0] !== 0x89 || u[1] !== 0x50 || u[2] !== 0x4e || u[3] !== 0x47 || u[4] !== 0x0d || u[5] !== 0x0a || u[6] !== 0x1a || u[7] !== 0x0a) {
    return null;
  }
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  let p = 8, w = 0, h = 0, ctype = 0, depth = 0, interlace = 0;
  const idat = [];
  while (p + 12 <= u.length) {
    const len = dv.getUint32(p);
    if (p + 12 + len > u.length) break;
    const type = String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]);
    if (type === 'IHDR' && len >= 13) {
      w = dv.getUint32(p + 8);
      h = dv.getUint32(p + 12);
      depth = u[p + 16];
      ctype = u[p + 17];
      interlace = u[p + 20];
    } else if (type === 'IDAT') {
      idat.push(u.subarray(p + 8, p + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  if (depth !== 8 || (ctype !== 2 && ctype !== 6) || interlace !== 0 || !w || !h || !idat.length) return null;
  const bpp = ctype === 6 ? 4 : 3;
  const stride = w * bpp;

  let cachedPx = null;
  const img = { w, h, bpp, stride };
  Object.defineProperty(img, '_png', { value: u, enumerable: false });
  Object.defineProperty(img, 'px', {
    enumerable: true,
    configurable: true,
    get() {
      if (!cachedPx) {
        cachedPx = decodePngPixelsSync(u, w, h, bpp, idat);
        Object.defineProperty(img, 'px', { value: cachedPx, enumerable: true, writable: true, configurable: true });
      }
      return cachedPx;
    },
    set(v) {
      cachedPx = v;
      Object.defineProperty(img, 'px', { value: v, enumerable: true, writable: true, configurable: true });
    },
  });
  return img;
}

export function pngBytesOf(imgOrBuf) {
  if (!imgOrBuf) return null;
  if (imgOrBuf instanceof Uint8Array || ArrayBuffer.isView(imgOrBuf) || imgOrBuf instanceof ArrayBuffer) {
    return toU8(imgOrBuf);
  }
  if (imgOrBuf._png instanceof Uint8Array) return imgOrBuf._png;
  return null;
}

// ---------------------------------------------------------------------------
// Unified M1-A Helper Exports (sync local-Wasm when PNG/no-compute, async when compute passed)
// ---------------------------------------------------------------------------

export function wasmImageMetrics(imgOrPng, compute) {
  const png = pngBytesOf(imgOrPng);
  if (compute && typeof compute.fetch === 'function') {
    if (!png) throw new Error('wasmImageMetrics with compute binding requires raw PNG bytes');
    return computePngAnalyze(compute, png, { mode: 'metrics' }).then((r) => r.metrics || null);
  }
  if (!png) return null;
  const res = analyzePngLocalSync(png, { mode: 'metrics' });
  return res.metrics || null;
}

export function wasmPngStats(pngBuf, compute, opts = {}) {
  const png = toU8(pngBuf);
  if (compute && typeof compute.fetch === 'function') {
    return computePngAnalyze(compute, png, { mode: opts.mode || 'stats', strict_8bit_rgb_rgba: opts.strict_8bit_rgb_rgba ?? false })
      .then((r) => (r.stats ? { ...r.stats, img: null } : { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '', img: null }));
  }
  const r = analyzePngLocalSync(png, { mode: 'stats', strict_8bit_rgb_rgba: opts.strict_8bit_rgb_rgba ?? true });
  return r.stats || { w: 0, h: 0, ok: false, top: 1, other: 0, colors: 0, hash: '' };
}

export function wasmLookOf(imgOrPng, compute) {
  const png = pngBytesOf(imgOrPng);
  if (compute && typeof compute.fetch === 'function') {
    if (!png) throw new Error('wasmLookOf with compute binding requires raw PNG bytes');
    return computePngAnalyze(compute, png, { mode: 'look' }).then((r) => r.look || null);
  }
  if (!png) return null;
  const r = analyzePngLocalSync(png, { mode: 'look' });
  return r.look || null;
}

export function wasmMotionBetween(a, b, compute) {
  const pa = pngBytesOf(a);
  const pb = pngBytesOf(b);
  if (compute && typeof compute.fetch === 'function') {
    if (!pa || !pb) throw new Error('wasmMotionBetween with compute binding requires raw PNG bytes');
    return computePngMotion(compute, pa, pb).then((r) => r.motionBetween ?? 0);
  }
  if (!pa || !pb) return null;
  return pngMotionLocalSync(pa, pb).motionBetween ?? 0;
}

export function wasmPixelChange(a, b, compute) {
  const pa = pngBytesOf(a);
  const pb = pngBytesOf(b);
  if (compute && typeof compute.fetch === 'function') {
    if (!pa || !pb) throw new Error('wasmPixelChange with compute binding requires raw PNG bytes');
    return computePngMotion(compute, pa, pb).then((r) => r.pixelChange ?? 0);
  }
  if (!pa || !pb) return null;
  return pngMotionLocalSync(pa, pb).pixelChange ?? 0;
}

export function wasmNoveltyCells(roundsOrPngs, opts = {}, compute) {
  const pngs = Array.isArray(roundsOrPngs) && roundsOrPngs.length && !(roundsOrPngs[0] instanceof Uint8Array)
    ? roundsOrPngs.flatMap((r) => (r ? [pngBytesOf(r.a), pngBytesOf(r.b), pngBytesOf(r.e)] : []))
    : (roundsOrPngs || []).map((p) => pngBytesOf(p));
  if (compute && typeof compute.fetch === 'function') {
    return computePngProbes(compute, 'novelty', pngs, opts);
  }
  return pngProbesLocalSync('novelty', pngs, opts);
}

export function wasmFollowCells(as, bs, opts = {}, compute) {
  const aPngs = (as || []).map((p) => pngBytesOf(p));
  const bPngs = (bs || []).map((p) => pngBytesOf(p));
  const all = [...aPngs, ...bPngs];
  const mergedOpts = { ...opts, asCount: aPngs.length };
  if (compute && typeof compute.fetch === 'function') {
    return computePngProbes(compute, 'follow', all, mergedOpts);
  }
  return pngProbesLocalSync('follow', all, mergedOpts);
}

export function wasmImageSize(buf, compute) {
  const u = toU8(buf);
  const head = u.byteLength > 65536 ? u.subarray(0, 65536) : u;
  if (compute && typeof compute.fetch === 'function') {
    return computeImageSize(compute, head);
  }
  return imageSizeLocalSync(head);
}

// ---------------------------------------------------------------------------
// M1-B: JS / HTML / CSS / SRI / Device / Originality Helpers
// ---------------------------------------------------------------------------

function encodeJson(obj) {
  return textEncoder.encode(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

export function normalizeDeviceIssues(res) {
  if (!res) return { issues: [], minSafari: null };
  return {
    issues: Array.isArray(res.issues) ? res.issues : [],
    minSafari: res.minSafariInfinite ? Infinity : (res.minSafari ?? null),
  };
}

export function buildSriScanPayload(digests, files, depthBudgetBytes) {
  const list = (files || []).map((f) => ({ path: String(f.path), bytes: toU8(f.bytes) }));
  const header = {
    digests: Array.isArray(digests) ? digests : [],
    ...(depthBudgetBytes != null ? { depthBudgetBytes } : {}),
    files: list.map((f) => ({ path: f.path, len: f.bytes.byteLength })),
  };
  return encodeFramed(header, ...list.map((f) => f.bytes));
}

// --- Synchronous Local Wasm Calls (for Node tests, prepare.mjs, harnesses) ---

export function scanHtmlLocalSync(html) {
  return callLocalWasm('m1b_scan_html', textEncoder.encode(String(html ?? '')));
}

export function cleanHtmlLocalSync(html) {
  return callLocalWasm('m1b_clean_html', textEncoder.encode(String(html ?? '')));
}

export function cleanInlineMapsLocalSync(text, kind = 'js') {
  return callLocalWasm('m1b_clean_inline_maps', encodeJson({ text: String(text ?? ''), kind: String(kind || 'js') }));
}

export function deviceIssuesLocalSync(files, paths = []) {
  return normalizeDeviceIssues(callLocalWasm('m1b_device_issues', encodeJson({ files: files || [], paths: paths || [] })));
}

export function tokensLocalSync(src) {
  return callLocalWasm('m1b_tokens', textEncoder.encode(String(src ?? '')));
}

export function integrityUseLocalSync(src) {
  return callLocalWasm('m1b_integrity_use', textEncoder.encode(String(src ?? '')));
}

export function checkBundleLocalSync(req) {
  const res = callLocalWasm('m1b_check_bundle', encodeJson(req));
  if (res && res.deviceSummary) {
    res.deviceSummary = normalizeDeviceIssues(res.deviceSummary);
  }
  return res;
}

export function minifyCleanLocalSync(req) {
  return callLocalWasm('m1b_minify_clean', encodeJson(req));
}

export function sriScanLocalSync(digests, files, depthBudgetBytes) {
  return callLocalWasm('m1b_sri_scan', buildSriScanPayload(digests, files, depthBudgetBytes));
}

export function fingerprintBundleLocalSync(req) {
  return callLocalWasm('m1b_fingerprint_bundle', encodeJson(req));
}

// --- Async Service Binding `COMPUTE` RPC Calls (with local Wasm fallback in Node) ---

const JSON_HDR = { 'content-type': 'application/json; charset=utf-8' };

export async function computeCheckBundle(compute, req) {
  if (compute && typeof compute.fetch === 'function') {
    const res = await fetchComputeJson(compute, '/v1/m1b/check-bundle', encodeJson(req), JSON_HDR);
    if (res && res.deviceSummary) {
      res.deviceSummary = normalizeDeviceIssues(res.deviceSummary);
    }
    return res;
  }
  return checkBundleLocalSync(req);
}

export async function computeMinifyClean(compute, req) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/minify-clean', encodeJson(req), JSON_HDR);
  }
  return minifyCleanLocalSync(req);
}

export async function computeSriScan(compute, digests, files, depthBudgetBytes) {
  const payload = buildSriScanPayload(digests, files, depthBudgetBytes);
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/sri-scan', payload);
  }
  return callLocalWasm('m1b_sri_scan', payload);
}

export async function computeFingerprintBundle(compute, req) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/fingerprint-bundle', encodeJson(req), JSON_HDR);
  }
  return fingerprintBundleLocalSync(req);
}

export async function computeScanHtml(compute, html) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/scan-html', textEncoder.encode(String(html ?? '')), { 'content-type': 'text/html; charset=utf-8' });
  }
  return scanHtmlLocalSync(html);
}

export async function computeCleanHtml(compute, html) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/clean-html', textEncoder.encode(String(html ?? '')), { 'content-type': 'text/html; charset=utf-8' });
  }
  return cleanHtmlLocalSync(html);
}

export async function computeCleanInlineMaps(compute, text, kind = 'js') {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/clean-inline-maps', encodeJson({ text: String(text ?? ''), kind: String(kind || 'js') }), JSON_HDR);
  }
  return cleanInlineMapsLocalSync(text, kind);
}

export async function computeIntegrityUse(compute, src) {
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m1b/integrity-use', textEncoder.encode(String(src ?? '')), { 'content-type': 'text/javascript; charset=utf-8' });
  }
  return integrityUseLocalSync(src);
}

export async function computeDeviceIssues(compute, files, paths = []) {
  if (compute && typeof compute.fetch === 'function') {
    return normalizeDeviceIssues(await fetchComputeJson(compute, '/v1/m1b/device-issues', encodeJson({ files: files || [], paths: paths || [] }), JSON_HDR));
  }
  return deviceIssuesLocalSync(files, paths);
}

// ---------------------------------------------------------------------------
// M2: Server Streaming Guard (nonWebUpload / inflateStart / zipInspect / zipExtract)
// ---------------------------------------------------------------------------

function decodeInflateResult({ header, payload }) {
  return {
    bytes: payload,
    full: Boolean(header?.full ?? header?.trunc),
    ended: Boolean(header?.ended),
    error: header?.error ?? null,
  };
}

function decodeZipExtractResult({ header, payload }) {
  const results = Array.isArray(header?.results) ? header.results : [];
  let off = 0;
  const out = results.map((r) => {
    const len = Number(r?.len || 0);
    const slice = payload.subarray(off, off + len);
    off += len;
    return { ...r, bytes: slice };
  });
  return { results: out, payload };
}

export function nonWebUploadLocalSync(head, path, whole) {
  const u = toU8(head);
  const w = whole === undefined ? u.byteLength < 65536 : Boolean(whole);
  const res = callLocalWasm('m2_non_web_upload', encodeFramed({ path: String(path || ''), whole: w }, u));
  return res?.bad ?? null;
}

export async function computeNonWebUpload(compute, head, path, whole) {
  const u = toU8(head);
  const w = whole === undefined ? u.byteLength < 65536 : Boolean(whole);
  if (compute && typeof compute.fetch === 'function') {
    const res = await fetchComputeJson(compute, '/v1/m2/non-web-upload', encodeFramed({ path: String(path || ''), whole: w }, u));
    return res?.bad ?? null;
  }
  return nonWebUploadLocalSync(u, path, w);
}

export function inflateLocalSync(input, encoding, { want = 512, whole = true, step = 256 } = {}) {
  const u = toU8(input);
  const framed = encodeFramed({ kind: String(encoding || 'gzip'), want, whole: Boolean(whole), step }, u);
  return decodeInflateResult(decodeBinaryResponse(callLocalWasmRaw('m2_inflate', framed)));
}

export async function computeInflate(compute, input, encoding, { want = 512, whole = true, step = 256 } = {}) {
  const u = toU8(input);
  if (compute && typeof compute.fetch === 'function') {
    const framed = encodeFramed({ kind: String(encoding || 'gzip'), want, whole: Boolean(whole), step }, u);
    return decodeInflateResult(await fetchComputeBinary(compute, '/v1/m2/inflate', framed));
  }
  return inflateLocalSync(u, encoding, { want, whole, step });
}

export function zipInspectLocalSync(zipBytes) {
  return callLocalWasm('m2_zip_inspect', toU8(zipBytes));
}

export async function computeZipInspect(compute, zipBytes) {
  const u = toU8(zipBytes);
  if (compute && typeof compute.fetch === 'function') {
    return fetchComputeJson(compute, '/v1/m2/zip-inspect', u);
  }
  return zipInspectLocalSync(u);
}

export function zipExtractLocalSync(batchEntries, packedCompressedSlices) {
  const framed = encodeFramed({ batchEntries: batchEntries || [] }, toU8(packedCompressedSlices));
  return decodeZipExtractResult(decodeBinaryResponse(callLocalWasmRaw('m2_zip_extract', framed)));
}

export async function computeZipExtract(compute, batchEntries, packedCompressedSlices) {
  const slices = toU8(packedCompressedSlices);
  if (compute && typeof compute.fetch === 'function') {
    const framed = encodeFramed({ batchEntries: batchEntries || [] }, slices);
    return decodeZipExtractResult(await fetchComputeBinary(compute, '/v1/m2/zip-extract', framed));
  }
  return zipExtractLocalSync(batchEntries, slices);
}

// ---------------------------------------------------------------------------
// M3: OFAC/BIS Sanctions Compact Binary Index (HCSX v1) & Zero-Alloc Screening
// ---------------------------------------------------------------------------

function u8ToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function b64ToU8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function m3CompileIndexLocalSync(csvOrOpts, maybeOpts = {}) {
  let opts = maybeOpts;
  let csvBytes;
  if (typeof csvOrOpts === 'string') {
    csvBytes = textEncoder.encode(csvOrOpts);
  } else if (csvOrOpts instanceof Uint8Array || ArrayBuffer.isView(csvOrOpts) || csvOrOpts instanceof ArrayBuffer) {
    csvBytes = toU8(csvOrOpts);
  } else {
    opts = csvOrOpts || {};
    if (typeof opts.csv === 'string') csvBytes = textEncoder.encode(opts.csv);
    else if (opts.csvBytes) csvBytes = toU8(opts.csvBytes);
    else if (typeof opts.csvB64 === 'string') csvBytes = b64ToU8(opts.csvB64);
    else csvBytes = new Uint8Array(0);
  }

  const returnBinary = Boolean(opts.returnBinary ?? opts.returnBase64 ?? true);
  const hdr = {
    source: opts.source || 'csl',
    loadIntoCache: opts.loadIntoCache !== false,
    returnBinary,
    ...(opts.sdn ? { sdn: opts.sdn } : {}),
    ...(opts.cons ? { cons: opts.cons } : {}),
  };
  const { header, payload } = decodeBinaryResponse(
    callLocalWasmRaw('m3_compile_index', encodeFramed(hdr, csvBytes)),
  );
  return {
    ...header,
    ...(returnBinary ? { indexBin: payload } : {}),
    ...(opts.returnBase64 ? { indexB64: u8ToB64(payload) } : {}),
  };
}

export function m3LoadIndexLocalSync(indexBinOrOpts = null) {
  let bytes;
  if (!indexBinOrOpts) {
    bytes = new Uint8Array(0);
  } else if (indexBinOrOpts instanceof Uint8Array || ArrayBuffer.isView(indexBinOrOpts) || indexBinOrOpts instanceof ArrayBuffer) {
    bytes = toU8(indexBinOrOpts);
  } else if (indexBinOrOpts.indexBin) {
    bytes = toU8(indexBinOrOpts.indexBin);
  } else if (typeof indexBinOrOpts.indexB64 === 'string' && indexBinOrOpts.indexB64.length > 0) {
    bytes = b64ToU8(indexBinOrOpts.indexB64);
  } else {
    bytes = new Uint8Array(0);
  }
  return callLocalWasm('m3_load_index', bytes);
}

export function m3ScreenBatchLocalSync(reqOrCreators, indexBin = null) {
  const req = Array.isArray(reqOrCreators)
    ? { creators: reqOrCreators, expandNonLatin: true }
    : (reqOrCreators || { creators: [] });
  const payload = indexBin || req.indexBin;
  if (payload) {
    const hdr = {
      creators: req.creators || [],
      expandNonLatin: req.expandNonLatin !== false,
    };
    return callLocalWasm('m3_screen_batch', encodeFramed(hdr, toU8(payload)));
  }
  return callLocalWasm('m3_screen_batch', encodeJson({
    creators: req.creators || [],
    expandNonLatin: req.expandNonLatin !== false,
    ...(req.indexB64 ? { indexB64: req.indexB64 } : {}),
  }));
}

export async function computeM3CompileIndex(compute, opts = {}) {
  if (compute && typeof compute.fetch === 'function') {
    const csvBytes = typeof opts.csv === 'string'
      ? textEncoder.encode(opts.csv)
      : opts.csvBytes
        ? toU8(opts.csvBytes)
        : typeof opts.csvB64 === 'string'
          ? b64ToU8(opts.csvB64)
          : new Uint8Array(0);
    const returnBinary = Boolean(opts.returnBinary);
    const hdr = {
      source: opts.source || 'csl',
      loadIntoCache: opts.loadIntoCache !== false,
      returnBinary,
      ...(opts.storeR2Key ? { storeR2Key: opts.storeR2Key } : {}),
      ...(opts.returnBase64 ? { returnBase64: true } : {}),
      ...(opts.sdn ? { sdn: opts.sdn } : {}),
      ...(opts.cons ? { cons: opts.cons } : {}),
    };
    const framed = encodeFramed(hdr, csvBytes);
    if (returnBinary) {
      const { header, payload } = await fetchComputeBinary(
        compute,
        '/v1/m3/compile-index',
        framed,
        { 'x-hc-framed': '1', 'x-hc-return-binary': '1' },
      );
      return { ...header, indexBin: payload };
    }
    return fetchComputeJson(compute, '/v1/m3/compile-index', framed, { 'x-hc-framed': '1' });
  }
  return m3CompileIndexLocalSync(opts);
}

export async function computeM3LoadIndex(compute, opts = {}) {
  if (compute && typeof compute.fetch === 'function') {
    if (opts.indexBin) {
      const qs = opts.versionHash ? `?versionHash=${encodeURIComponent(opts.versionHash)}` : '';
      return fetchComputeJson(compute, `/v1/m3/load-index${qs}`, toU8(opts.indexBin));
    }
    return fetchComputeJson(
      compute,
      '/v1/m3/load-index',
      encodeJson({
        ...(opts.r2Key ? { r2Key: opts.r2Key } : {}),
        ...(opts.indexB64 ? { indexB64: opts.indexB64 } : {}),
        ...(opts.versionHash ? { versionHash: opts.versionHash } : {}),
      }),
      JSON_HDR,
    );
  }
  return m3LoadIndexLocalSync(opts);
}

export async function computeM3ScreenBatch(compute, req = {}) {
  if (compute && typeof compute.fetch === 'function') {
    if (req.indexBin) {
      const hdr = {
        creators: req.creators || [],
        expandNonLatin: req.expandNonLatin !== false,
        ...(req.r2Key ? { r2Key: req.r2Key } : {}),
      };
      return fetchComputeJson(compute, '/v1/m3/screen-batch', encodeFramed(hdr, toU8(req.indexBin)));
    }
    return fetchComputeJson(
      compute,
      '/v1/m3/screen-batch',
      encodeJson({
        creators: req.creators || [],
        expandNonLatin: req.expandNonLatin !== false,
        ...(req.r2Key ? { r2Key: req.r2Key } : {}),
        ...(req.indexB64 ? { indexB64: req.indexB64 } : {}),
      }),
      JSON_HDR,
    );
  }
  return m3ScreenBatchLocalSync(req);
}
