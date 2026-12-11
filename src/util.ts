import { ALLOWED, TEXT as TEXT_EXT, cleanAssetPath, parseAssetPath } from './asset-path.js';
const enc = new TextEncoder();

export const now = () => Date.now();
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayOf(Date.parse(day + 'T00:00:00Z') + n * 86400000);

const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
export function rid(len = 12): string {
  const b = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHA[b[i] % ALPHA.length];
  return s;
}
export function token(bytes = 32): string { return b64u(crypto.getRandomValues(new Uint8Array(bytes))); }

export function b64u(buf: ArrayBuffer | Uint8Array): string {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}
export function b64(buf: ArrayBuffer | Uint8Array): string {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
export const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
}
export async function hmacHex(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export function parseJson<T>(s: string | null | undefined, fallback: T): T { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }
/** £12.34 for 1234 pence: GBP is the only business currency (src/money.ts). */
export { gbp } from './money';

// File types, transfer encodings and the path rules live in src/asset-path.js, shared with the game runtime and tests.
export const extOf = (path: string) => (path.match(/\.([a-z0-9_]+)$/i)?.[1] || '').toLowerCase();
/** The Content-Type of the logical file: application/wasm for Build/game.wasm.br. */
export const typeOf = (path: string) => parseAssetPath(path).type;
/** "br" or "gzip" for a precompressed file, else null. */
export const encodingOf = (path: string) => parseAssetPath(path).encoding;
export const isText = (path: string) => { const a = parseAssetPath(path); return !a.encoding && TEXT_EXT.has(a.ext); };
/** The extension of what a file holds once the browser has it: "js" for game.js and for game.js.br. */
export const kindOfText = (path: string) => parseAssetPath(path).ext;
export const ALLOWED_EXT = [...ALLOWED];

/** Normalises a bundle path; returns null if it is not allowed. */
export const cleanPath = (p: string): string | null => cleanAssetPath(p);

/**
 * A request body read up to `max` bytes, or null when it is larger. A declared Content-Length over the limit is refused
 * before anything is read, and a body sent without one (chunked) is read only until it passes the limit, so no caller
 * holds more than `max` bytes in memory whatever the client sends.
 */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') || 0);
  if (declared > max) { req.body?.cancel().catch(() => {}); return null; }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}
