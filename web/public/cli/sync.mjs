#!/usr/bin/env node
// HearthCade folder sync: uploads a game folder (an engine's web export, a build directory) to a project's workspace,
// sending only the files that changed. No dependencies; Node 18 or newer.
//
//   node sync.mjs <folder> <upload-url> [--clean]
//
// <upload-url> is the base URL from create_upload_url (https://…/api/upload/<token>). --clean deletes workspace files
// the folder does not have (gcp.json is always kept). Large files are streamed, never held whole in memory.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { Readable } from 'node:stream';

const args = process.argv.slice(2).filter((a) => a !== '--');
const clean = args.includes('--clean');
const [folder, base] = args.filter((a) => !a.startsWith('--'));
if (!folder || !base) { console.error('Usage: node sync.mjs <folder> <upload-url> [--clean]'); process.exit(2); }

// Left out of every upload: version control, OS and editor leftovers, debug symbols.
const SKIP = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i;

async function walk(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name), rel = relative(folder, full).split(sep).join('/');
    if (SKIP.test(rel)) continue;
    if (e.isDirectory()) await walk(full, out);
    else if (e.isFile()) out.push({ full, path: rel });
  }
  return out;
}
const shaOf = (file) => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(file).on('data', (d) => h.update(d)).on('error', no).on('end', () => ok(h.digest('hex'))); });

async function call(url, init) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, init).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    if (r.ok) return r.json();
    const body = await r.text();
    if (attempt < 3 && (r.status === 0 || (r.status === 409 && !/stale_plan/.test(body)) || r.status >= 500) && !init?.body?.pipe && !(init?.body instanceof ReadableStream)) { await new Promise((w) => setTimeout(w, 1000 * 2 ** attempt)); continue; }
    // the upload URL is a key to the project until it expires: it is never printed (a CI log is read by many)
    throw new Error(`${init?.method || 'GET'} ${url.split('?')[0].replace(/\/api\/upload\/[^/]+/, '/api/upload/…')} failed (${r.status}): ${body.slice(0, 400)}`);
  }
}

const local = await walk(folder);
if (!local.length) { console.error(`No files in ${folder}.`); process.exit(1); }
const files = [];
for (const f of local) files.push({ path: f.path, size: (await stat(f.full)).size, sha: await shaOf(f.full), full: f.full });
const manifest = files.map(({ path, size, sha }) => ({ path, size, sha }));
const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const plan = await call(`${base}/plan`, json({ files: manifest, clean }));
for (const r of plan.rejected || []) console.error(`refused  ${r.path}: ${r.reason}`);
console.log(`${files.length} files: ${plan.upload.length} to upload (${(plan.bytes_to_upload / 1048576).toFixed(1)} MB), ${plan.skip.length} unchanged, ${plan.delete.length} to delete.`);

// the server stores names composed (NFC); a Mac's file system hands them out decomposed, so a file is found either way
const byPath = new Map(files.flatMap((f) => [[f.path.normalize('NFC'), f], [f.path, f]]));
const queue = [...plan.upload];
let done = 0;
async function worker() {
  for (let path; (path = queue.shift());) {
    const f = byPath.get(path) || byPath.get(String(path).normalize('NFC'));
    if (!f) { console.error(`skipped  ${path}: the server asked for a file this folder does not have`); continue; }
    const url = `${base}?path=${encodeURIComponent(path)}&sha=${f.sha}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await call(url, { method: 'PUT', headers: { 'content-length': String(f.size) }, body: Readable.toWeb(createReadStream(f.full)), duplex: 'half' });
        break;
      } catch (e) { if (attempt >= 2) throw e; await new Promise((w) => setTimeout(w, 1500 * 2 ** attempt)); }
    }
    console.log(`[${++done}/${plan.upload.length}] ${path}`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, Math.min(plan.max_concurrency || 4, queue.length)) }, worker));

const end = await call(`${base}/commit`, json({ files: manifest, clean }));
if (end.removed?.length) console.log(`deleted  ${end.removed.join(', ')}`);
if (!end.complete) { console.error(`Not complete: missing ${end.missing.join(', ') || '-'}; differs ${end.differs.join(', ') || '-'}`); process.exit(1); }
console.log(`Done. ${end.next || ''}`);
