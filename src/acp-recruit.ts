// Recruiting: the lead proposes members for what the creator wants to build, the creator takes some out and approves,
// and the workbench starts the rest one at a time and sets each up (name, role, preset, read-only, folders).
//
// The rules only, as src/acp-team.ts keeps them: kept free of the Worker so the tests run them directly. The hub
// (AcpHub in src/acp.ts) holds the proposal in the team's record, sends the launches and feeds the events back in here.
//
// One line is never crossed: an agent only proposes. Nothing starts until the creator approves the proposal on the page
// (recruit_decide, from a page's connection: never from a bridge). Every proposal is one card in the lead's
// conversation, a launch at a time, and the result goes back to the lead as news (acp-bridge/team.mjs recruit_report).
import type { Fail, Live, Member, Team } from './acp-team';
import { MAX_NAME, MAX_ROLE, MAX_SCOPE, OFFLINE_GRACE_MS, addDecision, canonicalAgent, cleanLine, cleanScopes, cleanText, configure, displayName, parseScopes, resolveMember, setMember } from './acp-team';
import { presetKey } from './acp-plugin-core';

export type RecruitStatus = 'proposed' | 'starting' | 'done' | 'declined' | 'withdrawn' | 'expired';
export type RowKind = 'start' | 'assign' | 'restart' | 'remove';
export const ROW_KINDS: readonly RowKind[] = ['start', 'assign', 'restart', 'remove'];
export type RowState = 'pending' | 'starting' | 'joined' | 'failed' | 'skipped';
export type Avail = 'ready' | 'installed' | 'download';
export type RecruitSource = 'welcome' | 'composer' | 'slash' | 'add_panel' | 'side_list' | 'typed' | 'lead_offer';
export const SOURCES: readonly RecruitSource[] = ['welcome', 'composer', 'slash', 'add_panel', 'side_list', 'typed', 'lead_offer'];
/** The entry points a page reports (recruit_intent): the rest are the hub's own words for a proposal without one. */
export const PAGE_SOURCES: readonly RecruitSource[] = ['welcome', 'composer', 'slash', 'add_panel', 'side_list'];
const AVAILS: readonly Avail[] = ['ready', 'installed', 'download'];

/** A role a member can start from: a plugin role switched on in the team's folder (the platform's own,
 *  hearthcade-studio, among them), by its key. `lead`: only the lead's (not for a recruit). */
export interface RecruitRole { key: string; readonly: boolean; lead?: boolean }
/** The preset a row names, as the key of a role on here (a bare platform id, "artist", is read as its key), or ''. */
function presetOf(raw: unknown, roles: RecruitRole[]): RecruitRole | null {
  const k = presetKey(String(raw ?? '').trim().slice(0, 90));
  return roles.find((x) => x.key === k && !x.lead) || null;
}

export interface Was { name: string; role: string; preset: string; readonly: boolean; scope: string[] }
export interface RecruitRow {
  id: string;                    // 'r1'…'r8'
  /** start a new agent; give a member already here its role (assign); restart a member's agent; or stop a member and
   *  take it out of the team (remove) */
  kind: RowKind;
  agentId: string;               // the registry id (start); the member's agent (assign)
  agent: string;                 // its display name
  key?: string;                  // assign: the member; start: the member it became once its agent connected
  bridge?: string;               // start: the bridge it became
  name: string; role: string; preset: string; readonly: boolean; scope: string[];
  reason: string;
  avail?: Avail;                 // start only: how ready the agent is on this computer (the lead's bridge says)
  was?: Was;                     // assign only: what the member had before
  picked: boolean;               // the creator kept it
  state: RowState;
  instance?: number;             // start: the run number the hub asked for
  error?: string;
  startedAt?: number; deadline?: number; endedAt?: number;
  bytes?: number; total?: number | null;   // a first download, as the new agent's bridge reports it
}
export interface Recruit {
  id: string; by: string; epoch: number;
  at: number; expiresAt: number;
  status: RecruitStatus;
  summary: string;
  source: RecruitSource;
  asked: boolean;
  rows: RecruitRow[];
  decidedAt?: number; endedAt?: number;
  note?: string;
  warnings?: string[];
  /** When the lead was last seen gone while the proposal waited (it is withdrawn after the grace period). */
  awayAt?: number;
}

export const MAX_RECRUIT_ROWS = 8, MAX_SAME_AGENT = 4, MAX_ACCOUNT_AGENTS = 24;
export const RECRUIT_TTL_MS = 24 * 3600_000, RECRUIT_START_MS = 4 * 60_000, RECRUIT_START_MAX_MS = 15 * 60_000;
export const RECRUIT_QUIET_MS = 7 * 86400_000, RECRUIT_RATE = 5, RECRUIT_RATE_MS = 10 * 60_000, INTENT_MS = 10 * 60_000;
export const MAX_RECRUIT_SUMMARY = 300, MAX_REASON = 200, MAX_WARNINGS = 4;
export const OPEN_RECRUIT: ReadonlySet<RecruitStatus> = new Set(['proposed', 'starting']);

const fail = (code: Fail['code'], error: string): Fail => ({ error, code });
const keyFor = (agentId: string, n: number) => (n >= 2 ? `${agentId}#${n}` : agentId);
const runOf = (key: string) => { const m = /#(\d)$/.exec(key); return m ? Number(m[1]) : 1; };
const agentOfKey = (key: string) => key.replace(/#\d$/, '');

/** The creator said no to a team in the last week: the lead proposes one only when asked. */
export const recruitQuiet = (team: Team, now: number) => !!team.recruitDeclinedAt && now - team.recruitDeclinedAt < RECRUIT_QUIET_MS;

/** What the hub knows when a proposal comes in: the agents the registry lists (id → name), and how many agents the
 *  account has connected now (starters aside). */
export interface RecruitContext { agents: Map<string, string>; accountAgents: number; roles?: RecruitRole[] }

/**
 * A proposal from the lead (team_recruit). Only the lead, connected and started, may propose; at most one proposal
 * waits at a time (a new one replaces it), none while one is starting. Each row starts an agent the registry lists
 * (`agent`) or gives a member already here its role (`member`). The limits are checked now and again when the creator
 * approves. Returns the proposal, or why not.
 */
export function proposeRecruit(team: Team, live: Live[], fromKey: string, args: Record<string, unknown>, ctx: RecruitContext, now: number): Recruit | Fail {
  const me = live.find((l) => l.key === fromKey);
  if (fromKey !== team.lead || !me || !me.team || me.ready === false) return fail('not_lead', team.lead && fromKey !== team.lead ? `Only the lead (${displayName(team, team.lead, live)}) recruits. Do your own work.` : 'Only the folder\'s lead recruits, once it is running.');
  if (team.recruit?.status === 'starting') return fail('busy', `Proposal ${team.recruit.id} is starting its agents now. Wait for its result (it comes to you in a new message).`);
  const asked = args.asked !== false;
  if (!asked && recruitQuiet(team, now)) return fail('conflict', 'The creator said they do not want a team for this recently. Do the work yourself, and propose a team only when they ask for one.');
  const log = (team.recruitLog || []).filter((t) => now - t < RECRUIT_RATE_MS);
  if (log.length >= RECRUIT_RATE) return fail('limit', `You proposed ${log.length} teams in the last ${RECRUIT_RATE_MS / 60_000} minutes, the most allowed. Wait for the creator.`);
  const list = Array.isArray(args.members) ? args.members : [];
  if (!list.length) return fail('bad', 'members is empty: list who should join (agent) or which member gets a role (member).');
  if (list.length > MAX_RECRUIT_ROWS) return fail('limit', `A proposal has at most ${MAX_RECRUIT_ROWS} rows (this one has ${list.length}).`);
  const rows: RecruitRow[] = [];
  const names = new Map<string, string>();   // lower-case name → whose (member key or row id)
  for (const k of team.order) if (team.members[k]?.name) names.set(team.members[k].name.toLowerCase(), k);
  for (const [i, raw] of list.entries()) {
    const at = `Row ${i + 1}`;
    if (!raw || typeof raw !== 'object') return fail('bad', `${at}: each row is an object with agent or member, name and role.`);
    const r = raw as Record<string, unknown>;
    const hasAgent = r.agent !== undefined && r.agent !== null && r.agent !== '', hasMember = r.member !== undefined && r.member !== null && r.member !== '';
    if (hasAgent === hasMember) return fail('bad', `${at}: give either agent (an agent to start, by its id from team_candidates) or member (a member already here), not ${hasAgent ? 'both' : 'neither'}.`);
    const action = r.action === undefined || r.action === null || r.action === '' ? 'role' : String(r.action);
    if (!['role', 'restart', 'remove'].includes(action)) return fail('bad', `${at}: action is "role" (the default), "restart" or "remove".`);
    if (action !== 'role' && !hasMember) return fail('bad', `${at}: ${action} is for a member already here: give member, not agent.`);
    if (action !== 'role') {
      // restart or remove a member: its name and role stay as they are
      const key = resolveMember(team, live, r.member) || (action === 'remove' ? offlineMember(team, r.member) : null);
      if (!key) return fail('unknown', `${at}: no member called "${cleanLine(r.member, 60)}" is ${action === 'remove' ? 'in the team' : 'connected here'}. Members: ${team.order.filter((k) => k !== team.lead).map((k) => displayName(team, k, live)).join(', ') || 'none'}.`);
      if (key === team.lead) return fail('bad', `${at}: that is you. You cannot ${action} yourself; the creator can, in the side list.`);
      if (rows.some((x) => x.key === key)) return fail('bad', `${at}: ${displayName(team, key, live)} is in the proposal twice.`);
      const l = live.find((x) => x.key === key), m = team.members[key];
      if (action === 'remove' && l && l.child !== true) return fail('bad', `${at}: ${displayName(team, key, live)} was started from a terminal, so the workbench cannot stop it. Ask the creator to stop it there (Ctrl+C).`);
      rows.push({ id: 'r' + (i + 1), kind: action as RowKind, agentId: l?.agentId || agentOfKey(key), agent: cleanLine(l?.agent || m?.agent || agentOfKey(key), 60), key,
        name: displayName(team, key, live), role: m?.role || '', preset: m?.preset || '', readonly: m?.readonly === true, scope: [...(m?.scope || [])],
        reason: cleanLine(r.reason, MAX_REASON), picked: true, state: 'pending' });
      continue;
    }
    const name = cleanLine(r.name, MAX_NAME), role = cleanText(r.role, MAX_ROLE);
    if (!name) return fail('bad', `${at}: name is missing (what the creator will call it, up to ${MAX_NAME} characters).`);
    if (!role) return fail('bad', `${at}: role is missing (what it is responsible for, in the creator's language).`);
    const pr = presetOf(r.preset, ctx.roles || []), preset = pr?.key || '';
    const readonly = typeof r.readonly === 'boolean' ? r.readonly : !!pr?.readonly;
    const ws = r.write_scope === undefined || r.write_scope === null ? { scopes: [] as string[] } : parseScopes(r.write_scope);
    if ('error' in ws) return fail('bad', `${at}: write_scope: ${ws.error}`);
    const reason = cleanLine(r.reason, MAX_REASON);
    const id = 'r' + (i + 1);
    let row: RecruitRow;
    if (hasAgent) {
      const agentId = canonicalAgent(r.agent);
      if (agentId === 'custom' || !ctx.agents.has(agentId)) return fail('bad', `${at}: "${cleanLine(r.agent, 64)}" is not an agent this computer can start. Use an id team_candidates lists.`);
      const avail = AVAILS.includes(r.avail as Avail) ? r.avail as Avail : undefined;
      row = { id, kind: 'start', agentId, agent: cleanLine(r.agent_name, 60) || ctx.agents.get(agentId)!, name, role, preset, readonly, scope: ws.scopes, reason, ...(avail ? { avail } : {}), picked: true, state: 'pending' };
    } else {
      const key = resolveMember(team, live, r.member);
      if (!key) return fail('unknown', `${at}: no member called "${cleanLine(r.member, 60)}" is connected here. Members: ${live.filter((l) => l.key !== team.lead).map((l) => displayName(team, l.key, live)).join(', ') || 'none'}.`);
      if (key === team.lead) return fail('bad', `${at}: that is you. Recruiting gives roles to members, not to the lead.`);
      if (rows.some((x) => x.key === key)) return fail('bad', `${at}: ${displayName(team, key, live)} is in the proposal twice.`);
      const m = team.members[key];
      // its own name is free for it to keep
      if (m?.name) names.delete(m.name.toLowerCase());
      const l = live.find((x) => x.key === key)!;
      row = { id, kind: 'assign', agentId: l.agentId || agentOfKey(key), agent: cleanLine(l.agent, 60), key, name, role, preset, readonly, scope: ws.scopes, reason,
        was: { name: m?.name || '', role: m?.role || '', preset: m?.preset || '', readonly: m?.readonly === true, scope: [...(m?.scope || [])] }, picked: true, state: 'pending' };
    }
    const lower = name.toLowerCase(), taken = names.get(lower);
    if (taken && taken !== row.key) return fail('bad', `${at}: the name "${name}" is taken${taken.startsWith('r') && /^r\d$/.test(taken) ? ' by another row' : ` by ${displayName(team, taken, live)}`}. Give each member its own name.`);
    names.set(lower, row.kind === 'assign' ? row.key! : id);
    rows.push(row);
  }
  const over = limitProblem(team, live, rows, ctx.accountAgents);
  if (over) return fail('limit', over);
  // a proposal still waiting is replaced
  if (team.recruit?.status === 'proposed') endRecruit(team.recruit, 'withdrawn', 'The lead proposed a new team.', now);
  let source: RecruitSource = asked ? 'typed' : 'lead_offer';
  if (team.recruitIntent && now - team.recruitIntent.at < INTENT_MS) { source = team.recruitIntent.source; delete team.recruitIntent; }
  const recruit: Recruit = {
    id: 'rc' + ++team.seq, by: fromKey, epoch: team.epoch, at: now, expiresAt: now + RECRUIT_TTL_MS, status: 'proposed',
    summary: cleanText(args.summary, MAX_RECRUIT_SUMMARY), source, asked, rows,
  };
  const warnings = scopeWarnings(team, live, rows);
  if (warnings.length) recruit.warnings = warnings;
  team.recruit = recruit;
  team.recruitLog = [...log, now].slice(-RECRUIT_RATE);
  return recruit;
}

/** A member of the team that is not connected now, by its key or its name. */
function offlineMember(team: Team, raw: unknown): string | null {
  const want = cleanLine(raw, 120).toLowerCase();
  if (!want) return null;
  const hits = team.order.filter((k) => k.toLowerCase() === want || (team.members[k]?.name || '').toLowerCase() === want);
  return hits.length === 1 ? hits[0] : null;
}

/** Why starting these rows would go past a limit now (four of one agent in a folder, 24 agents on the account), or null. */
function limitProblem(team: Team, live: Live[], rows: RecruitRow[], accountAgents: number): string | null {
  const start = rows.filter((x) => x.kind === 'start');
  const by = new Map<string, number>();
  for (const r of start) by.set(r.agentId, (by.get(r.agentId) || 0) + 1);
  for (const [id, n] of by) {
    const here = live.filter((l) => canonicalAgent(l.agentId) === id).length;
    if (here + n > MAX_SAME_AGENT) return `${start.find((x) => x.agentId === id)!.agent}: ${here} already run${here === 1 ? 's' : ''} in this folder and ${n} more would be over the ${MAX_SAME_AGENT} allowed. Propose fewer, or another agent.`;
  }
  if (accountAgents + start.length > MAX_ACCOUNT_AGENTS) return `The account has ${accountAgents} agents connected; ${start.length} more would be over the ${MAX_ACCOUNT_AGENTS} allowed at once. Propose fewer.`;
  return null;
}

/** Folders two members who write would share, and members who write anywhere next to another who writes: said on the
 *  card and to the lead, never refused (the soft lock, as for tasks). */
function scopeWarnings(team: Team, live: Live[], rows: RecruitRow[]): string[] {
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  // the writers once this proposal is in: its rows, and the members here it does not change (the lead aside)
  const writers: { who: string; scope: string[] }[] = rows.filter((x) => !x.readonly).map((x) => ({ who: x.name, scope: x.scope }));
  for (const l of live) {
    if (l.key === team.lead || rows.some((x) => x.key === l.key)) continue;
    const m: Member | undefined = team.members[l.key];
    if (m && !m.readonly) writers.push({ who: displayName(team, l.key, live), scope: m.scope });
  }
  const out: string[] = [];
  for (let i = 0; i < writers.length; i++) for (let j = i + 1; j < writers.length; j++) {
    const a = writers[i], b = writers[j], shared = a.scope.filter((x) => b.scope.some((y) => overlaps(x, y)));
    if (shared.length) out.push(`${a.who} and ${b.who} both write in ${shared.join(', ')}.`);
  }
  if (writers.length >= 2) for (const w of writers) if (!w.scope.length) out.push(`${w.who} may write anywhere in the folder while others write too: give it its own folders (write_scope).`);
  return out.slice(0, MAX_WARNINGS);
}

/** A proposal (or the row) ends: no more news after this but what the creator does next. */
function endRecruit(r: Recruit, status: RecruitStatus, note: string, now: number) {
  r.status = status; r.endedAt = now;
  if (note) r.note = note;
}
const endRow = (row: RecruitRow, state: RowState, now: number, error?: string) => {
  row.state = state; row.endedAt = now; delete row.deadline;
  if (error) row.error = cleanLine(error, 300); else delete row.error;
};

/**
 * The creator's decision on the page (recruit_decide): the rows they kept (`picked`, row ids), or `decline` for no team
 * at all. Approving writes the kept roles at once (assign rows) and readies the agents to start (start rows, each with
 * a run number of its own); the hub then starts them one at a time (nextLaunch). `launcher`: whether this folder has a
 * bridge that can start agents now.
 */
export function decideRecruit(team: Team, live: Live[], args: { id?: unknown; picked?: unknown; decline?: unknown }, ctx: { accountAgents: number; launcher: boolean }, now: number): Recruit | Fail {
  const r = team.recruit;
  if (!r || r.id !== String(args.id || '')) return fail('unknown', 'That proposal is gone: the lead may have made a new one.');
  if (r.status !== 'proposed') return fail('bad', `That proposal is ${r.status} already.`);
  if (team.lead !== r.by || team.epoch !== r.epoch) {
    endRecruit(r, 'withdrawn', 'The lead changed.', now);
    return fail('bad', 'The lead changed; this proposal is no longer valid.');
  }
  r.decidedAt = now;
  if (args.decline === true) {
    for (const row of r.rows) { row.picked = false; row.state = 'skipped'; }
    endRecruit(r, 'declined', '', now);
    team.recruitDeclinedAt = now;
    addDecision(team, { at: now, by: 'creator', kind: 'note', text: `The creator did not want the team ${displayName(team, r.by, live)} proposed (${r.id}, from ${r.source}).` });
    return r;
  }
  const picked = Array.isArray(args.picked) ? args.picked.map(String) : [];
  if (picked.some((id) => !r.rows.some((x) => x.id === id))) return fail('bad', 'That proposal has no such row.');
  if (!picked.length) return fail('bad', 'Keep at least one row, or choose "No team" instead.');
  for (const row of r.rows) { row.picked = picked.includes(row.id); if (!row.picked) endRow(row, 'skipped', now); }
  // the limits again: a member may have been added by hand since the proposal
  const start = r.rows.filter((x) => x.picked && x.kind === 'start');
  const count = new Map<string, number>();
  for (const l of live) { const id = canonicalAgent(l.agentId); count.set(id, (count.get(id) || 0) + 1); }
  let account = ctx.accountAgents;
  for (const row of start) {
    const n = count.get(row.agentId) || 0;
    if (n >= MAX_SAME_AGENT) { endRow(row, 'failed', now, `${MAX_SAME_AGENT} of ${row.agent} already run in this folder, the most allowed.`); continue; }
    if (account >= MAX_ACCOUNT_AGENTS) { endRow(row, 'failed', now, `The account has ${MAX_ACCOUNT_AGENTS} agents connected, the most at once.`); continue; }
    count.set(row.agentId, n + 1); account++;
  }
  // the roles of members already here: written now, with the same code as a change from the creator's menu
  for (const row of r.rows) {
    if (!row.picked || row.kind !== 'assign') continue;
    if (!row.key || !team.members[row.key]) { endRow(row, 'failed', now, 'That member is not in the team any more.'); continue; }
    setMember(team, row.key, { name: row.name, role: row.role, preset: row.preset, scope: row.scope, readonly: row.readonly });
    endRow(row, 'joined', now);
  }
  // run numbers: one nobody here has used, else one never set up, else the one gone longest (never a member the
  // creator set up by hand while another number is free)
  const held = new Set<string>();
  for (const row of r.rows) {
    if (row.state !== 'pending' || row.kind !== 'start') continue;
    const n = pickRun(team, live, row.agentId, held);
    row.instance = n; held.add(keyFor(row.agentId, n));
  }
  if (!ctx.launcher) for (const row of r.rows) if (row.state === 'pending' && row.kind === 'start') endRow(row, 'failed', now, NO_LAUNCHER);
  r.status = 'starting';
  finishIfDone(team, live, r, now);
  return r;
}
export const NO_LAUNCHER = 'The workbench in this folder is not running: run the start command in a terminal there again.';

function pickRun(team: Team, live: Live[], agentId: string, held: Set<string>): number {
  const free = (n: number) => { const k = keyFor(agentId, n); return !held.has(k) && !live.some((l) => l.key === k); };
  for (let n = 1; n <= MAX_SAME_AGENT; n++) if (free(n) && !team.members[keyFor(agentId, n)]) return n;
  const set = (m: Member) => !!(m.name || m.role || m.preset || m.scope.length || m.readonly || m.prefs);
  for (let n = 1; n <= MAX_SAME_AGENT; n++) if (free(n) && !set(team.members[keyFor(agentId, n)])) return n;
  let best = 0, at = Infinity;
  for (let n = 1; n <= MAX_SAME_AGENT; n++) if (free(n) && team.members[keyFor(agentId, n)].joinedAt < at) { best = n; at = team.members[keyFor(agentId, n)].joinedAt; }
  return best || 1;
}

/** The next agent to start, if none is starting: it is marked starting with its deadline. The hub sends the launch
 *  (or restarts a bridge the row is already bound to). Null when nothing is to start now. */
export function nextLaunch(team: Team, now: number): RecruitRow | null {
  const r = team.recruit;
  if (!r || r.status !== 'starting' || r.rows.some((x) => x.state === 'starting')) return null;
  const row = r.rows.find((x) => x.state === 'pending');
  if (!row) return null;
  row.state = 'starting'; row.startedAt = now; row.deadline = now + RECRUIT_START_MS; delete row.error; delete row.endedAt; delete row.bytes; delete row.total;
  return row;
}

/** Nothing left to start or under way: the proposal is done, and the board says what came of it. True when it ended now. */
export function finishIfDone(team: Team, live: Live[], r: Recruit, now: number): boolean {
  if (r.status !== 'starting' || r.rows.some((x) => x.state === 'pending' || x.state === 'starting')) return false;
  endRecruit(r, 'done', '', now);
  const done = (k: RowKind) => r.rows.filter((x) => x.kind === k && x.state === 'joined').map((x) => `${x.name} (${x.agent})`);
  const failed = r.rows.filter((x) => x.state === 'failed');
  const parts = [done('start').length ? `joined: ${done('start').join(', ')}` : '', done('assign').length ? `new roles: ${done('assign').join(', ')}` : '',
    done('restart').length ? `restarted: ${done('restart').join(', ')}` : '', done('remove').length ? `removed: ${done('remove').join(', ')}` : '',
    failed.length ? `not done: ${failed.map((x) => x.name).join(', ')}` : ''].filter(Boolean);
  addDecision(team, { at: now, by: 'creator', kind: 'note', text: `Team changes for ${displayName(team, r.by, live)} (${r.id}, from ${r.source}): ${parts.join('; ') || 'nothing'}.` });
  return true;
}

/** What happened to a starting agent, as the hub saw it. */
export type RecruitEvent =
  | { kind: 'launch_result'; ref: string; ok: boolean; error?: string }
  | { kind: 'launch_failed'; agentId: string; error: string }
  | { kind: 'status'; bridge: string; status: string; detail?: string }
  | { kind: 'progress'; bridge: string; bytes?: number; total?: number | null };

/** The row an event is about, and what it changes. Returns whether anything changed. */
export function recruitEvent(team: Team, live: Live[], ev: RecruitEvent, now: number): boolean {
  const r = team.recruit;
  if (!r || r.status !== 'starting') return false;
  const row = r.rows.find((x) => x.state === 'starting');
  if (!row) return false;
  switch (ev.kind) {
    case 'launch_result': {
      if (ev.ref !== `${r.id}:${row.id}` || ev.ok) return false;
      endRow(row, 'failed', now, ev.error || 'It did not start.');
      break;
    }
    case 'launch_failed': {
      if (canonicalAgent(ev.agentId) !== row.agentId) return false;
      endRow(row, 'failed', now, ev.error);
      break;
    }
    case 'status': {
      // a member being removed says it stopped: that is what was asked (recruitLive ends the row once it is gone)
      if (row.bridge !== ev.bridge || row.kind === 'remove') return false;
      if (ev.status === 'failed' || ev.status === 'exited') endRow(row, 'failed', now, ev.detail || `It ${ev.status === 'exited' ? 'stopped' : 'failed to start'}.`);
      else if (ev.status === 'ready') endRow(row, 'joined', now);
      else return false;
      break;
    }
    case 'progress': {
      if (row.bridge !== ev.bridge || !Number.isFinite(ev.bytes)) return false;
      const grew = (ev.bytes as number) > (row.bytes || 0);
      row.bytes = ev.bytes; row.total = Number.isFinite(ev.total) ? ev.total : null;
      // a first download that keeps going keeps its row waiting, up to RECRUIT_START_MAX_MS from the start
      if (grew && row.startedAt) row.deadline = Math.min(row.startedAt + RECRUIT_START_MAX_MS, Math.max(row.deadline || 0, now + RECRUIT_START_MS));
      return true;
    }
  }
  finishIfDone(team, live, r, now);
  return true;
}

/**
 * The agents connected now, seen by a starting proposal: a new run of the row's agent in this folder, started by the
 * workbench after the row began, becomes the row's member (its setup is written at once, before it hears of the team);
 * one bound earlier that has started has joined. Returns whether anything changed.
 */
export function recruitLive(team: Team, live: (Live & { child?: boolean })[], now: number): boolean {
  const r = team.recruit;
  if (!r || r.status !== 'starting') return false;
  const row = r.rows.find((x) => x.state === 'starting');
  if (!row) return false;
  if (row.kind === 'remove') return removeIfGone(team, live, r, row, now);
  if (row.kind !== 'start') return false;
  let changed = false;
  if (!row.bridge) {
    const bound = new Set(r.rows.map((x) => x.bridge).filter(Boolean));
    const got = live.filter((l) => l.child && canonicalAgent(l.agentId) === row.agentId && l.at >= (row.startedAt || 0) - 1000 && !bound.has(l.bridge))
      .sort((a, b) => Math.abs(runOf(a.key) - (row.instance || 1)) - Math.abs(runOf(b.key) - (row.instance || 1)) || a.at - b.at)[0];
    if (got && team.members[got.key]) {
      row.bridge = got.bridge; row.key = got.key;
      setMember(team, got.key, { name: row.name, role: row.role, preset: row.preset, scope: row.scope, readonly: row.readonly });
      changed = true;
    }
  }
  if (row.bridge) {
    const l = live.find((x) => x.bridge === row.bridge);
    if (l && l.ready !== false) { endRow(row, 'joined', now); changed = true; }
  }
  if (changed) finishIfDone(team, live, r, now);
  return changed;
}

/** The hub ended a row itself (a restart it sent, a member it could not reach): the proposal goes on or ends. */
export function endRecruitRow(team: Team, live: Live[], r: Recruit, row: RecruitRow, state: 'joined' | 'failed', now: number, error?: string) {
  endRow(row, state, now, error);
  finishIfDone(team, live, r, now);
}

/** A member being removed that is gone from the folder: it leaves the team (its open work ends, as when the creator
 *  forgets it). Returns whether it did. */
export function removeIfGone(team: Team, live: Live[], r: Recruit, row: RecruitRow, now: number): boolean {
  if (!row.key || live.some((l) => l.key === row.key)) return false;
  if (team.members[row.key]) configure(team, live, { op: 'forget', member: row.key }, now);
  endRow(row, 'joined', now);
  finishIfDone(team, live, r, now);
  return true;
}

/**
 * The clock: a proposal nobody decided on in a day expires; one whose lead changed, or left for longer than the grace
 * period, is withdrawn; an agent that did not start in time fails. Returns whether anything changed.
 */
export function recruitSweep(team: Team, live: Live[], now: number): boolean {
  const r = team.recruit;
  if (!r || !OPEN_RECRUIT.has(r.status)) return false;
  if (r.status === 'proposed') {
    if (now > r.expiresAt) { endRecruit(r, 'expired', 'Nobody decided on it within a day.', now); return true; }
    if (team.lead !== r.by || team.epoch !== r.epoch) { endRecruit(r, 'withdrawn', 'The lead changed.', now); return true; }
    const here = live.some((l) => l.key === r.by);
    if (here) { if (r.awayAt) { delete r.awayAt; return true; } return false; }
    if (!r.awayAt) { r.awayAt = now; return true; }
    if (now - r.awayAt >= OFFLINE_GRACE_MS) { endRecruit(r, 'withdrawn', 'The lead left.', now); return true; }
    return false;
  }
  const row = r.rows.find((x) => x.state === 'starting');
  if (row && row.deadline && now > row.deadline) {
    endRow(row, 'failed', now, `It was not ready within ${Math.round((now - (row.startedAt || now)) / 60_000) || 4} minutes. The terminal running the workbench shows why.`);
    finishIfDone(team, live, r, now);
    return true;
  }
  return false;
}
/** The next moment recruitSweep has something to do, or null. */
export function recruitDeadline(team: Team): number | null {
  const r = team.recruit;
  if (!r) return null;
  if (r.status === 'proposed') return Math.min(r.expiresAt + 1, r.awayAt ? r.awayAt + OFFLINE_GRACE_MS : Infinity);
  if (r.status === 'starting') { const row = r.rows.find((x) => x.state === 'starting'); return row?.deadline ? row.deadline + 1 : null; }
  return null;
}

/** The creator on a row that did not start: try it again (`retry`) or leave it (`skip`); or stop the agents not started
 *  yet (`stop`: the one starting now goes on to its end). */
export function recruitRowOp(team: Team, live: Live[], op: 'retry' | 'skip' | 'stop', args: { id?: unknown; row?: unknown }, now: number, ctx?: { accountAgents?: number; launcher?: boolean }): Recruit | Fail {
  const r = team.recruit;
  if (!r || r.id !== String(args.id || '')) return fail('unknown', 'That proposal is gone.');
  if (op === 'stop') {
    if (r.status !== 'starting') return fail('bad', 'Nothing is starting now.');
    for (const row of r.rows) if (row.state === 'pending') endRow(row, 'skipped', now, 'Stopped by the creator.');
    finishIfDone(team, live, r, now);
    return r;
  }
  const row = r.rows.find((x) => x.id === String(args.row || ''));
  if (!row || !row.picked || row.kind === 'assign') return fail('bad', 'That proposal has no such row to try again.');
  if (row.state !== 'failed') return fail('bad', `That agent is ${row.state}, not failed.`);
  if (r.status !== 'starting' && r.status !== 'done') return fail('bad', `That proposal is ${r.status}.`);
  if (op === 'skip') { row.state = 'skipped'; finishIfDone(team, live, r, now); return r; }
  if (row.kind === 'start') {
    if (ctx?.launcher === false) return fail('busy', NO_LAUNCHER);
    const otherActive = r.rows.filter((x) => x !== row && x.kind === 'start' && (x.state === 'pending' || x.state === 'starting'));
    const sameLive = live.filter((l) => canonicalAgent(l.agentId) === row.agentId).length;
    const sameQueued = otherActive.filter((x) => x.agentId === row.agentId).length;
    if (sameLive + sameQueued >= MAX_SAME_AGENT) return fail('limit', `${MAX_SAME_AGENT} of ${row.agent} already run or are starting in this folder, the most allowed.`);
    if (ctx?.accountAgents !== undefined && ctx.accountAgents + otherActive.length >= MAX_ACCOUNT_AGENTS) {
      return fail('limit', `The account has ${MAX_ACCOUNT_AGENTS} agents connected, the most at once.`);
    }
    const held = new Set<string>(otherActive.map((x) => keyFor(x.agentId, x.instance || 1)));
    const takenByLive = row.instance ? live.some((l) => l.key === keyFor(row.agentId, row.instance!)) : true;
    const takenByOther = row.instance ? held.has(keyFor(row.agentId, row.instance)) : true;
    if (!row.instance || takenByLive || takenByOther) row.instance = pickRun(team, live, row.agentId, held);
  }
  row.state = 'pending'; delete row.error; delete row.endedAt;
  if (r.status === 'done') { r.status = 'starting'; delete r.endedAt; }
  return r;
}

/** A page's entry point was used: a proposal in the next INTENT_MS says where it came from. */
export function recruitIntent(team: Team, source: unknown, now: number): boolean {
  if (!PAGE_SOURCES.includes(source as RecruitSource)) return false;
  team.recruitIntent = { source: source as RecruitSource, at: now };
  return true;
}

/** A proposal read back from storage: a damaged one is dropped (null), its rows' text cleaned again. */
export function cleanRecruit(raw: unknown): Recruit | null {
  if (!raw || typeof raw !== 'object') return null;
  const x = raw as Partial<Recruit>;
  const statuses: RecruitStatus[] = ['proposed', 'starting', 'done', 'declined', 'withdrawn', 'expired'];
  const states: RowState[] = ['pending', 'starting', 'joined', 'failed', 'skipped'];
  if (typeof x.id !== 'string' || !/^rc\d{1,9}$/.test(x.id) || typeof x.by !== 'string' || !statuses.includes(x.status as RecruitStatus) || !Array.isArray(x.rows)) return null;
  const num = (v: unknown) => (Number.isFinite(v) ? Number(v) : undefined);
  const rows: RecruitRow[] = [];
  for (const y of x.rows.slice(0, MAX_RECRUIT_ROWS)) {
    if (!y || typeof y !== 'object' || typeof y.id !== 'string' || !ROW_KINDS.includes(y.kind) || !states.includes(y.state)) continue;
    const row: RecruitRow = {
      id: cleanLine(y.id, 4), kind: y.kind, agentId: cleanLine(y.agentId, 64), agent: cleanLine(y.agent, 60), name: cleanLine(y.name, MAX_NAME), role: cleanText(y.role, MAX_ROLE),
      preset: typeof y.preset === 'string' ? presetKey(cleanLine(y.preset, 90)) : '', readonly: y.readonly === true, scope: cleanScopes(y.scope).slice(0, MAX_SCOPE), reason: cleanLine(y.reason, MAX_REASON),
      picked: y.picked !== false, state: y.state,
    };
    if (typeof y.key === 'string') row.key = y.key.slice(0, 80);
    if (typeof y.bridge === 'string') row.bridge = y.bridge.slice(0, 64);
    if (AVAILS.includes(y.avail as Avail)) row.avail = y.avail;
    if (y.was && typeof y.was === 'object') row.was = { name: cleanLine(y.was.name, MAX_NAME), role: cleanText(y.was.role, MAX_ROLE), preset: presetKey(cleanLine(y.was.preset, 90)), readonly: y.was.readonly === true, scope: cleanScopes(y.was.scope) };
    for (const k of ['instance', 'startedAt', 'deadline', 'endedAt', 'bytes'] as const) { const v = num(y[k]); if (v !== undefined) row[k] = v; }
    if (y.total === null || Number.isFinite(y.total)) row.total = y.total ?? null;
    if (typeof y.error === 'string' && y.error) row.error = cleanLine(y.error, 300);
    rows.push(row);
  }
  if (!rows.length) return null;
  const out: Recruit = {
    id: x.id, by: x.by.slice(0, 80), epoch: num(x.epoch) ?? 0, at: num(x.at) ?? 0, expiresAt: num(x.expiresAt) ?? 0, status: x.status as RecruitStatus,
    summary: cleanText(x.summary, MAX_RECRUIT_SUMMARY), source: SOURCES.includes(x.source as RecruitSource) ? x.source as RecruitSource : 'typed', asked: x.asked !== false, rows,
  };
  for (const k of ['decidedAt', 'endedAt', 'awayAt'] as const) { const v = num(x[k]); if (v !== undefined) out[k] = v; }
  if (typeof x.note === 'string' && x.note) out.note = cleanLine(x.note, 300);
  if (Array.isArray(x.warnings)) { const w = x.warnings.filter((s): s is string => typeof s === 'string').map((s) => cleanLine(s, 300)).filter(Boolean).slice(0, MAX_WARNINGS); if (w.length) out.warnings = w; }
  return out;
}
