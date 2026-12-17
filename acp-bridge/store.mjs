// What a folder's workbench keeps on this computer between runs, so stopping it (Ctrl+C, a restart, a lost connection)
// and running the command again in the same folder brings it all back:
//
//  - folder.json: the agents started from the console in this folder (and which run of each: "codex-acp#2"), started
//    again when the workbench starts;
//  - <agent>.json: each agent's sessions (title, the settings chosen, the conversation) and the settings it used last,
//    which each new session gets too.
//
// It lives under ~/.hearthcade/workbench/, one folder per workspace folder (by a hash of its path and the site), never in
// the game's folder: nothing here belongs in the game's files or in its repository, and the sign-in stays in
// ~/.hearthcade/workbench.json as before. The team itself (names, roles, the lead, the board) is kept by the site.
import { createHash } from 'node:crypto';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

const KEEP_SESSIONS = 40;              // an agent's sessions kept, newest first
const KEEP_ENTRIES = 3000;             // a session's transcript entries kept (the newest)
const KEEP_CHARS = 6_000_000;          // and at most about this much text
const SAVE_MS = 1500;                  // writes are put together: at most one each SAVE_MS per file
const LOCK_STALE_MS = 90_000;          // a workbench says every 20 s that it still runs; a lock older than this is left over

/** Where HearthCade keeps its files on this computer: explicit test `home/.hearthcade`, else `HEARTHCADE_HOME`, else `~/.hearthcade`. */
export function hcHome(home) {
  if (home) return join(home, '.hearthcade');
  const env = String(process.env.HEARTHCADE_HOME || '').trim();
  return env || join(homedir(), '.hearthcade');
}

/** Canonicalizes a server origin string for per-account storage scoping. */
export function normalizeServerOrigin(server) {
  const s = String(server || '').trim();
  if (!s) return '';
  try { return new URL(s).origin.toLowerCase(); } catch { return s.replace(/\/+$/, '').toLowerCase(); }
}

/** Deterministic per-(serverOrigin, userId) directory key under `~/.hearthcade/accounts/`. */
export function accountKey(serverOrigin, userId) {
  const origin = normalizeServerOrigin(serverOrigin);
  const uid = String(userId || '').trim();
  if (!origin || !uid) return '';
  return createHash('sha256').update(`${origin}\n${uid}`).digest('hex').slice(0, 24);
}

/** Root directory for a store: scoped by `(serverOrigin, userId)` when both are known, else global `hcHome(home)`. */
export function accountDir(opts = {}) {
  const home = typeof opts === 'string' ? opts : opts?.home;
  const serverOrigin = typeof opts === 'object' ? (opts.serverOrigin ?? opts.server) : '';
  const userId = typeof opts === 'object' ? opts.userId : '';
  const key = accountKey(serverOrigin, userId);
  return key ? join(hcHome(home), 'accounts', key) : hcHome(home);
}

/**
 * OS keychain abstraction for auth/refresh tokens and link credentials, with explicit `0600` restricted file
 * fallback when headless or when no OS keychain daemon is available. Injectable `backend` / `spawnSync` for tests.
 */
export class KeychainStore {
  constructor(o = {}) {
    this.service = String(o.service || 'hearthcade-workbench');
    this.platform = o.platform || process.platform;
    this.spawnSync = o.spawnSync || nodeSpawnSync;
    this.env = o.env || process.env;
    this.home = o.home;
    this.fallbackFile = o.fallbackFile || join(accountDir(o), 'credentials.json');
    this.backend = o.backend || null;
    this._detected = null;
  }

  _probeNative() {
    if (this.backend) return 'custom';
    if (/^(1|true|yes)$/i.test(String(this.env?.HEARTHCADE_NO_KEYCHAIN || ''))) return 'file';
    if (this.platform === 'darwin') {
      try {
        const r = this.spawnSync('security', ['help'], { stdio: 'ignore', timeout: 2000, windowsHide: true });
        return r.error ? 'file' : 'darwin';
      } catch { return 'file'; }
    }
    if (this.platform === 'linux') {
      if (!this.env?.DBUS_SESSION_BUS_ADDRESS) return 'file';
      try {
        const r = this.spawnSync('secret-tool', ['--version'], { stdio: 'ignore', timeout: 2000, windowsHide: true });
        return r.error ? 'file' : 'linux';
      } catch { return 'file'; }
    }
    if (this.platform === 'win32') {
      try {
        const r = this.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[void][System.Reflection.Assembly]::LoadWithPartialName("System.Security")'], { stdio: 'ignore', timeout: 4000, windowsHide: true });
        return r.error || r.status !== 0 ? 'file' : 'win32-dpapi';
      } catch { return 'file'; }
    }
    return 'file';
  }

  driver() {
    if (!this._detected) this._detected = this._probeNative();
    return this._detected;
  }

  mode() { return this.driver() === 'file' ? 'file' : 'keychain'; }
  get usingFallback() { return this.mode() === 'file'; }

  _readFallback() {
    try {
      const d = JSON.parse(readFileSync(this.fallbackFile, 'utf8'));
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch { return {}; }
  }
  _writeFallback(data) {
    mkdirSync(dirname(this.fallbackFile), { recursive: true, mode: 0o700 });
    const tmp = this.fallbackFile + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
    renameSync(tmp, this.fallbackFile);
  }
  _dpapiFile(account) {
    const h = createHash('sha256').update(`${this.service}\n${account}`).digest('hex').slice(0, 32);
    return join(dirname(this.fallbackFile), 'dpapi', `${h}.bin`);
  }

  getSync(account) {
    const acct = String(account || '');
    if (!acct) return null;
    const d = this.driver();
    if (d === 'custom') {
      try { const v = this.backend.get(this.service, acct); return typeof v === 'string' ? v : null; } catch { return null; }
    }
    if (d === 'darwin') {
      try {
        const r = this.spawnSync('security', ['find-generic-password', '-s', this.service, '-a', acct, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
        if (r.status === 0 && typeof r.stdout === 'string') return r.stdout.replace(/\r?\n$/, '');
      } catch { /* fall through */ }
      return this._readFallback()[acct] ?? null;
    }
    if (d === 'linux') {
      try {
        const r = this.spawnSync('secret-tool', ['lookup', 'service', this.service, 'account', acct], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000 });
        if (r.status === 0 && typeof r.stdout === 'string' && r.stdout.length > 0) return r.stdout.replace(/\r?\n$/, '');
      } catch { /* fall through */ }
      return this._readFallback()[acct] ?? null;
    }
    if (d === 'win32-dpapi') {
      const f = this._dpapiFile(acct);
      if (existsSync(f)) {
        try {
          const b64 = readFileSync(f, 'utf8').trim();
          const ps = `$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))`;
          const r = this.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Security;${ps}`], { input: b64, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, windowsHide: true });
          if (r.status === 0 && typeof r.stdout === 'string') return r.stdout;
        } catch { /* fall through */ }
      }
      return this._readFallback()[acct] ?? null;
    }
    return this._readFallback()[acct] ?? null;
  }

  setSync(account, value) {
    const acct = String(account || ''), val = String(value ?? '');
    if (!acct) return false;
    const d = this.driver();
    if (d === 'custom') {
      try { this.backend.set(this.service, acct, val); return true; } catch { /* fallback below */ }
    } else if (d === 'darwin') {
      try {
        // Use `security -i` so secret is passed via stdin and never exposed in argv
        const esc = (s) => JSON.stringify(String(s));
        const cmd = `add-generic-password -U -s ${esc(this.service)} -a ${esc(acct)} -w ${esc(val)}\n`;
        const r = this.spawnSync('security', ['-i'], { input: cmd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 4000 });
        if (r.status === 0) return true;
      } catch { /* fallback below */ }
    } else if (d === 'linux') {
      try {
        const r = this.spawnSync('secret-tool', ['store', `--label=${this.service}`, 'service', this.service, 'account', acct], { input: val, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 4000 });
        if (r.status === 0) return true;
      } catch { /* fallback below */ }
    } else if (d === 'win32-dpapi') {
      try {
        const ps = `$raw=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());$c=[System.Security.Cryptography.ProtectedData]::Protect($raw,$null,'CurrentUser');[Console]::Out.Write([Convert]::ToBase64String($c))`;
        const r = this.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Security;${ps}`], { input: val, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, windowsHide: true });
        if (r.status === 0 && r.stdout.trim()) {
          const f = this._dpapiFile(acct);
          mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
          writeFileSync(f, r.stdout.trim(), { mode: 0o600 });
          return true;
        }
      } catch { /* fallback below */ }
    }
    this._detected = 'file';
    const all = this._readFallback();
    all[acct] = val;
    this._writeFallback(all);
    return false;
  }

  deleteSync(account) {
    const acct = String(account || '');
    if (!acct) return;
    const d = this.driver();
    if (d === 'custom') {
      try { this.backend.delete(this.service, acct); } catch { /* ignore */ }
    } else if (d === 'darwin') {
      try { this.spawnSync('security', ['delete-generic-password', '-s', this.service, '-a', acct], { stdio: 'ignore', timeout: 4000 }); } catch { /* ignore */ }
    } else if (d === 'linux') {
      try { this.spawnSync('secret-tool', ['clear', 'service', this.service, 'account', acct], { stdio: 'ignore', timeout: 4000 }); } catch { /* ignore */ }
    } else if (d === 'win32-dpapi') {
      try { unlinkSync(this._dpapiFile(acct)); } catch { /* ignore */ }
    }
    const all = this._readFallback();
    if (acct in all) {
      delete all[acct];
      if (Object.keys(all).length) this._writeFallback(all);
      else try { unlinkSync(this.fallbackFile); } catch { /* gone */ }
    }
  }

  async get(account) {
    const acct = String(account || '');
    if (!acct) return null;
    if (this.driver() === 'custom' && this.backend?.get) {
      try {
        const v = await this.backend.get(this.service, acct);
        if (typeof v === 'string') return v;
      } catch { /* fall through */ }
      return this._readFallback()[acct] ?? null;
    }
    return this.getSync(acct);
  }
  async set(account, value) {
    const acct = String(account || ''), val = String(value ?? '');
    if (!acct) return false;
    if (this.driver() === 'custom' && this.backend?.set) {
      try {
        await this.backend.set(this.service, acct, val);
        return true;
      } catch {
        this._detected = 'file';
        const all = this._readFallback();
        all[acct] = val;
        this._writeFallback(all);
        return false;
      }
    }
    return this.setSync(acct, val);
  }
  async delete(account) {
    const acct = String(account || '');
    if (!acct) return;
    if (this.driver() === 'custom' && this.backend?.delete) {
      try { await this.backend.delete(this.service, acct); } catch { /* ignore */ }
      const all = this._readFallback();
      if (acct in all) {
        delete all[acct];
        if (Object.keys(all).length) this._writeFallback(all);
        else try { unlinkSync(this.fallbackFile); } catch { /* gone */ }
      }
      return;
    }
    this.deleteSync(acct);
  }
}

/** Normalizes a workspace path the same way as `src/acp-team.ts` `folderKey`. */
export function normalizeStorePath(cwd, platform = process.platform) {
  let p = String(cwd ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (/^[a-z]:$/i.test(p)) p += '/';
  return platform === 'win32' || platform === 'darwin' || /^[a-z]:\//i.test(p) ? p.toLowerCase() : p;
}

/** The folder this workspace keeps its things in. `home` is for tests. Windows and macOS ignore case, so a folder
 *  reached as ~/Games and ~/games is one (B-07). */
export function storeDir({ server, cwd, platform = process.platform, home }) {
  const path = normalizeStorePath(cwd, platform);
  const key = createHash('sha256').update(`${server}\n${path}`).digest('hex').slice(0, 24);
  return join(hcHome(home), 'workbench', key);
}
/** Where bridges before 1.7.0 kept a macOS folder's things (its path as spelt), moved to storeDir on first use. */
function oldDarwinDir({ server, cwd, home }) {
  const key = createHash('sha256').update(`${server}\n${String(cwd).replace(/\/+$/, '')}`).digest('hex').slice(0, 24);
  return join(hcHome(home), 'workbench', key);
}
/** Where bridges before 2.35.0 kept a Windows folder's things (backslash path), moved to storeDir on first use. */
function oldWin32Dir({ server, cwd, home }) {
  const key = createHash('sha256').update(`${server}\n${String(cwd).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()}`).digest('hex').slice(0, 24);
  return join(hcHome(home), 'workbench', key);
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
function writeJson(file, data) {
  // to a new file first, then in place: a run stopped in the middle never leaves half a file
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}
const fileName = (agentKey) => 'agent-' + String(agentKey).replace(/[^\w.-]+/g, '_').slice(0, 80) + '.json';

export class FolderStore {
  constructor(o) {
    this.dir = storeDir(o);
    this.cwd = o.cwd;
    const plat = o.platform || process.platform;
    if (plat === 'darwin' || plat === 'win32') {
      const old = plat === 'darwin' ? oldDarwinDir(o) : oldWin32Dir(o);
      if (old !== this.dir && existsSync(old) && !existsSync(this.dir)) try { renameSync(old, this.dir); } catch { /* starts empty */ }
    }
    this.timers = new Map();
    this.ok = true;
    try { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); } catch { this.ok = false; }
    if (this.ok) { const f = join(this.dir, 'folder.json'); if (!existsSync(f)) try { writeJson(f, { cwd: this.cwd, agents: [] }); } catch { /* read-only home */ } }
  }

  // ----- the agents started in this folder --------------------------------------------------------------------------
  /** [{ id, instance }] in the order they were started. */
  agents() { const f = readJson(join(this.dir, 'folder.json')); return Array.isArray(f?.agents) ? f.agents.filter((a) => a && typeof a.id === 'string').map((a) => ({ id: a.id, instance: Number(a.instance) || 1 })) : []; }
  setAgents(list) { if (this.ok) try { writeJson(join(this.dir, 'folder.json'), { cwd: this.cwd, agents: list }); } catch { /* fine */ } }
  addAgent(id, instance) { const all = this.agents().filter((a) => !(a.id === id && a.instance === instance)); all.push({ id, instance }); this.setAgents(all); }
  removeAgent(id, instance) { this.setAgents(this.agents().filter((a) => !(a.id === id && a.instance === instance))); }

  // ----- one workbench per folder on this computer ------------------------------------------------------------------
  // starter.lock: the process running this folder's workbench, and when it last said it still is. Another run finds it
  // and is turned away before it connects; a lock left by a run that ended without removing it (killed, the computer
  // restarted) is not in the way.
  /** The process id of another workbench running in this folder now, or null. */
  lockHolder(now = Date.now()) {
    const l = readJson(join(this.dir, 'starter.lock'));
    if (!l || !Number.isInteger(l.pid) || l.pid === process.pid || !(now - Number(l.at) < LOCK_STALE_MS)) return null;
    try { process.kill(l.pid, 0); return l.pid; } catch (e) { return e?.code === 'EPERM' ? l.pid : null; }
  }
  lock() { if (this.ok) try { writeJson(join(this.dir, 'starter.lock'), { pid: process.pid, at: Date.now() }); } catch { /* fine */ } }
  unlock() { const l = readJson(join(this.dir, 'starter.lock')); if (l?.pid === process.pid) try { unlinkSync(join(this.dir, 'starter.lock')); } catch { /* gone */ } }

  // ----- one agent's sessions and settings --------------------------------------------------------------------------
  /** { sessions: [...], prefs, taskSid, leadSid, consultSid } or an empty one. */
  load(agentKey) {
    const d = this.ok ? readJson(join(this.dir, fileName(agentKey))) : null;
    return { sessions: Array.isArray(d?.sessions) ? d.sessions : [], prefs: d?.prefs && typeof d.prefs === 'object' ? d.prefs : {}, taskSid: typeof d?.taskSid === 'string' ? d.taskSid : null, leadSid: typeof d?.leadSid === 'string' ? d.leadSid : null, consultSid: typeof d?.consultSid === 'string' ? d.consultSid : null };
  }
  /** Writes what get() returns a moment later (now with `now`); calls in between are put together. */
  save(agentKey, get, now = false) {
    if (!this.ok) return;
    const write = () => { this.timers.delete(agentKey); try { writeJson(join(this.dir, fileName(agentKey)), pack(get())); } catch { /* a full disk: the next save tries again */ } };
    if (now) { clearTimeout(this.timers.get(agentKey)); write(); return; }
    if (this.timers.has(agentKey)) return;
    const t = setTimeout(write, SAVE_MS); t.unref?.(); this.timers.set(agentKey, t);
  }
  forget(agentKey) { try { unlinkSync(join(this.dir, fileName(agentKey))); } catch { /* none */ } }
}

/** The newest sessions, each with the end of its conversation; nothing that only lives while the agent runs. */
function pack({ sessions, prefs, taskSid, leadSid, consultSid }) {
  const list = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, KEEP_SESSIONS).map((s) => {
    let entries = s.entries.slice(-KEEP_ENTRIES), chars = 0, from = entries.length;
    while (from > 0) { chars += JSON.stringify(entries[from - 1]).length; if (chars > KEEP_CHARS) break; from--; }
    const trimmed = !!s.trimmed || from > 0 || entries.length < s.entries.length;
    entries = entries.slice(from);
    // the last entry alone is larger than the budget (a huge paste or image): a note keeps its place rather than an
    // empty history (B-09)
    if (!entries.length && s.entries.length) entries = [{ sessionUpdate: '_notice', text: 'The latest message was too large to keep on this computer.', _seq: s.entries[s.entries.length - 1]?._seq ?? 0 }];
    return { sessionId: s.sessionId, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, team: !!s.team, ...(s.consult ? { consult: true } : {}), trimmed, modes: s.modes, configOptions: s.configOptions, models: s.models, usage: s.usage, entries };
  });
  return { v: 1, sessions: list, prefs: prefs || {}, taskSid: taskSid || null, leadSid: leadSid || null, consultSid: consultSid || null };
}
