// Evaluated before the game's own server modules (game-worker.js imports it first), so it captures the built-ins the
// runtime needs while nothing has been able to replace them yet. The game's server code shares this isolate: it may
// patch globalThis.fetch, TextEncoder, crypto.subtle, JSON, Object.prototype and the rest, but the runtime keeps using
// these originals. Every function is captured here, at load time, never looked up again when it is called: a wrapper
// that read `subtle.importKey` at call time would hand the key bytes to whatever the game put there.
//
// This is defence in depth, not the boundary. The boundary is that a game Worker holds nothing that reaches beyond its
// own game (no shared bucket binding, keys derived for this game only), so even a runtime that leaked its whole env
// would only give the game's code what its creator already controls.
const subtle = crypto.subtle;
const encodeFn = TextEncoder.prototype.encode, decodeFn = TextDecoder.prototype.decode;
const enc = new TextEncoder(), dec = new TextDecoder();
const realFetch = globalThis.fetch, realAtob = globalThis.atob, realBtoa = globalThis.btoa;
const RealHeaders = globalThis.Headers, RealRequest = globalThis.Request, RealURL = globalThis.URL;
const RealURLSearchParams = globalThis.URLSearchParams, RealUint8Array = globalThis.Uint8Array;
const headersGet = RealHeaders.prototype.get, headersSet = RealHeaders.prototype.set;
const headersHas = RealHeaders.prototype.has, headersDelete = RealHeaders.prototype.delete;
const headersForEach = RealHeaders.prototype.forEach;
const spGet = RealURLSearchParams.prototype.get, spDelete = RealURLSearchParams.prototype.delete, spToString = RealURLSearchParams.prototype.toString;
const importKeyFn = subtle.importKey, signFn = subtle.sign, verifyFn = subtle.verify;
const parseFn = JSON.parse, stringifyFn = JSON.stringify;
const keysFn = Object.keys, createFn = Object.create, hasOwnFn = Object.prototype.hasOwnProperty, isArr = Array.isArray;
const apply = Reflect.apply;
const HEX = '0123456789abcdef';
let fetchClaimed = false;

const safeStringify = (v) => {
  if (v === null || typeof v !== 'object') {
    return typeof v === 'undefined' || typeof v === 'function' || typeof v === 'symbol' ? undefined : apply(stringifyFn, JSON, [v]);
  }
  if (isArr(v)) {
    let out = '[';
    for (let i = 0; i < v.length; i++) {
      const el = safeStringify(v[i]);
      out += (i ? ',' : '') + (el === undefined ? 'null' : el);
    }
    return out + ']';
  }
  const ks = apply(keysFn, Object, [v]);
  let out = '{', first = true;
  for (let i = 0; i < ks.length; i++) {
    const k = ks[i];
    const val = safeStringify(v[k]);
    if (val === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += apply(stringifyFn, JSON, [k]) + ':' + val;
  }
  return out + '}';
};

/** One-time claim of the pre-lockdown global fetch for game-worker.js's own platformFetch.
    Returns null on every subsequent call so user server/match modules cannot bypass MATCH_FETCH_LOCK. */
export function claimFetch() {
  if (fetchClaimed) return null;
  fetchClaimed = true;
  return (...a) => apply(realFetch, globalThis, a);
}

export function hexOf(buf) {
  const u = new RealUint8Array(buf);
  let out = '';
  for (let i = 0; i < u.length; i++) {
    const b = u[i];
    out += HEX[(b >>> 4) & 15] + HEX[b & 15];
  }
  return out;
}

const nullObj = (o) => {
  const out = apply(createFn, Object, [null]);
  if (o == null) return out;
  const ks = apply(keysFn, Object, [o]);
  for (let i = 0; i < ks.length; i++) out[ks[i]] = o[ks[i]];
  return out;
};

export const I = Object.freeze({
  encode: (s) => apply(encodeFn, enc, [s]),
  decode: (b) => apply(decodeFn, dec, [b]),
  importKey: (...a) => apply(importKeyFn, subtle, a),
  sign: (...a) => apply(signFn, subtle, a),
  verify: (...a) => apply(verifyFn, subtle, a),
  // Delegates to current globalThis.fetch so MATCH_FETCH_LOCK blocks I.fetch for user code too.
  fetch: (...a) => apply(globalThis.fetch, globalThis, a),
  // workerd built-ins refuse to run with the wrong `this`, so each one is called on the object it came from
  atob: (s) => apply(realAtob, globalThis, [s]), btoa: (s) => apply(realBtoa, globalThis, [s]),
  parse: (t) => apply(parseFn, JSON, [t]), stringify: safeStringify,
  hasOwn: (o, k) => o != null && apply(hasOwnFn, o, [k]),
  Headers: RealHeaders,
  Request: RealRequest,
  URL: RealURL,
  URLSearchParams: RealURLSearchParams,
  Uint8Array: RealUint8Array,
  hGet: (h, k) => apply(headersGet, h, [k]),
  hSet: (h, k, v) => apply(headersSet, h, [k, v]),
  hHas: (h, k) => apply(headersHas, h, [k]),
  hDel: (h, k) => apply(headersDelete, h, [k]),
  hEach: (h, fn) => apply(headersForEach, h, [fn]),
  spGet: (sp, k) => apply(spGet, sp, [k]),
  spDel: (sp, k) => apply(spDelete, sp, [k]),
  spStr: (sp) => apply(spToString, sp, []),
  hexOf,
  nullObj,
  /** A copy of an object's own properties on an object with no prototype. Reading a property the copy does not have
      gives undefined, instead of running a getter the game's code put on Object.prototype with `this` set to it. */
  own: nullObj,
});
