// What a game file is, from its path: the logical extension under an optional transfer encoding (`.br`, `.gz`), the
// Content-Type it is served with, and whether the platform takes it at all. One place for the upload rules, the
// static checks and the game runtime (src/runtime/game-worker.js keeps a copy of TYPES; tests/asset-path.mjs checks
// that the two agree). Plain JavaScript so the Worker, scripts and node tests share it.
//
// Engine exports name their files in ways a plain web page never does: Unity ships `Build/game.wasm.br`, Defold
// `archive/game.arcd0`, Cocos Creator `.cconb`, RPG Maker `.png_`. A file is taken when its logical extension is in
// one of the groups below; the content checks (src/web-only.js) still refuse programs, installers and archives
// whatever a file is called.

/** The Content-Type of each logical extension. Extensions without an entry here but in ALLOWED are served as
    application/octet-stream, which is what every engine loader expects for its own binary formats. */
export const TYPES = {
  html: 'text/html', htm: 'text/html', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', css: 'text/css',
  json: 'application/json', webmanifest: 'application/manifest+json', importmap: 'application/importmap+json', map: 'application/json',
  txt: 'text/plain', md: 'text/markdown', xml: 'application/xml', csv: 'text/csv', ini: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml',
  ron: 'text/plain', toml: 'text/plain', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', ico: 'image/x-icon',
  bmp: 'image/bmp', ktx: 'image/ktx', ktx2: 'image/ktx2', exr: 'image/x-exr',
  wasm: 'application/wasm', glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', mtl: 'model/mtl', stl: 'model/stl',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  flac: 'audio/flac', caf: 'audio/x-caf', mp4: 'video/mp4', webm: 'video/webm',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  wgsl: 'text/plain', glsl: 'text/plain', vert: 'text/plain', frag: 'text/plain', vs: 'text/plain', fs: 'text/plain',
};

/** The logical extensions a game may ship, by group (the design: docs/engine-exports.md). */
export const GROUPS = {
  web: ['html', 'htm', 'js', 'mjs', 'cjs', 'css', 'json', 'webmanifest', 'importmap', 'map', 'txt', 'md', 'xml', 'csv', 'ini', 'yaml', 'yml', 'ron', 'toml', 'svg'],
  binary: ['wasm', 'data', 'pck', 'bin', 'mem', 'unityweb', 'bundle', 'catalog', 'hash', 'asset', 'pak', 'dat', 'unx', 'ccon', 'cconb', 'arcd', 'arci', 'dmanifest', 'projectc', 'der', 'meta'],
  models: ['glb', 'gltf', 'obj', 'mtl', 'fbx', 'stl', 'ply', 'vox', 'lmat', 'lm', 'ls', 'lh', 'lani', 'lav', 'ltc', 'sk', 'atlas', 'skel', 'plist', 'fnt', 'dbbin', 'dbmv', 'effect', 'pmtl', 'exml', 'tmx', 'tmj', 'tsx', 'efkefc'],
  images: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'ico', 'bmp', 'ktx', 'ktx2', 'basis', 'dds', 'hdr', 'exr', 'astc', 'pvr', 'pkm', 'etc'],
  media: ['mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'aac', 'flac', 'caf', 'mp4', 'webm', 'woff', 'woff2', 'ttf', 'otf'],
  rpgmaker: ['png_', 'ogg_', 'm4a_', 'rpgmvp', 'rpgmvo', 'rpgmvm'],
  shaders: ['wgsl', 'glsl', 'vert', 'frag', 'vs', 'fs'],
};
export const ALLOWED = new Set(Object.values(GROUPS).flat());

/** Text files: read by the static checks, editable with upload_files edits, merged line by line. */
export const TEXT = new Set(['html', 'htm', 'js', 'mjs', 'cjs', 'css', 'json', 'webmanifest', 'importmap', 'map', 'txt', 'md', 'xml', 'csv', 'ini', 'yaml', 'yml', 'ron', 'toml', 'svg', 'wgsl', 'glsl']);

// Defold numbers its archive parts: game.arcd0, game.arci0, game.dmanifest0 …
const NUMBERED = /^(arcd|arci|dmanifest|projectc|der)\d+$/;
const lastExt = (name) => (name.match(/\.([a-z0-9_]+)$/i)?.[1] || '').toLowerCase();

/**
 * The parts of a game file's path that decide how it is taken and served.
 *   ext       the logical extension ("wasm" for Build/game.wasm.br, "arcd" for archive/game.arcd0)
 *   encoding  "br" or "gzip" for a precompressed file (served with that Content-Encoding), else null
 *   type      the Content-Type of the logical file
 *   allowed   whether the platform takes the file
 * @param {string} path
 * @returns {{ ext: string, encoding: 'br' | 'gzip' | null, type: string, allowed: boolean }}
 */
export function parseAssetPath(path) {
  let name = String(path || '').split('/').pop() || '';
  let encoding = null;
  const outer = lastExt(name);
  if (outer === 'br' || outer === 'gz') {
    encoding = outer === 'br' ? 'br' : 'gzip';
    name = name.slice(0, -(outer.length + 1));
  }
  let ext = lastExt(name);
  if (NUMBERED.test(ext)) ext = ext.replace(/\d+$/, '');
  // a compressed file must say what it holds (game.wasm.br, not game.br), and is never compressed twice
  const allowed = !!ext && ALLOWED.has(ext) && !(encoding && (ext === 'br' || ext === 'gz'));
  return { ext, encoding, type: TYPES[ext] || (allowed ? 'application/octet-stream' : ''), allowed };
}

// Folders and files that operating systems and tools leave in an export, never part of the game.
const JUNK = /^(?:__MACOSX|thumbs\.db|desktop\.ini)$/i;
// Letters and digits in any script, combining marks, and the punctuation file names commonly use. Not allowed: control
// characters, and the characters that mean something in a URL or a shell (? # % \ " < > | * : ;).
const SAFE = /^[\p{L}\p{N}\p{M}._\-/@+ ()[\]~,!'&=$^{}]+$/u;
export const MAX_PATH = 260;

/** Normalises a bundle path; returns null if it is not allowed. */
export function cleanAssetPath(p) {
  p = String(p || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').normalize('NFC');
  if (!p || p.length > MAX_PATH || p.endsWith('/')) return null;
  if (p.split('/').some((s) => !s || s === '.' || s === '..' || s.startsWith('.') || s.trim() !== s || JUNK.test(s))) return null;
  if (!SAFE.test(p)) return null;
  if (!parseAssetPath(p).allowed) return null;
  return p;
}
