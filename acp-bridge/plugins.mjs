// Workbench plugins on this computer: the only place a plugin's commands come from.
//
// A plugin (a folder with hearthcade-plugin.json, src/acp-plugins.ts has the format) installed on this computer lives in
//
//   ~/.hearthcade/plugins/<id>/hearthcade-plugin.json
//
// and each entry that runs something here (a tool server started by a command, an agent command, a hook) is confirmed
// once, in this computer's terminal (`hearthcade-acp plugin add` / `plugin trust`). The confirmation is kept in
//
//   ~/.hearthcade/plugins.json   { "trusted": { "<plugin>": { "<kind> <name>": "<sha256 of what it runs>" } },
//                                  "secrets": { "<plugin>": { "<server>": { "<Header>": "<value>" } } },
//                                  "settings": { "<plugin>": { "<setting>": "<value>" } } }   (secret settings only)
//
// outside any game folder, so a repository can never confirm itself. A changed entry (another command, argument,
// environment or working folder) has another hash and is not run until it is confirmed again. Game folders are not
// read for plugins at all (the creator's decision: only ~/.hearthcade/plugins for now).
//
// The page and the hub never send a command: they can only switch an entry off by its name (`off`, from the hub's team
// state). What runs is read from the files here.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readdirSync, rmSync, cpSync, statSync, lstatSync, realpathSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { fileURLToPath } from 'node:url';
import { join, dirname, resolve, isAbsolute, relative, sep } from 'node:path';
import { accountDir, normalizeServerOrigin } from './store.mjs';

export const BRIDGE_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; }
})();
export const MAX_PLUGIN_ARCHIVE_BYTES = 16 * 1024 * 1024;

export const PLUGIN_KIND = 'hearthcade-plugin', MANIFEST_FILE = 'hearthcade-plugin.json';
export const MAX_MANIFEST = 256 * 1024;
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const ENTRY = /^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/;
const RESERVED = new Set(['hearthcade', 'workbench', 'custom', 'plugin', 'builtin']);
export const HOOK_EVENTS = new Set(['task.submitted', 'task.approved', 'task.failed', 'turn.ended', 'task.dispatching', 'session.started']);
/**
 * The kinds of hook each event takes (design 12.5). A check reports; a gate stops the step and says why, to whoever
 * took it; context adds text, labelled as the plugin's, to what the agent is given. None can approve, send, answer for
 * the creator or change anyone's words: a plugin can only tighten.
 */
export const HOOK_KINDS = {
  'session.started': ['context'],
  'task.dispatching': ['gate', 'context'],
  'task.submitted': ['check', 'gate'],
  'task.approved': ['check'], 'task.failed': ['check'], 'turn.ended': ['check'],
};
export const GATE_REASON_MAX = 2000, CONTEXT_MAX = 4000;
const LIMITS = { mcpServers: 8, agents: 4, hooks: 10, extensions: 2, ui: 4 };
/** What a plugin's page may read, each confirmed with it (src/acp-plugin-core.ts UI_READS). */
export const UI_READS = ['team', 'transcript', 'files'];
const READ_TEXT = { team: 'the plan and the team\'s tasks', transcript: 'the conversation\'s messages (everything said in it)', files: 'the files of the workspace' };
/** The largest page of a plugin's own (a "ui" entry): one self-contained HTML file. */
export const MAX_UI_BYTES = 512 * 1024;
/** The process an extension module runs in (extension-host.mjs), started with this computer's own Node. */
export const EXTENSION_HOST = fileURLToPath(new URL('./extension-host.mjs', import.meta.url));
const MODULE = /^\.\/[A-Za-z0-9_./-]{1,200}\.(mjs|js)$/;
const NEED = { local: { mcpServers: 'mcp:local', agents: 'agents:local', hooks: 'hooks:local' } };
const BARE_CMD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const DANGEROUS_ENV = new Set([
  'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH',
  'PATH', 'PATHEXT', 'PYTHONPATH', 'PYTHONSTARTUP', 'RUBYOPT', 'PERL5OPT',
  'BASH_ENV', 'ENV', 'GIT_EXTERNAL_DIFF', 'GIT_SSH_COMMAND', 'GIT_EXEC_PATH',
  'IFS', 'COMSPEC',
]);
export const isDangerousEnvKey = (k) => {
  const u = String(k || '').toUpperCase();
  return DANGEROUS_ENV.has(u) || u.startsWith('LD_') || u.startsWith('DYLD_');
};
export function isPublicConnectOrigin(raw) {
  let u = null;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.origin === 'null') return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^\d+(?:\.\d+){3}$/.test(h) || h.startsWith('[')) return null;
  if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/i.test(u.origin)) return null;
  return u.origin.toLowerCase();
}
export function isSafeRemoteUrl(raw) {
  if (typeof raw !== 'string') return null;
  let u = null;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return isPublicConnectOrigin(u.origin) ? u.href : null;
}
const BASELINE_CHILD_ENV = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'OS',
  'SYSTEMDRIVE', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM',
  'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'NODE_ENV', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);
export function safeChildEnv(extraEnv = [], baseEnv = process.env) {
  const out = {};
  if (isObj(baseEnv)) {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (BASELINE_CHILD_ENV.has(u) || (u.startsWith('LC_') && !/(?:KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL)/.test(u))) {
        out[k] = String(v);
      }
    }
  }
  if (Array.isArray(extraEnv)) {
    for (const item of extraEnv) {
      if (!item || typeof item.name !== 'string' || item.value === undefined) continue;
      if (!isDangerousEnvKey(item.name)) out[item.name] = String(item.value);
    }
  } else if (isObj(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined && !isDangerousEnvKey(k)) out[k] = String(v);
    }
  }
  return out;
}
export function extensionPermissionArgs(opts = []) {
  if (!process.allowedNodeEnvironmentFlags?.has('--permission')) return [];
  const add = (set, p) => {
    if (!p || typeof p !== 'string') return;
    const abs = resolve(p);
    set.add(abs);
    try { if (existsSync(abs)) set.add(realpathSync(abs)); } catch { /* ignore */ }
  };
  const readInput = Array.isArray(opts) ? opts : (opts?.read ?? opts?.readDirs ?? []);
  const writeInput = Array.isArray(opts) ? opts : (opts?.write ?? opts?.writeDirs ?? []);
  const fsRead = new Set();
  add(fsRead, dirname(EXTENSION_HOST));
  for (const d of Array.isArray(readInput) ? readInput : []) add(fsRead, d);
  const fsWrite = new Set();
  for (const d of Array.isArray(writeInput) ? writeInput : []) add(fsWrite, d);
  return [
    '--permission',
    ...[...fsRead].map((d) => `--allow-fs-read=${d}`),
    ...[...fsWrite].map((d) => `--allow-fs-write=${d}`),
  ];
}
export function winCommandLine(command, args) {
  const cmdStr = String(command ?? '').trim();
  if (!cmdStr || /[\0\r\n"%]/.test(cmdStr) || /![^!\s]+!/.test(cmdStr) || /[;&|<>^`$()]/.test(cmdStr)) {
    throw new Error(`This command cannot be passed through cmd.exe safely: ${cmdStr.replace(/[\r\n]/g, ' ').slice(0, 80)}`);
  }
  const q = (a) => {
    a = String(a);
    if (/[\0\r\n"%]/.test(a) || /![^!\s]+!/.test(a)) throw new Error(`This argument cannot be passed through cmd.exe safely (it has a quote, a %, a !name! or a line break): ${a.replace(/[\r\n]/g, ' ').slice(0, 80)}`);
    if (a && !/[\s"&|<>^!()=,;]/.test(a)) return a;
    return '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  };
  return [q(cmdStr), ...(Array.isArray(args) ? args : []).map(q)].join(' ');
}
export function isDirectWinExe(command) {
  const c = String(command || '').trim();
  return c === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/i.test(c) || /\.(?:exe|com)$/i.test(c);
}
export function resolveWindowsExe(command, { path = process.env.PATH || process.env.Path || '', exists = existsSync } = {}) {
  const c = String(command || '').trim();
  if (!c) return { direct: false, command: c };
  if (isDirectWinExe(c)) return { direct: true, command: c };
  if (/[\\/]/.test(c) || /\.(?:cmd|bat)$/i.test(c)) return { direct: false, command: c };
  for (const dir of String(path).split(';')) {
    if (!dir) continue;
    for (const ext of ['.exe', '.EXE', '.com', '.COM']) {
      const cand = join(dir, c + ext);
      try { if (exists(cand)) return { direct: true, command: cand }; } catch { /* ignore */ }
    }
    for (const ext of ['.cmd', '.CMD', '.bat', '.BAT']) {
      const cand = join(dir, c + ext);
      try { if (exists(cand)) return { direct: false, command: c }; } catch { /* ignore */ }
    }
  }
  return { direct: false, command: c };
}
export function killProcessTree(p, platform = process.platform, spawnFn = nodeSpawn) {
  if (!p) return;
  if (platform === 'win32' && p.pid) {
    try { spawnFn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on?.('error', () => {}); } catch { /* gone */ }
  }
  try { p.kill(); } catch { /* gone */ }
}

export const pluginsDir = (opts) => join(accountDir(opts), 'plugins');
export const trustFile = (opts) => join(accountDir(opts), 'plugins.json');

/** Whether a plugin or entry is allowed under `enabled` allowlist (if given) and `off` denylist. */
export function isEntryAllowed(pluginId, kind, name, { off = [], enabled = null } = {}) {
  const key = `${pluginId} ${kind} ${name}`;
  if (Array.isArray(off) && (off.includes(key) || off.includes(pluginId))) return false;
  if (Array.isArray(enabled)) {
    if (enabled.includes(key)) return true;
    const hasPluginEntryKeys = enabled.some((x) => typeof x === 'string' && x.startsWith(`${pluginId} `));
    if (!hasPluginEntryKeys && enabled.includes(pluginId)) return true;
    return false;
  }
  return true;
}

// ----- semver check for engines.bridge -------------------------------------------------------------------------------
function parseSemver(raw) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw || '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}
function cmpSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null, ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) { if (nx !== ny) return nx - ny; }
    else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function parsePartial(raw) {
  const m = /^v?(\d{1,6}|x|\*)(?:\.(\d{1,6}|x|\*))?(?:\.(\d{1,6}|x|\*))?(?:-([0-9A-Za-z.-]+))?$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const num = (v) => (v === undefined || v === 'x' || v === '*' ? null : Number(v));
  return { major: num(m[1]), minor: num(m[2]), patch: num(m[3]), pre: m[4] ? m[4].split('.') : [] };
}
function matchComparator(ver, token) {
  const t = token.trim();
  if (!t || t === '*' || t === 'x') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(t);
  if (!m) return null;
  const op = m[1] || '=', p = parsePartial(m[2]);
  if (!p) return null;
  if (p.major === null) return op === '=';
  const low = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0, pre: p.pre };
  if (op === '^') {
    const hi = p.major > 0 ? { major: p.major + 1, minor: 0, patch: 0, pre: [] }
      : p.minor !== null && p.minor > 0 ? { major: 0, minor: p.minor + 1, patch: 0, pre: [] }
      : { major: 0, minor: 0, patch: (p.patch ?? 0) + 1, pre: [] };
    return cmpSemver(ver, low) >= 0 && cmpSemver(ver, hi) < 0;
  }
  if (op === '~') {
    const hi = p.minor === null ? { major: p.major + 1, minor: 0, patch: 0, pre: [] }
      : { major: p.major, minor: p.minor + 1, patch: 0, pre: [] };
    return cmpSemver(ver, low) >= 0 && cmpSemver(ver, hi) < 0;
  }
  if (op === '=' && (p.minor === null || p.patch === null)) {
    const hi = p.minor === null ? { major: p.major + 1, minor: 0, patch: 0, pre: [] }
      : { major: p.major, minor: p.minor + 1, patch: 0, pre: [] };
    return cmpSemver(ver, low) >= 0 && cmpSemver(ver, hi) < 0;
  }
  const c = cmpSemver(ver, low);
  if (op === '=') return c === 0;
  if (op === '>=') return c >= 0;
  if (op === '<=') return c <= 0;
  if (op === '>') return c > 0;
  if (op === '<') return c < 0;
  return null;
}
export function satisfiesSemver(version, range) {
  const v = parseSemver(version);
  if (!v) return false;
  const r = String(range || '').trim();
  if (!r) return false;
  const branches = r.split(/\s*\|\|\s*/);
  let anyValidBranch = false;
  for (const branch of branches) {
    const b = branch.trim();
    if (!b) continue;
    const hy = /^(\S+)\s+-\s+(\S+)$/.exec(b);
    if (hy) {
      const okA = matchComparator(v, '>=' + hy[1]), okB = matchComparator(v, '<=' + hy[2]);
      if (okA === null || okB === null) continue;
      anyValidBranch = true;
      if (okA && okB) return true;
      continue;
    }
    const tokens = b.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    let valid = true, matched = true;
    for (const tok of tokens) {
      const ok = matchComparator(v, tok);
      if (ok === null) { valid = false; break; }
      if (!ok) matched = false;
    }
    if (valid) { anyValidBranch = true; if (matched) return true; }
  }
  return anyValidBranch ? false : false;
}
export function checkBridgeCompat(range, bridgeVersion = BRIDGE_VERSION) {
  if (!range || typeof range !== 'string' || !range.trim()) return { ok: true };
  if (satisfiesSemver(bridgeVersion, range)) return { ok: true };
  return { ok: false, reason: `Requires bridge ${range.trim()}, running ${bridgeVersion}.` };
}

// ----- SSRF IP/DNS guards for remote plugin add -----------------------------------------------------------------------
export function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip === '::' || ip === '::1' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('ff')) return true;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!m) return ip.includes(':');
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  return a === 0
    || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}

export async function assertSafeRemoteTarget(rawUrl, { lookup = dnsLookup, allowMissingDns = false } = {}) {
  const safe = isSafeRemoteUrl(rawUrl);
  if (!safe) throw new Error('That address cannot be used (only public https:// URLs are allowed).');
  const u = new URL(safe);
  try {
    const addrs = await lookup(u.hostname, { all: true });
    const list = Array.isArray(addrs) ? addrs : addrs ? [addrs] : [];
    for (const item of list) {
      const ip = typeof item === 'string' ? item : item?.address;
      if (isPrivateIp(ip)) throw new Error(`Refusing private/loopback target address (${ip}) for ${u.hostname}.`);
    }
  } catch (e) {
    if (e?.message?.startsWith('Refusing private/loopback')) throw e;
    if (!allowMissingDns) throw new Error(`Could not verify public address for ${u.hostname}: ${e?.message || e}`);
  }
  return safe;
}

export async function fetchRemotePlugin(src, { fetchImpl = fetch, lookup = dnsLookup, maxBytes = MAX_PLUGIN_ARCHIVE_BYTES, timeoutMs = 20_000 } = {}) {
  const allowMissingDns = fetchImpl !== fetch && lookup === dnsLookup;
  let currentUrl = await assertSafeRemoteTarget(src, { lookup, allowMissingDns });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Download timed out.')), timeoutMs);
  timer.unref?.();
  try {
    let resp = null;
    for (let hop = 0; hop <= 5; hop++) {
      resp = await fetchImpl(currentUrl, { redirect: 'manual', signal: ac.signal });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers?.get?.('location');
        try { await resp.body?.cancel?.(); } catch { /* ignore */ }
        if (!loc || hop === 5) throw new Error('Too many or invalid redirects.');
        const nextUrl = new URL(loc, currentUrl).href;
        currentUrl = await assertSafeRemoteTarget(nextUrl, { lookup, allowMissingDns });
        continue;
      }
      break;
    }
    if (!resp?.ok) throw new Error(`Could not download ${currentUrl} (${resp?.status ?? 'error'}).`);
    const contentLen = Number(resp.headers?.get?.('content-length'));
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      ac.abort(new Error('Oversized plugin download.'));
      try { await resp.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error(`That plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
    }
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.byteLength > maxBytes) throw new Error(`That plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
      return buf.toString('utf8');
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.byteLength;
      if (total > maxBytes) {
        ac.abort(new Error('Oversized plugin download.'));
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error(`That plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB.`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const strings = (x) => (Array.isArray(x) ? x.filter((s) => typeof s === 'string').map((s) => s.slice(0, 2000)).slice(0, 40) : []);
const envOf = (x) => (isObj(x) ? Object.entries(x).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(k) && !isDangerousEnvKey(k) && ['string', 'number', 'boolean'].includes(typeof v)).map(([name, v]) => ({ name, value: String(v) })).slice(0, 30) : []);
const list = (raw) => (Array.isArray(raw) ? raw.map((x) => [isObj(x) && typeof x.id === 'string' ? x.id : isObj(x) && typeof x.name === 'string' ? x.name : null, x]) : isObj(raw) ? Object.entries(raw).map(([k, v]) => [isObj(v) && typeof v.id === 'string' ? v.id : k, v]) : []);

/**
 * The hash of one file's content, the same on every system (design 14.2): a text file (no NUL byte) is hashed with its
 * line endings as LF, so a plugin checked out with CRLF on Windows and LF on Linux has one hash. Binary files as they are.
 */
export function contentHash(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const text = !b.includes(0) && b.includes(13);
  return createHash('sha256').update(text ? Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') : b).digest('hex');
}

/** The name an entry of a plugin goes by where it meets others' (an MCP server's name): "<plugin>_<entry>". */
export const prefixed = (plugin, name) => `${plugin}_${name}`.slice(0, 40);

/** What an entry runs, as the hash covers it: the command, its arguments, its environment and its folder. */
export function runHash(kind, name, run) {
  return createHash('sha256').update(JSON.stringify([kind, name, run.command, run.args, run.env.map((e) => [e.name, e.value]), run.cwd || '.'])).digest('hex');
}

/**
 * A plugin's manifest read on this computer: its id, name, version, and the entries that run here, each with what it
 * runs (paths that start with "./" are inside the plugin's folder) and its hash. Remote tool servers come too (they run
 * nothing here, and are listed so a plugin installed only here can still use them). `problems` says what was left out;
 * `error` refuses the whole file, as the hub would (src/acp-plugins.ts cleanManifest).
 */
export function readManifest(raw, dir) {
  if (!isObj(raw) || raw.kind !== PLUGIN_KIND) return { error: 'This is not a HearthCade plugin ("kind" is not "hearthcade-plugin").' };
  if (raw.v !== 1) return { error: 'This plugin is written for another manifest format.' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID.test(id) || RESERVED.has(id) || id.startsWith('hearthcade-')) return { error: 'The plugin\'s "id" is not one the workbench can use.' };
  const perms = new Set(strings(raw.permissions));
  const c = isObj(raw.contributes) ? raw.contributes : {};
  const entries = [], problems = [];
  let folder = null, folderErr = null, realDir = null;
  const ensureFolder = () => {
    if (folder !== null) return true;
    if (folderErr !== null) return false;
    if (!dir || !existsSync(dir)) { folderErr = 'The plugin folder cannot be read.'; return false; }
    try {
      if (lstatSync(dir).isSymbolicLink()) { folderErr = 'The plugin folder is a link. Write it as a plain folder.'; return false; }
      realDir = realpathSync(dir);
    } catch { folderErr = 'The plugin folder cannot be read.'; return false; }
    const fh = folderHash(realDir);
    if (fh.error) { folderErr = fh.error; return false; }
    folder = fh.hash;
    return true;
  };
  const insideReal = (target) => {
    if (!realDir) return false;
    const r = relative(realDir, target);
    return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r));
  };
  const insideDir = (target) => {
    if (!dir) return false;
    const r = relative(dir, target);
    return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r));
  };
  const noSymlinkEscape = (abs) => {
    try {
      if (lstatSync(abs).isSymbolicLink()) return false;
      return insideReal(realpathSync(abs));
    } catch {
      let cur = dirname(abs);
      while (cur && cur.length >= realDir.length) {
        if (existsSync(cur)) {
          try { return !lstatSync(cur).isSymbolicLink() && insideReal(realpathSync(cur)); } catch { return false; }
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return false;
    }
  };
  const checkCommand = (p) => {
    if (typeof p !== 'string') return null;
    const s = p.trim();
    if (!s) return null;
    if (s === process.execPath) return s;
    if (s.startsWith('./') || s.startsWith('.\\')) {
      if (!realDir) return null;
      const abs = resolve(dir, s);
      if (!insideDir(abs) || !noSymlinkEscape(abs)) return null;
      return abs;
    }
    if (BARE_CMD.test(s) && s !== '.' && s !== '..') return s;
    return null;
  };
  const checkArg = (p) => {
    if (typeof p !== 'string') return p;
    if (/^\.\.(?:[\\/]|$)/.test(p)) return null;
    if (!p.startsWith('./') && !p.startsWith('.\\')) return p;
    if (!realDir) return null;
    const abs = resolve(dir, p);
    if (!insideDir(abs) || !noSymlinkEscape(abs)) return null;
    return abs;
  };
  for (const kind of ['mcpServers', 'agents', 'hooks']) {
    let n = 0;
    const seen = new Set();
    for (const [eid, x] of list(c[kind])) {
      if (!isObj(x) || typeof eid !== 'string' || !ENTRY.test(eid)) { problems.push(`A ${kind} entry without a valid id was left out.`); continue; }
      if (seen.has(eid)) { problems.push(`Duplicate ${kind} "${eid}" was left out.`); continue; }
      seen.add(eid);
      if (++n > LIMITS[kind]) { problems.push(`Only the first ${LIMITS[kind]} ${kind} entries are used.`); break; }
      if (kind === 'mcpServers' && typeof x.command !== 'string') {
        const url = isSafeRemoteUrl(x.url);
        if (!url) { problems.push(`Tool server "${eid}" has neither a command nor an https address.`); continue; }
        if (!perms.has('mcp:remote')) return { error: 'The plugin brings remote tools but does not ask for the "mcp:remote" permission.' };
        entries.push({ kind, name: eid, tier: 2, url, type: x.type === 'sse' ? 'sse' : 'http', headers: isObj(x.headers) ? Object.keys(x.headers).filter((h) => /^[A-Za-z0-9-]{1,80}$/.test(h)).slice(0, 12) : [] });
        continue;
      }
      if (!perms.has(NEED.local[kind])) return { error: `The plugin brings ${kind} that run on this computer but does not ask for the "${NEED.local[kind]}" permission.` };
      if (typeof x.command !== 'string' || !x.command.trim()) { problems.push(`"${eid}" has no command.`); continue; }
      if (kind === 'hooks' && !HOOK_KINDS[x.on]?.includes(x.kind ?? 'check')) { problems.push(`Hook "${eid}": "${String(x.kind ?? 'check').slice(0, 20)}" hooks do not run on ${HOOK_EVENTS.has(x.on) ? x.on : 'that event'} (${Object.entries(HOOK_KINDS).map(([ev, k]) => `${ev}: ${k.join('/')}`).join('; ')}).`); continue; }
      if (isObj(x.env)) {
        const badEnv = Object.keys(x.env).find(isDangerousEnvKey);
        if (badEnv) { problems.push(`"${eid}" sets restricted environment variable "${badEnv}" and was left out.`); continue; }
      }
      if (!ensureFolder()) return { error: folderErr };
      const command = checkCommand(x.command.trim()), args = strings(x.args).map(checkArg);
      if (command === null || args.includes(null)) { problems.push(`"${eid}" points outside the plugin's folder and was left out.`); continue; }
      const run = { command, args, env: envOf(x.env), cwd: dir };
      // the files of the plugin's folder it names are part of what it runs: one edited is a new command to confirm
      const fileDigests = {};
      const files = [command, ...args].filter((a) => typeof a === 'string' && isAbsolute(a) && insideDir(a)).map((f) => {
        try { const h = contentHash(readFileSync(f)); fileDigests[f] = h; return h; } catch { fileDigests[f] = 'missing'; return 'missing'; }
      });
      const e = { kind, name: eid, tier: 3, run, fileDigests, folderHash: folder, hash: runHash(kind, eid, { ...run, cwd: '.', command: x.command.trim(), args: [...strings(x.args), ...files, folder] }) };
      if (kind === 'hooks') { e.on = x.on; e.hook = x.kind ?? 'check'; e.timeoutSec = Math.min(300, Math.max(1, Math.round(Number(x.timeoutSec) || 60))); }
      if (kind === 'agents') e.title = typeof x.name === 'string' ? x.name.replace(/[\u0000-\u001f]/g, '').slice(0, 60) : eid;
      entries.push(e);
    }
  }
  // extension modules (design 13): a JavaScript module of the plugin's folder, run by the bridge in a process of its own
  // with this computer's Node. What runs is the module and every other file of the folder: one changed is a new
  // module to confirm.
  { let n = 0;
    const seen = new Set();
    for (const [eid, x] of list(c.extensions)) {
      if (!isObj(x) || typeof eid !== 'string' || !ENTRY.test(eid)) { problems.push('An extensions entry without a valid id was left out.'); continue; }
      if (seen.has(eid)) { problems.push(`Duplicate extensions "${eid}" was left out.`); continue; }
      seen.add(eid);
      if (!perms.has('extensions:local')) return { error: 'The plugin brings extension modules but does not ask for the "extensions:local" permission.' };
      const mod = typeof x.module === 'string' ? x.module.trim() : '';
      if (!MODULE.test(mod) || mod.split('/').includes('..')) { problems.push(`Extension "${eid}" must name a module of the plugin's folder with a "./" path and forward slashes, like "./extension.mjs".`); continue; }
      if (++n > LIMITS.extensions) { problems.push(`Only the first ${LIMITS.extensions} extensions are used.`); break; }
      if (!ensureFolder()) return { error: folderErr };
      const abs = resolve(dir, ...mod.slice(2).split('/'));
      if (!insideDir(abs) || !noSymlinkEscape(abs)) { problems.push(`Extension "${eid}" points outside the plugin's folder and was left out.`); continue; }
      const gates = [...new Set([
        ...(Array.isArray(x.gates) ? x.gates : []),
        ...(Array.isArray(x.events) ? x.events : []),
      ].map((ev) => String(ev || '').trim().replace(/\s+gate$/, '')).filter((ev) => HOOK_KINDS[ev]?.includes('gate')))].slice(0, 10);
      let file = 'missing'; try { file = contentHash(readFileSync(abs)); } catch { /* not there */ }
      entries.push({
        kind: 'extensions', name: eid, tier: 3, module: abs, moduleRel: mod, gates,
        fileDigests: { [abs]: file }, folderHash: folder,
        run: { command: process.execPath, args: [EXTENSION_HOST, abs], env: [], cwd: dir },
        hash: runHash('extensions', eid, { command: 'node', args: [mod, file, folder, ...(gates.length ? ['gates', ...gates] : [])], env: [], cwd: '.' }),
      });
    } }
  // pages of the plugin's own (design "plugin UI"): one HTML file of its folder, which the workbench page runs in an
  // isolated pane (a sandboxed frame on another site, no network, no account). It is code: what is confirmed is the
  // file and every other file of the folder, as for an extension.
  { let n = 0;
    const seen = new Set();
    for (const [eid, x] of list(c.ui)) {
      if (!isObj(x) || typeof eid !== 'string' || !ENTRY.test(eid)) { problems.push('A ui entry without a valid id was left out.'); continue; }
      if (seen.has(eid)) { problems.push(`Duplicate ui "${eid}" was left out.`); continue; }
      seen.add(eid);
      if (!perms.has('ui')) return { error: 'The plugin brings pages of its own ("ui") but does not ask for the "ui" permission.' };
      const rel = typeof x.file === 'string' ? x.file.trim() : '';
      if (!/^\.\/[A-Za-z0-9_./-]{1,200}\.html$/.test(rel) || rel.split('/').includes('..')) { problems.push(`Page "${eid}" must name an HTML file of the plugin's folder with a "./" path and forward slashes, like "./ui/page.html".`); continue; }
      if (++n > LIMITS.ui) { problems.push(`Only the first ${LIMITS.ui} ui entries are used.`); break; }
      if (!ensureFolder()) return { error: folderErr };
      const abs = resolve(dir, ...rel.slice(2).split('/'));
      if (!insideDir(abs) || !noSymlinkEscape(abs)) { problems.push(`Page "${eid}" points outside the plugin's folder and was left out.`); continue; }
      let file = 'missing'; try { file = contentHash(readFileSync(abs)); } catch { /* not there */ }
      // what its pages may read (permissions "ui:team", "ui:transcript", "ui:files") and reach (connect): confirmed with
      // the page, so a page that reads more or reaches new addresses is a new page to confirm; none, the hash matches
      // what it was before reads/connect existed
      const reads = UI_READS.filter((k) => perms.has(`ui:${k}`));
      const connect = [];
      for (const o of Array.isArray(x.connect) ? x.connect : []) {
        const org = isPublicConnectOrigin(o);
        if (org && !connect.includes(org) && connect.length < 8) connect.push(org);
      }
      entries.push({ kind: 'ui', name: eid, tier: 3, file: abs, fileRel: rel, reads, fileDigests: { [abs]: file }, folderHash: folder, ...(connect.length ? { connect } : {}), run: { command: 'page', args: [rel, ...reads.map((k) => `reads:${k}`), ...connect.map((o) => `connect:${o}`)], env: [], cwd: dir }, hash: runHash('ui', eid, { command: 'html', args: [rel, file, folder, ...(reads.length ? ['reads', ...reads] : []), ...(connect.length ? ['connect', ...connect] : [])], env: [], cwd: '.' }) });
    } }
  const name = typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) : id;
  const version = typeof raw.version === 'string' ? raw.version.slice(0, 40) : '0.0.0';
  const bridge = isObj(raw.engines) && typeof raw.engines.bridge === 'string' ? raw.engines.bridge.trim().slice(0, 40) : null;
  // settings marked secret (design 14.3): set on each computer (`plugin setting`), never sent anywhere
  const secretSettings = list(c.settings).filter(([sid, x]) => typeof sid === 'string' && ENTRY.test(sid) && isObj(x) && x.secret === true && x.type === 'text').map(([sid]) => sid).slice(0, 20);
  return { id, name, version, bridge, entries, problems, raw, secretSettings };
}

/** Re-verifies plugin folder, symlinks, and exact file digests immediately before spawn/load (TOCTOU mitigation). */
export function verifyEntryIntegrity(pluginDir, entry) {
  if (!entry) return { ok: false, reason: 'Missing plugin entry.' };
  const dir = pluginDir || entry.run?.cwd || entry.dir;
  if (!dir) return { ok: true, fileDigests: {} };
  try {
    if (lstatSync(dir).isSymbolicLink()) return { ok: false, reason: 'Plugin folder is a symbolic link.' };
    const realDir = realpathSync(dir);
    const inside = (abs) => {
      const r = relative(realDir, abs);
      return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r));
    };
    const digests = {};
    for (const [absPath, expected] of Object.entries(entry.fileDigests || {})) {
      if (lstatSync(absPath).isSymbolicLink()) return { ok: false, reason: `Plugin file "${absPath}" is a symbolic link.` };
      const realFile = realpathSync(absPath);
      if (!inside(realFile)) return { ok: false, reason: `Plugin file "${absPath}" points outside its folder.` };
      const actual = contentHash(readFileSync(realFile));
      if (actual !== expected) return { ok: false, reason: `Plugin file changed after confirmation (${absPath}). Re-confirm before running.` };
      digests[absPath] = actual;
    }
    if (entry.folderHash) {
      const fh = folderHash(realDir);
      if (fh.error || fh.hash !== entry.folderHash) {
        return { ok: false, reason: fh.error || 'Plugin folder changed after confirmation. Re-confirm before running.' };
      }
    }
    return { ok: true, fileDigests: digests };
  } catch (e) {
    return { ok: false, reason: `Plugin integrity check failed: ${String(e?.message || e)}` };
  }
}

/**
 * The manifest as it may leave this computer (to the hub, which shows it on the page): every command, argument,
 * environment and header value replaced by nothing but its hash, so the hub can tell an entry changed without ever
 * holding what it runs.
 */
export function publicManifest(m) {
  const raw = structuredClone(m.raw);
  const c = isObj(raw.contributes) ? raw.contributes : {};
  for (const kind of ['mcpServers', 'agents', 'hooks']) {
    for (const [eid, x] of list(c[kind])) {
      if (!isObj(x)) continue;
      const e = m.entries.find((y) => y.kind === kind && y.name === eid);
      if (typeof x.command === 'string') { x.command = e?.hash || 'x'; delete x.args; delete x.env; delete x.cwd; }
      if (isObj(x.headers)) x.headers = Object.fromEntries(Object.keys(x.headers).map((k) => [k, '']));
    }
  }
  return raw;
}

/** The plugins installed on this computer and what was confirmed of them. `home` / `(serverOrigin, userId)` are for scoping & tests. */
export class LocalPlugins {
  constructor(o = {}) {
    this.home = o.home;
    this.serverOrigin = normalizeServerOrigin(o.serverOrigin ?? o.server ?? '');
    this.userId = String(o.userId || '').trim();
    this.root = accountDir({ home: o.home, serverOrigin: this.serverOrigin, userId: this.userId });
    this.dir = o.dir || pluginsDir({ home: o.home, serverOrigin: this.serverOrigin, userId: this.userId });
    this.file = o.file || trustFile({ home: o.home, serverOrigin: this.serverOrigin, userId: this.userId });
    this.bridgeVersion = o.bridgeVersion || BRIDGE_VERSION;
    this.console = [];
  }

  /**
   * What the console confirmed for this computer of the plugins agents wrote (from the hub: plugin, folder hash, entry
   * names). Such a plugin's commands run only while its folder has that hash; this computer's own trust file has no say.
   */
  setConsole(list) {
    this.console = (Array.isArray(list) ? list : []).filter((x) => x && ID.test(String(x.plugin)) && /^[a-f0-9]{64}$/.test(String(x.hash)) && Array.isArray(x.entries))
      .slice(0, 60).map((x) => ({ plugin: x.plugin, hash: x.hash, entries: x.entries.filter((k) => typeof k === 'string').slice(0, 30) }));
  }

  readTrust() {
    // account / declined: the account library's copies this computer holds, and the ones the creator turned down here
    try { const t = JSON.parse(readFileSync(this.file, 'utf8')); return { trusted: isObj(t.trusted) ? t.trusted : {}, secrets: isObj(t.secrets) ? t.secrets : {}, settings: isObj(t.settings) ? t.settings : {}, agent: isObj(t.agent) ? t.agent : {}, account: isObj(t.account) ? t.account : {}, declined: isObj(t.declined) ? t.declined : {} }; }
    catch { return { trusted: {}, secrets: {}, settings: {}, agent: {}, account: {}, declined: {} }; }
  }
  writeTrust(t) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    writeFileSync(tmp, JSON.stringify(t, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  updateTrust(fn) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.file + '.lock';
    const deadline = Date.now() + 2000;
    let acquired = false;
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
        acquired = true;
        break;
      } catch (e) {
        if (e?.code !== 'EEXIST') break;
        try { if (Date.now() - statSync(lock).mtimeMs > 15_000) { unlinkSync(lock); continue; } } catch { /* raced */ }
        if (Date.now() >= deadline) break;
        const waitEnd = Date.now() + 5;
        while (Date.now() < waitEnd) { /* short backoff */ }
      }
    }
    try {
      const t = this.readTrust();
      const res = fn(t);
      this.writeTrust(t);
      return res;
    } finally {
      if (acquired) try { unlinkSync(lock); } catch { /* gone */ }
    }
  }

  /** One installed plugin, or null. */
  read(id) {
    if (!ID.test(String(id))) return null;
    const dir = join(this.dir, id), f = join(dir, MANIFEST_FILE);
    try {
      if (statSync(f).size > MAX_MANIFEST) return { id, error: 'Its manifest is larger than 256 KB.' };
      const m = readManifest(JSON.parse(readFileSync(f, 'utf8')), dir);
      if (m.error) return { id, error: m.error };
      if (m.id !== id) return { id, error: `Its folder is "${id}" but its id is "${m.id}".` };
      const compat = checkBridgeCompat(m.bridge, this.bridgeVersion);
      return { ...m, compatible: compat.ok, ...(compat.ok ? {} : { incompatibleReason: compat.reason }) };
    } catch (e) { return existsSync(f) ? { id, error: `Its manifest cannot be read (${String(e?.message || e).slice(0, 100)}).` } : null; }
  }
  /** Every installed plugin, each entry with `trusted` (confirmed with this exact hash). */
  all() {
    let ids = [];
    try { ids = readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && ID.test(d.name)).map((d) => d.name).sort(); } catch { /* none */ }
    const t = this.readTrust();
    // in development mode, the folder's own plugins (devPlugins) come too, and take the place of one with their id
    const dev = this.devPlugins();
    const own = ids.filter((id) => !dev.some((d) => d.id === id)).map((id) => this.read(id)).filter(Boolean).map((m) => {
      if (m.error) return m;
      if (t.agent[m.id]) {
        // written by an agent and confirmed in the console: its whole folder must still have the confirmed hash
        const c = this.console.find((x) => x.plugin === m.id), now = c ? folderHash(join(this.dir, m.id)).hash : null;
        return { ...m, agent: true, entries: m.entries.map((e) => ({ ...e, trusted: e.tier !== 3 || (!!c && now === c.hash && c.entries.includes(`${e.kind} ${e.name}`)) })) };
      }
      return { ...m, entries: m.entries.map((e) => ({ ...e, trusted: e.tier !== 3 || t.trusted[m.id]?.[`${e.kind} ${e.name}`] === e.hash })) };
    });
    return [...own, ...dev];
  }

  // ----- development mode (design 13.4) -----
  /**
   * Development mode for one game folder: its plugins in <folder>/.hearthcade/plugins/<id>/ are used as they are, each
   * change at once, with no confirmation per hash. Only the creator turns it on, on the page (core.mjs setDevMode), for
   * this bridge's session; it is never kept, and nothing an agent or the hub sends turns it on. null turns it off.
   */
  setDev(folder) { this.devFolder = folder ? resolve(folder) : null; }
  get devDir() { return this.devFolder ? join(this.devFolder, DEV_DIR) : null; }
  /** The folder's plugins while development mode is on (else none): every entry counts as confirmed, marked `dev`. */
  devPlugins() {
    const dir = this.devDir;
    if (!dir || resolve(dir) === resolve(this.dir)) return [];
    let ids = [];
    try { ids = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && ID.test(d.name)).map((d) => d.name).sort().slice(0, 10); } catch { return []; }
    return ids.map((id) => {
      const f = join(dir, id, MANIFEST_FILE);
      try {
        if (lstatSync(join(dir, id)).isSymbolicLink()) return { id, dev: true, error: 'Its folder is a link. Write the plugin as a plain folder.' };
        if (statSync(f).size > MAX_MANIFEST) return { id, dev: true, error: 'Its manifest is larger than 256 KB.' };
        const fh = folderHash(join(dir, id));
        if (fh.error) return { id, dev: true, error: fh.error };
        const m = readManifest(JSON.parse(readFileSync(f, 'utf8')), join(dir, id));
        if (m.error) return { id, dev: true, error: m.error };
        if (m.id !== id) return { id, dev: true, error: `Its folder is "${id}" but its id is "${m.id}".` };
        const compat = checkBridgeCompat(m.bridge, this.bridgeVersion);
        return { ...m, dev: true, compatible: compat.ok, ...(compat.ok ? {} : { incompatibleReason: compat.reason }), entries: m.entries.map((e) => ({ ...e, trusted: true })) };
      } catch (e) { return existsSync(f) ? { id, dev: true, error: `Its manifest cannot be read (${String(e?.message || e).slice(0, 160)}).` } : null; }
    }).filter(Boolean);
  }
  /** A cheap fingerprint of the development folder (names, sizes and times of its files): a change reloads. */
  devStamp() {
    const dir = this.devDir;
    if (!dir) return '';
    const parts = [];
    const walk = (d, depth) => {
      let list = [];
      try { list = readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const x of list) {
        if (parts.length > 2000 || x.name === 'node_modules' || x.name === '.git') continue;
        const p = join(d, x.name);
        if (x.isDirectory() && depth < 6) walk(p, depth + 1);
        else if (x.isFile()) { try { const st = statSync(p); parts.push(`${p}|${st.size}|${st.mtimeMs}`); } catch { /* gone */ } }
      }
    };
    walk(dir, 0);
    return parts.sort().join('\n');
  }
  /** The development plugins as the hub shows them for this folder only: no command, as report(). */
  devReport() {
    return this.devPlugins().map((m) => (m.error ? { id: m.id, error: m.error } : { manifest: publicManifest(m), problems: m.problems.slice(0, 20) }));
  }
  /**
   * The HTML of a plugin's page (a "ui" entry), for the workbench page to run in its isolated pane: only an entry
   * confirmed on this computer with the hash its folder has now (or a plugin in development, in its folder), only a
   * plain file inside the plugin's folder, at most MAX_UI_BYTES. { html, hash } or { error }.
   */
  uiPage(plugin, name) {
    const m = this.all().find((x) => x.id === plugin && !x.error);
    const e = m?.entries.find((x) => x.kind === 'ui' && x.name === name);
    if (!e) return { error: 'This page is not in the plugin on this computer.' };
    if (m.compatible === false) return { error: `This plugin is not compatible with this bridge (${m.incompatibleReason}).` };
    if (!e.trusted) return { error: 'This page is not confirmed on this computer yet: confirm the plugin there (its card in the workbench, or "plugin trust" in a terminal).' };
    try {
      const root = realpathSync(e.run.cwd);
      if (lstatSync(e.file).isSymbolicLink()) return { error: 'The page is a link. Write it as a plain file of the plugin\'s folder.' };
      const real = realpathSync(e.file);
      if (relative(root, real).split(sep).includes('..')) return { error: 'The page is outside the plugin\'s folder.' };
      if (statSync(real).size > MAX_UI_BYTES) return { error: `The page is larger than ${MAX_UI_BYTES / 1024} KB. Keep it to one self-contained HTML file.` };
      const buf = readFileSync(real);
      const digest = contentHash(buf);
      if (e.fileDigests?.[e.file] && digest !== e.fileDigests[e.file]) {
        return { error: 'The page changed after confirmation. Re-confirm the plugin before opening it.' };
      }
      if (e.folderHash) {
        const fh = folderHash(root);
        if (fh.error || fh.hash !== e.folderHash) return { error: fh.error || 'The plugin folder changed after confirmation.' };
      }
      return { html: buf.toString('utf8'), hash: digest, reads: e.reads || [], connect: e.connect || [] };
    } catch (x) { return { error: `The page cannot be read (${String(x?.code || x?.message || x).slice(0, 80)}).` }; }
  }
  /** Entries that run something and are not confirmed (new, or changed since). */
  unconfirmed() { return this.all().flatMap((m) => (m.error ? [] : m.entries.filter((e) => e.tier === 3 && !e.trusted).map((e) => ({ plugin: m.id, ...e })))); }

  /** Confirms entries of a plugin (each `kind name` with the hash it has now). */
  trust(id, keys) {
    const m = this.read(id);
    if (!m || m.error) throw new Error(m?.error || `No plugin "${id}" on this computer.`);
    this.updateTrust((t) => {
      if (t.agent[id]) throw new Error(`"${id}" was written by an agent: its commands are confirmed in the console, not here.`);
      const mine = { ...(t.trusted[id] || {}) };
      for (const e of m.entries) if (e.tier === 3 && keys.includes(`${e.kind} ${e.name}`)) mine[`${e.kind} ${e.name}`] = e.hash;
      // a confirmation of an entry the plugin no longer has goes
      for (const k of Object.keys(mine)) if (!m.entries.some((e) => `${e.kind} ${e.name}` === k)) delete mine[k];
      t.trusted[id] = mine;
    });
  }
  setSecret(id, server, header, value) {
    this.updateTrust((t) => {
      t.secrets[id] ??= {}; t.secrets[id][server] ??= {};
      if (value) t.secrets[id][server][header] = String(value).slice(0, 4000); else delete t.secrets[id][server][header];
    });
  }
  /** A secret setting of a plugin, kept on this computer only (empty removes it). */
  setSecretSetting(id, setting, value) {
    this.updateTrust((t) => {
      t.settings[id] ??= {};
      if (value) t.settings[id][setting] = String(value).slice(0, 4000); else delete t.settings[id][setting];
      if (!Object.keys(t.settings[id]).length) delete t.settings[id];
    });
  }
  /**
   * The settings a plugin's hooks and extension modules get (HEARTHCADE_SETTINGS, hc.settings): the account's values
   * (`account`, from the hub: never a secret one), and the secret ones its manifest declares, from this computer.
   */
  settingsFor(id, account = {}) {
    const m = this.all().find((x) => x.id === id && !x.error);
    const out = { ...(isObj(account?.[id]) ? account[id] : {}) };
    const mine = this.readTrust().settings[id] || {};
    for (const k of m?.secretSettings || []) if (typeof mine[k] === 'string') out[k] = mine[k];
    return out;
  }
  /** Installs a plugin's folder (or one manifest file) here, replacing the one with its id. Nothing is confirmed. */
  install(src, raw) {
    let checkDir = src, tmpDir = null;
    if (src) {
      if (lstatSync(src).isSymbolicLink()) throw new Error('The plugin folder is a link. Write it as a plain folder.');
      const fh = folderHash(src);
      if (fh.error) throw new Error(fh.error);
    } else {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      tmpDir = join(this.dir, `.tmp-${process.pid}-${Date.now().toString(36)}`);
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(tmpDir, MANIFEST_FILE), JSON.stringify(raw, null, 2) + '\n');
      checkDir = tmpDir;
    }
    let m;
    try {
      m = readManifest(raw, checkDir);
      if (m.error) throw new Error(m.error);
    } finally {
      if (tmpDir && m?.error) rmSync(tmpDir, { recursive: true, force: true });
    }
    const dest = join(this.dir, m.id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    rmSync(dest, { recursive: true, force: true });
    if (src) {
      cpSync(src, dest, { recursive: true, dereference: false, filter: (p) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(p) });
      const copied = folderHash(dest);
      if (copied.error) { rmSync(dest, { recursive: true, force: true }); throw new Error(copied.error); }
    } else {
      renameSync(tmpDir, dest);
    }
    this.updateTrust((t) => { if (t.agent[m.id]) delete t.agent[m.id]; });
    return this.read(m.id);
  }
  /**
   * An agent's draft the creator confirmed in the console: copied here when it still has the hash they saw, and marked
   * as confirmed there (the console's word is what runs it, never this computer's trust file). Returns the plugin.
   */
  installDraft(cwd, id, hash, from = null) {
    const d = readDraft(cwd, id, from === 'dev' || from === 'draft' ? { from } : {});
    if (d.error) throw new Error(d.error);
    if (d.hash !== hash) throw new Error('The draft changed after it was proposed, so it was not installed. Propose it again.');
    const dest = join(this.dir, id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    rmSync(dest, { recursive: true, force: true });
    cpSync(d.dir, dest, { recursive: true, dereference: false });
    if (folderHash(dest).hash !== hash) { rmSync(dest, { recursive: true, force: true }); throw new Error('The copy does not match the draft the creator saw.'); }
    this.updateTrust((t) => { t.agent[id] = true; delete t.trusted[id]; });
    return this.read(id);
  }
  remove(id) {
    if (!ID.test(String(id)) || !existsSync(join(this.dir, id))) return false;
    rmSync(join(this.dir, id), { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    this.updateTrust((t) => { delete t.trusted[id]; delete t.secrets[id]; delete t.settings[id]; delete t.agent[id]; });
    return true;
  }

  /**
   * The tool servers of the plugins for one agent's new sessions, as ACP's `mcpServers` takes them: the confirmed
   * command servers installed here, and the remote servers (installed here, or on the account: `remote`, from the hub).
   * `off`: "<plugin> <kind> <name>" switched off for this agent on the page. A remote server whose headers have no value
   * set here is left out (its values are only ever kept on this computer).
   */
  mcpServers({ off = [], enabled = null, remote = [], caps = {}, folder = '', hasTools = null, settings = null, limit = 16 } = {}) {
    const out = [], t = this.readTrust();
    const allowed = (plugin, kind, name) => isEntryAllowed(plugin, kind, name, { off, enabled });
    const withSettings = (id, env) => (settings ? [...env.filter((x) => x.name !== 'HEARTHCADE_SETTINGS'), { name: 'HEARTHCADE_SETTINGS', value: JSON.stringify((typeof settings === 'function' ? settings(id) : settings?.[id]) || {}) }] : env);
    const header = (plugin, name, hs) => { const v = t.secrets[plugin]?.[name] || {}; const got = hs.map((h) => ({ name: h, value: v[h] })); return got.every((h) => typeof h.value === 'string' && h.value) ? got : null; };
    const pushRemote = (plugin, e) => {
      if (!allowed(plugin, 'mcpServers', e.name) || out.some((s) => s.name === prefixed(plugin, e.name))) return;
      if (!caps?.mcpCapabilities?.[e.type === 'sse' ? 'sse' : 'http']) return;
      const headers = header(plugin, e.name, e.headers || []);
      if (headers) out.push({ type: e.type === 'sse' ? 'sse' : 'http', name: prefixed(plugin, e.name), url: e.url, headers });
    };
    for (const m of this.all()) {
      if (m.error || m.compatible === false) continue;
      for (const e of m.entries) {
        if (e.kind !== 'mcpServers') continue;
        if (e.tier === 2) { pushRemote(m.id, e); continue; }
        if (!e.trusted || !allowed(m.id, 'mcpServers', e.name)) continue;
        out.push({ name: prefixed(m.id, e.name), command: e.run.command, args: e.run.args, env: withSettings(m.id, e.run.env), _verify: () => verifyEntryIntegrity(e.run.cwd, e) });
      }
      // an extension's tools (hc.registerTool): the module again, in a process the agent starts, serving them over MCP;
      // only one the bridge's own copy says registers tools (`hasTools`)
      for (const e of m.entries) {
        if (e.kind !== 'extensions' || !e.trusted || !allowed(m.id, 'extensions', e.name) || (hasTools && !hasTools(m.id, e.name))) continue;
        if (out.some((s) => s.name === prefixed(m.id, e.name))) continue;
        const permArgs = extensionPermissionArgs({ read: [e.run?.cwd, folder], write: [e.run?.cwd, folder] });
        const extDigest = e.fileDigests?.[e.module] || '';
        out.push({
          name: prefixed(m.id, e.name),
          command: process.execPath,
          args: [...permArgs, EXTENSION_HOST, '--mcp', e.module],
          env: withSettings(m.id, [{ name: 'HEARTHCADE_PLUGIN', value: m.id }, { name: 'HEARTHCADE_FOLDER', value: String(folder || '') }, ...(extDigest ? [{ name: 'HEARTHCADE_EXT_DIGEST', value: extDigest }] : [])]),
          _verify: () => verifyEntryIntegrity(e.run?.cwd, e),
        });
      }
    }
    for (const r of Array.isArray(remote) ? remote : []) {
      if (!isObj(r) || !ID.test(String(r.plugin)) || !ENTRY.test(String(r.name))) continue;
      const url = isSafeRemoteUrl(r.url);
      if (url) pushRemote(r.plugin, { name: r.name, url, type: r.type, headers: strings(r.headers).filter((h) => /^[A-Za-z0-9-]{1,80}$/.test(h)) });
    }
    return Number.isFinite(limit) ? out.slice(0, limit) : out;
  }
  /** One plugin tool server as a view calls it (views.mjs): as agents get it, with its folder for a command. */
  viewServer(plugin, server, { off = [], enabled = null, remote = [], settings = null, folder = '' } = {}) {
    const name = prefixed(plugin, server);
    const s = this.mcpServers({ off, enabled, remote, caps: { mcpCapabilities: { http: true, sse: true } }, folder, settings, limit: Infinity }).find((x) => x.name === name);
    if (!s || s.url) return s || null;
    const e = this.all().find((m) => m.id === plugin)?.entries.find((x) => (x.kind === 'mcpServers' || x.kind === 'extensions') && x.name === server);
    return { ...s, cwd: e?.run?.cwd };
  }
  /** Confirmed extension modules not switched off: what extensions.mjs starts. */
  extensions(offOrOpts = []) {
    const opts = Array.isArray(offOrOpts) ? { off: offOrOpts } : (offOrOpts || {});
    return this.all().flatMap((m) => (m.error || m.compatible === false ? [] : m.entries.filter((e) => e.kind === 'extensions' && e.trusted && isEntryAllowed(m.id, 'extensions', e.name, opts)).map((e) => ({ plugin: m.id, pluginName: m.name, name: e.name, module: e.module, dir: e.run.cwd, hash: e.hash, gates: e.gates || [], fileDigests: e.fileDigests, folderHash: e.folderHash }))));
  }
  /** Confirmed agent commands, by id "plugin:<plugin>.<agent>". */
  agents() {
    return this.all().flatMap((m) => (m.error || m.compatible === false ? [] : m.entries.filter((e) => e.kind === 'agents' && e.trusted).map((e) => ({ id: `plugin:${m.id}.${e.name}`, name: e.title || e.name, plugin: m.id, run: e.run, entry: e, dir: e.run.cwd, hash: e.hash }))));
  }
  /** Confirmed hooks for an event. */
  hooks(event, offOrOpts = [], kind = 'check') {
    const opts = Array.isArray(offOrOpts) ? { off: offOrOpts } : (offOrOpts || {});
    return this.all().flatMap((m) => (m.error || m.compatible === false ? [] : m.entries.filter((e) => e.kind === 'hooks' && e.trusted && e.on === event && (e.hook || 'check') === kind && isEntryAllowed(m.id, 'hooks', e.name, opts)).map((e) => ({ plugin: m.id, pluginName: m.name, ...e }))));
  }
  /** What this computer tells the hub: each plugin's manifest without anything it runs, and which entries are confirmed. */
  report() {
    return this.all().filter((m) => !m.error && !m.dev).slice(0, 30).map((m) => ({
      manifest: publicManifest(m),
      confirmed: m.entries.filter((e) => e.tier === 3 && e.trusted).map((e) => `${e.kind} ${e.name}`),
      ...(m.compatible === false ? { compatible: false, incompatibleReason: m.incompatibleReason } : {}),
    }));
  }
}

// ----- the terminal -------------------------------------------------------------------------------------------------
/** Reads one line from the terminal (or whatever stdin is): lines that came in together wait for the next question. */
let inBuf = '', inEnded = false;
function ask(q) {
  process.stdout.write(q);
  return new Promise((res) => {
    const take = () => { const i = inBuf.indexOf('\n'); if (i < 0 && !inEnded) return false; const line = i < 0 ? inBuf : inBuf.slice(0, i); inBuf = i < 0 ? '' : inBuf.slice(i + 1); res(line.trim()); return true; };
    if (take()) return;
    const on = (d) => { inBuf += d; if (take()) { process.stdin.off('data', on); process.stdin.off('end', end); process.stdin.pause(); } };
    const end = () => { inEnded = true; process.stdin.off('data', on); take(); };
    process.stdin.setEncoding('utf8'); process.stdin.on('data', on); process.stdin.once('end', end); process.stdin.resume();
  });
}
const showRun = (e) => (e.kind === 'extensions' ? ['node', e.module] : e.kind === 'ui' ? ['page', e.fileRel, ...(e.reads || []).map((k) => `reads:${k}`), ...(e.connect || []).map((o) => `connect:${o}`)] : [e.run.command, ...e.run.args]).map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');

/** Asks about each unconfirmed entry of a plugin, one at a time; confirms those answered "y". */
async function confirmEntries(lp, m, say) {
  const todo = m.entries.filter((e) => e.tier === 3 && !e.trusted);
  if (!todo.length) { say('  Nothing in it runs on this computer, or all of it is confirmed already.'); return []; }
  say(`  ${m.name} wants to run ${todo.length === 1 ? 'this command' : 'these commands'} on this computer:`);
  const yes = [];
  for (const e of todo) {
    say('');
    say(`  ${e.kind === 'mcpServers' ? 'Tool server' : e.kind === 'agents' ? 'Agent' : e.kind === 'extensions' ? 'Extension module (runs in the bridge, can listen to the team\'s events, add tools, commands and views)' : e.kind === 'ui' ? 'Page (shown in an isolated pane of the workbench)' : `Hook (on ${e.on})`} "${e.name}"`);
    if (e.kind === 'ui' && e.reads?.length) say(`    reads    ${e.reads.map((k) => READ_TEXT[k]).join('; ')}. Once the page has it, it can leave this computer.`);
    if (e.kind === 'ui' && e.connect?.length) say(`    connect  ${e.connect.join(', ')}`);
    say(`    runs     ${showRun(e)}`);
    say(`    in       ${e.run.cwd}`);
    if (e.run.env.length) say(`    with     ${e.run.env.map((x) => `${x.name}=${/[\s\u0000-\u001f]/.test(x.value) ? JSON.stringify(x.value) : x.value}`).join(' ')}`);
    const a = (await ask('    Allow it? [y/N] ')).toLowerCase();
    if (a === 'y' || a === 'yes') yes.push(`${e.kind} ${e.name}`);
  }
  if (yes.length) lp.trust(m.id, yes);
  say('');
  say(`  Confirmed ${yes.length} of ${todo.length}. ${yes.length < todo.length ? `Run "plugin trust ${m.id}" to be asked again.` : ''}`);
  return yes;
}

/**
 * `hearthcade-acp plugin add <folder | manifest file | https link>`, `plugin list`, `plugin trust <id>`,
 * `plugin remove <id>`, `plugin secret <id> <server> <Header>`, `plugin setting <id> <setting>`. Returns the exit code.
 */
export async function pluginCli(argv, { say = console.log, home, serverOrigin, userId, fetchImpl = fetch, lookup = dnsLookup } = {}) {
  const lp = new LocalPlugins({ ...(home ? { home } : {}), ...(serverOrigin ? { serverOrigin } : {}), ...(userId ? { userId } : {}) });
  const [op, ...rest] = argv;
  if (op === 'add') {
    const src = rest[0];
    if (!src) { say('Usage: plugin add <folder | hearthcade-plugin.json | https://…>'); return 2; }
    let raw, folder = null;
    if (/^https?:\/\//i.test(src)) {
      let text;
      try {
        text = await fetchRemotePlugin(src, { fetchImpl, lookup, maxBytes: MAX_PLUGIN_ARCHIVE_BYTES });
      } catch (e) {
        say(String(e?.message || e));
        return 1;
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST) { say('That plugin file is larger than 256 KB.'); return 1; }
      try { raw = JSON.parse(text); } catch { say('That link is not a plugin file.'); return 1; }
    } else {
      const p = resolve(src);
      if (!existsSync(p)) { say(`${p} does not exist.`); return 1; }
      // a folder is copied whole (its scripts with it); a single file is the manifest alone
      if (statSync(p).isDirectory()) folder = p;
      const f = folder ? join(p, MANIFEST_FILE) : p;
      try { raw = JSON.parse(readFileSync(f, 'utf8')); } catch { say(`${f} is not a plugin file.`); return 1; }
    }
    let m;
    try { m = lp.install(folder, raw); } catch (e) { say(String(e.message || e)); return 1; }
    say(`  Installed ${m.name} ${m.version} in ${join(lp.dir, m.id)}`);
    if (m.compatible === false) say(`  warning: ${m.incompatibleReason}`);
    for (const p of m.problems) say(`  note: ${p}`);
    const t = lp.all().find((x) => x.id === m.id);
    await confirmEntries(lp, t, say);
    say('  It shows in the workbench the next time an agent starts on this computer.');
    return 0;
  }
  if (op === 'trust') {
    const m = lp.all().find((x) => x.id === rest[0]);
    if (!m) { say(`No plugin "${rest[0] || ''}" on this computer. "plugin list" shows them.`); return 1; }
    if (m.error) { say(m.error); return 1; }
    await confirmEntries(lp, m, say);
    return 0;
  }
  if (op === 'remove') { const ok = lp.remove(rest[0]); say(ok ? `  Removed ${rest[0]} and what was confirmed of it.` : `No plugin "${rest[0] || ''}" on this computer.`); return ok ? 0 : 1; }
  if (op === 'secret') {
    const [id, server, header] = rest;
    if (!id || !server || !header) { say('Usage: plugin secret <plugin> <server> <Header>'); return 2; }
    const v = await ask(`  Value of ${header} for ${id} ${server} (empty removes it): `);
    lp.setSecret(id, server, header, v);
    say('  Kept on this computer only.');
    return 0;
  }
  if (op === 'setting') {
    const [id, setting] = rest;
    if (!id || !setting) { say('Usage: plugin setting <plugin> <setting>'); return 2; }
    const m = lp.all().find((x) => x.id === id && !x.error);
    if (!m) { say(`No plugin "${id}" on this computer. "plugin list" shows them.`); return 1; }
    if (!m.secretSettings?.includes(setting)) { say(`"${setting}" is not a secret setting of ${id}. Its other settings come from the plugin: ask an agent to change their defaults.`); return 1; }
    const v = await ask(`  Value of ${setting} for ${id} (empty removes it): `);
    lp.setSecretSetting(id, setting, v);
    say('  Kept on this computer only. Agents started from now on use it.');
    return 0;
  }
  if (op === 'list' || !op) {
    const all = lp.all();
    if (!all.length) { say(`  No plugins in ${lp.dir}.`); return 0; }
    for (const m of all) {
      if (m.error) { say(`  ${m.id}: ${m.error}`); continue; }
      say(`  ${m.name} ${m.version} (${m.id})`);
      for (const e of m.entries) say(`    ${e.tier === 3 ? (e.trusted ? '✓' : '✗ not confirmed') : '·'} ${e.kind} ${e.name}${e.tier === 3 ? '  ' + showRun(e) : e.url ? '  ' + e.url : ''}`);
    }
    return 0;
  }
  say('Usage: plugin add <folder|file|https link> | list | trust <id> | remove <id> | secret <id> <server> <Header> | setting <id> <setting>');
  return 2;
}

// ----- check hooks (phase 4) --------------------------------------------------------------------------------------------
export const CHECK_OUTPUT_MAX = 2000;
/** Spawns a command without a shell on POSIX or for direct/resolved .exe/node on Windows; .cmd/.bat uses winCommandLine. */
export function spawnCommand(command, args, opts, { platform = process.platform, spawn = nodeSpawn, path = process.env.PATH || process.env.Path || '' } = {}) {
  const win = platform === 'win32';
  if (!win) return spawn(command, args, { ...opts, windowsHide: true });
  const resolved = resolveWindowsExe(command, { path });
  if (resolved.direct) return spawn(resolved.command, args, { ...opts, shell: false, windowsHide: true });
  return spawn(winCommandLine(command, args), [], { ...opts, shell: true, windowsHide: true });
}

/**
 * Instance-scoped circuit breaker keyed by `(bridgeInstanceId, pluginId, hookSig)`.
 * Trips after PAUSE_AFTER consecutive unfinished/timed-out/error runs and FAILS CLOSED until reset
 * (via manifest update, manual re-enable, or bridge restart).
 */
export const PAUSE_AFTER = 3;
export class HookCircuitBreaker {
  constructor(bridgeInstanceId = 'default') {
    this.bridgeInstanceId = String(bridgeInstanceId || 'default');
    this.entries = new Map(); // `${bridgeInstanceId}|${pluginId}|${hookSig}` -> state
  }
  _key(pluginId, hookSig) {
    return `${this.bridgeInstanceId}|${String(pluginId || '')}|${String(hookSig || '')}`;
  }
  isTripped(pluginId, hookSig) {
    return !!this.entries.get(this._key(pluginId, hookSig))?.paused;
  }
  get(pluginId, hookSig) {
    return this.entries.get(this._key(pluginId, hookSig)) || null;
  }
  record(meta, finished, errorReason = '') {
    const plugin = String(meta.plugin || ''), hookSig = String(meta.hookSig || meta.hash || meta.name || '');
    const k = this._key(plugin, hookSig);
    if (finished) {
      this.entries.delete(k);
      return { tripped: false, note: null };
    }
    const prev = this.entries.get(k) || {
      bridgeInstanceId: this.bridgeInstanceId,
      plugin,
      pluginName: meta.pluginName || plugin,
      name: meta.name || '',
      event: meta.event || meta.on || '',
      kind: meta.kind || meta.hook || '',
      hookSig,
      misses: 0,
      paused: false,
      lastError: '',
      trippedAt: null,
    };
    prev.misses += 1;
    prev.lastError = String(errorReason || 'did not finish').slice(0, 300);
    if (prev.misses >= PAUSE_AFTER && !prev.paused) {
      prev.paused = true;
      prev.trippedAt = Date.now();
      this.entries.set(k, prev);
      return {
        tripped: true,
        note: `The ${prev.kind || 'hook'} "${prev.name}" of the plugin "${prev.pluginName}" did not finish ${prev.misses} times in a row and is paused (fail-closed) until re-enabled or updated.`,
      };
    }
    this.entries.set(k, prev);
    return { tripped: prev.paused, note: null };
  }
  resetPlugin(pluginId) {
    for (const [k, v] of this.entries) if (v.plugin === pluginId) this.entries.delete(k);
  }
  resetHook(pluginId, hookSig) {
    this.entries.delete(this._key(pluginId, hookSig));
  }
  resetByName(pluginId, name) {
    for (const [k, v] of this.entries) if (v.plugin === pluginId && v.name === name) this.entries.delete(k);
  }
  reset({ pluginId, name, sig } = {}) {
    if (!pluginId) { this.resetAll(); return; }
    if (sig && this.entries.has(this._key(pluginId, sig))) { this.entries.delete(this._key(pluginId, sig)); return; }
    if (name) { this.resetByName(pluginId, name); return; }
    this.resetPlugin(pluginId);
  }
  reconcile(validPairs) {
    const valid = new Set(validPairs.map(([p, s]) => this._key(p, s)));
    for (const k of this.entries.keys()) if (!valid.has(k)) this.entries.delete(k);
  }
  resetAll() {
    this.entries.clear();
  }
  status() {
    return [...this.entries.values()].map((v) => ({ ...v }));
  }
}

const defaultBreakers = new Map();
export function getHookBreaker(o = {}) {
  if (o?.breaker instanceof HookCircuitBreaker) return o.breaker;
  const id = String(o?.bridgeInstanceId || 'default');
  let b = defaultBreakers.get(id);
  if (!b) { b = new HookCircuitBreaker(id); defaultBreakers.set(id, b); }
  return b;
}
export const resetHookPauses = (bridgeInstanceId = null) => {
  if (bridgeInstanceId) defaultBreakers.get(String(bridgeInstanceId))?.resetAll();
  else for (const b of defaultBreakers.values()) b.resetAll();
};
const hookSigOf = (h) => `${h.hash || h.name}:${h.on || ''}:${h.hook || 'check'}`;

/**
 * Runs the confirmed check hooks of an event, one after the other, each with the event as JSON on its standard input.
 * Fail-closed when circuit breaker is tripped so broken check hooks never cause 5-minute hangs.
 */
export async function runChecks(lp, event, payload, o = {}) {
  if (!lp) return [];
  let hooks;
  try { hooks = lp.hooks(event, { off: o.off || [], enabled: o.enabled ?? null }, 'check'); } catch { return []; }
  const breaker = getHookBreaker(o);
  const out = [];
  for (const h of hooks.slice(0, 10)) {
    const sig = hookSigOf(h);
    if (breaker.isTripped(h.plugin, sig)) {
      const st = breaker.get(h.plugin, sig);
      out.push({
        plugin: h.plugin, pluginName: h.pluginName, name: h.name, event,
        ok: false,
        output: `Paused after ${PAUSE_AFTER} consecutive failures (${st?.lastError || 'did not finish'}). Re-enable or update the plugin to reset.`,
        ms: 0, finished: false, circuitBroken: true,
      });
      continue;
    }
    const r = await runCheck(h, event, payload, o);
    breaker.record({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, event, kind: 'check', hookSig: sig }, r.finished, r.output);
    out.push(r);
  }
  return out;
}

/**
 * Runs the confirmed gate hooks of an event, in install order, until one stops the step. A gate passes with exit code
 * 0; anything else stops it. Tripped circuit breakers FAIL CLOSED and block the step immediately.
 */
export async function runGates(lp, event, payload, o = {}) {
  const out = { blocked: null, ran: [], notes: [] };
  if (!lp) return out;
  let hooks;
  try { hooks = lp.hooks(event, { off: o.off || [], enabled: o.enabled ?? null }, 'gate'); } catch { return out; }
  const breaker = getHookBreaker(o);
  for (const h of hooks.slice(0, 10)) {
    const sig = hookSigOf(h);
    if (breaker.isTripped(h.plugin, sig)) {
      const st = breaker.get(h.plugin, sig);
      const reason = `The gate "${h.name}" of plugin "${h.pluginName}" is paused after ${PAUSE_AFTER} consecutive failures (${st?.lastError || 'did not finish'}). Re-enable or update the plugin to reset.`;
      out.ran.push({ plugin: h.plugin, name: h.name, ok: false, circuitBroken: true });
      out.blocked = { plugin: h.plugin, pluginName: h.pluginName, name: h.name, reason: reason.slice(0, GATE_REASON_MAX), circuitBroken: true };
      break;
    }
    const r = await runCheck(h, event, payload, o);
    const rec = breaker.record({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, event, kind: 'gate', hookSig: sig }, r.finished, r.output);
    if (rec.note) out.notes.push(rec.note);
    out.ran.push({ plugin: h.plugin, name: h.name, ok: r.ok });
    if (!r.ok) { out.blocked = { plugin: h.plugin, pluginName: h.pluginName, name: h.name, reason: (r.output || 'It gave no reason.').slice(0, GATE_REASON_MAX) }; break; }
  }
  return out;
}

/**
 * Runs the confirmed context hooks of an event: what each prints (exit code 0) is text for the agent, at most
 * CONTEXT_MAX characters, given in a block labelled with the plugin's name. One that fails adds nothing.
 */
export async function runContext(lp, event, payload, o = {}) {
  const out = { blocks: [], notes: [] };
  if (!lp) return out;
  let hooks;
  try { hooks = lp.hooks(event, { off: o.off || [], enabled: o.enabled ?? null }, 'context'); } catch { return out; }
  const breaker = getHookBreaker(o);
  for (const h of hooks.slice(0, 10)) {
    const sig = hookSigOf(h);
    if (breaker.isTripped(h.plugin, sig)) continue;
    const r = await runCheck(h, event, payload, { ...o, max: CONTEXT_MAX });
    const rec = breaker.record({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, event, kind: 'context', hookSig: sig }, r.finished, r.output);
    if (rec.note) out.notes.push(rec.note);
    if (r.ok && r.output.trim()) out.blocks.push({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, text: r.output.slice(0, CONTEXT_MAX) });
  }
  return out;
}
function runCheck(h, event, payload, o) {
  const spawn = o.spawn || nodeSpawn, began = Date.now();
  const integ = verifyEntryIntegrity(h.run?.cwd, h);
  if (!integ.ok) {
    return Promise.resolve({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, event, ok: false, output: integ.reason.slice(0, o.max || CHECK_OUTPUT_MAX), ms: Date.now() - began, finished: true });
  }
  const env = safeChildEnv([
    ...(h.run.env || []),
    { name: 'HEARTHCADE_EVENT', value: event },
    { name: 'HEARTHCADE_FOLDER', value: String(payload?.folder || '') },
    { name: 'HEARTHCADE_SETTINGS', value: JSON.stringify(o.settings?.(h.plugin) || {}) },
  ]);
  const ms = Math.min(300, Math.max(1, h.timeoutSec || 60)) * 1000, max = o.max || CHECK_OUTPUT_MAX;
  return new Promise((done) => {
    let text = '', settled = false, timer = null, p, finished = false;
    const finish = (ok, extra) => {
      if (settled) return; settled = true; clearTimeout(timer);
      let output = (text + (extra ? (text ? '\n' : '') + extra : '')).replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (output.length > max) output = output.slice(0, max - 1) + '…';
      done({ plugin: h.plugin, pluginName: h.pluginName, name: h.name, event, ok, output, ms: Date.now() - began, finished });
    };
    try {
      p = spawnCommand(h.run.command, h.run.args, { cwd: h.run.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }, { platform: o.platform || process.platform, spawn });
    } catch (e) { finish(false, `It could not start: ${e?.message || e}`); return; }
    const take = (d) => { if (text.length < max * 2) text += String(d); };
    p.stdout?.on('data', take); p.stderr?.on('data', take);
    p.stdin?.on('error', () => {});
    try { p.stdin?.end(JSON.stringify({ event, ...payload })); } catch { /* it does not read it */ }
    timer = setTimeout(() => { killProcessTree(p, o.platform || process.platform, spawn); finish(false, `It did not finish within ${ms / 1000} s.`); }, ms);
    p.on('error', (e) => finish(false, e?.code === 'ENOENT' ? `Command not found: ${h.run.command}` : `It could not start: ${e?.message || e}`));
    p.on('close', (code) => { finished = code !== null; finish(code === 0, code === 0 ? '' : `Exit code ${code}.`); });
  });
}

// ----- plugins an agent writes (design section 10) ----------------------------------------------------------------------
// An agent writes a plugin in the game folder's .hearthcade/plugin-drafts/<id>/ with its own file tools, checks it
// (plugin_validate) and proposes it (plugin_propose). The bridge reads the draft and hashes the whole folder; the
// creator decides in the console. Nothing here installs anything.
export const DRAFTS = join('.hearthcade', 'plugin-drafts');
/** Where plugins in development live in a game folder (design 13.4): used as they are while development mode is on. */
export const DEV_DIR = join('.hearthcade', 'plugins');
export const MAX_DRAFT_FILES = 200, MAX_DRAFT_BYTES = 5 * 1024 * 1024;
const DRAFT_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;

/**
 * The hash of a whole folder: every file, sorted by path, its path and its content's hash. A link (to a file or a
 * folder) is refused, and so is a folder past MAX_DRAFT_FILES files or MAX_DRAFT_BYTES in all: { hash, files } or
 * { error }.
 */
export function folderHash(dir) {
  const files = [];
  let bytes = 0;
  const walk = (rel) => {
    const abs = rel ? join(dir, rel) : dir;
    for (const name of readdirSync(abs).sort()) {
      const r = rel ? rel + '/' + name : name, st = lstatSync(join(abs, name));
      if (st.isSymbolicLink()) throw new Error(`${r} is a link. A plugin folder holds plain files only.`);
      if (st.isDirectory()) { walk(r); continue; }
      if (!st.isFile()) throw new Error(`${r} is not a plain file.`);
      if (files.length >= MAX_DRAFT_FILES) throw new Error(`The folder has more than ${MAX_DRAFT_FILES} files.`);
      bytes += st.size;
      if (bytes > MAX_DRAFT_BYTES) throw new Error(`The folder is larger than ${MAX_DRAFT_BYTES / 1024 / 1024} MB.`);
      files.push({ path: r, size: st.size });
    }
  };
  try { walk(''); } catch (e) { return { error: String(e?.message || e) }; }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = createHash('sha256');
  for (const f of files) h.update(f.path + '\0' + contentHash(readFileSync(join(dir, f.path))) + '\n');
  return { hash: h.digest('hex'), files };
}

/** A draft in a game folder: its manifest, the whole folder's hash and files, and the entries that would run here. */
export function readDraft(cwd, id, o = {}) {
  if (typeof id !== 'string' || !DRAFT_ID.test(id)) return { error: 'Name the draft by its plugin id: lower-case letters, digits and "-", 2 to 40 characters.' };
  const hasDev = resolve(cwd, DEV_DIR) !== resolve(pluginsDir()) && existsSync(join(cwd, DEV_DIR, id));
  const hasDraft = existsSync(join(cwd, DRAFTS, id));
  let base;
  if (o.from === 'dev') base = DEV_DIR;
  else if (o.from === 'draft') base = DRAFTS;
  else if (hasDev && hasDraft) return { error: `Both ${DEV_DIR.replace(/\\/g, '/')}/${id}/ and ${DRAFTS.replace(/\\/g, '/')}/${id}/ exist. Remove one so there is no ambiguity about which plugin is proposed.` };
  else base = hasDev ? DEV_DIR : DRAFTS;
  const DR = base.replace(/\\/g, '/'), from = base === DEV_DIR ? 'dev' : 'draft';
  const root = join(cwd, base), dir = join(root, id);
  let real;
  try { if (lstatSync(dir).isSymbolicLink()) return { error: `${DR}/${id} is a link. Write the draft as a plain folder.` }; real = realpathSync(dir); }
  catch { return { error: o.from ? `There is no plugin at ${DR}/${id}/. Write the plugin there first, with its manifest in hearthcade-plugin.json.` : `There is no plugin at ${DEV_DIR.replace(/\\/g, '/')}/${id}/ or ${DRAFTS.replace(/\\/g, '/')}/${id}/. Write the plugin there first, with its manifest in hearthcade-plugin.json.` }; }
  let realRoot; try { realRoot = realpathSync(root); } catch { realRoot = root; }
  if (relative(realRoot, real).split(sep).includes('..') || !statSync(real).isDirectory()) return { error: `The draft must be a folder inside ${DR}/.` };
  const f = join(real, 'hearthcade-plugin.json');
  if (!existsSync(f)) return { error: `${DR}/${id}/hearthcade-plugin.json is missing.` };
  if (statSync(f).size > MAX_MANIFEST) return { error: 'hearthcade-plugin.json is larger than 256 KB.' };
  let manifest;
  try { manifest = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return { error: `hearthcade-plugin.json is not valid JSON: ${e?.message || e}` }; }
  if (!isObj(manifest) || manifest.id !== id) return { error: `The manifest's "id" must be "${id}", the draft folder's name.` };
  const fh = folderHash(real);
  if (fh.error) return { error: fh.error };
  const local = readManifest(manifest, real);
  return {
    dir: real, from, at: `${DR}/${id}`, manifest, hash: fh.hash, files: fh.files,
    commands: local.error ? [] : local.entries.filter((e) => e.tier === 3).map((e) => ({
      entry: `${e.kind} ${e.name}`,
      ...(e.kind === 'extensions' ? { command: 'node', args: [e.moduleRel] }
        : e.kind === 'ui' ? { command: 'page', args: [e.fileRel, ...(e.reads || []).map((k) => `reads:${k}`), ...(e.connect || []).map((c) => `connect:${c}`)] }
        : { command: e.run.command, args: e.run.args, ...(e.run.env.length ? { env: e.run.env } : {}) }),
    })),
    localError: local.error || null,
  };
}

/**
 * A new plugin in development, written from the minimal example that ships with the bridge: a manifest, and (unless
 * `data`) an extension module with a command, a tool, a view in the right rail and context for new sessions. Refused
 * when the folder exists. Returns the files written, relative to the game folder.
 */
const SCAFFOLD_PAGE = `<!doctype html>
<html>
<head>
<style>
  /* the workbench's look is already here (surface, row, stack, dim, btn-primary, pill…); add only layout */
  .list { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; }
</style>
</head>
<body>
  <h1>My page</h1>
  <p class="dim">A page of this plugin, in an isolated pane: no network, no account. hc talks to the workbench.</p>
  <div class="surface stack">
    <div class="row"><span class="grow">Opened <b id="n">…</b> times</span><span class="pill" id="where"></span></div>
    <div class="row"><button class="btn-primary" id="ask">Ask the agent</button><button id="close">Close</button></div>
  </div>
  <script>
    document.getElementById('where').textContent = hc.context.workspace || '';
    hc.state.get().then(async (s) => { const n = ((s && s.opened) || 0) + 1; await hc.state.set({ opened: n }); document.getElementById('n').textContent = n; });
    document.getElementById('ask').onclick = () => hc.compose('List the sprites of this game.');
    document.getElementById('close').onclick = () => hc.close();
  </script>
</body>
</html>
`;

export function scaffold(cwd, id, { name, data = false, page = false } = {}) {
  if (typeof id !== 'string' || !DRAFT_ID.test(id) || RESERVED.has(id) || id.startsWith('hearthcade-')) return { error: 'Give the plugin an id: lower-case letters, digits and "-", 2 to 40 characters, not starting with "hearthcade-".' };
  const dir = join(cwd, DEV_DIR, id), at = `${DEV_DIR.replace(/\\/g, '/')}/${id}`;
  if (existsSync(dir)) return { error: `${at}/ exists already. Edit it, or pick another id.` };
  const title = typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : id;
  const manifest = page
    ? { kind: PLUGIN_KIND, v: 1, id, name: title, version: '0.1.0', description: 'What it adds, in one line.', permissions: ['ui', 'views'], contributes: { ui: [{ id: 'main', file: './ui/index.html' }], views: [{ id: 'main', slot: 'page', title: { en: title, zh: title }, ui: 'main' }], menus: [{ slot: 'menubar', menu: { en: title, zh: title }, view: 'main' }] } }
    : data
    ? { kind: PLUGIN_KIND, v: 1, id, name: title, version: '0.1.0', description: 'What it adds, in one line.', permissions: [], contributes: { commands: [{ id: 'hello', title: { en: 'Hello', zh: '你好' }, description: { en: 'An example command', zh: '示例命令' }, prompt: 'Say hello and list the files of this game. {{input}}' }] } }
    : { kind: PLUGIN_KIND, v: 1, id, name: title, version: '0.1.0', description: 'What it adds, in one line.', permissions: ['extensions:local', 'views'], contributes: { extensions: [{ id: 'main', module: './extension.mjs' }], views: [{ id: 'status', title: { en: title, zh: title }, slot: 'rail', extension: 'main' }] } };
  const files = { [MANIFEST_FILE]: JSON.stringify(manifest, null, 2) + '\n' };
  if (page) files['ui/index.html'] = SCAFFOLD_PAGE;
  else if (!data) files['extension.mjs'] = SCAFFOLD_MODULE;
  mkdirSync(page ? join(dir, 'ui') : dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return { at, files: Object.keys(files).map((f) => `${at}/${f}`) };
}
/** The extension module a new plugin starts from: every part of hc, in a few lines, cross-platform. */
export const SCAFFOLD_MODULE = `// An extension module (plugin_guide, "extensions"). It runs on the creator's computer in a process of its own.
// Cross-platform: Node's own modules only, paths with node:path, no shell.
import { readdirSync } from 'node:fs';

export default function (hc) {
  // context for every new session of an agent in this folder
  hc.on('session.started', () => 'This game keeps its sprites in assets/.');

  // a check when a member hands a task in: it reports, the lead reads it
  hc.on('task.submitted', async (e) => {
    const n = ((await hc.state.get('handedIn')) || 0) + 1;
    await hc.state.set('handedIn', n);
    hc.setView('status', { title: n + ' tasks handed in', fields: [{ label: 'Last', value: e.task?.title || '' }] });
    return { ok: true, output: 'Counted.' };
  });

  // a tool agents can call
  hc.registerTool({
    name: 'list_files', description: 'Lists the files at the top of the game folder.',
    parameters: { type: 'object', properties: {} },
    execute: async () => readdirSync(hc.folder).join('\\n'),
  });

  // a / command: the text goes in the message box, to read and send
  hc.registerCommand({ name: 'review', title: 'Review', description: 'Ask for a review', run: async (selection) => 'Review this: ' + (selection || '') });

  hc.setView('status', { title: 'Ready' });
}
`;

/** A plugin in real use: the platform's hearthcade-publishing (plugins/hearthcade-publishing in the site's repo), its
 *  text cut to English and 简体中文 (tests/acp-plugins.mjs keeps the copy in step). */
function realExample() {
  try { return JSON.stringify(JSON.parse(readFileSync(new URL('./plugin-example.json', import.meta.url), 'utf8')), null, 1); } catch { return ''; }
}
const EXAMPLE = realExample();

/** Two more real plugins, short enough to quote whole: a theme and a plugin that runs commands (plugins/ in the site's
 *  repo; tests/acp-plugins.mjs checks these copies against those files). */
const THEME_EXAMPLE = `{
 "kind": "hearthcade-plugin", "v": 1, "id": "dusk-colours", "name": "Dusk colours", "version": "1.0.0",
 "description": "A calm teal accent for the workbench, by day and at night.", "author": "you",
 "permissions": [],
 "contributes": {
  "themes": [{ "id": "dusk", "name": { "en": "Dusk", "zh": "黄昏" },
   "colors": { "accent": "#0b6e68", "canvas": "#f7f5f0", "side": "#efebe3", "nightAccent": "#0f7e77", "nightCanvas": "#161a1d", "nightSide": "#1d2226" } }]
 }
}`;
const COMMAND_EXAMPLE = `{
  "kind": "hearthcade-plugin", "v": 1, "id": "test-on-submit", "name": "Test on submit", "version": "1.1.0",
  "permissions": ["hooks:local", "mcp:local", "views"],
  "contributes": {
    "hooks": [
      { "id": "run-tests", "on": "task.submitted", "kind": "check", "command": "node", "args": ["./run-tests.mjs"], "timeoutSec": 180 }
    ],
    "mcpServers": {
      "tests": { "command": "node", "args": ["./server.mjs"] }
    },
    "views": [
      { "id": "tests", "title": { "en": "Tests", "zh": "测试" }, "slot": "rail", "tool": "tests.test_status", "refresh": "task" },
      { "id": "tests-status", "title": { "en": "Tests", "zh": "测试" }, "slot": "status", "tool": "tests.test_status", "refresh": 60 }
    ],
    "commands": [
      { "id": "why-failed", "title": { "en": "Why did the tests fail?", "zh": "测试为什么失败？" }, "description": { "en": "Ask about a task's failing tests", "zh": "询问某个任务的测试失败原因" },
        "prompt": "Run run_tests and explain why the tests fail after task {{task.id}} ({{task.title}}). Fix it if it is small." }
    ],
    "menus": [
      { "command": "why-failed", "slot": "task" }
    ]
  }
}`;

/** The right rail's sections and the left rail's groups a layout names (src/acp-plugin-core.ts RAIL_SECTIONS, SIDE_GROUPS). */
export const RAIL_SECTIONS = { board: 'the studio board', team: 'team tasks', plan: 'the plan', env: 'Environment', views: 'plugin views (slot "rail")', sidelinks: 'side panel links (slot "side")' };
export const SIDE_GROUPS = { agents: 'the agents', sessions: 'the sessions' };
const RAIL_NAMES = Object.entries(RAIL_SECTIONS).map(([k, v]) => `"${k}" ${v}`).join(', '), SIDE_NAMES = Object.entries(SIDE_GROUPS).map(([k, v]) => `"${k}" ${v}`).join(', ');
/**
 * What plugin_guide tells an agent: everything needed to write a plugin that installs the first time. Connected agents
 * are the main authors of plugins, so this is the full reference, kept in step with the checker (src/acp-plugins.ts
 * cleanManifest, readManifest above): tests/acp-plugins.mjs fails if a contribution kind, permission, hook event or limit
 * is missing here. The person-facing copy is docs/workbench-plugins.md.
 */
export const PLUGIN_GUIDE = `How to write a HearthCade workbench plugin (the complete reference).

## 1. What a plugin is
A plugin is one JSON file, hearthcade-plugin.json, that adds things to the HearthCade workbench: roles a team member can start from, team and board templates, limit presets, slash commands and where else they are offered (menus), guidance text for agents, colour themes (colours, corners, type size and density), a panel layout, settings the creator sets, tool servers (MCP), agents, check hooks, cards in the conversation, views in fixed places of the panels, and extension modules (JavaScript that listens to the team's events and adds tools, commands and views). Most of it is plain data the page shows; only tool servers with a "command", "agents", "hooks" and "extensions" run anything, and those run only on the creator's computer after the creator confirms them.
The creator switches a plugin on or off (for the whole account, or off in one folder). There is no settings page and no catalog: the creator's plugins are the ones agents write for them, and to change one (a setting's value, how the panels are arranged, a theme's colours, a command) they ask an agent. Make every entry useful as written, with defaults that work.

## 2. How you write and hand one in
1. Write it in this game folder, in ${DRAFTS.replace(/\\/g, '/')}/<id>/, with your own file tools. The manifest is <id>/hearthcade-plugin.json; files a command entry runs (a script, a server) go in the same folder and are named with "./" paths.
2. Call plugin_validate with the id. It checks the draft exactly as installing it would and says what would be kept, what would be dropped and why. Fix everything it reports and validate again until it reports nothing you did not mean.
3. Call plugin_propose with the id and one sentence on what it is for. The creator reads it on a card in the console: every permission, every address, the whole briefing, and each command it would run on their computer. They install it or turn it down.
4. You hear their answer in a <plugin_report> with your next turn (or call plugin_status). Do not edit the draft after proposing: the console pins the folder's hash, and a changed folder cannot be installed (its commands would not run).
5. To change an installed plugin: edit the draft, raise "version" (1.0.0 to 1.0.1), validate and propose again. The creator sees what changed. When the creator asks you to change a setting or the layout, do it this way: change the setting's "default" (or the "layout", "themes", ...) in the plugin's own draft (or ~/.hearthcade/plugins/<id>/ copied into a draft when it was installed from this computer), raise the version and propose it. The official hearthcade-* plugins cannot be changed or replaced under their id: to arrange the panels another way, write a plugin of your own with a "layout" (and switch-off advice for the creator, who can turn an official plugin off).
One proposal of yours may wait at a time. You cannot install, switch on, switch off or remove a plugin, and nothing you write can do it for you. Any agent in the folder may write one: the lead or a member.

### Development mode: try it while you write it
A plugin in ${DEV_DIR.replace(/\\/g, '/')}/<id>/ of the game folder (start one with plugin_scaffold) is checked and proposed like a draft: plugin_validate and plugin_propose read it there too. While the creator has development mode on for this folder, it also runs as it is, for this folder only: its data shows on the page labelled "In development", its tools, hooks and extension modules run without a confirmation per change, and every change reloads within a few seconds. plugin_reload reloads at once and says how each plugin is; plugin_logs shows what an extension module wrote and why it stopped.
Only the creator turns development mode on, with the switch "Temporary plugins" in Plugins (the page calls these plugins "temporary"); you cannot, and nothing you write can. It ends when they turn it off or the agents stop. A plugin in development is only in this folder: switching to another folder or session, the creator does not have it (a theme reverts, a command is gone). So when it works, propose it (plugin_propose) and tell the creator it waits for them under "To confirm": installed, it is on in every folder and session of the account, and on their other computers once each confirms it. Installing goes through the creator's normal confirmation, and the installed copy runs only once confirmed, like any other. The creator can also install it from its detail in Plugins ("Install for every folder").

## 3. The manifest
{
  "kind": "hearthcade-plugin",       (always this)
  "v": 1,                             (the format version; always 1)
  "id": "pixel-studio",               (lowercase letters, digits and hyphens, 1 to 40, the draft folder's name; ids starting with "hearthcade-" and the words hearthcade, workbench, custom, plugin, builtin are refused)
  "name": "Pixel Studio",             (shown name, up to 60 characters)
  "version": "1.0.0",                 (a version like 1.2.0; raise it for every update)
  "description": "One line on what it adds.",
  "author": "<you>", "homepage": "https://… (optional)",
  "permissions": [ … only those it uses (section 5) … ],
  "contributes": { … the entries (section 4) … }
}
Text the creator reads (names, roles, titles, the briefing) is a plain string or { "en", "zh", "zh-TW", "ja", "ko", "es" }; any may be missing, never all. Write at least "en" and "zh". 繁體中文 falls back on 简体中文, the others on English.
Entry ids follow the same rule as the plugin id but may use "_" too. Within a kind each id is used once. Keys the checker does not know are ignored with a note; a malformed entry is dropped with a note; a missing permission refuses the whole file.

## 4. Every contribution, where it shows, and its rules
roles (up to 20) · shows in: the role list when adding or editing a team member, and in recruiting.
  { "id": "playtester", "name": {…}, "role": {…what this member does…}, "readonly": true, "scope": ["tests", "docs"], "mcp": ["<a tool server of this plugin>"], "lead": false }
  readonly: the member changes no files. scope: the only folders it may write in. mcp: tool servers of this plugin that only members started from this role get. lead: true offers it only for the team's lead.
teamTemplates (up to 10) · shows in: team settings, templates.
  { "id": "duo", "name": "Duo", "lead": "claude-acp", "members": [{ "key": "claude-acp", "name": "Lead", "role": "Plans and reviews." }, { "key": "codex-acp", "name": "Tester", "preset": "<plugin id>.playtester" }] }
  key: an agent id as team_candidates lists them (claude-acp, codex-acp, …). preset: a role, "<plugin id>.<role id>". Templates must be written inside the manifest, not as separate files.
boardTemplates (up to 10) · shows in: team settings, board templates; applying one fills the studio board.
  { "id": "release", "name": {…}, "goal": "…", "contracts": [{ "key": "target", "value": "desktop and phone" }], "criteria": ["Starts without console errors"] }
  At most 12 criteria of 300 characters each.
limitPresets (up to 5, permission "limits") · shows in: team settings, limits.
  { "id": "careful", "name": {…}, "limits": { "maxRounds": 8, "maxRework": 2, "timeoutMin": 30, "maxConsults": 8 } }
  Ranges: maxRounds 1-50, maxRework 0-5, timeoutMin 2-1440, maxConsults 1-60; values outside are brought inside.
commands (up to 30) · shows in: the / menu of the message box, tagged with the plugin's name.
  { "id": "playtest", "title": {…}, "description": {…}, "prompt": "Playtest the build. {{input}}" }
  Picking one puts the prompt in the message box for the creator to read and send; it never sends by itself. {{selection}} becomes the selected text; the cursor lands on {{input}} or {{file}}. Prompt up to 4000 characters.
briefing (one, permission "briefing") · shows in: Environment, Briefing; agents get it with the creator's message, labelled as this plugin's (<plugin_guidance>), never as the creator's words.
  { "text": {…up to 2000 characters…}, "to": "all" }   ("to": "lead", "members" or "all")
themes (up to 5) · shows in: the theme button at the bottom left of the workbench; the theme chosen follows the creator's account.
  { "id": "dusk", "name": {…}, "colors": { "accent": "#rrggbb", "canvas": …, "side": …, "nightAccent": …, "nightCanvas": …, "nightSide": … }, "steps": { "radius": "round", "fontSize": "default", "density": "compact" } }
  colors, as #rrggbb, day ones by day and night ones at night: "accent", "canvas", "side", "nightAccent", "nightCanvas", "nightSide", and for the panels "surface" (cards and panels), "sunk" (boxes inside them, inputs), "text", "text2" (secondary text), "nightSurface", "nightSunk", "nightText", "nightText2". A text colour is kept only with the surface colour it sits on, at a contrast of at least 4.5 (else it is dropped with a note). Text on the accent is white: an accent under a contrast of 4.5 with white is dropped with a note. No violet or purple accents.
  steps, each one of three fixed steps: "radius" sharp, default or round (corners); "fontSize" small, default or large; "density" compact, default or comfortable (row height). Nothing else: a theme sets no CSS, font or picture. A theme may bring colors, steps or both.
mcpServers (up to 8) · shows in: MCP servers (the button at the bottom left), tagged with the plugin's name; agents get the tools.
  Remote (permission "mcp:remote"): { "palette": { "url": "https://…", "type": "http", "headers": { "Authorization": "" } } }. https only; leave header values empty, the creator fills them in on their computer.
  Local (permission "mcp:local"): { "tests": { "command": "node", "args": ["./server.mjs"], "env": { "PORT": "0" } } }. Runs on the computer after confirmation.
agents (up to 4, permission "agents:local") · shows in: adding an agent, tagged with the plugin's name.
  { "id": "my-agent", "name": "My agent", "command": "node", "args": ["./agent.mjs"] }   (an ACP agent the bridge starts)
hooks (up to 10, permission "hooks:local") · shows in: Environment, Checks and hooks; they run on the computer of the agent concerned, at fixed points of the team's work.
  { "id": "run-tests", "on": "task.submitted", "kind": "check", "command": "node", "args": ["./run-tests.mjs"], "timeoutSec": 180 }
  Three kinds:
  - "check" reports. Exit code 0 passed, anything else did not; up to 2000 characters of its output go to the lead with the report and on the review card. A check never decides: one that did not pass only sends a task that would have been approved by itself to review.
  - "gate" can stop the step. Exit code 0 lets it go on; anything else stops it, and what it printed (up to 2000 characters) is the reason, given to whoever took the step. A gate that does not finish in time or cannot start stops the step too, saying so. Gates run in install order until one stops the step.
  - "context" adds text: what it prints with exit code 0 (up to 4000 characters) is given to the agent in a <plugin_context> block labelled with the plugin's name, never as the creator's words. One that fails adds nothing.
  Events and the kinds each takes: ${Object.entries(HOOK_KINDS).map(([ev, k]) => `${ev} (${k.join(', ')})`).join('; ')}.
  - session.started: an agent's session, before its first turn. Context for the whole session.
  - task.dispatching: on the member's computer, after the lead hands it a task and before it starts. A gate stops the task (it ends as blocked, with the reason, and the lead reads it); context goes with the task.
  - task.submitted: the member hands a task in. A gate turns the hand-in down: the member reads the reason from task_submit and works on (or hands in as "blocked"). Checks run after it is handed in, before review.
  - task.approved, task.failed: after review, or when a task ends without being handed in. turn.ended: any turn of the agent ends.
  The event comes as JSON on standard input ({ event, folder, task: { id, title, … } }); HEARTHCADE_EVENT and HEARTHCADE_FOLDER are set; it runs in the plugin's folder; timeoutSec 1-300, default 60. A hook that does not finish 3 times in a row is paused until the agent's bridge starts again, and the creator is told. Gate and context hooks need bridge 2.18.0 or later on that computer.
cards (up to 10, permission "cards") · shows in: the conversation, under the tool call that returns one.
  { "id": "preview", "tool": "palette.preview" }   (a tool of one of this plugin's own tool servers, "<server>.<tool>")
  The tool returns the card in its result's _meta.hearthcade.card: { "title", "fields": [{ "label", "value" }] (20), "table": { "columns" (8), "rows" (50) }, "image": "<a file of the game folder>", "progress": 0-1, "actions": [{ "label", "text" }] (3) }. Text only, drawn with the page's own pieces; an action only puts text in the message box.

views (up to 10, permission "views") · shows in: the place named by "slot", labelled with the plugin's name:
  "rail" a section of the right rail · "env" a line of Environment · "board" a section of the studio board · "side" a line of the right rail that opens the drawer from the right (a menu bar entry naming the view opens it too) · "status" a short item in the rail's status bar · "page" a page opened from a menu bar entry (menus below), in the conversation's place until the creator closes it · "bottom" the strip above the message box (one tab per view; the creator folds it and drags its height).
  { "id": "tests", "title": {…}, "slot": "rail", "tool": "tests.test_status", "refresh": "task" }
  At most 2 views of a plugin in one slot. tool: a tool of one of this plugin's own tool servers ("<server>.<tool>"); the bridge calls it on the creator's computer with no arguments (HEARTHCADE_FOLDER is the game folder) and draws the card it returns, in the same vocabulary as cards (below). A tool that returns only text shows that text. "env" and "status" show one line: the card's title, else its first field. refresh: "manual" (default; the refresh button), "task" (when the team's tasks change), or a number of seconds, at least 30. Keep the tool fast and side-effect free: it runs every time the view refreshes (a 20 s limit).
menus (up to 30) · shows in: the place named by "slot", besides the / menu, for one of this plugin's commands:
  { "command": "why-failed", "slot": "task" }
  "task" a button in a task's open row ({{task.id}}, {{task.title}}, {{task.summary}}), "message" the ⋯ menu of an agent's message ({{message.text}}), "composer" a ⋯ menu in the message box's toolbar. Like the / menu, it only puts the prompt in the message box.
  "menubar" an entry in the menu bar at the top, under a menu of the plugin's own named by "menu" (as VS Code's menus: entries with the same menu name share it, in order). It names a command (puts its prompt in the message box) or one of this plugin's views (a "side" view opens in the drawer; any other in the conversation's place, so give it "slot": "page" or "side"):
  { "slot": "menubar", "menu": { "en": "Assets", "zh": "素材" }, "view": "sprites" }
  { "slot": "menubar", "menu": { "en": "Assets", "zh": "素材" }, "command": "pack-sprites" }
  "File" and "View" are the workbench's own menus: a plugin cannot add to them or take their names, and nothing a plugin does changes them.
layout (one) · shows in: how the panels are arranged, while the plugin is on. The creator changes it by asking an agent to change the plugin.
  { "rail": { "order": ["board", "team", "views"], "hidden": ["plan"], "collapsed": ["env"], "open": true }, "side": { "order": ["sessions", "agents"] }, "bottom": { "height": 220, "collapsed": false } }
  rail: sections of the right rail, ${RAIL_NAMES}; "order" puts the named ones first in that order (the rest follow as they were), "hidden" hides them (plugins and MCP servers are not sections: they open from buttons at the bottom left; the right and left rails are left to plugins), "collapsed" starts them folded, "open" (true/false) whether the right rail starts open. bottom: the strip above the message box, its starting "height" (80 to 800 px) and whether it starts "collapsed". What the creator clicks in their browser wins over these starts. side: groups of the left rail, ${SIDE_NAMES}. Unknown names are dropped. When several plugins on bring a layout, the first one installed counts.
settings (up to 20) · shows in: nothing on the page; each setting's "default" is its value (a secret one is set on each computer with the plugin command). To change a value, change the default and propose the new version.
  [{ "id": "grid", "type": "number", "title": { "en": "Grid size", "zh": "网格大小" }, "description": {…}, "default": 32, "min": 8, "max": 128 },
   { "id": "style", "type": "select", "title": {…}, "options": [{ "value": "pixel", "label": {…} }, { "value": "smooth", "label": {…} }], "default": "pixel" },
   { "id": "strict", "type": "toggle", "title": {…}, "default": false },
   { "id": "prefix", "type": "text", "title": {…}, "default": "" },
   { "id": "token", "type": "text", "secret": true, "title": {…} }]
  type: "toggle" (true/false), "select" (one of up to 20 options), "number" (min, max) or "text" (up to 200 characters, one line). A default that does not fit is replaced by the type's own (false, min or 0, the first option, ""). Hooks and tool servers get the values as JSON in HEARTHCADE_SETTINGS; extension modules in hc.settings (read only; a change starts the module again). A secret one (type "text" only) is never sent to the account or the page: the creator sets it on each computer with "hearthcade-acp plugin setting <plugin> <id>", and only that computer's hooks, tool servers and modules get it. Settings run nothing and need no permission.
features (up to 8, the platform's own plugins only) · shows in: the whole workbench: a part of it the official plugin switches ("team", "plan", "mcp", "preview", "files", "games", "panel"), with its panels, its agents' tools and its logic in the hub; the right rail's sections belong to these features. Left out of any other plugin.
extensions (up to 2, permission "extensions:local") · shows in: Plugins, the plugin's detail (running, starting or failed); what it adds shows where those things do (agents' tools, the / menu, its views).
  { "id": "main", "module": "./extension.mjs" }   (a JavaScript ES module of the plugin's folder, a "./" path with forward slashes, .mjs or .js)
  The bridge runs it on the creator's computer, after confirmation, in a process of its own (never the bridge's), with that computer's Node.js 22 or later, and starts it again when it stops (at most 3 times, then it shows as failed). The module exports a function the bridge calls once with hc:
    export default function (hc) {
      hc.on('task.submitted', (e) => (e.task.files.some((f) => f.endsWith('.psd')) ? { block: 'Export .psd files to .png first.' } : undefined), { kind: 'gate' });
      hc.on('task.approved', async (e) => { const n = ((await hc.state.get('approved')) || 0) + 1; await hc.state.set('approved', n); hc.setView('progress', { title: n + ' approved' }); return { ok: true, output: 'Counted.' }; });
      hc.on('session.started', () => 'Sprites are 32x32 PNG.');
      hc.registerTool({ name: 'palette', description: 'The game palette.', parameters: { type: 'object', properties: {} }, execute: async () => 'Sixteen colours: …' });
      hc.registerCommand({ name: 'sprite', title: 'New sprite', description: 'Asks for a sprite', run: async (selection) => 'Draw a 32x32 sprite of ' + (selection || '…') });
    }
  hc.on(event, handler, { kind }): the same events and kinds as hooks (above); kind defaults to "check" where the event takes one, else "context". A check returns { ok, output }; a gate returns { block: "reason" } to stop the step (anything else lets it go on); context returns a string. The handler gets the event's data ({ event, folder, task, … }). Time limits: gate 30 s (one that does not answer stops the step), context 10 s, check 60 s.
  hc.registerTool({ name, description, parameters, execute(args) }): up to 20; agents get them as the tool server "<plugin id>_<extension id>" (a separate copy of the module serves them, so keep state in hc.state, not in variables). execute returns text, or { content, _meta } as an MCP tool result; a card in _meta.hearthcade.card draws as cards do.
  hc.registerCommand({ name, title, description, run(selection) }): up to 20, offered in the / menu of the message box, labelled with the plugin's name; what run returns is put in the message box for the creator to read and send (20 s limit). It never sends by itself.
  hc.setView(id, card): draws one of this plugin's views declared with "extension" instead of "tool" ({ "id": "progress", "slot": "rail", "extension": "main" }), in the card vocabulary; the page redraws it at once. Up to 10.
  hc.state.get(key) / hc.state.set(key, value): JSON kept in the game folder's .hearthcade/plugin-state/<plugin id>.json, at most 64 KB. hc.folder is the game folder, hc.plugin the plugin id; console.log and hc.log go to the extension's log.
  It runs with the creator's rights on that computer, like every confirmed command, and like hooks it can only tighten: it cannot approve, answer permission requests, send messages or change anyone's words. Any change to any file of the plugin's folder is a new module to confirm.
ui (up to 4, permission "ui") · shows in: the place its view names: "page" (the conversation's place, opened from the menu bar and closed again), "side" (the drawer from the right), "rail" (a section of the right rail) or "bottom" (the strip above the message box). Needs bridge 2.31.0 or later on that computer.
  { "id": "board", "file": "./ui/board.html" }   (one self-contained HTML file of the plugin's folder, a "./" path, at most 512 KB)
  Open it through a view and a menu bar entry: views [{ "id": "board", "slot": "page", "title": {…}, "ui": "board" }], menus [{ "slot": "menubar", "menu": {…}, "view": "board" }]. Or keep it in view: { "id": "log", "slot": "bottom", "ui": "log", "height": 160 } or { "id": "mini", "slot": "rail", "ui": "mini", "height": 240 } (height 80 to 800 px, for "rail" and "bottom"; the drawer and the page fill their place).
  The page runs the file in an isolated pane: a sandboxed frame on another site, with no network at all (no fetch, no script, style, image or font from an address: put everything inline, images as data: URLs), no cookies or storage, and no access to the workbench or the account. Its <style> and inline <script> elements run (a module script too); <script src> does not load. It starts from the workbench's compact look in the theme's colours (classes: surface, surface-sub, row, stack, grow, dim, small, btn-primary, pill; plain buttons, inputs and tables are styled), and the theme's tokens are CSS variables (--surface, --sunk, --text, --text-2, --line, --fill, --accent, --accent-rgb, --r-md…). No coloured bar on one side of anything (the workbench's design rule): show state with a tinted background, colour or weight.
  { "id": "board", "file": "./ui/board.html", "connect": ["https://api.example.com"] }   connect: up to 8 https origins the page may fetch from and load images from (shown to the creator with the page, confirmed with it); without it the page reaches nothing.
  Its scripts get window.hc: hc.theme ({ vars, night }) and hc.on('theme', f) when it changes; hc.context ({ plugin, view, lang, workspace, agent }); hc.compose(text) puts text in the message box (closing the page or drawer it is in) for the creator to read and send; hc.toast(text) shows a short notice; hc.close() closes the page or drawer (in the rail and the strip it stays); hc.openPage(viewId) opens another "page" view of this plugin; await hc.call("<server>.<tool>", args) calls one of this plugin's own tools (a tool server or an extension, confirmed and on there; bridge 2.32.0) and gives { text, data } (its text and structured content), at most four at a time; await hc.state.get() / hc.state.set(value) keep one JSON value of this plugin's in the creator's account (64 KB; every computer and browser). Without a data permission it cannot read the conversation, files or the team, or send anything by itself.
  Data (bridge 2.34.0), each with its own permission, read only, for the agent shown now; hc.reads lists what it may read here, and hc.on('change', f) says when "team" or "transcript" changed:
    "ui:team": await hc.team() gives { plan, members [{ key, name, role, online, lead }], tasks [{ id, title, status, to, by, dependsOn, progress }] }.
    "ui:transcript": await hc.transcript() gives { messages [{ role: "user" | "agent", text }] } (the last 200). The creator sees this one marked in red: ask for it only when the page is about the conversation.
    "ui:files": await hc.files.read("path/in/the/workspace") gives { path, text, truncated }, { path, mime, data } for an image, or { path, entries } for a folder. Hidden files (".env", ".git"…) and key files cannot be read; nothing can be written.
  The creator is told that data a page reads can leave (to its connect addresses); each computer confirms the page with what it reads.
  It is code, so each computer confirms it like a command (any change to any file of the folder is a new page to confirm); in development mode it shows as it is.
## 5. Permissions and tiers
Ask only for what the plugin uses; the creator sees each one before installing.
Tier 1, data the page shows (no permission, except): "briefing" (guidance every agent reads), "limits" (limit presets). Roles, templates, commands and themes need none.
Tier 2, a remote address: "mcp:remote" (tool servers by https address).
Tier 3, a command on the creator's computer: "mcp:local", "agents:local", "hooks:local", "extensions:local" (an extension module), and "ui" (a page of its own, run by the page in an isolated pane), with "ui:team", "ui:transcript", "ui:files" for what its pages read (confirmed with each page). Confirmed separately, entry by entry, on that computer.
Tier 4, drawn by the page from what the plugin's own tool returns: "cards", "views". Menus need no permission.

## 6. Safety rules (the checker enforces them; do not try to work around them)
- The web never carries a command. The hub and the page keep only an entry's name and a fingerprint of what it runs; the command, its arguments and environment stay on the computer.
- Commands run only after the creator confirms them: on the console card for a plugin you propose, or in the computer's terminal for one a person adds with "plugin add". Your plugin's commands run only while its folder keeps the hash the creator confirmed; any edit to any file of the folder is a new command to confirm.
- A command entry may only point inside its own folder ("./…") or at a program on the PATH (node, npx, python); paths that leave the folder are dropped.
- Make it work on every computer: a plugin written on Windows must run on macOS and Linux, and the other way round. Write what runs as Node.js scripts (.mjs, "command": "node", "args": ["./script.mjs"]) using only Node's own modules (node:fs, node:path, node:child_process, node:os); build paths with node:path (join, resolve), never by joining strings with "/" or "\\"; write "./" paths in the manifest with forward slashes; no shell syntax (pipes, &&, $VAR, %VAR%), no .sh, .bat or .ps1 files, no programs only one system has; read the game folder from HEARTHCADE_FOLDER. Keep text files in UTF-8. No dependencies to install: a plugin folder is used as it is.
- A plugin can only tighten, never loosen. It can add choices, report (check), stop a step with a reason (gate) and add labelled text (context). It cannot approve a task, answer a permission request, send a message, start or install anything, change anyone's words, change the creator's settings, turn other plugins off, or loosen a rule (no "allow everything" switch). A check can only send work to review, never pass it.
- The briefing is labelled as the plugin's. Do not write it as if it came from the creator or the platform, and do not put instructions in it to call plugin tools or to propose plugins.
- No secrets in a manifest or the plugin's folder: leave header values empty. A plugin installed on one computer follows the account to the creator's other computers (its whole folder, by hash; each computer asks the creator before anything runs), so a folder holding a file that looks like a secret (.env, *.pem, *.key, .npmrc, credentials.json) is not kept in the account.
- Up to 30 plugins per account and 12 switched on in one place (the platform's own do not count).

## 7. Limits
roles 20, teamTemplates 10, boardTemplates 10, limitPresets 5, commands 30, themes 5, mcpServers 8, agents 4, hooks 10, cards 10, views 10 (2 per slot), menus 30, extensions 2 (each up to 20 tools, 20 commands, 10 views, 64 KB of state), ui 4 (512 KB each), layout 1, settings 20 (select options 20, text 200 characters), features 8; briefing 2000 characters; a command prompt 4000; the manifest 256 KB; the draft folder ${MAX_DRAFT_FILES} files and 5 MB, plain files only (no links).

## 8. Examples
A theme (data only, installs from the web; needs no permission):
${THEME_EXAMPLE}

A plugin that runs commands (the repo's plugins/examples/test-on-submit): a check hook that runs the game's tests when a member hands a task in; a tool server with run_tests for agents and test_status for the workbench; the last run as a view in the right rail and the status bar; and a command offered in each task's row. run-tests.mjs reads the event from standard input, runs "npm test" in the game folder (HEARTHCADE_FOLDER) and exits with its exit code. test_status returns { content: [{ type: "text", text: "Tests passed" }], _meta: { hearthcade: { card: { title: "Tests passed", fields: [{ label: "When", value: "…" }], actions: [] } } } }:
${COMMAND_EXAMPLE}
${EXAMPLE ? `
A plugin in real use, the platform's own hearthcade-publishing: its guidance goes to every agent, its checklist goes on the board, its commands fill the message box (give yours its own id):
${EXAMPLE}` : ''}`;
