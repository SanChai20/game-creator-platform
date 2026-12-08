// Team templates: a workbench team's setup saved on the creator's account, to set up the same studio in another folder
// (or on another computer) in one step.
//
// A team lives with its folder (src/acp-team.ts keys it by the machine's link and the folder), so moving to a new folder
// used to mean naming, describing and limiting every member again. A template keeps what the creator set, never what
// happened: who leads, each member's name, role, preset, folders (relative to the team's folder, never a path on the
// computer), read-only, preferred agent settings, the limits, and, when the creator asks, the board's goal and contracts.
// No tasks, consults, decisions or risks: those belong to the work in that folder.
//
// The hub (AcpHub in src/acp.ts) keeps them in its storage, one record each, so they follow the account everywhere. The
// page can also download one as a JSON file and import it again. No Cloudflare imports, so tests run it in Node.
import {
  addDecision, canonicalAgent, cleanLimits, cleanLine, cleanPrefs, cleanScopes, cleanText, hasOpen, setContract,
  MAX_CONTRACT_KEY, MAX_CONTRACT_VALUE, MAX_CONTRACTS, MAX_NAME, MAX_ROLE,
  type Fail, type Limits, type Live, type Prefs, type Team,
} from './acp-team';
import type { KeyStore } from './acp-store';
import { presetKey } from './acp-plugin-core';

export interface TemplateMember {
  /** The member's key in a team: its agent, and which run of it ("codex-acp#2"); the same agent in another folder has it too. */
  key: string;
  /** The agent's name when saved ("Claude Agent"), to show and to say what to start. */
  agent: string;
  name: string; role: string; preset: string; scope: string[]; readonly?: boolean; prefs?: Prefs;
}
export interface TeamTemplate {
  v: 1; id: string; name: string; savedAt: number;
  lead: string | null; members: TemplateMember[]; limits: Limits;
  /** Only when the creator saved the board with it. */
  board?: { goal: string; contracts: { key: string; value: string }[] };
}
/** The file a template downloads as: its kind says what it is, so an import can tell it from any other JSON. */
export const FILE_KIND = 'hearthcade-team-template';

export const MAX_TEMPLATES = 30, MAX_TEMPLATE_NAME = 60, MAX_TEMPLATE_MEMBERS = 24;
/** A member key as memberKey makes one: a registry id with an optional run number, or "custom:" and a custom agent's name. */
const KEY = /^(?:custom:[^\u0000-\u001f|]{1,60}|[a-z0-9][a-z0-9._-]{0,63}(?:#[2-9])?)$/;

function normalizeMemberKey(raw: string): string {
  const s = raw.trim().slice(0, 70);
  if (s.startsWith('custom:')) return s;
  const m = /^([^#]+)(#[2-9])?$/.exec(s);
  return m ? canonicalAgent(m[1]) + (m[2] || '') : s;
}
/** The agent a member key starts: "codex-acp#2" → "codex-acp"; null for a custom agent (the console cannot start one). */
export const startableAgent = (key: string): string | null => (key.startsWith('custom:') ? null : canonicalAgent(key.replace(/#\d$/, '')));
/** Which run of its agent a key is: 1, or the number after "#". */
export const runOf = (key: string) => Number(/#(\d)$/.exec(key)?.[1] || 1);

/**
 * A template as stored or imported: anything malformed is dropped or given its default; a folder that leaves the team's
 * folder (an absolute path, a drive, "..") is dropped. Null when there is no name or no member left.
 */
export function cleanTemplate(raw: unknown, o: { id?: string; now?: number } = {}): TeamTemplate | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  const name = cleanLine(r.name, MAX_TEMPLATE_NAME);
  if (!name) return null;
  const members: TemplateMember[] = [];
  for (const m of Array.isArray(r.members) ? r.members : []) {
    if (!m || typeof m !== 'object' || typeof m.key !== 'string') continue;
    const key = normalizeMemberKey(m.key);
    if (!KEY.test(key) || members.some((x) => x.key === key)) continue;
    const prefs = cleanPrefs(m.prefs);
    members.push({
      key, agent: cleanLine(m.agent, 60) || key.replace(/^custom:/, ''), name: cleanLine(m.name, MAX_NAME), role: cleanText(m.role, MAX_ROLE), preset: presetKey(cleanLine(m.preset, 90)),
      scope: cleanScopes(m.scope), ...(m.readonly === true ? { readonly: true } : {}), ...(prefs ? { prefs } : {}),
    });
    if (members.length >= MAX_TEMPLATE_MEMBERS) break;
  }
  if (!members.length) return null;
  const leadKey = typeof r.lead === 'string' ? normalizeMemberKey(r.lead) : '';
  const out: TeamTemplate = {
    v: 1, id: o.id || (typeof r.id === 'string' && /^tp[\w-]{1,40}$/.test(r.id) ? r.id : newId(o.now)), name,
    savedAt: Number.isFinite(r.savedAt) && r.savedAt > 0 ? Number(r.savedAt) : o.now || Date.now(),
    lead: leadKey && members.some((m) => m.key === leadKey) ? leadKey : null,
    members, limits: cleanLimits(r.limits && typeof r.limits === 'object' ? r.limits : null),
  };
  if (r.board && typeof r.board === 'object') {
    const contracts: { key: string; value: string }[] = [];
    for (const c of Array.isArray(r.board.contracts) ? r.board.contracts : []) {
      const key = cleanLine(c?.key, MAX_CONTRACT_KEY), value = cleanText(c?.value, MAX_CONTRACT_VALUE);
      if (key && value && !contracts.some((x) => x.key === key)) contracts.push({ key, value });
      if (contracts.length >= MAX_CONTRACTS) break;
    }
    const goal = cleanText(r.board.goal, 1000);
    if (goal || contracts.length) out.board = { goal, contracts };
  }
  return out;
}
const newId = (now = Date.now()) => 'tp' + now.toString(36) + Math.random().toString(36).slice(2, 7);

/**
 * The template of a folder's team as it is now. Members that are here now, and those away that the creator set up (a
 * name, a role, folders, read-only), in the team's order. `prefs`: each member's agent settings as the page sees them in
 * its sessions now (the page knows them, the hub does not); without, what the member already keeps.
 */
export function makeTemplate(team: Team, live: Live[], args: { name?: unknown; board?: unknown; prefs?: unknown; id?: string }, now: number): TeamTemplate | Fail {
  const name = cleanLine(args.name, MAX_TEMPLATE_NAME);
  if (!name) return { code: 'bad', error: 'Give the template a name.' };
  const given = args.prefs && typeof args.prefs === 'object' ? args.prefs as Record<string, unknown> : {};
  const keys = [...team.order.filter((k) => live.some((l) => l.key === k)), ...team.order.filter((k) => !live.some((l) => l.key === k))];
  const members: TemplateMember[] = [];
  for (const k of keys) {
    const m = team.members[k], l = live.find((x) => x.key === k);
    if (!m) continue;
    const setUp = m.name || m.role || m.preset || m.scope.length || m.readonly || m.prefs || k === team.lead;
    if (!l && !setUp) continue;
    members.push({ key: k, agent: l?.agent || m.agent || k, name: m.name, role: m.role, preset: m.preset, scope: [...m.scope], ...(m.readonly ? { readonly: true } : {}), prefs: (cleanPrefs(given[k]) || m.prefs) as Prefs });
  }
  const tpl = cleanTemplate({
    id: args.id, name, savedAt: now, lead: team.lead, members, limits: team.limits,
    ...(args.board === true ? { board: { goal: team.board.goal, contracts: team.board.contracts.map((c) => ({ key: c.key, value: c.value })) } } : {}),
  }, { id: args.id, now });
  return tpl || { code: 'bad', error: 'This folder has no team to save yet: start an agent here first.' };
}

/**
 * Sets a folder's team up from a template: each member of the template that is in the team (here now or before) gets
 * its name, role, preset, folders, read-only and settings; one not here yet is added, so the agent takes them over when
 * it starts. The template's lead leads, its limits apply, and its goal and contracts go on the board. Members the
 * template does not name are left as they are. Not while the team has work under way: tasks and consults would change
 * hands. Returns the template's members not connected now, which the page can start.
 */
export function applyTemplate(team: Team, live: Live[], tpl: TeamTemplate, now: number): { missing: TemplateMember[] } | Fail {
  if (hasOpen(team)) return { code: 'busy', error: 'The team in this folder still has tasks or consults under way. Wait for them to end, or cancel them, then apply the template.' };
  const map = placeRuns(tpl.members, live, team);
  const members = tpl.members.map((x) => ({ ...x, key: map.get(x.key) || x.key }));
  const lead = tpl.lead ? map.get(tpl.lead) || tpl.lead : null;
  // a run of one of the template's agents that is not running and that the template no longer puts anyone in was left
  // from an earlier setup: it goes, so the list shows only the members the template makes
  const bases = new Set(members.map((x) => startableAgent(x.key)).filter(Boolean));
  for (const k of Object.keys(team.members)) {
    if (bases.has(startableAgent(k)) && !members.some((x) => x.key === k) && !live.some((l) => l.key === k)) {
      delete team.members[k]; delete team.offlineSince[k];
      if (team.lead === k) { team.lead = null; team.leadAuto = false; }
    }
  }
  team.order = team.order.filter((k) => team.members[k]);
  for (const x of members) {
    let m = team.members[x.key];
    if (!m) { m = team.members[x.key] = { name: '', role: '', preset: '', scope: [], joinedAt: now, agent: cleanLine(x.agent, 60) }; }
    m.name = x.name; m.role = x.role; m.preset = x.preset; m.scope = [...x.scope];
    if (x.readonly) m.readonly = true; else delete m.readonly;
    if (x.prefs) m.prefs = { ...x.prefs }; else delete m.prefs;
  }
  // the template's members first, in its order; the others after them, as they were
  team.order = [...members.map((x) => x.key), ...team.order.filter((k) => !members.some((x) => x.key === k))];
  team.limits = cleanLimits(tpl.limits);
  if (tpl.board) {
    if (tpl.board.goal) team.board.goal = tpl.board.goal;
    for (const c of tpl.board.contracts) setContract(team, 'creator', c, now);
  }
  if (lead && team.members[lead] && team.lead !== lead) {
    // the creator's choice, as setLead makes it; with nothing under way there is no task to hand over
    team.lead = lead; team.epoch++; team.leadAuto = false; team.leadSince = now; team.lastTurn = null;
    team.rounds = 0; team.consultRounds = 0; team.paused = null; team.pausedRoot = null;
  }
  addDecision(team, { at: now, by: 'creator', kind: 'note', text: `The creator set the team up from the template "${tpl.name}".` });
  return { missing: members.filter((x) => !live.some((l) => l.key === x.key)) };
}

/**
 * Which run of its agent each template member becomes in this folder. The run numbers a template was saved with mean
 * nothing here (a member removed in between leaves a gap, another folder starts its agents in another order), so the
 * members of one agent go, in their order, to the runs of that agent running here, then to the numbers a new run
 * takes: the lowest free ones, as the bridge gives them out (acp-bridge/bin/hearthcade-acp.mjs launch). So "start them"
 * makes exactly the members the template names, and none is left out. A custom agent keeps its key (its name).
 */
export function placeRuns(members: TemplateMember[], live: Live[], team?: Team): Map<string, string> {
  const out = new Map<string, string>();
  const byBase = new Map<string, TemplateMember[]>();
  for (const m of members) { const b = startableAgent(m.key); if (b) byBase.set(b, [...(byBase.get(b) || []), m]); }
  for (const [base, list] of byBase) {
    const here = live.filter((l) => startableAgent(l.key) === base).map((l) => l.key).sort((a, b) => runOf(a) - runOf(b));
    const used = new Set(here.map(runOf));
    const slots = [...here];
    for (let n = 1; slots.length < list.length && n <= 9; n++) if (!used.has(n)) slots.push(n === 1 ? base : `${base}#${n}`);
    const todo = [...list].sort((a, b) => runOf(a.key) - runOf(b.key));
    // applied again: a running agent that already is one of these members (by its name) stays that member, so its
    // sessions keep the role they were made for
    for (const m of todo) {
      const k = m.name ? here.find((x) => team?.members[x]?.name === m.name && !alreadyTaken(out, x)) : undefined;
      if (k) out.set(m.key, k);
    }
    const free = slots.filter((x) => !alreadyTaken(out, x));
    for (const m of todo) if (!out.has(m.key)) { const k = free.shift(); if (k) out.set(m.key, k); }
  }
  return out;
}
const alreadyTaken = (out: Map<string, string>, key: string) => [...out.values()].includes(key);

/** The file a template downloads as. */
export const templateFile = (tpl: TeamTemplate) => ({ kind: FILE_KIND, ...tpl });

/**
 * The account's templates in the hub's storage: one record each (`tpl:<id>`) and the list of ids (`tpls`), so no
 * record nears a storage value's size limit. Writes go one at a time, in order.
 */
export class TemplateStore {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private storage: KeyStore) {}
  private run<T>(fn: () => Promise<T>): Promise<T> { const next = this.chain.catch(() => {}).then(fn); this.chain = next.catch(() => {}); return next; }
  private async ids(): Promise<string[]> { const v = await this.storage.get<string[]>('tpls'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }

  /** Every template, the newest first. */
  list(): Promise<TeamTemplate[]> {
    return this.run(async () => {
      const out: TeamTemplate[] = [];
      for (const id of await this.ids()) { const t = cleanTemplate(await this.storage.get('tpl:' + id), { id }); if (t) out.push(t); }
      return out.sort((a, b) => b.savedAt - a.savedAt);
    });
  }
  get(id: unknown): Promise<TeamTemplate | null> {
    const k = String(id || '');
    return this.run(async () => ((await this.ids()).includes(k) ? cleanTemplate(await this.storage.get('tpl:' + k), { id: k }) : null));
  }
  /** Saves a template. One with the same name (in any case) is replaced, keeping its id; past MAX_TEMPLATES it is refused. */
  save(tpl: TeamTemplate): Promise<TeamTemplate | Fail> {
    return this.run(async () => {
      const ids = await this.ids();
      let id = ids.includes(tpl.id) ? tpl.id : null;
      if (!id) for (const x of ids) { const t = await this.storage.get<{ name?: string }>('tpl:' + x); if (t && String(t.name || '').toLowerCase() === tpl.name.toLowerCase()) { id = x; break; } }
      if (!id && ids.length >= MAX_TEMPLATES) return { code: 'limit', error: `You have ${MAX_TEMPLATES} team templates, the most there can be. Delete one you no longer need first.` } as Fail;
      const out = { ...tpl, id: id || tpl.id };
      await this.storage.put('tpl:' + out.id, out);
      if (!ids.includes(out.id)) await this.storage.put('tpls', [...ids, out.id]);
      return out;
    });
  }
  remove(id: unknown): Promise<boolean> {
    const k = String(id || '');
    return this.run(async () => {
      const ids = await this.ids();
      if (!ids.includes(k)) return false;
      await this.storage.put('tpls', ids.filter((x) => x !== k));
      await this.storage.delete('tpl:' + k);
      return true;
    });
  }
}
