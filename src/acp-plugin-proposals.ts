// Plugins an agent wrote (docs/workbench-plugins.md "Agents write plugins"): a lead, a member or an agent working alone
// writes a plugin in the game folder's .hearthcade/plugin-drafts/<id>/, checks it (plugin_validate) and proposes it
// (plugin_propose). The creator installs or turns it down on a card in the console. Only a page's socket can decide:
// nothing a bridge sends installs a proposal.
//
// Pure functions over the proposals the hub keeps for the account (one list in its storage): what a proposal keeps,
// the limits on proposing, what deciding does, and when one expires.
import { cleanManifest, templateEntry, type Plugin } from './acp-plugins';
import { cleanLine, cleanText } from './acp-team';

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
/** Waiting for the creator at once: per agent, per folder. Turned down this many times, an id waits for the creator. */
export const MAX_PENDING_AGENT = 1, MAX_PENDING_FOLDER = 3, MAX_REJECTS = 3;
/** Proposals kept, decided ones included (the oldest decided go first). */
export const MAX_PROPOSALS = 50;
export const MAX_DRAFT_FILES = 200;
const HASH = /^[a-f0-9]{64}$/;

export type ProposalStatus = 'pending' | 'installed' | 'rejected' | 'expired' | 'void';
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
  /** The version installed when it was proposed (an update), if any. */
  installed: string | null;
  status: ProposalStatus;
  /** Entries the creator left out ("roles x"), and their word. */
  dropped: string[];
  comment: string;
  createdAt: number; expiresAt: number; decidedAt: number | null;
}
type Fail = { error: string; code?: string };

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
  return {
    id: o.id, place: o.place, by: o.by, byName: cleanLine(o.byName, 60), bridge: o.bridge,
    plugin: { ...c.plugin, source: 'agent', by: o.byName ? cleanLine(o.byName, 60) : o.by },
    notes: c.notes, note: cleanText(r.note, 300), hash: r.hash, files, installed: o.installed,
    status: 'pending', dropped: [], comment: '', createdAt: o.now, expiresAt: o.now + PROPOSAL_TTL_MS, decidedAt: null,
  };
}

/** Pending ones past their time become expired. True when any changed. */
export function expire(list: Proposal[], now: number): boolean {
  let changed = false;
  for (const p of list) if (p.status === 'pending' && now >= p.expiresAt) { p.status = 'expired'; p.decidedAt = now; changed = true; }
  return changed;
}

/** Whether this agent may propose this plugin in this folder now: the limits of pending ones and of turned-down ids. */
export function mayPropose(list: Proposal[], o: { place: string; by: string; plugin: string }): Fail | null {
  const pending = list.filter((p) => p.status === 'pending' && p.place === o.place);
  if (pending.some((p) => p.by === o.by)) return { error: 'You already have a plugin waiting for the creator. Wait for their answer (plugin_status), or ask them to decide on it first.', code: 'limit' };
  if (pending.length >= MAX_PENDING_FOLDER) return { error: `${MAX_PENDING_FOLDER} plugins already wait for the creator in this folder. Propose this one once they have decided.`, code: 'limit' };
  const rejected = list.filter((p) => p.place === o.place && p.plugin.id === o.plugin && p.status === 'rejected').length;
  if (rejected >= MAX_REJECTS) return { error: `The creator turned "${o.plugin}" down ${rejected} times in this folder. Do not propose it again unless they ask you to.`, code: 'paused' };
  return null;
}

/** Adds one, dropping the oldest decided ones past MAX_PROPOSALS (pending ones are never dropped). */
export function add(list: Proposal[], p: Proposal): Proposal[] {
  const out = [...list, p];
  while (out.length > MAX_PROPOSALS) { const i = out.findIndex((x) => x.status !== 'pending'); if (i < 0) break; out.splice(i, 1); }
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
  }
  return p;
}

/** The entries of a plugin as switch keys ("roles x"), the ones a creator can leave out. */
export function entryKeys(p: Plugin): string[] {
  const c = p.contributes;
  return [
    ...c.roles.map((x) => 'roles ' + x.id), ...c.teamTemplates.map((x) => 'teamTemplates ' + templateEntry(x.id)),
    ...c.boardTemplates.map((x) => 'boardTemplates ' + x.id), ...c.limitPresets.map((x) => 'limitPresets ' + x.id),
    ...c.commands.map((x) => 'commands ' + x.id), ...(c.briefing ? ['briefing'] : []), ...p.pending.filter((x) => x.tier !== 3).map((x) => x.kind + ' ' + x.name),
  ];
}

/** What the agent that proposed it reads (and the lead, when another agent proposed it), defanged by the bridge. */
export function reportOf(p: Proposal): { id: string; plugin: string; name: string; version: string; status: ProposalStatus; comment: string; dropped: string[]; by: string } {
  return { id: p.id, plugin: p.plugin.id, name: p.plugin.name, version: p.plugin.version, status: p.status, comment: p.comment, dropped: p.dropped, by: p.byName || p.by };
}
