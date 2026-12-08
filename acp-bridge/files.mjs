// Reading the agent's folder for the console's file viewer.
//
// The agent may run on another computer than the one the creator is looking from, so a file it names in a message
// ("docs/art/07-battle-frame.png") is out of reach there. A page asks this bridge for it instead:
//   view → bridge   { type: 'read_file', id, path }                 a file or a folder, relative to the agent's folder
//   bridge → view   { type: 'file_result', id, ok: true, file }      sent only to the page that asked
//                   { type: 'file_result', id, ok: false, code, error }   code: bad_path | gone | outside | missing |
//                                                                  not_file | too_big | read
// `file` is one of
//   { kind: 'image' | 'audio', path, name, size, mtime, mime, data }  data: the bytes, base64
//   { kind: 'text', path, name, size, mtime, text, truncated }
//   { kind: 'binary', path, name, size, mtime }                       not shown, only described
//   { kind: 'dir', path, name, entries: [{ name, dir, size }], more }
// `path` is relative to the folder, with "/" between parts ("" is the folder itself).
//
// Only what is inside the folder is read: the path is resolved against it, symbolic links are followed to where they
// really point, and anything that ends up outside is refused. Nothing is ever written. A page can read what the agent
// itself can read in this folder, and no more; the bridge's own files (~/.hearthcade) are never inside a game's folder.
import { realpath, stat, open, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, basename, win32, posix } from 'node:path';

export const MAX_MEDIA = 8 * 1024 * 1024;     // an image or a sound, whole
export const MAX_TEXT = 512 * 1024;           // a text file shows this much, then says it goes on
export const MAX_ENTRIES = 500;               // a folder lists this many
const FIND_LIMIT = 20000, FIND_DEPTH = 8;     // a search for a file named without its folder looks at this much
const SKIP = new Set(['.git', 'node_modules', '.hg', '.svn']);
const SENSITIVE_NAME = /^(?:id_[^/]+|authorized_keys|known_hosts|credentials(?:\.[^/]+)?|secrets?(?:\.[^/]+)?)$/i;
const SENSITIVE_EXT = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;
const SENSITIVE_WORD = /secret|credential|password/i;

/** Whether a workspace-relative path names a hidden segment, trailing-dot segment, or key/secret file. */
export function isSensitivePath(raw) {
  const p = String(raw || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
  if (!p || p.length > 400 || p.startsWith('/') || /^[a-z]:/i.test(p) || /[\u0000-\u001f]/.test(p)) return true;
  const parts = p.split('/').filter(Boolean);
  if (!parts.length) return true;
  for (const rawPart of parts) {
    if (rawPart === '..' || rawPart.startsWith('.') || /[.\s]$/.test(rawPart)) return true;
    const part = rawPart.replace(/[.\s]+$/, '');
    if (!part || SENSITIVE_NAME.test(part) || SENSITIVE_EXT.test(part)) return true;
  }
  const clean = parts.map((s) => s.replace(/[.\s]+$/, '')).join('/');
  return SENSITIVE_WORD.test(clean);
}
const IMAGE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml' };
const AUDIO = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', weba: 'audio/webm' };
const BINARY = /^(zip|7z|rar|gz|tgz|tar|exe|dll|so|dylib|bin|wasm|pdf|psd|blend|fbx|glb|gltf|mp4|mov|webm|avi|mkv|ttf|otf|woff2?|class|jar|pyc|o|a|lib|pak|unitypackage|asset|uasset)$/i;

const fail = (error, code) => Object.assign(new Error(error), { shown: true, why: code });
const inside = (root, p) => { const r = relative(root, p); return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r)); };
const slashed = (root, p) => relative(root, p).split(sep).join('/');

/** The path a page asked for, as the folder's own path: "a/b.png", "./a\\b.png", "F:\\game\\a\\b.png", "/game/a/b.png". */
export function wanted(root, path, platform = process.platform) {
  let p = String(path ?? '').trim().replace(/^file:\/\//i, '');
  if (p.length > 1024 || /[\0\r\n]/.test(p)) throw fail('That is not a file path.', 'bad_path');
  // an agent on Windows may write either slash; elsewhere a backslash is a character of a name
  if (platform === 'win32') p = p.replace(/\//g, '\\');
  const abs = platform === 'win32' ? win32.isAbsolute(p) : posix.isAbsolute(p);
  return abs ? resolve(p) : resolve(root, p || '.');
}

/** Looks for a file the agent named by a part of its path ("07-battle-frame.png", "art/07-battle-frame.png") in the folder. */
async function find(root, tail) {
  const want = tail.replace(/\\/g, '/').replace(/^\.?\/+/, '').toLowerCase();
  if (!want || want.includes('..')) return null;
  let seen = 0;
  const queue = [[root, 0]];
  while (queue.length) {
    const [dir, depth] = queue.shift();
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      if (++seen > FIND_LIMIT) return null;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.') && depth < FIND_DEPTH) queue.push([p, depth + 1]); continue; }
      const r = slashed(root, p).toLowerCase();
      if (r === want || r.endsWith('/' + want)) return p;
    }
  }
  return null;
}

/** Reads `path` in the folder `cwd` for a page. Throws an Error with a message for the creator when it cannot. */
export async function readFolderFile(cwd, path, o = {}) {
  const platform = o.platform || process.platform;
  const forPluginUi = o.forPluginUi === true;
  if (forPluginUi && String(path ?? '').trim() && isSensitivePath(path)) throw fail('Hidden files and keys cannot be read.', 'forbidden');
  let root;
  try { root = await realpath(cwd); } catch { throw fail('The agent\'s folder is not there any more.', 'gone'); }
  let at = wanted(root, path, platform);
  // the folder as it was given (a link to it, another spelling of a drive) is the folder too
  const given = resolve(cwd);
  if (!inside(root, at) && inside(given, at)) at = join(root, relative(given, at));
  if (!inside(root, at)) throw fail('Only files in the agent\'s folder can be opened here.', 'outside');
  let real;
  try { real = await realpath(at); } catch {
    // not where it was said to be: the agent may have named it without its folder
    const rel = String(path ?? '').trim();
    const hit = !isAbsolute(rel) && !win32.isAbsolute(rel) ? await find(root, rel) : null;
    if (!hit) throw fail('There is no such file in the agent\'s folder.', 'missing');
    real = await realpath(hit);
  }
  if (!inside(root, real)) throw fail('That file is outside the agent\'s folder (a link points out of it).', 'outside');
  const st = await stat(real);
  const rel = slashed(root, real), name = rel ? basename(real) : basename(root) || root;
  if (forPluginUi && rel && isSensitivePath(rel)) throw fail('Hidden files and keys cannot be read.', 'forbidden');
  if (st.isDirectory()) {
    const list = await readdir(real, { withFileTypes: true });
    const entries = [];
    for (const e of list) {
      if (e.name === '.git') continue;
      if (forPluginUi && (e.name.startsWith('.') || isSensitivePath(rel ? rel + '/' + e.name : e.name))) continue;
      let dir = e.isDirectory(), size = 0;
      if (e.isSymbolicLink() || (!dir && !e.isFile())) { try { const s = await stat(join(real, e.name)); dir = s.isDirectory(); size = s.size; } catch { continue; } }
      else if (!dir) { try { size = (await stat(join(real, e.name))).size; } catch { continue; } }
      entries.push({ name: e.name, dir, size });
    }
    entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }) : a.dir ? -1 : 1));
    return { kind: 'dir', path: rel, name, entries: entries.slice(0, MAX_ENTRIES), more: Math.max(0, entries.length - MAX_ENTRIES) };
  }
  if (!st.isFile()) throw fail('That is not a file.', 'not_file');
  const ext = (name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  const head = { path: rel, name, size: st.size, mtime: st.mtimeMs };
  const media = IMAGE[ext] ? ['image', IMAGE[ext]] : AUDIO[ext] ? ['audio', AUDIO[ext]] : null;
  if (media) {
    if (st.size > MAX_MEDIA) throw fail(`That file is ${(st.size / 1048576).toFixed(1)} MB, more than the ${MAX_MEDIA / 1048576} MB the viewer shows.`, 'too_big');
    const data = await readSome(real, st.size);
    return { kind: media[0], ...head, mime: media[1], data: data.toString('base64') };
  }
  if (BINARY.test(ext)) return { kind: 'binary', ...head };
  const buf = await readSome(real, Math.min(st.size, MAX_TEXT));
  // a NUL byte near the start: not text
  if (buf.subarray(0, 8192).includes(0)) return { kind: 'binary', ...head };
  let text = buf.toString('utf8');
  if (st.size > MAX_TEXT) text = text.replace(/\uFFFD$/, '');   // a character cut in two at the end
  return { kind: 'text', ...head, text, truncated: st.size > MAX_TEXT };
}

async function readSome(file, n) {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) { const { bytesRead } = await fh.read(buf, got, n - got, got); if (!bytesRead) break; got += bytesRead; }
    return buf.subarray(0, got);
  } finally { await fh.close(); }
}

const MAX_READ_CONCURRENCY = 4, MAX_READ_QUEUE = 16;
let activeReads = 0;
const readWaiters = [];
function acquireRead() {
  if (activeReads < MAX_READ_CONCURRENCY) { activeReads++; return Promise.resolve(true); }
  if (readWaiters.length >= MAX_READ_QUEUE) return Promise.resolve(false);
  return new Promise((ok) => readWaiters.push(ok));
}
function releaseRead() {
  const next = readWaiters.shift();
  if (next) next(true);
  else activeReads = Math.max(0, activeReads - 1);
}

/** Answers a page's read_file: `send` gets the file_result for that page alone. */
export async function answerReadFile(cwd, m, send, o) {
  const id = m.id ?? null, to = m.from;
  if (!(await acquireRead())) {
    send({ type: 'file_result', to, id, ok: false, code: 'busy', error: 'Too many file requests at once.' });
    return;
  }
  try {
    const file = await readFolderFile(cwd, m.path, { ...(o || {}), forPluginUi: m.pluginUi === true });
    send({ type: 'file_result', to, id, ok: true, file });
  } catch (e) {
    send({ type: 'file_result', to, id, ok: false, code: e?.shown ? e.why : 'read', error: e?.shown ? e.message : `Could not read that file: ${e?.code || e?.message || e}` });
  } finally {
    releaseRead();
  }
}
