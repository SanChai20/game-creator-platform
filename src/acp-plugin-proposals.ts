// Plugins an agent wrote (docs/workbench-plugins.md "Agents write plugins"): a lead, a member or an agent working alone
// writes a plugin in the game folder's .hearthcade/plugin-drafts/<id>/, checks it (plugin_validate) and proposes it
// (plugin_propose). The creator installs or turns it down on a card in the console. Only a page's socket can decide:
// nothing a bridge sends installs a proposal.
//
// Pure functions over the proposals the hub keeps for the account (one list in its storage): what a proposal keeps,
// the limits on proposing, what deciding does, and when one expires.
import { cleanManifest, cleanOpenPreset, PERMISSIONS, templateEntry, type Plugin } from './acp-plugins';
import { cleanLine, cleanText } from './acp-team';
import { AREAS, isAction, NEEDS } from './collab-core';
export { cleanOpenPreset };

const COLLAB_GRID_KEYS = new Set<string>([...AREAS, 'merge', 'publish']);

/** Validates permission keys against `NEEDS` / `AREAS` in `src/collab-core.ts` and plugin `PERMISSIONS`, warning on unknown keys while allowing open preset names. */
export function validateRecruitPermissions(raw: unknown): { ok: true; valid: string[]; unknown: string[]; warnings: string[] } {
  const valid: string[] = [], unknown: string[] = [], warnings: string[] = [];
  if (raw === undefined || raw === null) return { ok: true, valid, unknown, warnings };
  const keys = Array.isArray(raw)
    ? raw.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
    : typeof raw === 'object'
      ? Object.keys(raw as Record<string, unknown>)
      : [];
  for (const k of keys) {
    if (COLLAB_GRID_KEYS.has(k) || isAction(k) || Object.prototype.hasOwnProperty.call(NEEDS, k) || (PERMISSIONS as readonly string[]).includes(k)) {
      if (!valid.includes(k)) valid.push(k);
    } else if (!unknown.includes(k)) {
      unknown.push(k);
      warnings.push(`Unknown permission key "${cleanLine(k, 40)}" ignored (valid keys: ${[...COLLAB_GRID_KEYS].join(', ')}, or NEEDS actions).`);
    }
  }
  return { ok: true, valid, unknown, warnings };
}

/** Normalizes an open `team_recruit` preset string while validating/warning on unknown permission keys (`NEEDS` in `src/collab-core.ts`). */
export function cleanTeamRecruitPreset(raw: { preset?: unknown; permissions?: unknown }): { preset: string; valid: string[]; unknown: string[]; warnings: string[] } {
  const preset = cleanOpenPreset(raw?.preset);
  const permCheck = validateRecruitPermissions(raw?.permissions);
  return { preset, ...permCheck };
}

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000, INSTALL_WAIT_MS = 10 * 60 * 1000;
/** Waiting for the creator at once: per agent, per folder. Turned down this many times, an id waits for the creator. */
export const MAX_PENDING_AGENT = 1, MAX_PENDING_FOLDER = 3, MAX_REJECTS = 3;
/** Proposals kept, decided ones included (the oldest decided go first). */
export const MAX_PROPOSALS = 50;
export const MAX_DRAFT_FILES = 200;
const HASH = /^[a-f0-9]{64}$/;

export type ProposalStatus = 'pending' | 'installing' | 'installed' | 'rejected' | 'expired' | 'void';
export interface DraftFile { path: string; size: number }
export interface Proposal {
  id: string;
  place: string;
  /** The member key and name of the agent that proposed it, and its bridge. */
  by: string; byName: string; bridge: string;
  plugin: Plugin;
  notes: string[];
  /** The agent's one line on what it is for. */
  note: string;
  /** The draft folder's hash when it was proposed (acp-bridge/plugins.mjs folderHash), and its files. */
  hash: string;
  files: DraftFile[];
  /** What its command entries run, as the bridge read them from the draft: shown to the creator word for word, never
   *  sent to any bridge (a bridge runs what its own copy of the files says, and only with this hash). */
  commands: { entry: string; line: string; env?: { name: string; value: string }[] }[];
  /** Where the draft came from in the game folder ('.hearthcade/plugin-drafts/<id>' or '.hearthcade/plugins/<id>'). */
  at?: string;
  sourceDir?: 'dev' | 'draft';
  /** The version installed when it was proposed (an update), if any. */
  installed: string | null;
  status: ProposalStatus;
  /** Entries the creator left out ("roles x"), and their word. */
  dropped: string[];
  comment: string;
  createdAt: number; expiresAt: number; decidedAt: number | null;
}
type Fail = { error: string; code?: string };

/** A command and its arguments as one line to read, quoted where a word has spaces or control chars (never folded silently). */
const cmdLine = (command: string, args: unknown[]) => [command, ...args.filter((a): a is string => typeof a === 'string')].map((a) => (/[\s"'`\u0000-\u001f\u007f]/.test(a) || !a ? JSON.stringify(a) : a)).join(' ').slice(0, 2000);
const cleanEnvList = (raw: unknown): { name: string; value: string }[] => (Array.isArray(raw) ? raw : [])
  .filter((e: any) => e && typeof e.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(e.name) && typeof e.value === 'string')
  .slice(0, 30)
  .map((e: any) => ({ name: e.name, value: e.value.slice(0, 2000) }));
const cleanPath = (x: unknown) => {
  if (typeof x !== 'string') return '';
  const p = x.replace(/\\/g, '/');
  return p && !p.startsWith('/') && !/^[a-z]:/i.test(p) && !p.split('/').some((s) => s === '..' || s === '') && p.length <= 300 ? p : '';
};

/**
 * What the hub keeps of a bridge's plugin_propose: the manifest through cleanManifest (the same check as a page's
 * install, so only data and https tool addresses are kept), the hash and the file list. Refused whole when the
 * manifest is.
 */
export function cleanProposal(raw: unknown, o: { now: number; id: string; place: string; by: string; byName: string; bridge: string; installed: string | null }): Proposal | Fail {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const c = cleanManifest(r.manifest, { now: o.now, source: 'web' });
  if ('error' in c) return { error: c.error, code: 'manifest' };
  if (typeof r.hash !== 'string' || !HASH.test(r.hash)) return { error: 'The draft has no valid hash.', code: 'bad' };
  const files = (Array.isArray(r.files) ? r.files : []).slice(0, MAX_DRAFT_FILES).map((f: any) => ({ path: cleanPath(f?.path), size: Math.max(0, Math.floor(Number(f?.size) || 0)) })).filter((f) => f.path);
  const runs = new Set(c.plugin.pending.filter((x) => x.tier === 3).map((x) => `${x.kind} ${x.name}`));
  const commands = (Array.isArray(r.commands) ? r.commands : []).filter((x: any) => x && typeof x.entry === 'string' && runs.has(x.entry) && typeof x.command === 'string')
    .slice(0, 30).map((x: any) => {
      const env = cleanEnvList(x.env);
      return { entry: x.entry as string, line: cmdLine(x.command, Array.isArray(x.args) ? x.args : []), ...(env.length ? { env } : {}) };
    });
  const sourceDir: 'dev' | 'draft' = r.from === 'dev' || (typeof r.at === 'string' && r.at === `.hearthcade/plugins/${c.plugin.id}`) ? 'dev' : 'draft';
  const at = `${sourceDir === 'dev' ? '.hearthcade/plugins' : '.hearthcade/plugin-drafts'}/${c.plugin.id}`;
  const permCheck = validateRecruitPermissions(r.permissions);
  const notes = [...c.notes, ...permCheck.warnings].slice(0, 30);
  return {
    id: o.id, place: o.place, by: o.by, byName: cleanLine(o.byName, 60), bridge: o.bridge,
    plugin: { ...c.plugin, source: 'agent', by: o.byName ? cleanLine(o.byName, 60) : o.by },
    notes, note: cleanText(r.note, 300), hash: r.hash, files, commands, at, sourceDir, installed: o.installed,
    status: 'pending', dropped: [], comment: '', createdAt: o.now, expiresAt: o.now + PROPOSAL_TTL_MS, decidedAt: null,
  };
}

/** Pending ones past their time become expired. True when any changed. */
export function expire(list: Proposal[], now: number): boolean {
  let changed = false;
  for (const p of list) {
    if (p.status === 'pending' && now >= p.expiresAt) { p.status = 'expired'; p.decidedAt = now; changed = true; }
    // the computer never said it copied the draft: nothing of it is installed
    if (p.status === 'installing' && now - (p.decidedAt || 0) > INSTALL_WAIT_MS) { p.status = 'void'; p.comment = (p.comment ? p.comment + ' ' : '') + '(The computer did not install it in time.)'; changed = true; }
  }
  return changed;
}

/** Whether this agent may propose this plugin in this folder now: the limits of pending ones and of turned-down ids. */
export function mayPropose(list: Proposal[], o: { place: string; by: string; plugin: string }, rejectCounts?: Record<string, number>): Fail | null {
  const active = list.filter((p) => (p.status === 'pending' || p.status === 'installing') && p.place === o.place);
  if (active.some((p) => p.by === o.by)) return { error: 'You already have a plugin waiting for the creator. Wait for their answer (plugin_status), or ask them to decide on it first.', code: 'limit' };
  if (active.length >= MAX_PENDING_FOLDER) return { error: `${MAX_PENDING_FOLDER} plugins already wait for the creator in this folder. Propose this one once they have decided.`, code: 'limit' };
  const rejected = Math.max(
    list.filter((p) => p.place === o.place && p.plugin.id === o.plugin && p.status === 'rejected').length,
    rejectCounts?.[`${o.place}|${o.plugin}`] || 0,
  );
  if (rejected >= MAX_REJECTS) return { error: `The creator turned "${o.plugin}" down ${rejected} times in this folder. Do not propose it again unless they ask you to.`, code: 'paused' };
  return null;
}

/** Adds one, dropping the oldest decided ones past MAX_PROPOSALS (pending and installing ones are never dropped). */
export function add(list: Proposal[], p: Proposal): Proposal[] {
  const out = [...list, p];
  while (out.length > MAX_PROPOSALS) { const i = out.findIndex((x) => x.status !== 'pending' && x.status !== 'installing'); if (i < 0) break; out.splice(i, 1); }
  return out;
}

/** The creator's answer: install (leaving out the entries they unticked) or turn down, with their word. */
export function decide(p: Proposal, d: { decision: unknown; drop?: unknown; comment?: unknown }, now: number): Proposal | Fail {
  if (p.status !== 'pending') return { error: p.status === 'expired' ? 'This proposal expired. Ask the agent to propose it again.' : 'This proposal was already decided.', code: 'gone' };
  if (d.decision !== 'approve' && d.decision !== 'reject') return { error: 'Unknown decision.', code: 'bad' };
  p.status = d.decision === 'approve' ? 'installed' : 'rejected';
  p.comment = cleanText(d.comment, 500);
  p.decidedAt = now;
  if (p.status === 'installed') {
    const keys = new Set(entryKeys(p.plugin));
    p.dropped = (Array.isArray(d.drop) ? d.drop : []).filter((x): x is string => typeof x === 'string' && keys.has(x)).slice(0, 60);
    // commands kept: the computer copies the draft and checks its hash first; installed once it says so
    if (keptCommands(p).length) p.status = 'installing';
  }
  return p;
}

/** The entries of a plugin as switch keys ("roles x"), the ones a creator can leave out. */
export function entryKeys(p: Plugin): string[] {
  const c = p.contributes;
  return [
    ...c.roles.map((x) => 'roles ' + x.id), ...c.teamTemplates.map((x) => 'teamTemplates ' + templateEntry(x.id)),
    ...c.boardTemplates.map((x) => 'boardTemplates ' + x.id), ...c.limitPresets.map((x) => 'limitPresets ' + x.id),
    ...c.commands.map((x) => 'commands ' + x.id), ...(c.briefing ? ['briefing'] : []),
    ...(c.layout ? ['layout'] : []), ...(c.menuBar || []).map((_, i) => 'menubar ' + i),
    ...(c.settings || []).map((x) => 'settings ' + x.id), ...p.pending.map((x) => x.kind + ' ' + x.name),
  ];
}

/** What the agent that proposed it reads (and the lead, when another agent proposed it), defanged by the bridge. */
export function reportOf(p: Proposal): { id: string; plugin: string; name: string; version: string; status: ProposalStatus; comment: string; dropped: string[]; by: string } {
  return { id: p.id, plugin: p.plugin.id, name: p.plugin.name, version: p.plugin.version, status: p.status, comment: p.comment, dropped: p.dropped, by: p.byName || p.by };
}

/** The command entries the creator kept: what the computer will run, once its copy has the confirmed hash. */
export const keptCommands = (p: Proposal): string[] => p.plugin.pending.filter((x) => x.tier === 3 && !p.dropped.includes(`${x.kind} ${x.name}`)).map((x) => `${x.kind} ${x.name}`);

/**
 * A confirmation made in the console: this computer (link) may run these entries of this plugin while its folder has
 * this hash. Kept by the hub, sent to that computer's bridges as names and a hash only.
 */
export interface Confirmation { plugin: string; link: string; hash: string; entries: string[]; by: string; at: number }
export const MAX_CONFIRMATIONS = 60;
export function confirm(list: Confirmation[], c: Confirmation): Confirmation[] {
  return [...list.filter((x) => !(x.plugin === c.plugin && x.link === c.link)), c].slice(-MAX_CONFIRMATIONS);
}
/** What one computer's bridges hear: plugin, hash and entry names. */
export const confirmationsFor = (list: Confirmation[], link: string | undefined) => list.filter((x) => x.link === link).map((x) => ({ plugin: x.plugin, hash: x.hash, entries: x.entries }));
