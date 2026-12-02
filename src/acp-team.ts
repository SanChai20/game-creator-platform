// Teams in the ACP workbench: several agents in one folder working as a small studio, with one of them leading.
//
// ACP is one client talking to one agent, so agents cannot reach each other. The account's relay (AcpHub in src/acp.ts)
// is the one place that sees every agent, so it hosts the orchestration: it keeps each folder's team (who leads, what
// each member is called and is for, the task board) and routes tasks between the agents' bridges. The lead reaches the
// hub through the "workbench" tools its bridge serves it (acp-bridge/team.mjs); a member gets each task as a prompt in
// a session of its own and reports back a short structured summary, never its whole log.
//
// This file is the rules, kept free of the Worker so the tests run them directly: who may dispatch, the limits that stop
// a runaway loop, what happens to tasks when an agent leaves or the lead changes, and what the views and the bridges see.
//
// The state belongs to the workbench, not to an agent: a team is keyed by the machine's link and the folder, and its
// members by agent (and which run of it, when one agent runs twice in a folder), so names, roles and the board survive
// restarts of the agents.

/** Lead mode is the only way a team works. Teams once had a 'parallel' mode; a stored one loads as lead, and an older
 *  console that asks for it changes nothing. The field stays in the view so older consoles keep reading it. */
export type Mode = 'lead';
export type TaskStatus = 'queued' | 'running' | 'done' | 'blocked' | 'failed' | 'cancelled' | 'timeout';
export const OPEN: ReadonlySet<TaskStatus> = new Set(['queued', 'running']);

export interface Limits { maxRounds: number; maxRework: number; timeoutMin: number }
export const DEFAULT_LIMITS: Limits = { maxRounds: 12, maxRework: 2, timeoutMin: 20 };
export const LIMIT_RANGE: Record<keyof Limits, [number, number]> = { maxRounds: [1, 50], maxRework: [0, 5], timeoutMin: [2, 120] };
/** Tasks a member may have waiting or running at once, and tasks a team keeps (older finished ones are dropped). */
export const MAX_OPEN_PER_MEMBER = 3, MAX_TASKS_KEPT = 40, MAX_DECISIONS = 30;
export const MAX_TASK_TEXT = 8000, MAX_TITLE = 120, MAX_SUMMARY = 2000, MAX_ROLE = 600, MAX_NAME = 40, MAX_FILES = 40, MAX_SCOPE = 8;
/** How long an agent may be gone (a network drop, a laptop lid) before its open tasks fail. */
export const OFFLINE_GRACE_MS = 90_000;

export interface Member { name: string; role: string; preset: string; scope: string[]; joinedAt: number; /** its agent's name when last seen, for when it is away */ agent?: string }
export interface TaskResult { summary: string; files: string[]; outside: string[]; stopReason: string | null }
export interface Task {
  id: string; to: string; by: string; title: string; text: string; status: TaskStatus; attempt: number; revises: string | null;
  createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number; result: TaskResult | null; note: string;
  /** The first task of a chain of redos (absent on a first attempt and on tasks stored before chains were kept). */
  root?: string;
}
export interface Decision { at: number; by: string; kind: 'decision' | 'handoff' | 'intervention' | 'note'; text: string }
export interface Team {
  v: 1; mode: Mode; lead: string | null; epoch: number; seq: number;
  members: Record<string, Member>; order: string[];
  board: { goal: string; decisions: Decision[] };
  tasks: Task[]; rounds: number; paused: string | null; limits: Limits;
  offlineSince: Record<string, number>;
  /** Redos the creator allowed beyond the limit, by chain (each "continue" after a redo pause allows one more). */
  reworkExtra: Record<string, number>;
  /** The chain whose redos paused the team, while it is paused for that. */
  pausedRoot: string | null;
  /** The lead was picked by the workbench (not the creator), and when: a picked lead that never started gives way (B-11). */
  leadAuto?: boolean; leadSince?: number;
  /** The last creator_turn taken in this lead term: the lead's bridge run and its number there, so one sent again (after
   *  a reconnect) or late counts once (Task 1.5). Cleared when the lead changes. */
  lastTurn: { bridge: string; seq: number } | null;
}
/** An agent connected now, as the hub knows it. `ready`: its agent has started (false while it downloads, starts, or after it exited). */
export interface Live { bridge: string; key: string; agent: string; agentId: string; caps: string[]; team: boolean; at: number; ready?: boolean }
const isReady = (l: Live) => l.ready !== false;

export function newTeam(): Team {
  return { v: 1, mode: 'lead', lead: null, epoch: 1, seq: 0, members: {}, order: [], board: { goal: '', decisions: [] }, tasks: [], rounds: 0, paused: null, limits: { ...DEFAULT_LIMITS }, offlineSince: {}, reworkExtra: {}, pausedRoot: null, lastTurn: null };
}

/** Text from an agent or a page: no control characters but newlines and tabs, trimmed, at most `max` characters. */
export function cleanText(s: unknown, max: number): string {
  return String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, max);
}
/** One line (a name, a title): no newlines either. */
export const cleanLine = (s: unknown, max: number) => cleanText(s, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * A folder a member may write in, relative to the team's folder: "assets/art". Absolute paths, drive letters, "..", and
 * anything that leaves the folder are refused (null). "" and "." mean the whole folder, which is no limit at all.
 */
export function cleanScope(raw: unknown): string | null {
  let p = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!p || p === '.' || p === './') return null;
  if (p.startsWith('/') || /^[a-z]:/i.test(p) || p.startsWith('~')) return null;
  p = p.replace(/^\.\//, '').replace(/\/+$/, '');
  const parts = p.split('/');
  if (parts.some((x) => x === '..' || x === '.' || !x || /[\u0000-\u001f<>|"*?]/.test(x))) return null;
  return p.slice(0, 200);
}
/** The scopes a creator typed: a folder that is not inside this one is an error to show, never dropped quietly (B-16).
 *  "" and "." (the whole folder) are no limit and are left out. */
export function parseScopes(list: unknown): { scopes: string[] } | { error: string } {
  const out: string[] = [];
  for (const x of Array.isArray(list) ? list : String(list ?? '').split(/[,\n]/)) {
    const raw = String(x ?? '').trim();
    if (!raw || raw === '.' || raw === './') continue;
    const s = cleanScope(raw);
    if (!s) return { error: `"${cleanLine(raw, 60)}" is not a folder inside this one. Write a path like assets/art, without "..", a drive or a leading slash.` };
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > MAX_SCOPE) return { error: `At most ${MAX_SCOPE} folders.` };
  return { scopes: out };
}
export function cleanScopes(list: unknown): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(list) ? list : String(list ?? '').split(/[,\n]/)) { const s = cleanScope(x); if (s && !out.includes(s)) out.push(s); }
  return out.slice(0, MAX_SCOPE);
}

export function cleanLimits(x: Partial<Record<keyof Limits, unknown>> | null | undefined, base: Limits = DEFAULT_LIMITS): Limits {
  const out = { ...base };
  for (const k of Object.keys(LIMIT_RANGE) as (keyof Limits)[]) {
    const v = Number(x?.[k]);
    if (x && x[k] !== undefined && Number.isFinite(v)) out[k] = Math.min(LIMIT_RANGE[k][1], Math.max(LIMIT_RANGE[k][0], Math.round(v)));
  }
  return out;
}

/** A team read back from storage: anything missing or malformed gets its default, so an old or damaged copy still works. */
export function loadTeam(raw: unknown): Team {
  const t = newTeam();
  if (!raw || typeof raw !== 'object') return t;
  const r = raw as Partial<Team>;
  if (typeof r.lead === 'string') t.lead = r.lead;
  if (Number.isFinite(r.epoch)) t.epoch = Number(r.epoch);
  if (Number.isFinite(r.seq)) t.seq = Number(r.seq);
  if (r.members && typeof r.members === 'object') for (const [k, m] of Object.entries(r.members)) if (m && typeof m === 'object') t.members[k] = { name: cleanLine(m.name, MAX_NAME), role: cleanText(m.role, MAX_ROLE), preset: cleanLine(m.preset, 30), scope: cleanScopes(m.scope), joinedAt: Number(m.joinedAt) || 0, ...(typeof m.agent === 'string' && m.agent ? { agent: cleanLine(m.agent, 60) } : {}) };
  if (Array.isArray(r.order)) t.order = r.order.filter((k) => typeof k === 'string' && t.members[k]);
  for (const k of Object.keys(t.members)) if (!t.order.includes(k)) t.order.push(k);
  if (r.board && typeof r.board === 'object') { t.board.goal = cleanText(r.board.goal, 1000); if (Array.isArray(r.board.decisions)) t.board.decisions = r.board.decisions.slice(-MAX_DECISIONS); }
  if (Array.isArray(r.tasks)) t.tasks = r.tasks.slice(-MAX_TASKS_KEPT);
  if (Number.isFinite(r.rounds)) t.rounds = Number(r.rounds);
  if (typeof r.paused === 'string') t.paused = r.paused;
  t.limits = cleanLimits(r.limits as any);
  if (r.offlineSince && typeof r.offlineSince === 'object') t.offlineSince = { ...r.offlineSince };
  if (r.reworkExtra && typeof r.reworkExtra === 'object') for (const [k, v] of Object.entries(r.reworkExtra)) if (Number.isFinite(v) && t.tasks.some((x) => x.id === k || x.root === k)) t.reworkExtra[k] = Number(v);
  if (typeof r.pausedRoot === 'string' && t.paused) t.pausedRoot = r.pausedRoot;
  if (r.leadAuto === true && t.lead) { t.leadAuto = true; t.leadSince = Number(r.leadSince) || 0; }
  const lt = r.lastTurn as { bridge?: unknown; seq?: unknown } | null | undefined;
  if (lt && typeof lt.bridge === 'string' && Number.isInteger(lt.seq)) t.lastTurn = { bridge: lt.bridge.slice(0, 64), seq: Number(lt.seq) };
  return t;
}

/** The registry's short names (acp-bridge/registry.mjs ALIASES): "codex" and "codex-acp" are one agent. */
const AGENT_ALIASES: Record<string, string> = { claude: 'claude-acp', codex: 'codex-acp', copilot: 'github-copilot-cli', qwen: 'qwen-code', kimi: 'kimi-code', vibe: 'mistral-vibe', droid: 'factory-droid', amp: 'amp-acp', grok: 'grok-build', codebuddy: 'codebuddy-code', minimax: 'minimax-code', minion: 'minion-code', muse: 'muse-code' };
export function canonicalAgent(id: unknown): string {
  const s = typeof id === 'string' ? id.trim().toLowerCase().slice(0, 64) : '';
  return AGENT_ALIASES[s] || s;
}

// ----- where an agent is -----------------------------------------------------------------------------------------------
// A computer is its link: the connection the creator approved for it, the server's own id. Never the host name the
// bridge reports, which two computers can share (two laptops called "MacBook-Pro", containers with the same name). So
// the same path on two computers is two places, never one team and never a conflict; the same folder on one computer
// is one place, however its path is spelt.

/** A team: the machine's link and the folder (the link is the server's, so another machine cannot join by naming the same folder). */
export function teamPlace(link: unknown, meta: Record<string, unknown> | null | undefined): string | null {
  if (!link || !meta || !meta.cwd) return null;
  return String(link) + '|' + folderKey(meta.cwd, meta.os);
}
/** A member of a team: its agent, and which run of it when the console started the same agent again here ("codex#2"). */
export function memberKey(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta || !meta.agentId) return null;
  const n = Number.isInteger(meta.instance) && (meta.instance as number) >= 2 && (meta.instance as number) <= 9 ? `#${meta.instance}` : '';
  // a custom agent's name already carries its number ("My agent 2"), so its key is unique without one
  return meta.agentId === 'custom' ? 'custom:' + String(meta.agent || '').toLowerCase().slice(0, 60) : String(meta.agentId).slice(0, 64) + n;
}

/** A folder as the computer sees it: Windows and macOS ignore case, and F:\games, f:/games/ and F:/games are one folder. */
export function folderKey(cwd: unknown, os: unknown): string {
  let p = String(cwd ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (/^[a-z]:$/i.test(p)) p += '/';
  return os === 'win32' || os === 'darwin' || /^[a-z]:\//i.test(p) ? p.toLowerCase() : p;
}
/**
 * One of each run of an agent per folder per computer: the key two runs of the same agent (and number) in the same folder share. The computer is
 * its link (the server's, as for teams), not the host name it reports, which two computers can share.
 */
export function agentPlaceKey(link: unknown, meta: Record<string, unknown> | null | undefined): string | null {
  if (!link || !meta || !meta.cwd) return null;
  // a starter (the bridge the one-line installers run, which only starts agents): one per folder too
  if (meta.starter === true) return teamPlace(link, meta) + '|@starter';
  const key = memberKey(meta);
  return key ? teamPlace(link, meta) + '|' + key : null;
}

// ----- who is in the team ---------------------------------------------------------------------------------------------
/** Adds the agents connected now (in the order they joined) and picks a lead if there is none: the first that can lead. */
export function join(team: Team, live: Live[], now: number): boolean {
  let changed = false;
  for (const l of [...live].sort((a, b) => a.at - b.at)) {
    if (!team.members[l.key]) { team.members[l.key] = { name: '', role: '', preset: '', scope: [], joinedAt: now }; team.order.push(l.key); changed = true; }
    if (l.agent && team.members[l.key].agent !== l.agent) { team.members[l.key].agent = cleanLine(l.agent, 60); changed = true; }
    if (team.offlineSince[l.key]) { delete team.offlineSince[l.key]; changed = true; }
  }
  for (const k of team.order) if (!live.some((l) => l.key === k) && !team.offlineSince[k] && team.tasks.some((x) => x.to === k && OPEN.has(x.status))) { team.offlineSince[k] = now; changed = true; }
  // the first that can lead and has started; else the first that can lead (it may start in a moment)
  const canLead = (k: string, ready: boolean) => live.some((l) => l.key === k && l.team && (!ready || isReady(l)));
  const pick = () => team.order.find((k) => canLead(k, true)) || team.order.find((k) => canLead(k, false));
  if (!team.lead || !team.members[team.lead]) {
    const first = pick();
    if (first && first !== team.lead) { team.lead = first; team.leadAuto = true; team.leadSince = now; team.lastTurn = null; changed = true; }
  } else if (team.leadAuto && !canLead(team.lead, true) && now - (team.leadSince || 0) > LEAD_GRACE_MS && !team.tasks.some((x) => OPEN.has(x.status))) {
    // a lead the workbench picked that has not started (or left) for a while gives way to one that is running; one the
    // creator picked stays theirs to change
    const next = team.order.find((k) => k !== team.lead && canLead(k, true));
    if (next) { team.lead = next; team.epoch++; team.leadSince = now; team.rounds = 0; team.lastTurn = null; changed = true; }
  }
  return changed;
}

/** How long a lead the workbench picked may stay unstarted or away before a running agent takes over. */
export const LEAD_GRACE_MS = 60_000;

/** The lead is in charge only with two or more agents here, in lead mode, and while the lead is connected, started and can lead. */
export function isActive(team: Team, live: Live[]): boolean {
  if (team.mode !== 'lead' || live.length < 2 || !team.lead) return false;
  return live.some((l) => l.key === team.lead && l.team && isReady(l));
}

/** A member's key as words, for one that is not connected now: "codex-acp#2" reads "codex-acp 2". */
const keyLabel = (key: string) => key.replace(/^custom:/, '').replace(/#(\d)$/, ' $1');
/** An agent's name: as connected now, else as last seen, else its key. */
const agentName = (team: Team, key: string, live?: Live[]) => live?.find((l) => l.key === key)?.agent || team.members[key]?.agent || keyLabel(key);
export const displayName = (team: Team, key: string, live?: Live[]) => team.members[key]?.name || agentName(team, key, live);

/** Why there is no team in charge now, in words for an agent. */
function inactiveReason(team: Team, live: Live[]): string {
  if (live.length < 2) return 'There is no team here now (only one agent is connected): do the work yourself.';
  if (!team.lead) return 'There is no lead here now (no connected agent can lead): do the work yourself.';
  const l = live.find((x) => x.key === team.lead);
  if (!l) return `The team's lead (${displayName(team, team.lead, live)}) is not connected now: do the work yourself.`;
  if (!l.team) return `The team's lead (${displayName(team, team.lead, live)}) runs an older bridge that cannot lead: do the work yourself.`;
  return `The team's lead (${displayName(team, team.lead, live)}) has not started yet: do the work yourself, or wait and try again.`;
}

// ----- the lead's tools -----------------------------------------------------------------------------------------------
export type Fail = { error: string; code: 'not_active' | 'not_lead' | 'paused' | 'limit' | 'bad' | 'busy' | 'unknown' };
const fail = (code: Fail['code'], error: string): Fail => ({ error, code });

/** A task from the lead to a member. Only the current lead may dispatch, only to a member that is here and can take tasks. */
export function dispatch(team: Team, live: Live[], fromKey: string, args: { to?: unknown; task?: unknown; title?: unknown; revises?: unknown }, now: number): { task: Task } | Fail {
  if (!isActive(team, live)) return fail('not_active', inactiveReason(team, live));
  if (fromKey !== team.lead) return fail('not_lead', `Only the lead (${displayName(team, team.lead!, live)}) hands out tasks. You are a member: do your own task and report back.`);
  if (team.paused) return fail('paused', `The team is paused: ${team.paused} Stop handing out tasks; tell the creator where things stand and let them decide.`);
  const text = cleanText(args.task, MAX_TASK_TEXT);
  if (!text) return fail('bad', 'The task is empty. Say what the member should do and what to hand back.');
  const to = resolveMember(team, live, args.to);
  if (!to) {
    const away = resolveMember(team, team.order.map((k, i) => ({ bridge: '', key: k, agent: agentName(team, k, live), agentId: k.replace(/#\d$/, ''), caps: [], team: true, at: i })), args.to);
    if (away && !live.some((l) => l.key === away)) return fail('busy', `${displayName(team, away, live)} is not connected now. Give the task to another member, or do it yourself.`);
    const here = team.order.filter((k) => k !== team.lead && live.some((l) => l.key === k));
    return fail('unknown', `No team member called "${cleanLine(args.to, 60)}". Members (pass one of these as "to"): ${here.map((k) => memberLabel(team, k, live)).join(', ') || 'none'}.`);
  }
  if (to === team.lead) return fail('bad', 'That is you. Do this part yourself.');
  const l = live.find((x) => x.key === to)!;
  if (!l.team) return fail('busy', `${displayName(team, to, live)} runs an older bridge that cannot take tasks. The creator can restart it to update it.`);
  if (!isReady(l)) return fail('busy', `${displayName(team, to, live)} is not running yet (it is starting, or it stopped). Give the task to another member, or wait and try again.`);
  if (team.tasks.filter((x) => x.to === to && OPEN.has(x.status)).length >= MAX_OPEN_PER_MEMBER) return fail('busy', `${displayName(team, to, live)} already has ${MAX_OPEN_PER_MEMBER} tasks waiting. Wait for one to finish (team_wait).`);
  let attempt = 1, revises: string | null = null, root: string | undefined;
  if (args.revises !== undefined && args.revises !== null && args.revises !== '') {
    const prev = team.tasks.find((x) => x.id === String(args.revises));
    if (!prev) return fail('unknown', `There is no task ${cleanLine(args.revises, 40)} to redo.`);
    if (OPEN.has(prev.status)) return fail('busy', `Task ${prev.id} is still ${prev.status}. Wait for it, or cancel it first.`);
    // the attempt counts the whole chain, so redoing an earlier attempt again does not start the count over
    root = prev.root || prev.id;
    const chain = team.tasks.filter((x) => x.id === root || x.root === root);
    if (chain.some((x) => OPEN.has(x.status))) return fail('busy', `An attempt at "${prev.title}" is still open. Wait for it, or cancel it first.`);
    revises = prev.id; attempt = Math.max(prev.attempt, ...chain.map((x) => x.attempt)) + 1;
    const redos = attempt - 1, allowed = team.limits.maxRework + (team.reworkExtra[root] || 0);
    if (redos > allowed) {
      team.paused = `"${prev.title}" was redone ${redos - 1} time${redos - 1 === 1 ? '' : 's'}, the most the creator allows.`;
      team.pausedRoot = root;
      return fail('limit', `${team.paused} Stop and ask the creator how to go on.`);
    }
  }
  if (team.rounds >= team.limits.maxRounds) {
    team.paused = `The lead handed out ${team.rounds} tasks for one message from the creator, the most the creator allows.`;
    return fail('limit', `${team.paused} Stop handing out tasks and report to the creator.`);
  }
  team.rounds++;
  const task: Task = {
    id: 'tk' + ++team.seq, to, by: team.lead!, title: cleanLine(args.title, MAX_TITLE) || cleanLine(text.split('\n')[0], MAX_TITLE),
    text, status: 'queued', attempt, revises, createdAt: now, startedAt: null, endedAt: null, deadline: now + team.limits.timeoutMin * 60_000, result: null, note: '',
    ...(root ? { root } : {}),
  };
  team.tasks.push(task);
  trim(team);
  return { task };
}

/** A member as the briefing and the roster write it: "Art (Gemini CLI)", or the agent's name when it has none. */
export const memberLabel = (team: Team, key: string, live?: Live[]) => {
  const name = team.members[key]?.name, agent = agentName(team, key, live);
  return name ? `${name} (${agent})` : agent;
};

/** A member named the way the lead wrote it: its key, its name, its agent's name, or "name (agent)" as listed; case and spaces aside. */
export function resolveMember(team: Team, live: Live[], raw: unknown): string | null {
  const want = cleanLine(raw, 120).toLowerCase().replace(/\s+/g, ' ');
  if (!want) return null;
  const here = live.map((l) => l.key);
  const hits = (f: (k: string) => string) => here.filter((k) => f(k).toLowerCase().replace(/\s+/g, ' ') === want);
  for (const f of [(k: string) => k, (k: string) => memberLabel(team, k, live), (k: string) => team.members[k]?.name || '', (k: string) => live.find((l) => l.key === k)?.agent || '', (k: string) => live.find((l) => l.key === k)?.agentId || '']) {
    const h = hits(f);
    if (h.length === 1) return h[0];
  }
  return null;
}

/** A task's news from the member it was given to. Only that member's bridge may report on it, and a finished task stays finished. */
export function taskUpdate(team: Team, fromKey: string, u: { taskId?: unknown; status?: unknown; result?: any; note?: unknown }, now: number): Task | null {
  const task = team.tasks.find((x) => x.id === String(u.taskId || ''));
  if (!task || task.to !== fromKey || !OPEN.has(task.status)) return null;
  const st = String(u.status || '') as TaskStatus;
  if (st === 'running') { if (task.status === 'queued') { task.status = 'running'; task.startedAt = now; } return task; }
  if (!['done', 'blocked', 'failed', 'cancelled', 'timeout'].includes(st)) return null;
  task.status = st; task.endedAt = now;
  task.note = cleanText(u.note, 300);
  const r = u.result && typeof u.result === 'object' ? u.result : {};
  task.result = {
    summary: cleanText(r.summary, MAX_SUMMARY),
    files: (Array.isArray(r.files) ? r.files : []).map((f: unknown) => cleanLine(f, 300)).filter(Boolean).slice(0, MAX_FILES),
    outside: (Array.isArray(r.outside) ? r.outside : []).map((f: unknown) => cleanLine(f, 300)).filter(Boolean).slice(0, MAX_FILES),
    stopReason: r.stopReason ? cleanLine(r.stopReason, 40) : null,
  };
  return task;
}

/** Stops a task: the lead's own, or any from the creator. Returns the member to tell, if it had started. */
export function cancelTask(team: Team, taskId: unknown, by: { lead?: string; creator?: boolean }, now: number): Task | Fail {
  const task = team.tasks.find((x) => x.id === String(taskId || ''));
  if (!task) return fail('unknown', 'No such task.');
  if (!by.creator && (by.lead !== team.lead || team.mode !== 'lead')) return fail('not_lead', 'Only the lead or the creator can cancel a task.');
  if (!OPEN.has(task.status)) return fail('bad', `Task ${task.id} already ended (${task.status}).`);
  task.status = 'cancelled'; task.endedAt = now; task.note = by.creator ? 'Cancelled by the creator.' : 'Cancelled by the lead.';
  return task;
}

/** Tasks past their deadline, and tasks of agents gone longer than the grace period, end. Returns the tasks that ended. */
export function sweep(team: Team, live: Live[], now: number): Task[] {
  const ended: Task[] = [];
  for (const task of team.tasks) {
    if (!OPEN.has(task.status)) continue;
    const gone = !live.some((l) => l.key === task.to) && team.offlineSince[task.to] && now - team.offlineSince[task.to] >= OFFLINE_GRACE_MS;
    if (gone) { task.status = 'failed'; task.note = 'The agent disconnected.'; task.endedAt = now; ended.push(task); }
    // the member stops its own turn at the deadline; a minute later the hub gives up waiting for it to say so
    else if (now > task.deadline + 60_000) { task.status = 'timeout'; task.note = `Stopped after ${team.limits.timeoutMin} minutes.`; task.endedAt = now; ended.push(task); }
  }
  for (const k of Object.keys(team.offlineSince)) if (!team.tasks.some((x) => x.to === k && OPEN.has(x.status))) delete team.offlineSince[k];
  return ended;
}
/** The next moment sweep() has something to do, or null. */
export function nextDeadline(team: Team): number | null {
  let at = Infinity;
  for (const x of team.tasks) if (OPEN.has(x.status)) { at = Math.min(at, x.deadline + 60_001); const off = team.offlineSince[x.to]; if (off) at = Math.min(at, off + OFFLINE_GRACE_MS); }
  return Number.isFinite(at) ? at : null;
}

/**
 * The creator wrote to the lead: a new message, so a new budget of hand-offs. Each counts once: it names the lead term
 * it was written in (`epoch`) and its number in the lead bridge's run (`turnSeq`, from 1). One from another term, or one
 * this run already sent, is ignored, so a message sent again after a reconnect, or late, never lifts a pause the team
 * came to since. Returns whether the team changed.
 */
export function creatorTurn(team: Team, fromKey: string, turn: { epoch?: unknown; turnSeq?: unknown; bridge: string }): boolean {
  if (fromKey !== team.lead) return false;
  const seq = Number(turn.turnSeq);
  if (Number(turn.epoch) !== team.epoch || !Number.isInteger(seq) || seq < 1) return false;
  if (team.lastTurn && team.lastTurn.bridge === turn.bridge && seq <= team.lastTurn.seq) return false;
  team.lastTurn = { bridge: String(turn.bridge).slice(0, 64), seq };
  unpause(team);
  return true;
}
/** The creator lets the team go on: a new budget, and one more redo for the chain that paused it. */
function unpause(team: Team) {
  if (team.paused && team.pausedRoot) team.reworkExtra[team.pausedRoot] = (team.reworkExtra[team.pausedRoot] || 0) + 1;
  team.rounds = 0; team.paused = null; team.pausedRoot = null;
  for (const k of Object.keys(team.reworkExtra)) if (!team.tasks.some((x) => x.id === k || x.root === k)) delete team.reworkExtra[k];
}

/** The lead keeps the board: the goal, and decisions worth remembering across a change of lead. */
export function board(team: Team, fromKey: string, args: { goal?: unknown; decision?: unknown }, now: number): true | Fail {
  if (fromKey !== team.lead || team.mode !== 'lead') return fail('not_lead', 'Only the lead keeps the board.');
  if (args.goal !== undefined) team.board.goal = cleanText(args.goal, 1000);
  const d = cleanText(args.decision, 500);
  if (d) addDecision(team, { at: now, by: fromKey, kind: 'decision', text: d });
  return true;
}
export function addDecision(team: Team, d: Decision) {
  team.board.decisions.push(d);
  if (team.board.decisions.length > MAX_DECISIONS) team.board.decisions.splice(0, team.board.decisions.length - MAX_DECISIONS);
}

/**
 * A new lead. The old one loses the right to dispatch at once (the hub checks the lead on every call, so two agents never
 * give orders together), the open tasks report to the new lead, and the handoff goes on the board, which the new lead
 * reads with its next message.
 */
export function setLead(team: Team, live: Live[], key: unknown, now: number): true | Fail {
  const k = String(key || '');
  if (!team.members[k]) return fail('unknown', 'That agent is not in this team.');
  if (team.lead === k) return true;
  const l = live.find((x) => x.key === k);
  if (!l || !l.team) return fail('busy', 'Only a connected agent with an up-to-date bridge can lead.');
  if (!isReady(l)) return fail('busy', `${displayName(team, k, live)} has not started yet. Wait until it is running, then make it the lead.`);
  const from = team.lead;
  team.lead = k; team.epoch++; team.leadAuto = false; team.lastTurn = null;
  // tasks the new lead had as a member end (a lead takes no tasks); the others now report to it
  for (const x of team.tasks) if (OPEN.has(x.status)) {
    if (x.to === k) { x.status = 'cancelled'; x.endedAt = now; x.note = 'The creator made this agent the lead.'; }
    else x.by = k;
  }
  team.rounds = 0; team.paused = null; team.pausedRoot = null;
  addDecision(team, { at: now, by: 'creator', kind: 'handoff', text: `The creator made ${displayName(team, k, live)} the lead${from ? ` instead of ${displayName(team, from, live)}` : ''}.` });
  return true;
}

/** A change from the creator's console. */
export function configure(team: Team, live: Live[], op: Record<string, unknown>, now: number): true | Fail {
  const key = String(op.member || '');
  switch (op.op) {
    // the only mode is lead; an older console's switch to 'parallel' is accepted and changes nothing
    case 'mode': return true;
    case 'lead': return setLead(team, live, op.member, now);
    case 'member': {
      const m = team.members[key];
      if (!m) return fail('unknown', 'That agent is not in this team.');
      const sc = op.scope !== undefined ? parseScopes(op.scope) : null;
      if (sc && 'error' in sc) return fail('bad', sc.error);
      if (op.name !== undefined) m.name = cleanLine(op.name, MAX_NAME);
      if (op.role !== undefined) m.role = cleanText(op.role, MAX_ROLE);
      if (op.preset !== undefined) m.preset = cleanLine(op.preset, 30);
      if (sc) m.scope = sc.scopes;
      return true;
    }
    case 'forget': {
      if (!team.members[key]) return fail('unknown', 'That agent is not in this team.');
      if (live.some((l) => l.key === key)) return fail('busy', 'Stop the agent first.');
      delete team.members[key]; team.order = team.order.filter((k) => k !== key); delete team.offlineSince[key];
      // its open tasks have no one to do them any more
      for (const x of team.tasks) if (x.to === key && OPEN.has(x.status)) { x.status = 'failed'; x.endedAt = now; x.note = 'The creator removed this agent from the team.'; }
      if (team.lead === key) { team.lead = null; team.leadAuto = false; }
      return true;
    }
    case 'limits': team.limits = cleanLimits(op.limits as any, team.limits); return true;
    case 'resume': unpause(team); return true;
    case 'goal': team.board.goal = cleanText(op.goal, 1000); return true;
    case 'clear': team.tasks = team.tasks.filter((x) => OPEN.has(x.status)); team.board.decisions = []; return true;
    default: return fail('bad', 'Unknown change.');
  }
}

/**
 * A member's bridge (re)connected and says which tasks it holds (waiting or running). A task the hub still has open for it
 * that it does not hold was lost: one still waiting is sent again, one that was running ended with the old process.
 */
export function reconcile(team: Team, fromKey: string, held: unknown, now: number): { resend: Task[]; ended: Task[] } {
  const have = new Set((Array.isArray(held) ? held : []).map(String));
  const resend: Task[] = [], ended: Task[] = [];
  for (const x of team.tasks) {
    if (x.to !== fromKey || !OPEN.has(x.status) || have.has(x.id)) continue;
    if (x.status === 'queued') resend.push(x);
    else { x.status = 'failed'; x.endedAt = now; x.note = 'The agent restarted while it worked on this task.'; ended.push(x); }
  }
  return { resend, ended };
}

/** The creator stepped in on a member: what changed goes on the board, where the lead reads it. */
export function intervened(team: Team, live: Live[], fromKey: string, summary: unknown, files: unknown, now: number): Decision | null {
  if (!team.members[fromKey] || fromKey === team.lead) return null;
  const s = cleanText(summary, 800);
  if (!s) return null;
  const f = (Array.isArray(files) ? files : []).map((x) => cleanLine(x, 200)).filter(Boolean).slice(0, 12);
  const d: Decision = { at: now, by: fromKey, kind: 'intervention', text: `The creator worked with ${displayName(team, fromKey, live)} directly: ${s}${f.length ? ` (files: ${f.join(', ')})` : ''}` };
  addDecision(team, d);
  return d;
}

function trim(team: Team) {
  if (team.tasks.length <= MAX_TASKS_KEPT) return;
  // drop the oldest finished tasks; open ones always stay
  let drop = team.tasks.length - MAX_TASKS_KEPT;
  team.tasks = team.tasks.filter((x) => (drop > 0 && !OPEN.has(x.status) ? (drop--, false) : true));
}

// ----- what the views and the agents see ------------------------------------------------------------------------------
export interface TeamView {
  place: string; mode: Mode; active: boolean; lead: string | null; epoch: number;
  members: { key: string; name: string; agent: string; agentId: string; role: string; preset: string; scope: string[]; caps: string[]; online: boolean; bridge: string | null; canTeam: boolean; ready: boolean }[];
  board: Team['board']; tasks: Task[]; rounds: number; paused: string | null; limits: Limits;
}
export function view(place: string, team: Team, live: Live[]): TeamView {
  const keys = [...team.order.filter((k) => live.some((l) => l.key === k)), ...team.order.filter((k) => !live.some((l) => l.key === k))];
  return {
    place, mode: team.mode, active: isActive(team, live), lead: team.lead, epoch: team.epoch,
    members: keys.map((k) => {
      const l = live.find((x) => x.key === k), m = team.members[k];
      return { key: k, name: m.name, agent: agentName(team, k, live), agentId: l?.agentId || k, role: m.role, preset: m.preset, scope: m.scope, caps: l?.caps || [], online: !!l, bridge: l?.bridge || null, canTeam: !!l?.team, ready: !!l && isReady(l) };
    }),
    board: team.board, tasks: team.tasks, rounds: team.rounds, paused: team.paused, limits: team.limits,
  };
}
