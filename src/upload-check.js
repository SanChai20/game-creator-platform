// What a precompressed upload holds. Engines ship their files compressed (Build/game.wasm.br, game.data.gz, Unity's
// older .unityweb), and a .br or .gz file is served with that Content-Encoding, so a browser hands the player what is
// inside. The first bytes inside are therefore checked like any other upload (src/web-only.js): a program compressed as
// game.data.br is refused like the program itself.
//
// Server only: it uses node:zlib (the Worker runs with nodejs_compat), because DecompressionStream has no Brotli and
// inflates a whole chunk at once. Here the input is fed in small slices and the decoder is stopped at the first bytes
// wanted, so a decompression bomb costs nothing. Plain JavaScript so node tests import it directly; the web app must
// not import this file (it imports src/web-only.js, which stays free of node modules).
import zlib from 'node:zlib';
import { parseAssetPath } from './asset-path.js';
import { computeInflate, computeNonWebUpload, hasLocalComputeWasm } from './compute-client.js';
import { nonWebContent } from './web-only.js';

/** How much of an upload's start the checks look at. */
export const UPLOAD_HEAD = 65536;

function inflateStartNodeFallback(input, encoding, { want = 512, whole = true, step = 256 } = {}) {
  return new Promise((done) => {
    const out = []; let n = 0, settled = false, d;
    const fin = (ended, error) => {
      if (settled) return; settled = true;
      try { d?.destroy(); } catch { /* already gone */ }
      const bytes = new Uint8Array(Math.min(n, want)); let at = 0;
      for (const c of out) { if (at >= bytes.length) break; const v = c.subarray(0, bytes.length - at); bytes.set(v, at); at += v.length; }
      done({ bytes, full: n >= want, ended, error });
    };
    try {
      const chunkSize = Math.max(1024, Math.min(65536, want));
      d = encoding === 'br' ? zlib.createBrotliDecompress({ chunkSize }) : zlib.createGunzip({ chunkSize });
    } catch (e) { fin(false, String(e?.message || e)); return; }
    d.on('data', (c) => { if (settled) return; out.push(c); n += c.length; if (n >= want) fin(false, null); });
    d.on('error', (e) => fin(false, String(e?.message || e) || 'invalid data'));
    d.on('end', () => fin(true, null));
    let i = 0;
    const next = () => {
      if (settled) return;
      if (i >= input.length) {
        if (whole) d.end(); else setTimeout(() => fin(false, null), 0);   // what came out so far is all there is to see
        return;
      }
      const slice = input.subarray(i, i + step); i += step;
      d.write(slice, next);
    };
    next();
  });
}

/**
 * Decompresses the start of a gzip or Brotli stream and stops after `want` bytes of output.
 *   bytes   what came out, at most `want` bytes (empty when nothing did)
 *   full    `want` bytes came out: there may be more
 *   ended   the stream ended cleanly inside `input`
 *   error   the data is not a valid stream of that kind (with `whole`, also when it stops short)
 * `whole`: `input` is the entire file, so the end of the input is the end of the stream.
 * @param {Uint8Array} input @param {'gzip' | 'br'} encoding
 * @param {{ want?: number, whole?: boolean, step?: number, compute?: any }} [o]
 * @returns {Promise<{ bytes: Uint8Array, full: boolean, ended: boolean, error: string | null }>}
 */
export async function inflateStart(input, encoding, { want = 512, whole = true, step = 256, compute = null } = {}) {
  if ((compute && typeof compute.fetch === 'function') || hasLocalComputeWasm()) {
    return computeInflate(compute, input, encoding, { want, whole, step });
  }
  return inflateStartNodeFallback(input, encoding, { want, whole, step });
}

/**
 * The text of a precompressed text file (game.js.br, index.html.gz), for the static checks. null when the data is not
 * valid, or when it decompresses to more than `cap` bytes.
 * @param {Uint8Array} bytes @param {'gzip' | 'br'} encoding @param {number} cap @param {{ compute?: any }} [o] @returns {Promise<string | null>}
 */
export async function inflateText(bytes, encoding, cap, o = {}) {
  const compute = o && typeof o === 'object' ? o.compute || null : null;
  const r = await inflateStart(bytes, encoding, { want: cap + 1, whole: true, step: 16384, compute });
  if (r.error || r.bytes.length > cap) return null;
  return new TextDecoder().decode(r.bytes);
}

/**
 * nonWebContent for an upload, plus what a compressed file holds. `head` is the start of the file (UPLOAD_HEAD bytes
 * are plenty) and `whole` says that it is all of it.
 *   .gz, and gzip under .unityweb   the first bytes inside are checked under the name without the compression, so
 *                                   malware.exe compressed as game.data.gz is refused, and so is gzip inside gzip;
 *   .br                             must be Brotli data (it is served with Content-Encoding: br), and what is inside
 *                                   is checked the same way;
 *   .unityweb that is not gzip      Unity 2019 and older also wrote Brotli under this name: when it decodes as
 *                                   Brotli, what is inside is checked.
 * A stream whose start decompresses to nothing (padding in front of the data) cannot be checked and is refused.
 * @param {Uint8Array} head @param {string} path @param {boolean | { whole?: boolean, compute?: any }} [wholeOrOpts] @param {{ compute?: any }} [maybeOpts] @returns {Promise<string | null>}
 */
export async function nonWebUpload(head, path, wholeOrOpts = head.length < UPLOAD_HEAD, maybeOpts = {}) {
  let whole = head.length < UPLOAD_HEAD;
  let compute = null;
  if (typeof wholeOrOpts === 'boolean') {
    whole = wholeOrOpts;
    compute = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts.compute || null : null;
  } else if (wholeOrOpts && typeof wholeOrOpts === 'object') {
    whole = wholeOrOpts.whole !== undefined ? Boolean(wholeOrOpts.whole) : head.length < UPLOAD_HEAD;
    compute = wholeOrOpts.compute || null;
  }
  const what = nonWebContent(head, path);
  if (what) return what;
  const asset = parseAssetPath(path);
  // gzip gets here only under a name that says so (.gz, .unityweb): nonWebContent refuses it anywhere else
  const gzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
  const guess = !gzip && !asset.encoding && asset.ext === 'unityweb';
  if (!gzip && asset.encoding !== 'br' && !guess) return null;
  if ((compute && typeof compute.fetch === 'function') || hasLocalComputeWasm()) {
    return computeNonWebUpload(compute, head, path, whole);
  }
  const name = gzip ? 'gzip' : 'Brotli';
  const r = await inflateStart(head, gzip ? 'gzip' : 'br', { want: 512, whole, compute });
  if (guess && (r.error || !r.bytes.length)) return null;   // not Brotli: the file as it is was checked above
  if (!r.bytes.length) {
    if (r.error) return gzip ? 'gzip data that cannot be decompressed' : 'not Brotli data, though its name ends in .br (it would be served as Brotli-compressed and fail to load)';
    if (!r.ended) return `${name} data whose first ${Math.max(1, Math.round(head.length / 1024))} KB decompress to nothing, so what it holds cannot be checked`;
    return null;   // an empty file, compressed
  }
  const inner = nonWebContent(r.bytes, `inner.${asset.ext === 'unityweb' || !asset.ext ? 'data' : asset.ext}`);
  return inner ? `${inner}, compressed with ${name}` : null;
}
