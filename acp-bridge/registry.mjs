// The agents the workbench runs: exactly those of the official ACP Registry (https://github.com/agentclientprotocol/registry),
// the list Zed and JetBrains offer. The bridge reads the live list from the site (/acp/registry.json, which follows the
// registry) and falls back to the copy it ships with (registry.json). Each agent starts the way the registry says: an
// npm package through npx, a Python package through uvx, or a binary for this platform that the bridge downloads,
// checks against the registry's SHA-256 and unpacks under ~/.hearthcade/agents/<id>/<version>/.
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, chmodSync, renameSync, createWriteStream, createReadStream, realpathSync, symlinkSync, readdirSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join, dirname, resolve, sep, basename, relative } from 'node:path';
import { hcHome } from './store.mjs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as zlib from 'node:zlib';
const { createInflateRaw } = zlib;
import { open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Names the bridge took before it followed the registry's ids ("hearthcade-acp claude" still works). */
export const ALIASES = { claude: 'claude-acp', codex: 'codex-acp', copilot: 'github-copilot-cli', qwen: 'qwen-code', kimi: 'kimi-code', vibe: 'mistral-vibe', droid: 'factory-droid', amp: 'amp-acp', grok: 'grok-build', codebuddy: 'codebuddy-code', minimax: 'minimax-code', minion: 'minion-code', muse: 'muse-code' };

export function bundledRegistry(file = process.env.HEARTHCADE_ACP_AGENTS || join(HERE, 'registry.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).agents;
}

/** The live registry from the site, or the bundled copy when it cannot be read. */
export async function loadRegistry(server, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  if (process.env.HEARTHCADE_ACP_AGENTS) return bundledRegistry();
  try {
    const r = await fetchImpl(`${server}/acp/registry.json`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) { const j = await r.json(); if (Array.isArray(j.agents) && j.agents.length) return j.agents; }
  } catch { /* offline or an older site: the bundled copy */ }
  return bundledRegistry();
}

export function findAgent(list, id) {
  const want = String(id || '').toLowerCase();
  return list.find((a) => a.id === want) || list.find((a) => a.id === ALIASES[want]) || null;
}

/** This computer as the registry names platforms: darwin-aarch64, linux-x86_64-musl, windows-x86_64, … */
export function platformKey(platform = process.platform, arch = process.arch, musl = isMusl(platform)) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : platform;
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch;
  return `${os}-${cpu}${os === 'linux' && musl ? '-musl' : ''}`;
}
function isMusl(platform) {
  if (platform !== 'linux') return false;
  try { if (process.report.getReport().header.glibcVersionRuntime) return false; } catch { /* look at the files */ }
  // no glibc reported: musl when its loader is there (Alpine), else assume glibc (P-08)
  try { return ['/lib', '/usr/lib'].some((d) => existsSync(d) && readdirSafe(d).some((f) => /^ld-musl-/.test(f))) || existsSync('/etc/alpine-release'); } catch { return false; }
}
function readdirSafe(d) { try { return readdirSync(d); } catch { return []; } }

/**
 * How an agent starts on this computer: { kind: 'npx' | 'uvx', command, args, env } or { kind: 'binary', … } with the
 * download, or { error } when the registry has nothing for this platform. npx comes first (the bridge itself runs on
 * Node), then this platform's binary, then uvx (which needs uv installed).
 */
export function launchPlan(entry, { platform = process.platform, arch = process.arch, musl } = {}) {
  const d = entry?.distribution || {};
  if (entry?.launch) {   // a test catalog: a command as it is
    const l = entry.launch;
    return { kind: 'bin', command: l.bin, args: [...(l.args || [])], env: {} };
  }
  if (d.npx?.package) return { kind: 'npx', command: 'npx', args: ['-y', d.npx.package, ...(d.npx.args || [])], env: d.npx.env || {} };
  const key = platformKey(platform, arch, musl);
  const bins = d.binary || {};
  // a musl Linux takes the glibc build when there is no musl one
  const b = bins[key] || bins[key.replace(/-musl$/, '')];
  if (b?.archive && b.cmd) return { kind: 'binary', url: b.archive, sha256: b.sha256 || null, cmd: b.cmd, args: [...(b.args || [])], env: b.env || {}, platform: key };
  if (d.uvx?.package) return { kind: 'uvx', command: 'uvx', args: [d.uvx.package, ...(d.uvx.args || [])], env: d.uvx.env || {} };
  const has = Object.keys(bins);
  return { error: has.length ? `${entry.name} has no build for this computer (${key}). It is available for: ${has.join(', ')}.` : `${entry.name} has no way to start in the registry.` };
}

// ----- binaries --------------------------------------------------------------------------------------------------------
export const agentsHome = () => process.env.HEARTHCADE_AGENTS_DIR || join(hcHome(), 'agents');

/**
 * Downloads, checks and unpacks a binary agent once per version; returns { command, args, env }. onProgress({ bytes,
 * total }) follows the download.
 */
const DOWNLOAD_MAX = 2 * 1024 ** 3, DOWNLOAD_IDLE_MS = 120_000, MAX_REDIRECTS = 5;
const MAX_CD_SIZE = 16 * 1024 * 1024, MAX_ZIP_ENTRIES = 20_000;
/** A path inside a folder, links followed (a link in an archive could point anywhere). */
const within = (root, p) => { try { const r = realpathSync(root), x = realpathSync(p); return x === r || x.startsWith(r + sep); } catch { return false; } };
function assertSafeAncestors(realRoot, relPath, name) {
  let cur = realRoot;
  for (const seg of relPath.split(/[\\/]/).filter(Boolean)) {
    cur = join(cur, seg);
    let st;
    try { st = lstatSync(cur); } catch (e) { if (e?.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) throw new Error(`The archive has a link outside its folder: ${name}`);
  }
}
/** The download, following redirects one by one so each hop is checked to be https (S-02). */
async function getHttps(fetchImpl, url, name, signal) {
  let at = url;
  for (let hop = 0; ; hop++) {
    let u; try { u = new URL(at); } catch { u = null; }
    if (!u || u.protocol !== 'https:') throw new Error(`${name}'s download ${hop ? 'was redirected to' : 'is'} an address that is not https. Nothing was downloaded.`);
    const r = await fetchImpl(u.href, { redirect: 'manual', signal });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      if (hop >= MAX_REDIRECTS) throw new Error(`${name}'s download was redirected too many times.`);
      at = new URL(r.headers.get('location'), u).href; try { await r.body?.cancel(); } catch { /* fine */ }
      continue;
    }
    return r;
  }
}
export async function installBinary(entry, plan, { home = agentsHome(), fetchImpl = fetch, onProgress = () => {}, allowUnverified = process.env.HEARTHCADE_ALLOW_UNVERIFIED_AGENTS === '1' } = {}) {
  const dir = join(home, safe(entry.id), safe(entry.version || 'current'), safe(plan.platform || 'any'));
  const command = resolve(dir, plan.cmd);
  if (!command.startsWith(dir + sep)) throw new Error(`The registry's command for ${entry.name} points outside its folder.`);
  if (!existsSync(join(dir, '.installed'))) {
    let from; try { from = new URL(plan.url); } catch { from = null; }
    if (!from || from.protocol !== 'https:') throw new Error(`${entry.name}'s download is not an https address. Nothing was downloaded.`);
    if (!allowUnverified && (!plan.sha256 || !/^[a-f0-9]{64}$/i.test(String(plan.sha256)))) {
      throw new Error(`${entry.name}'s download has no valid SHA-256 checksum in the registry. Nothing was downloaded.`);
    }
    // a download that stops sending for two minutes, or grows past 2 GB, is given up
    const ac = new AbortController();
    let idle = null; const poke = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(new Error('the download stopped for 2 minutes')), DOWNLOAD_IDLE_MS); idle.unref?.(); };
    // a folder of this run's own: two agents started at once (from the console) never unpack into each other's
    const tmp = `${dir}.part-${process.pid}-${randomBytes(4).toString('hex')}`;
    mkdirSync(tmp, { recursive: true });
    try {
      let r;
      poke();
      try { r = await getHttps(fetchImpl, plan.url, entry.name, ac.signal); }
      catch (e) { clearTimeout(idle); if (/not https|redirected/.test(String(e?.message))) throw e; throw new Error(`Could not download ${entry.name} from ${plan.url}: ${e?.cause?.code || e?.cause?.message || e?.message || e}. Check the internet connection (and any proxy) on this computer.`); }
      if (!r.ok || !r.body) throw new Error(`Could not download ${entry.name} (${r.status}) from ${plan.url}`);
      const total = Number(r.headers.get('content-length')) || null;
      // written to disk as it arrives (an agent can be hundreds of megabytes), hashed on the way
      const file = join(tmp, '.download'), out = createWriteStream(file), hash = createHash('sha256');
      let bytes = 0, last = 0;
      try {
        for await (const chunk of r.body) {
          poke();
          const b = Buffer.from(chunk); hash.update(b); bytes += b.length;
          if (bytes > DOWNLOAD_MAX) throw new Error(`${entry.name}'s download is larger than 2 GB. Nothing was run.`);
          if (!out.write(b)) await once(out, 'drain');
          if (Date.now() - last > 300) { last = Date.now(); onProgress({ bytes, total }); }
        }
      } finally { clearTimeout(idle); out.end(); await once(out, 'close').catch(() => {}); }
      onProgress({ bytes, total: total || bytes });
      const digest = hash.digest('hex');
      // the registry's checksum when it gives one (some entries have none: those are trusted as their https source is)
      if (plan.sha256 && digest !== plan.sha256.toLowerCase()) throw new Error(`The download of ${entry.name} does not match the registry's checksum (got ${digest.slice(0, 12)}…). Nothing was run.`);
      const name = basename(from.pathname).toLowerCase();
      if (name.endsWith('.zip')) await unzip(file, tmp);   // streamed from the file: never the whole archive in memory
      else if (/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar)$/.test(name)) await untar(file, tmp);
      else { const target = resolve(tmp, plan.cmd); mkdirSync(dirname(target), { recursive: true }); renameSync(file, target); }
      rmSync(file, { force: true });
      const cmd = resolve(tmp, plan.cmd);
      if (!existsSync(cmd)) throw new Error(`${entry.name}'s download has no ${plan.cmd}.`);
      // the command, links followed, is still inside what was unpacked (S-02)
      if (!within(tmp, cmd)) throw new Error(`The registry's command for ${entry.name} points outside its folder.`);
      if (process.platform !== 'win32') try { chmodSync(cmd, 0o755); } catch { /* not ours */ }
      writeFileSync(join(tmp, '.installed'), JSON.stringify({ url: plan.url, sha256: digest, at: new Date().toISOString() }));
      // another run finished first: its copy is kept, this one goes
      // a half-made folder in the way (a run that was killed) is moved aside first, never deleted in place: another run
      // may be finishing its own copy there right now (B-12)
      mkdirSync(dirname(dir), { recursive: true });
      for (let i = 0; i < 3 && !existsSync(join(dir, '.installed')); i++) {
        try { renameSync(tmp, dir); break; } catch (e) {
          if (existsSync(join(dir, '.installed'))) break;
          if (!existsSync(dir)) { if (i === 2) throw e; continue; }
          const aside = `${dir}.old-${process.pid}-${randomBytes(4).toString('hex')}`;
          try { renameSync(dir, aside); rmSync(aside, { recursive: true, force: true }); } catch { /* someone else moved it */ }
          if (i === 2) throw e;
        }
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  if (!within(dir, command)) throw new Error(`The registry's command for ${entry.name} points outside its folder.`);
  return { command, args: plan.args, env: plan.env, cwdHint: dir };
}
const safe = (s) => String(s).replace(/[^\w.-]+/g, '_').slice(0, 80);

const UNZIP_MAX = 4 * 1024 ** 3;   // what an archive may unpack to, in all (a zip bomb stops there)

/** A .zip, unpacked with Node alone (stored and deflated entries), from a file on disk (or a Buffer): each entry streams
    from the file through the inflater to its own file, so memory stays at one chunk however big the archive is. Paths
    that leave the folder, entries that point past the archive, and more than UNZIP_MAX unpacked are refused. */
export async function unzip(src, out) {
  const fromFile = typeof src === 'string', fh = fromFile ? await open(src, 'r') : null;
  const damaged = () => new Error('Damaged zip archive.');
  try {
    const total = fromFile ? (await fh.stat()).size : src.length;
    const at = async (pos, n) => {
      if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(n) || pos < 0 || n < 0 || pos + n > total) throw damaged();
      if (!fromFile) return src.subarray(pos, pos + n);
      const b = Buffer.alloc(n), { bytesRead } = await fh.read(b, 0, n, pos);
      if (bytesRead !== n) throw damaged();
      return b;
    };
    const tailLen = Math.min(total, 65_557), tail = await at(total - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('Not a zip archive.');
    let count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), off = tail.readUInt32LE(e + 16);
    if (off === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {   // zip64
      const loc = await at(total - tailLen + e - 20, 20);
      if (loc.readUInt32LE(0) !== 0x07064b50) throw new Error('Unsupported zip archive.');
      const z = await at(Number(loc.readBigUInt64LE(8)), 56);
      count = Number(z.readBigUInt64LE(32)); cdSize = Number(z.readBigUInt64LE(40)); off = Number(z.readBigUInt64LE(48));
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ZIP_ENTRIES) throw damaged();
    if (!Number.isSafeInteger(cdSize) || cdSize < 0 || cdSize > MAX_CD_SIZE) throw damaged();
    const cd = await at(off, cdSize), need = (p, n) => { if (p < 0 || p + n > cd.length) throw damaged(); };
    const root = resolve(out);
    mkdirSync(root, { recursive: true });
    const realRoot = realpathSync(root);
    const symlinks = [];
    let unpacked = 0, p = 0;
    for (let n = 0; n < count; n++) {
      need(p, 46);
      if (cd.readUInt32LE(p) !== 0x02014b50) throw damaged();
      const method = cd.readUInt16LE(p + 10), crcWant = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20), local = cd.readUInt32LE(p + 42);
      const nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
      need(p, 46 + nlen + xlen + clen);
      const ext = cd.readUInt32LE(p + 38) >>> 16;
      const name = cd.toString('utf8', p + 46, p + 46 + nlen);
      // zip64 sizes and offsets live in the extra field
      let x = p + 46 + nlen; const xend = x + xlen;
      while (x + 4 <= xend) {
        const id = cd.readUInt16LE(x), size = cd.readUInt16LE(x + 2), fend = x + 4 + size;
        if (fend > xend) throw damaged();
        if (id === 0x0001) {
          let q = x + 4;
          const take = () => { if (q + 8 > fend) throw damaged(); const v = Number(cd.readBigUInt64LE(q)); q += 8; return v; };
          if (cd.readUInt32LE(p + 24) === 0xffffffff) take();
          if (csize === 0xffffffff) csize = take();
          if (local === 0xffffffff) local = take();
        }
        x = fend;
      }
      p = xend + clen;
      const target = resolve(root, name);
      if (!target.startsWith(root + sep) && target !== root) throw new Error(`The archive has a path outside its folder: ${name}`);
      if (target === root) continue;   // "." or "./": the folder itself
      const relTarget = relative(root, target);
      assertSafeAncestors(realRoot, relTarget, name);
      if (name.endsWith('/')) { mkdirSync(target, { recursive: true }); continue; }
      if (method !== 0 && method !== 8) throw new Error(`The archive uses a compression the bridge cannot unpack (${method}).`);
      const lh = await at(local, 30);
      if (lh.readUInt32LE(0) !== 0x04034b50) throw damaged();
      const start = local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      await at(start, 0); if (start + csize > total) throw damaged();
      mkdirSync(dirname(target), { recursive: true });
      const realParent = realpathSync(dirname(target));
      if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) throw new Error(`The archive has a link outside its folder: ${name}`);
      const input = !csize ? Readable.from([]) : fromFile ? createReadStream(src, { start, end: start + csize - 1 }) : Readable.from([src.subarray(start, start + csize)]);
      let crc = 0;
      const meter = new Transform({ transform(chunk, _enc, done) { unpacked += chunk.length; if (zlib.crc32) crc = zlib.crc32(chunk, crc); done(unpacked > UNZIP_MAX ? new Error('The archive unpacks to more than 4 GB.') : null, chunk); } });
      const link = (ext >>> 12) === 0o12;   // a symbolic link: its content is where it points
      const parts = [];
      const sink = link ? new Transform({ transform(chunk, _enc, done) { parts.push(chunk); done(Buffer.concat(parts).length > 4096 ? damaged() : null); } }) : createWriteStream(target);
      await pipeline(input, ...(method === 8 ? [createInflateRaw()] : []), meter, sink).catch((err) => { throw /4 GB/.test(String(err?.message)) ? err : new Error(`Damaged zip archive: ${err?.message || err}`); });
      if (zlib.crc32 && crc >>> 0 !== crcWant >>> 0) throw new Error(`Damaged zip archive: ${name} does not match its checksum.`);
      if (link) {
        // a link that stays inside the folder is made; one that points out of it is refused
        const to = Buffer.concat(parts).toString('utf8');
        const dest = resolve(realParent, to);
        if (!dest.startsWith(realRoot + sep) || dest === realRoot) throw new Error(`The archive has a link outside its folder: ${name}`);
        assertSafeAncestors(realRoot, relative(realRoot, dest), name);
        try { symlinkSync(to, target); symlinks.push([target, name]); } catch { writeFileSync(target, ''); }
        continue;
      }
      if (ext & 0o111) try { chmodSync(target, 0o755); } catch { /* fine */ }
    }
    for (const [linkTarget, linkName] of symlinks) {
      try {
        if (!lstatSync(linkTarget).isSymbolicLink()) continue;
        const to = readlinkSync(linkTarget);
        const lexDest = resolve(realpathSync(dirname(linkTarget)), to);
        if (!lexDest.startsWith(realRoot + sep) || (existsSync(linkTarget) && !within(realRoot, linkTarget))) {
          try { unlinkSync(linkTarget); } catch { /* best effort */ }
          throw new Error(`The archive has a link outside its folder: ${linkName}`);
        }
      } catch (e) {
        if (/link outside its folder/.test(String(e?.message))) throw e;
      }
    }
  } finally { await fh?.close(); }
}

/** A tar archive (gzip, bzip2, xz or none), unpacked with the system's tar (Windows 10 and later have one too). */
function untar(file, out) {
  return new Promise((ok, fail) => {
    const p = spawn('tar', ['-xf', file, '-C', out], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => fail(new Error(`Could not run tar to unpack the agent: ${e.message}`)));
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`tar could not unpack the agent: ${err.trim().slice(0, 300)}`))));
  });   // GNU tar and bsdtar both refuse members that climb out of the folder
}
