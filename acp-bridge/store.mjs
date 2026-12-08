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
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
