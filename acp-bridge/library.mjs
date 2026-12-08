// The account's plugin library (design 14.2): a plugin that runs code follows the account to every computer, and each
// computer confirms it for itself.
//
//   - Only a bridge uploads, and only a plugin installed and confirmed on its own computer: its whole folder, as it is,
//     addressed by the folder's hash (plugins.mjs folderHash, the same on every system). At most BUNDLE_MAX, and never
//     a folder holding what looks like a secret (.env, keys).
//   - The hub stores it in pieces and hands them back; it never reads, runs or pushes it.
//   - On another computer the bridge downloads it, checks the hash itself, and asks the creator on a card (what it runs,
//     the hash, the computer it came from, when). Nothing runs before that, and an update is shown as what changed and
//     asked again. The confirmation is kept on this computer only (plugins.json), as every confirmation is.
//   - Removed from the account: the computers that took it from the library (or gave it) remove it too.
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname, relative, isAbsolute } from 'node:path';
import { folderHash, readManifest, contentHash, MANIFEST_FILE } from './plugins.mjs';
import { hcHome } from './store.mjs';

export const BUNDLE_MAX = 5 * 1024 * 1024, CHUNK = 256 * 1024, MAX_CHUNKS = 40;
/** Files that look like secrets: a folder holding one is not uploaded. */
export const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.netrc|credentials(\.json)?|secrets?\.json)$/i;
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, HASH = /^[a-f0-9]{64}$/;
const SAFE_PATH = (p) => typeof p === 'string' && p.length <= 300 && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && !/^[a-z]:/i.test(p) && p.split('/').every((x) => x && x !== '.' && x !== '..');

/** A plugin folder as one upload: { hash, text, size } (text is JSON with each file base64), or { error }. */
export function bundleOf(dir) {
  const fh = folderHash(dir);
  if (fh.error) return { error: fh.error };
  const secret = fh.files.find((f) => SECRET_FILE.test(f.path));
  if (secret) return { error: `${secret.path} looks like a secret, so the plugin is not kept in the account. Move it out of the plugin's folder.` };
  const files = fh.files.map((f) => ({ path: f.path, data: readFileSync(join(dir, ...f.path.split('/'))).toString('base64') }));
  const text = JSON.stringify({ v: 1, files });
  if (text.length > BUNDLE_MAX * 1.4) return { error: `The plugin is larger than ${BUNDLE_MAX / 1024 / 1024} MB.` };
  return { hash: fh.hash, text, size: fh.files.reduce((n, f) => n + f.size, 0) };
}

/** Writes a downloaded bundle into `dir` (emptied first), every path checked. Throws on anything unexpected. */
export function unpack(text, dir) {
  const b = JSON.parse(text);
  if (!b || b.v !== 1 || !Array.isArray(b.files) || b.files.length > 200) throw new Error('That is not a plugin bundle.');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of b.files) {
    if (!SAFE_PATH(f?.path) || typeof f.data !== 'string') throw new Error('The bundle has a file outside its folder.');
    const to = join(dir, ...f.path.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, Buffer.from(f.data, 'base64'));
  }
}

/** What changed from one folder to another: files added, removed and changed (by content). */
export function folderDiff(oldDir, newDir) {
  const list = (d) => { const fh = d && existsSync(d) ? folderHash(d) : { files: [] }; return new Map((fh.files || []).map((f) => [f.path, contentHash(readFileSync(join(d, ...f.path.split('/'))))])); };
  const a = list(oldDir), b = list(newDir);
  return { added: [...b.keys()].filter((k) => !a.has(k)), removed: [...a.keys()].filter((k) => !b.has(k)), changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)) };
}

const showRun = (e) => {
  const cmd = e.kind === 'extensions' ? ['node', e.moduleRel]
    : e.kind === 'ui' ? ['page', e.fileRel, ...(e.reads || []).map((k) => `reads:${k}`), ...(e.connect || []).map((o) => `connect:${o}`)]
    : [e.run.command, ...e.run.args.map((a) => {
        if (typeof a !== 'string' || !e.run.cwd) return a;
        const r = relative(e.run.cwd, a);
        return r && !r.startsWith('..') && !isAbsolute(r) ? './' + r.replace(/\\/g, '/') : a;
      })];
  const line = cmd.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
  const env = e.run?.env?.length ? ' ' + e.run.env.map((x) => `${x.name}=${/[\s\u0000-\u001f]/.test(x.value) ? JSON.stringify(x.value) : x.value}`).join(' ') : '';
  return line + env;
};

export class Library {
  /** `lp`: LocalPlugins. `send(m)`: to the hub. `onChange()`: what waits for the creator changed. */
  constructor({ lp, send, log = () => {}, onChange = () => {} }) {
    this.lp = lp; this.send = send; this.log = log; this.onChange = onChange;
    this.list = [];               // the account's bundles: { plugin, version, hash, size, from, at }
    this.incoming = new Map();    // hash → { n, parts, timer }
    this.asked = new Set();       // hashes asked for this session
    this.pendingMap = new Map();  // plugin → { plugin, name, version, hash, from, at, commands, update, dir }
    this.uploaded = new Set();
    try {
      const cutoff = Date.now() - 86_400_000;
      for (const e of readdirSync(this.inbox, { withFileTypes: true })) {
        const full = join(this.inbox, e.name);
        try { if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } catch { /* no inbox yet */ }
  }
  get inbox() { return join(this.lp.root || hcHome(this.lp.home), 'plugin-inbox'); }
  readAcct() { const t = this.lp.readTrust(); return { t, account: t.account && typeof t.account === 'object' ? t.account : {}, declined: t.declined && typeof t.declined === 'object' ? t.declined : {} }; }
  writeAcct(fn) {
    if (typeof this.lp.updateTrust === 'function') {
      this.lp.updateTrust((t) => {
        t.account = t.account && typeof t.account === 'object' ? t.account : {};
        t.declined = t.declined && typeof t.declined === 'object' ? t.declined : {};
        fn(t.account, t.declined);
      });
      return;
    }
    const { t, account, declined } = this.readAcct(); fn(account, declined); this.lp.writeTrust({ ...t, account, declined });
  }
  close() {
    for (const cur of this.incoming.values()) clearTimeout(cur.timer);
    this.incoming.clear();
    for (const p of this.pendingMap.values()) try { rmSync(p.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.pendingMap.clear();
  }

  /** The hub's list of the account's bundles: upload what only this computer has, ask about what it lacks, remove what
   *  the account removed. */
  onList(raw) {
    this.list = (Array.isArray(raw) ? raw : []).filter((b) => b && ID.test(String(b.plugin)) && HASH.test(String(b.hash))).slice(0, 60)
      .map((b) => ({ plugin: b.plugin, version: String(b.version || '').slice(0, 40), hash: b.hash, size: Number(b.size) || 0, from: String(b.from || '').slice(0, 60), at: Number(b.at) || 0 }));
    const { account, declined } = this.readAcct();
    const local = this.lp.all().filter((m) => !m.error && !m.dev);
    const lib = new Map(this.list.map((b) => [b.plugin, b]));
    const sync = {};
    for (const m of local) {
      const b = lib.get(m.id), runs = m.entries.filter((e) => e.tier === 3);
      if (!runs.length) continue;
      const fh = folderHash(join(this.lp.dir, m.id));
      if (fh.error) continue;
      if (b && b.hash === fh.hash) { if (account[m.id] !== fh.hash) sync[m.id] = fh.hash; continue; }
      // removed from the account after this computer had it from there (or gave it): it goes here too
      if (!b && account[m.id]) { this.lp.remove(m.id); sync[m.id] = null; this.log(`Removed the plugin "${m.id}": it was removed from the account.`); continue; }
      // only this computer has it, or it changed here since: upload, if every command of it is confirmed here
      if ((!b || account[m.id] === b.hash) && runs.every((e) => e.trusted)) this.upload(m, join(this.lp.dir, m.id));
    }
    // what the account has and this computer lacks, or has older: download and ask
    for (const b of this.list) {
      const have = local.find((m) => m.id === b.plugin);
      if (have && folderHash(join(this.lp.dir, b.plugin)).hash === b.hash) continue;
      // this computer holds the account's copy and changed it here: its own edit, uploaded once confirmed here
      if (have && account[b.plugin] === b.hash) continue;
      if (declined[b.plugin] === b.hash) continue;
      if (this.pendingMap.get(b.plugin)?.hash === b.hash) continue;
      if (!this.asked.has(b.hash)) { this.asked.add(b.hash); this.send({ type: 'bundle_get', hash: b.hash }); }
    }
    // a pending card for something no longer in the account goes
    for (const [id, p] of this.pendingMap) if (!this.list.some((b) => b.plugin === id && b.hash === p.hash)) { this.pendingMap.delete(id); this.asked.delete(p.hash); rmSync(p.dir, { recursive: true, force: true }); }
    if (Object.keys(sync).length) this.writeAcct((acct) => { for (const [k, v] of Object.entries(sync)) { if (v) acct[k] = v; else delete acct[k]; } });
    this.onChange();
  }

  upload(m, dir) {
    const b = bundleOf(dir);
    if (b.error) { this.log(`The plugin "${m.id}" is not kept in the account: ${b.error}`); return; }
    if (this.uploaded.has(b.hash)) return;
    this.uploaded.add(b.hash);
    setTimeout(() => this.uploaded.delete(b.hash), 60_000).unref?.();
    const parts = [];
    for (let i = 0; i < b.text.length; i += CHUNK) parts.push(b.text.slice(i, i + CHUNK));
    if (parts.length > MAX_CHUNKS) { this.log(`The plugin "${m.id}" is too large for the account.`); return; }
    this.send({ type: 'bundle_put', plugin: m.id, version: m.version, hash: b.hash, size: b.size, chunks: parts.length });
    parts.forEach((data, i) => this.send({ type: 'bundle_chunk', hash: b.hash, i, data }));
    this.send({ type: 'bundle_put_end', hash: b.hash });
    // kept as the account's copy once the hub lists it (onList): an upload that did not arrive is tried again
    this.log(`Kept the plugin "${m.name}" ${m.version} in the account, so your other computers can install it (each asks you first).`);
  }

  /** A piece of a bundle this bridge asked for. When it is whole: unpacked into the inbox, its hash checked here. */
  onData(m) {
    const hash = String(m.hash || ''), n = Number(m.n), i = Number(m.i);
    if (!HASH.test(hash) || !this.asked.has(hash) || !(n > 0 && n <= MAX_CHUNKS) || !(i >= 0 && i < n) || typeof m.data !== 'string') return;
    let cur = this.incoming.get(hash);
    if (!cur) {
      cur = { n, parts: new Array(n), timer: null };
      cur.timer = setTimeout(() => { if (this.incoming.get(hash) === cur) { this.incoming.delete(hash); this.asked.delete(hash); } }, 60_000);
      cur.timer.unref?.();
      this.incoming.set(hash, cur);
    }
    cur.parts[i] = m.data;
    if (cur.parts.filter((x) => typeof x === 'string').length < n) return;
    clearTimeout(cur.timer);
    this.incoming.delete(hash);
    const b = this.list.find((x) => x.hash === hash);
    if (!b) return;
    const dir = join(this.inbox, `${hash}-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      unpack(cur.parts.join(''), dir);
      const fh = folderHash(dir);
      if (fh.hash !== hash) throw new Error('its files do not match the hash the account lists');
      const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
      const local = readManifest(manifest, dir);
      if (local.error) throw new Error(local.error);
      if (local.id !== b.plugin) throw new Error('its id is not the one the account lists');
      const installed = this.lp.all().find((x) => x.id === b.plugin && !x.dev && !x.error);
      this.pendingMap.set(b.plugin, {
        plugin: b.plugin, name: local.name, version: local.version, hash, from: b.from, at: b.at, size: b.size, dir,
        commands: local.entries.filter((e) => e.tier === 3).map((e) => ({ entry: `${e.kind} ${e.name}`, run: showRun(e) })),
        update: installed ? { version: installed.version, ...folderDiff(join(this.lp.dir, b.plugin), dir) } : null,
      });
      this.onChange();
    } catch (e) {
      this.asked.delete(hash);
      rmSync(dir, { recursive: true, force: true });
      this.log(`The plugin "${b.plugin}" from the account was not offered: ${e?.message || e}`);
    }
  }

  /** What waits for the creator on this computer (for the page's card): no path of this computer. */
  pending() { return [...this.pendingMap.values()].map(({ dir, ...p }) => p); }

  /** The creator confirmed on the card: installed from the inbox if it still has the hash they saw, its commands
   *  confirmed here (with the hashes they have now), and kept as the account's copy. */
  confirm(plugin, hash) {
    const p = this.pendingMap.get(plugin);
    if (!p || p.hash !== hash) throw new Error('That plugin is not waiting on this computer.');
    if (folderHash(p.dir).hash !== hash) throw new Error('The downloaded copy changed. It was not installed.');
    const manifest = JSON.parse(readFileSync(join(p.dir, MANIFEST_FILE), 'utf8'));
    const m = this.lp.install(p.dir, manifest);
    if (folderHash(join(this.lp.dir, plugin)).hash !== hash) { this.lp.remove(plugin); throw new Error('The installed copy does not match. It was removed.'); }
    this.lp.trust(plugin, m.entries.filter((e) => e.tier === 3).map((e) => `${e.kind} ${e.name}`));
    this.writeAcct((acct, declined) => { acct[plugin] = hash; delete declined[plugin]; });
    this.pendingMap.delete(plugin); rmSync(p.dir, { recursive: true, force: true });
    this.onChange();
    return m;
  }
  decline(plugin, hash) {
    const p = this.pendingMap.get(plugin);
    if (!p || p.hash !== hash) return;
    this.writeAcct((acct, declined) => { declined[plugin] = hash; });
    this.pendingMap.delete(plugin); rmSync(p.dir, { recursive: true, force: true });
    this.onChange();
  }
}
