// Which agents this computer can start, and how ready each is, for the lead's team_candidates (recruiting). Only files
// are looked at: nothing is run, and no credential is read. What it finds stays here; the hub only ever hears the ids
// and tiers of the agents a proposal names.
//
//   ready      it started here before (~/.hearthcade/agents-seen.json, written when an agent reaches "ready")
//   installed  its build is downloaded (~/.hearthcade/agents/<id>/…/.installed), or its own command line tool is on PATH
//   download   it can start here, but the first start downloads it (and it may ask to sign in)
//   (left out) it has no build for this computer, or it needs uv and uv is not installed
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { agentsHome, launchPlan } from './registry.mjs';

/** The command line tool each agent's own vendor ships, by registry id: on PATH means it is installed (and probably
 *  signed in). Only tools whose command name the vendor documents; an agent missing here is ranked by its download. */
export const CLI_HINTS = {
  'claude-acp': ['claude'],            // Claude Code
  'codex-acp': ['codex'],              // OpenAI Codex CLI
  gemini: ['gemini'],                  // Gemini CLI
  'github-copilot-cli': ['copilot'],   // GitHub Copilot CLI
  'qwen-code': ['qwen'],               // Qwen Code
  goose: ['goose'],
  opencode: ['opencode'],
  'amp-acp': ['amp'],
  'factory-droid': ['droid'],
  auggie: ['auggie'],
  cursor: ['cursor-agent'],
  kiro: ['kiro-cli'],
  cline: ['cline'],
  'mistral-vibe': ['vibe'],
};

const hcHome = (home) => join(home || homedir(), '.hearthcade');
const seenFile = (home) => join(hcHome(home), 'agents-seen.json');
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
function writeJson(file, data) {
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}

/** An agent reached "ready" on this computer: it is remembered as one that works here. Never throws. */
export function noteSeen(agentId, { home, now = Date.now() } = {}) {
  if (!agentId || agentId === 'custom') return;
  try {
    mkdirSync(hcHome(home), { recursive: true, mode: 0o700 });
    const all = loadSeen({ home });
    all[agentId] = now;
    writeJson(seenFile(home), all);
  } catch { /* a read-only home: it ranks as installed or download instead */ }
}

/**
 * The agents that worked here before: agents-seen.json, or, the first time (bridges before 2.5.0 kept no such file),
 * the agents whose sessions a folder's workbench kept (~/.hearthcade/workbench/<folder>/agent-<id>_<n>.json).
 */
export function loadSeen({ home } = {}) {
  const got = readJson(seenFile(home));
  if (got && typeof got === 'object' && !Array.isArray(got)) return Object.fromEntries(Object.entries(got).filter(([k, v]) => /^[\w.-]{1,64}$/.test(k) && Number.isFinite(v)));
  const out = {};
  const root = join(hcHome(home), 'workbench');
  let dirs = [];
  try { dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* none yet */ }
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(join(root, d)); } catch { continue; }
    for (const f of files) {
      const m = /^agent-([a-z0-9-]{1,64})_\d\.json$/.exec(f);
      if (!m || out[m[1]]) continue;
      const data = readJson(join(root, d, f));
      if (Array.isArray(data?.sessions) && data.sessions.length) out[m[1]] = Number(data.sessions[0]?.updatedAt) || 1;
    }
  }
  return out;
}

/** A command on PATH (with Windows' extensions), by looking for the file only. */
export function onPath(name, { path = process.env.PATH || process.env.Path || '', platform = process.platform, exts = process.env.PATHEXT } = {}) {
  const ext = platform === 'win32' ? ['', ...String(exts || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)] : [''];
  for (const dir of String(path).split(platform === 'win32' ? ';' : delimiter)) {
    if (!dir) continue;
    for (const e of ext) if (existsSync(join(dir, name + e)) || (e && existsSync(join(dir, name + e.toLowerCase())))) return true;
  }
  return false;
}

/** A downloaded build of a binary agent (any version, for any platform folder) finished unpacking. */
function downloaded(id, home) {
  const root = join(home, String(id).replace(/[^\w.-]+/g, '_').slice(0, 80));
  try {
    for (const v of readdirSync(root, { withFileTypes: true })) {
      if (!v.isDirectory()) continue;
      for (const p of readdirSync(join(root, v.name), { withFileTypes: true })) if (p.isDirectory() && existsSync(join(root, v.name, p.name, '.installed'))) return true;
    }
  } catch { /* never downloaded */ }
  return false;
}

/**
 * Each agent of the catalog this computer can start, with its tier: [{ id, name, description, avail }], ready first.
 * `home`, `agentsDir`, `path` and `platform` are for the tests.
 */
export function availability(catalog, { home, agentsDir = agentsHome(), path, platform = process.platform, arch = process.arch } = {}) {
  const seen = loadSeen({ home });
  // the first time: what the folders' records showed is written down, so it is read from one file from now on
  if (!existsSync(seenFile(home)) && Object.keys(seen).length) try { mkdirSync(hcHome(home), { recursive: true, mode: 0o700 }); writeJson(seenFile(home), seen); } catch { /* fine */ }
  const out = [];
  for (const a of Array.isArray(catalog) ? catalog : []) {
    if (!a || typeof a.id !== 'string' || a.id === 'custom') continue;
    const plan = launchPlan(a, { platform, arch });
    if (plan.error) continue;
    if (plan.kind === 'uvx' && !onPath('uv', { path, platform }) && !onPath('uvx', { path, platform })) continue;
    let avail = 'download';
    if (seen[a.id]) avail = 'ready';
    else if (plan.kind === 'bin' || (plan.kind === 'binary' && downloaded(a.id, agentsDir)) || (CLI_HINTS[a.id] || []).some((c) => onPath(c, { path, platform }))) avail = 'installed';
    out.push({ id: a.id, name: String(a.name || a.id).slice(0, 60), description: String(a.description || '').replace(/\s+/g, ' ').slice(0, 160), avail });
  }
  const rank = { ready: 0, installed: 1, download: 2 };
  return out.sort((x, y) => rank[x.avail] - rank[y.avail] || x.name.localeCompare(y.name));
}
