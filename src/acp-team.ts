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

/**
 * A task's life (V2): `waiting_deps` until every task it depends on is approved; `queued` with its member's bridge,
 * `running`, `awaiting_clarification` while the member waits for an answer to its question (task_ask_lead); then
 * `in_review` until the lead (or the creator) checks it (team_review), and `approved`, the only way a task succeeds.
 * `blocked`, `failed`, `cancelled` and `timeout` end it without success, and the tasks waiting on it are blocked too.
 */
import { OPEN_RECRUIT, cleanRecruit, recruitDeadline, SOURCES, type Recruit, type RecruitSource } from './acp-recruit';
import { presetKey } from './acp-plugin-core';

export type TaskStatus = 'waiting_deps' | 'queued' | 'running' | 'awaiting_clarification' | 'in_review' | 'approved' | 'blocked' | 'failed' | 'cancelled' | 'timeout';
/** With its member now: in its bridge's queue, under way, or waiting for an answer. Only these take a member's slot,
 *  have a deadline, and end when the member leaves. */
export const ACTIVE: ReadonlySet<TaskStatus> = new Set(['queued', 'running', 'awaiting_clarification']);
/** Not ended yet: active, waiting for the tasks it depends on, or waiting for review. */
export const OPEN: ReadonlySet<TaskStatus> = new Set([...ACTIVE, 'waiting_deps', 'in_review']);
/** Ended without success: a task that depends on one of these can never start. */
export const FAILED_END: ReadonlySet<TaskStatus> = new Set(['blocked', 'failed', 'cancelled', 'timeout']);

/** maxConsults: questions the lead may put to members (team_consult, one per member asked) for one message from the creator. */
export interface Limits { maxRounds: number; maxRework: number; timeoutMin: number; maxConsults: number }
/** timeoutMin is a safety net, not a working limit: a long task runs as long as its member shows signs of work (see
 *  STALL_MIN), up to a day by default. */
export const DEFAULT_LIMITS: Limits = { maxRounds: 12, maxRework: 2, timeoutMin: 1440, maxConsults: 16 };
export const LIMIT_RANGE: Record<keyof Limits, [number, number]> = { maxRounds: [1, 50], maxRework: [0, 5], timeoutMin: [2, 1440], maxConsults: [1, 60] };
/** A running task whose member showed no sign of work (no agent output, progress, question or answer) for this long is
 *  taken to be stuck and ends. The lead's bridge checks in on long tasks well before this (acp-bridge PATROL_MS). */
export const STALL_MIN = 60;
/** The last sign of work on a task: its member's agent output, its progress, its start, or the answer to its question. */
export function lastActive(task: Task): number {
  let at = Math.max(task.activeAt || 0, task.startedAt || 0, task.progress?.updatedAt || 0);
  for (const c of task.clarifications || []) at = Math.max(at, c.answeredAt || 0, c.askedAt || 0);
  return at;
}
/** How the task time limit reads: "24 hours", "90 minutes". */
export const limitWords = (min: number) => (min % 60 === 0 ? `${min / 60} hour${min === 60 ? '' : 's'}` : `${min} minutes`);
/** A consult turn ends unanswered after this long; a question to the lead after CLARIFY_TIMEOUT_MIN (the task is then
 *  blocked). Asking moves the task's deadline on by CLARIFY_EXTEND_MIN, and so does the answer, from when it comes. */
export const CONSULT_TIMEOUT_MIN = 5, CLARIFY_TIMEOUT_MIN = 15, CLARIFY_EXTEND_MIN = 5;
/** Consult threads a team keeps (older closed ones are dropped), members one consult asks at most, questions a task may
 *  ask, and consult turns a member may have waiting at once. */
export const MAX_CONSULTS_KEPT = 20, MAX_CONSULT_TARGETS = 5, MAX_CLARIFICATIONS_PER_TASK = 3, MAX_OPEN_CONSULTS_PER_MEMBER = 2;
export const MAX_QUESTION = 4000, MAX_ANSWER = 4000, MAX_OPTIONS = 6, MAX_POINTS = 8;
/** Tasks a member may have waiting or running at once (`waiting_deps` ones aside: they wait on other tasks or a free
 *  slot, not on the member), and tasks a team keeps (older finished ones are dropped). */
export const MAX_OPEN_PER_MEMBER = 3, MAX_TASKS_KEPT = 40, MAX_DECISIONS = 30, MAX_INTERVENTIONS = 5, MAX_INTERVENTIONS_PER_MEMBER = 2, MAX_OPS_KEPT = 64;
/** Tasks one task may depend on, criteria a task lists, contracts and risks the board keeps, and a review's comment. */
export const MAX_DEPS = 10, MAX_CRITERIA = 12, MAX_CONTRACTS = 20, MAX_RISKS = 20, MAX_COMMENT = 2000;
export const MAX_CONTRACT_KEY = 60, MAX_CONTRACT_VALUE = 500, MAX_RISK_TEXT = 500;
export const MAX_TASK_TEXT = 8000, MAX_TITLE = 120, MAX_SUMMARY = 2000, MAX_ROLE = 600, MAX_NAME = 40, MAX_FILES = 40, MAX_SCOPE = 8;
/** How long an agent may be gone (a network drop, a laptop lid) before its open tasks fail. */
export const OFFLINE_GRACE_MS = 90_000;

export interface Member {
  name: string; role: string; preset: string; scope: string[]; joinedAt: number;
  /** its agent's name when last seen, for when it is away */ agent?: string;
  /** When this member was last seen leaving/offline (for LEAD_GRACE_MS). */
  offlineAt?: number;
  /** Changes no file: during a task its bridge turns down every request but read, search, fetch and think (as in a
   *  consult), and any change git sees is reported as outside its folders. Absent: false. */
  readonly?: boolean;
  /** The agent settings the creator wants in this member's new sessions (its model, its effort), by the agent's config
   *  option id ("model", "thought_level"…; "_model" for an agent with the older model list). Set from a team template;
   *  the page applies them to a fresh session it opens on the member. Absent: the agent's own defaults. */
  prefs?: Prefs;
}
/** A member's preferred agent settings: option id → value. */
export type Prefs = Record<string, string | boolean>;
export const MAX_PREFS = 8;
/** Settings as stored: at most MAX_PREFS, ids and values short and plain; anything else is dropped. Null when none. */
export function cleanPrefs(raw: unknown): Prefs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Prefs = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_PREFS) break;
    if (!/^[\w.:-]{1,64}$/.test(k)) continue;
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && v.trim() && v.length <= 200) out[k] = cleanLine(v, 200);
  }
  return Object.keys(out).length ? out : null;
}
/** What a task cost, as its member's bridge measured it. `durationMs`: the time it worked (waiting for an answer to its
 *  question not counted). Tokens and cost only when the agent reports them (never a made-up 0); `cost` is this task's
 *  share of what the agent reports for the whole session. */
export interface TaskMetrics { durationMs: number; inputTokens?: number; outputTokens?: number; cost?: { amount: number; currency: string } }
/** A member's report. `submitted`: it came from task_submit (false: the bridge took the end of what the member said,
 *  and the lead has to check it). `criteria`: the member's own check against what the task asked for. */
/** A plugin's check hook as the member's bridge ran it (acp-bridge/plugins.mjs runChecks): it reports, it never decides. */
export interface PluginCheck { plugin: string; name: string; event: string; ok: boolean; output: string }
export interface TaskResult { summary: string; files: string[]; outside: string[]; stopReason: string | null; submitted: boolean; criteria: { criterion: string; met: boolean; note: string }[]; metrics?: TaskMetrics; unattributed?: string[]; checks?: PluginCheck[] }
/** A member's question to the lead during a task (task_ask_lead), and the answer, from the lead or the creator. */
export interface Clarification { id: string; askedAt: number; question: string; options: string[]; answeredAt: number | null; answeredBy: string | null; answer: string | null }
export type WaitReason = 'deps' | 'capacity';
export interface Task {
  id: string; to: string; by: string; title: string; text: string; status: TaskStatus; attempt: number; revises: string | null;
  createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number; result: TaskResult | null; note: string;
  /** The first task of a chain of redos (absent on a first attempt). */
  root?: string;
  /** Why a `waiting_deps` task has not been queued yet (`deps`: prerequisites pending; `capacity`: member at 3/3 active). */
  waitReason?: WaitReason;
  /** When all prerequisites became approved while waiting for a free member slot. */
  readyAt?: number;
  /** When the task entered `queued` (admitted to a member slot). */
  queuedAt?: number;
  /** Execution budget deadline counted from when the member confirmed start (`running`). */
  execDeadline?: number;
  /** Optional end-to-end ceiling separate from per-execution timeout. */
  overallDeadline?: number;
  clarifications: Clarification[];
  /** The last sign of work the hub saw from its member's agent while it ran (its output), for stall detection. */
  activeAt?: number;
  /** The activeAt last written to storage: a hub that restarts reads that one, so it is written every ACTIVITY_SAVE_MS
   *  while the task shows signs of work (each message moves activeAt; the write is due by this one). */
  activeSavedAt?: number;
  /** The agent session the member runs the task in (its bridge says so when it starts it, from 2.3.1): only output in
   *  that session counts as work on the task. Absent: any output of the member counts (older bridges). */
  sessionId?: string;
  /** The member's last word on how far it is (task_progress); sent to the views, not a report. */
  progress?: { pct?: number; message: string; updatedAt: number };
  /** Tasks that must be approved before this one starts (it waits as `waiting_deps` until then). */
  dependsOn: string[];
  /** How the lead will judge it done: the member checks each in task_submit, the reviewer against them. */
  acceptanceCriteria: string[];
  /** Subset of acceptance criteria that MUST be explicitly reported met=true before require_review=false auto-approves. */
  requiredCriteria?: string[];
  /** The folders this task is meant to write in (a soft lock: overlapping tasks are warned about, not refused). */
  writeScope: string[];
  /** A finished task waits for review (`in_review`); without, a task handed in with task_submit is approved at once. */
  requireReview: boolean;
  /** The review that ended it: approved, or changes requested (and the attempt that redoes it). */
  review?: Review;
}
/** Persisted idempotency record for create operations (team_dispatch / team_consult) keyed by caller op_id. */
export interface OpRecord { kind: 'dispatch' | 'consult'; fingerprint: string; taskId?: string; threadId?: string; turnIds?: string[]; warning?: string; at: number }
export interface Review { decision: 'approve' | 'request_changes'; comment: string; by: string; at: number; redo?: string }
/** One member's part of a consult: the lead's question, and its answer. */
export interface ConsultTurn {
  id: string; to: string; question: string; status: 'queued' | 'running' | 'answered' | 'failed' | 'timeout' | 'cancelled';
  answer?: string; recommendations?: string[]; risks?: string[]; note?: string;
  createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number;
}
/** A read-only discussion the lead holds with members before it hands out work (team_consult): nobody changes a file. */
export interface ConsultThread {
  id: string; topic: string; by: string; participants: string[]; status: 'open' | 'resolved' | 'cancelled';
  turns: ConsultTurn[]; conclusion?: string; createdAt: number; updatedAt: number;
}
export const CONSULT_OPEN: ReadonlySet<ConsultTurn['status']> = new Set(['queued', 'running']);
export interface Decision { at: number; by: string; kind: 'decision' | 'handoff' | 'intervention' | 'note'; text: string }
/** A key the whole team works to (a data format, a folder layout, a palette, a number): one value per key. */
export interface Contract { key: string; value: string; by: string; at: number }
export type RiskStatus = 'open' | 'mitigated' | 'closed';
export const RISK_STATUS: readonly RiskStatus[] = ['open', 'mitigated', 'closed'];
export interface Risk { id: string; text: string; owner: string; status: RiskStatus; by: string; at: number }
/** The studio's board: what it is making, the contracts every member works to, the decisions, and the risks it tracks. */
export interface StudioBoard { goal: string; contracts: Contract[]; decisions: Decision[]; risks: Risk[] }
export interface Team {
  v: 2; lead: string | null; epoch: number; seq: number;
  members: Record<string, Member>; order: string[];
  board: StudioBoard;
  tasks: Task[]; rounds: number; paused: string | null; limits: Limits;
  consults: ConsultThread[];
  /** Consult questions asked for the creator's current message (cleared with `rounds`). */
  consultRounds: number;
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
  /** Members whose bridge isolated a stalled/unresponsive execution while keeping a shared human session alive: no new tasks until recovered. */
  executorBlocked?: Record<string, { reason: string; since: number; taskId?: string; bridge?: string }>;
  /** Bounded idempotency log for create operations (op_id -> OpRecord). */
  ops?: Record<string, OpRecord>;
  /** The lead's proposal of members (team_recruit, src/acp-recruit.ts): at most one, kept until the next one. */
  recruit?: Recruit | null;
  /** When the creator last said no to a proposed team ("No team"): the lead offers none unasked for a week. */
  recruitDeclinedAt?: number;
  /** The page's entry point used last (recruit_intent), so the proposal that follows says where it came from. */
  recruitIntent?: { source: RecruitSource; at: number };
  /** When the lead's last proposals came (at most RECRUIT_RATE kept), for the rate limit. */
  recruitLog?: number[];
}
/** An agent connected now, as the hub knows it. `ready`: its agent has started (false while it downloads, starts, or after it exited). */
export interface Live { bridge: string; key: string; agent: string; agentId: string; caps: string[]; team: boolean; at: number; ready?: boolean; /** started by the folder's workbench (a launch), not from a terminal */ child?: boolean }
const isReady = (l: Live) => l.ready !== false;

export function newTeam(): Team {
  return { v: 2, lead: null, epoch: 1, seq: 0, members: {}, order: [], board: { goal: '', contracts: [], decisions: [], risks: [] }, tasks: [], rounds: 0, paused: null, limits: { ...DEFAULT_LIMITS }, consults: [], consultRounds: 0, offlineSince: {}, reworkExtra: {}, pausedRoot: null, lastTurn: null };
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
    const raw = x?.[k];
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) continue;
    const v = Number(raw);
    if (Number.isFinite(v)) out[k] = Math.min(LIMIT_RANGE[k][1], Math.max(LIMIT_RANGE[k][0], Math.round(v)));
  }
  return out;
}

const withPrefs = (p: unknown) => { const c = cleanPrefs(p); return c ? { prefs: c } : {}; };
/** A team read back from storage: anything missing or malformed gets its default, so a damaged copy still works. A
 *  record from before V2 (`v` is not 2) is not carried over: the team starts clean (early development, no migration). */
export function loadTeam(raw: unknown): Team {
  const t = newTeam();
  if (!raw || typeof raw !== 'object' || (raw as { v?: unknown }).v !== 2) return t;
  const r = raw as Partial<Team>;
  if (typeof r.lead === 'string') t.lead = r.lead;
  if (Number.isFinite(r.epoch)) t.epoch = Number(r.epoch);
  if (Number.isFinite(r.seq)) t.seq = Number(r.seq);
  if (r.members && typeof r.members === 'object') for (const [k, m] of Object.entries(r.members)) if (m && typeof m === 'object') t.members[k] = { name: cleanLine(m.name, MAX_NAME), role: cleanText(m.role, MAX_ROLE), preset: presetKey(cleanLine(m.preset, 90)), scope: cleanScopes(m.scope), joinedAt: Number(m.joinedAt) || 0, ...(typeof m.agent === 'string' && m.agent ? { agent: cleanLine(m.agent, 60) } : {}), ...(Number.isFinite(m.offlineAt) ? { offlineAt: Number(m.offlineAt) } : {}), ...(m.readonly === true ? { readonly: true } : {}), ...withPrefs(m.prefs) };
  if (Array.isArray(r.order)) t.order = r.order.filter((k) => typeof k === 'string' && t.members[k]);
  for (const k of Object.keys(t.members)) if (!t.order.includes(k)) t.order.push(k);
  if (r.board && typeof r.board === 'object') {
    t.board.goal = cleanText(r.board.goal, 1000);
    if (Array.isArray(r.board.decisions)) t.board.decisions = r.board.decisions.slice(-MAX_DECISIONS);
    if (Array.isArray(r.board.contracts)) t.board.contracts = r.board.contracts.filter((c) => c && typeof c.key === 'string' && typeof c.value === 'string').slice(0, MAX_CONTRACTS);
    if (Array.isArray(r.board.risks)) t.board.risks = r.board.risks.filter((x) => x && typeof x.id === 'string' && typeof x.text === 'string').map((x) => ({ ...x, status: RISK_STATUS.includes(x.status) ? x.status : 'open' })).slice(-MAX_RISKS);
  }
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string') : []);
  if (Array.isArray(r.tasks)) {
    // Restore full task graph before trimming so prerequisites and rework chains stay intact across cold reload.
    t.tasks = r.tasks.filter((x) => x && typeof x === 'object' && typeof x.id === 'string').map((x) => ({
      ...x, clarifications: Array.isArray(x.clarifications) ? x.clarifications : [],
      dependsOn: strs(x.dependsOn), acceptanceCriteria: strs(x.acceptanceCriteria), writeScope: strs(x.writeScope), requireReview: x.requireReview !== false,
      ...(strs((x as any).requiredCriteria).length ? { requiredCriteria: strs((x as any).requiredCriteria) } : {}),
      ...(x.waitReason === 'deps' || x.waitReason === 'capacity' ? { waitReason: x.waitReason } : {}),
      ...(Number.isFinite(x.readyAt) ? { readyAt: Number(x.readyAt) } : {}),
      ...(Number.isFinite(x.queuedAt) ? { queuedAt: Number(x.queuedAt) } : {}),
      ...(Number.isFinite(x.execDeadline) ? { execDeadline: Number(x.execDeadline) } : {}),
      ...(Number.isFinite(x.overallDeadline) ? { overallDeadline: Number(x.overallDeadline) } : {}),
    }));
    trim(t);
  }
  if (Array.isArray(r.consults)) t.consults = r.consults.filter((c) => c && typeof c === 'object' && Array.isArray(c.turns)).slice(-MAX_CONSULTS_KEPT);
  if (Number.isFinite(r.rounds)) t.rounds = Number(r.rounds);
  if (Number.isFinite(r.consultRounds)) t.consultRounds = Number(r.consultRounds);
  if (typeof r.paused === 'string') t.paused = r.paused;
  t.limits = cleanLimits(r.limits as any);
  if (r.offlineSince && typeof r.offlineSince === 'object') t.offlineSince = { ...r.offlineSince };
  if (r.executorBlocked && typeof r.executorBlocked === 'object') {
    const eb: NonNullable<Team['executorBlocked']> = {};
    for (const [k, v] of Object.entries(r.executorBlocked)) {
      if (v && typeof v === 'object' && typeof v.reason === 'string' && t.members[k]) {
        eb[k] = { reason: cleanLine(v.reason, 300), since: Number(v.since) || 0, ...(typeof v.taskId === 'string' && v.taskId ? { taskId: cleanLine(v.taskId, 40) } : {}), ...(typeof v.bridge === 'string' && v.bridge ? { bridge: v.bridge.slice(0, 64) } : {}) };
      }
    }
    if (Object.keys(eb).length) t.executorBlocked = eb;
  }
  if (r.ops && typeof r.ops === 'object') {
    const entries = Object.entries(r.ops)
      .filter(([k, v]) => k && v && typeof v === 'object' && (v.kind === 'dispatch' || v.kind === 'consult') && typeof v.fingerprint === 'string')
      .sort((a, b) => (Number(a[1].at) || 0) - (Number(b[1].at) || 0))
      .slice(-MAX_OPS_KEPT);
    if (entries.length) {
      t.ops = {};
      for (const [k, v] of entries) {
        t.ops[k.slice(0, 80)] = {
          kind: v.kind,
          fingerprint: String(v.fingerprint),
          at: Number(v.at) || 0,
          ...(typeof v.taskId === 'string' ? { taskId: v.taskId } : {}),
          ...(typeof v.threadId === 'string' ? { threadId: v.threadId } : {}),
          ...(Array.isArray(v.turnIds) ? { turnIds: strs(v.turnIds) } : {}),
          ...(typeof v.warning === 'string' && v.warning ? { warning: v.warning } : {}),
        };
      }
    }
  }
  if (r.reworkExtra && typeof r.reworkExtra === 'object') for (const [k, v] of Object.entries(r.reworkExtra)) if (Number.isFinite(v) && t.tasks.some((x) => x.id === k || x.root === k)) t.reworkExtra[k] = Number(v);
  if (typeof r.pausedRoot === 'string' && t.paused) t.pausedRoot = r.pausedRoot;
  if (r.leadAuto === true && t.lead) { t.leadAuto = true; t.leadSince = Number(r.leadSince) || 0; }
  const lt = r.lastTurn as { bridge?: unknown; seq?: unknown } | null | undefined;
  if (lt && typeof lt.bridge === 'string' && Number.isInteger(lt.seq)) t.lastTurn = { bridge: lt.bridge.slice(0, 64), seq: Number(lt.seq) };
  // recruiting (src/acp-recruit.ts): a damaged proposal is dropped, never half kept
  const rc = cleanRecruit(r.recruit);
  if (rc) t.recruit = rc;
  if (Number.isFinite(r.recruitDeclinedAt)) t.recruitDeclinedAt = Number(r.recruitDeclinedAt);
  const ri = r.recruitIntent as { source?: unknown; at?: unknown } | undefined;
  if (ri && SOURCES.includes(ri.source as RecruitSource) && Number.isFinite(ri.at)) t.recruitIntent = { source: ri.source as RecruitSource, at: Number(ri.at) };
  if (Array.isArray(r.recruitLog)) { const log = r.recruitLog.filter((x) => Number.isFinite(x)).map(Number).slice(-5); if (log.length) t.recruitLog = log; }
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
/** Promotes `k` to lead and runs complete handoff: epoch bump, task ownership/cancellation, consult/recruit cleanup. */
function promoteLead(team: Team, live: Live[], k: string, opts: { auto: boolean; reason?: string; decision?: string }, now: number) {
  const prev = team.lead;
  team.lead = k;
  if (prev !== null) team.epoch++;
  team.leadAuto = opts.auto;
  team.leadSince = now;
  team.lastTurn = null;
  for (const x of team.tasks) if (OPEN.has(x.status)) {
    if (x.to === k && x.status !== 'in_review') { x.status = 'cancelled'; x.endedAt = now; x.note = opts.reason || 'This agent became the lead.'; }
    else x.by = k;
  }
  advanceDependencies(team, now, live);
  for (const c of team.consults) if (c.status === 'open') endThread(c, 'cancelled', 'The lead changed.', now);
  if (team.recruit) {
    if (team.recruit.status === 'proposed' && (team.recruit.by !== k || team.recruit.epoch !== team.epoch)) {
      team.recruit.status = 'withdrawn'; team.recruit.endedAt = now; team.recruit.note = 'The lead changed.';
    } else if (team.recruit.status === 'starting') {
      for (const row of team.recruit.rows) {
        if ((row.kind === 'restart' || row.kind === 'remove') && row.key === k && row.state === 'pending') {
          row.state = 'failed'; row.endedAt = now; row.error = 'This agent became the lead.';
        }
      }
    }
  }
  team.rounds = 0; team.consultRounds = 0; team.paused = null; team.pausedRoot = null;
  if (opts.decision) addDecision(team, { at: now, by: 'creator', kind: 'handoff', text: opts.decision });
}

/** Adds the agents connected now (in the order they joined) and picks a lead if there is none: the first that can lead. */
export function join(team: Team, live: Live[], now: number): boolean {
  let changed = false;
  for (const l of [...live].sort((a, b) => a.at - b.at)) {
    if (!team.members[l.key]) { team.members[l.key] = { name: '', role: '', preset: '', scope: [], joinedAt: now }; team.order.push(l.key); changed = true; }
    if (l.agent && team.members[l.key].agent !== l.agent) { team.members[l.key].agent = cleanLine(l.agent, 60); changed = true; }
    if (team.members[l.key].offlineAt !== undefined) { delete team.members[l.key].offlineAt; changed = true; }
    if (team.offlineSince[l.key]) { delete team.offlineSince[l.key]; changed = true; }
    if (team.executorBlocked?.[l.key]?.bridge && team.executorBlocked[l.key].bridge !== l.bridge) {
      delete team.executorBlocked[l.key];
      if (!Object.keys(team.executorBlocked).length) delete team.executorBlocked;
      advanceDependencies(team, now, live);
      changed = true;
    }
  }
  for (const k of team.order) {
    if (!live.some((l) => l.key === k)) {
      if (team.members[k] && team.members[k].offlineAt === undefined) { team.members[k].offlineAt = now; changed = true; }
      if (!team.offlineSince[k] && hasOpenWork(team, k)) { team.offlineSince[k] = now; changed = true; }
    }
  }
  // the first that can lead and has started; else the first that can lead (it may start in a moment)
  const canLead = (k: string, ready: boolean) => live.some((l) => l.key === k && l.team && (!ready || isReady(l)));
  const pick = () => team.order.find((k) => canLead(k, true)) || team.order.find((k) => canLead(k, false));
  if (!team.lead || !team.members[team.lead]) {
    const first = pick();
    if (first && first !== team.lead) { promoteLead(team, live, first, { auto: true, reason: 'This agent became the lead.' }, now); changed = true; }
  } else if (team.leadAuto && !canLead(team.lead, true) && !team.tasks.some((x) => OPEN.has(x.status)) && !openTurns(team).length) {
    const leadOnline = live.some((l) => l.key === team.lead);
    const awaySince = leadOnline ? (team.leadSince || 0) : (team.members[team.lead]?.offlineAt ?? now);
    if (now - awaySince > LEAD_GRACE_MS) {
      const next = team.order.find((k) => k !== team.lead && canLead(k, true));
      if (next) { promoteLead(team, live, next, { auto: true, reason: 'This agent took over as lead.' }, now); changed = true; }
    }
  }
  return changed;
}

/** A member has a task or a consult turn with it (waiting in its bridge or under way). */
export const hasOpenWork = (team: Team, key: string) => team.tasks.some((x) => x.to === key && ACTIVE.has(x.status)) || openTurns(team).some((x) => x.turn.to === key);
/** A team with work not ended (tasks waiting on others or for review too, a proposal of members): its record is not forgotten, and the alarm keeps checking it. */
export const hasOpen = (team: Team) => team.tasks.some((x) => OPEN.has(x.status)) || openTurns(team).length > 0 || (!!team.recruit && OPEN_RECRUIT.has(team.recruit.status));
/** A team with work with its members now: the alarm checks it every minute (a member that went quiet is noticed). */
export const hasActive = (team: Team) => team.tasks.some((x) => ACTIVE.has(x.status)) || openTurns(team).length > 0;
/** Every consult turn waiting or under way, with its thread. */
export const openTurns = (team: Team) => team.consults.flatMap((thread) => thread.turns.filter((turn) => CONSULT_OPEN.has(turn.status)).map((turn) => ({ thread, turn })));

/** How long a lead the workbench picked may stay unstarted or away before a running agent takes over. */
export const LEAD_GRACE_MS = 60_000;

/** The lead is in charge only with two or more agents here, and while the lead is connected, started and can lead. */
export function isActive(team: Team, live: Live[]): boolean {
  if (live.length < 2 || !team.lead) return false;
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
export type Fail = { error: string; code: 'not_active' | 'not_lead' | 'paused' | 'limit' | 'bad' | 'busy' | 'unknown' | 'conflict' };
const fail = (code: Fail['code'], error: string): Fail => ({ error, code });

/** Active tasks currently occupying a member's execution slots (max MAX_OPEN_PER_MEMBER = 3). */
export const activeTaskCount = (team: Team, memberKey: string): number =>
  team.tasks.filter((x) => x.to === memberKey && ACTIVE.has(x.status)).length;
/** Shared capacity check used by direct dispatch, dependency unlock, and review rework. */
export const hasMemberCapacity = (team: Team, memberKey: string): boolean =>
  !team.executorBlocked?.[memberKey] && activeTaskCount(team, memberKey) < MAX_OPEN_PER_MEMBER;

function recordOp(team: Team, opId: string, rec: OpRecord) {
  team.ops ||= {};
  team.ops[opId] = rec;
  const keys = Object.keys(team.ops);
  if (keys.length > MAX_OPS_KEPT) {
    keys.sort((a, b) => (team.ops![a].at || 0) - (team.ops![b].at || 0));
    for (const k of keys.slice(0, keys.length - MAX_OPS_KEPT)) delete team.ops[k];
  }
}

/**
 * A task from the lead to a member. Only the current lead may dispatch, only to a member that is here and can take tasks.
 * `depends_on`: tasks that must be approved first (a task redone since counts as its latest attempt); the task waits as
 * `waiting_deps` until they are, and takes none of its member's slots meanwhile. `acceptance_criteria`: how it will be
 * judged. `required_criteria`: subset that must be explicitly reported met before `require_review=false` auto-approves.
 * `write_scope`: the folders it is meant to write in; a task already with another member whose folders overlap
 * is named in `warning` (a soft lock: it is not refused). `require_review` (default true): the task waits for review when
 * handed in. `op_id` / `operation_id`: optional idempotency key so retries after a lost reply return the original task.
 */
export function dispatch(
  team: Team,
  live: Live[],
  fromKey: string,
  args: { to?: unknown; task?: unknown; title?: unknown; revises?: unknown; depends_on?: unknown; acceptance_criteria?: unknown; required_criteria?: unknown; write_scope?: unknown; require_review?: unknown; op_id?: unknown; operation_id?: unknown },
  now: number,
): { task: Task; warning?: string; deduped?: boolean } | Fail {
  if (!isActive(team, live)) return fail('not_active', inactiveReason(team, live));
  if (fromKey !== team.lead) return fail('not_lead', `Only the lead (${displayName(team, team.lead!, live)}) hands out tasks. You are a member: do your own task and report back.`);
  const text = cleanText(args.task, MAX_TASK_TEXT);
  if (!text) return fail('bad', 'The task is empty. Say what the member should do and what to hand back.');
  const opId = cleanLine(args.op_id ?? args.operation_id, 80);
  const reqCriteria = cleanList(args.required_criteria, MAX_CRITERIA, 300);
  const criteria = cleanList([...reqCriteria, ...(Array.isArray(args.acceptance_criteria) ? args.acceptance_criteria : args.acceptance_criteria ? [args.acceptance_criteria] : [])], MAX_CRITERIA, 300);
  const rawDeps = cleanList(args.depends_on, MAX_DEPS, 40);
  const ws = args.write_scope === undefined || args.write_scope === null ? { scopes: [] as string[] } : parseScopes(args.write_scope);
  if ('error' in ws) return fail('bad', `write_scope: ${ws.error}`);
  const title = cleanLine(args.title, MAX_TITLE) || cleanLine(text.split('\n')[0], MAX_TITLE);
  const resolvedTo = resolveMember(team, live, args.to) || cleanLine(args.to, 120).toLowerCase();
  const fp = opId ? JSON.stringify({
    by: fromKey, to: resolvedTo, task: text, title, revises: cleanLine(args.revises, 40),
    depends_on: rawDeps, acceptance_criteria: criteria, required_criteria: reqCriteria,
    write_scope: ws.scopes, require_review: args.require_review !== false,
  }) : '';
  if (opId && team.ops?.[opId]) {
    const prev = team.ops[opId];
    if (prev.kind !== 'dispatch' || prev.fingerprint !== fp) return fail('conflict', `Operation ID "${opId}" was already used with different arguments.`);
    const existing = prev.taskId ? team.tasks.find((x) => x.id === prev.taskId) : undefined;
    if (existing) return { task: existing, ...(prev.warning ? { warning: prev.warning } : {}), deduped: true };
  }
  if (team.paused) return fail('paused', `The team is paused: ${team.paused} Stop handing out tasks; tell the creator where things stand and let them decide.`);
  const to = pickMember(team, live, args.to, 'task');
  if (typeof to !== 'string') return to;
  const deps = resolveDeps(team, args.depends_on);
  if ('error' in deps) return deps;
  const ready = depsReady(team, deps.ids);
  // a task that waits on others takes none of its member's slots until it starts
  if (ready && !hasMemberCapacity(team, to)) return fail('busy', `${displayName(team, to, live)} already has ${MAX_OPEN_PER_MEMBER} tasks waiting. Wait for one to finish (team_wait).`);
  let attempt = 1, revises: string | null = null, root: string | undefined;
  if (args.revises !== undefined && args.revises !== null && args.revises !== '') {
    const prev = team.tasks.find((x) => x.id === String(args.revises));
    if (!prev) return fail('unknown', `There is no task ${cleanLine(args.revises, 40)} to redo.`);
    if (prev.status === 'in_review') return fail('busy', `Task ${prev.id} waits for your review: use team_review with decision "request_changes" to have it redone.`);
    if (OPEN.has(prev.status)) return fail('busy', `Task ${prev.id} is still ${prev.status}. Wait for it, or cancel it first.`);
    // the attempt counts the whole chain, so redoing an earlier attempt again does not start the count over
    root = prev.root || prev.id;
    const chain = chainOf(team, root);
    if (chain.some((x) => OPEN.has(x.status))) return fail('busy', `An attempt at "${prev.title}" is still open. Wait for it, or cancel it first.`);
    revises = prev.id; attempt = Math.max(prev.attempt, ...chain.map((x) => x.attempt)) + 1;
    const over = reworkOver(team, root, attempt);
    if (over) {
      team.paused = over; team.pausedRoot = root;
      return fail('limit', `${team.paused} Stop and ask the creator how to go on.`);
    }
  }
  if (team.rounds >= team.limits.maxRounds) {
    team.paused = `The lead handed out ${team.rounds} tasks for one message from the creator, the most the creator allows.`;
    return fail('limit', `${team.paused} Stop handing out tasks and report to the creator.`);
  }
  const task: Task = {
    id: 'tk' + (team.seq + 1), to, by: team.lead!, title,
    text, status: ready ? 'queued' : 'waiting_deps', attempt, revises, createdAt: now, startedAt: null, endedAt: null, deadline: now + team.limits.timeoutMin * 60_000, result: null, note: '',
    ...(ready ? { queuedAt: now } : { waitReason: 'deps' as const }),
    clarifications: [], dependsOn: deps.ids, acceptanceCriteria: criteria, ...(reqCriteria.length ? { requiredCriteria: reqCriteria } : {}), writeScope: ws.scopes, requireReview: args.require_review !== false, ...(root ? { root } : {}),
  };
  // a new task cannot close a loop (nothing depends on it yet), but the check costs little and guards the rules
  const loop = findCycle([...team.tasks, task]);
  if (loop) return fail('bad', `Dependencies would go round in a loop: ${loop.join(' → ')}.`);
  team.seq++; team.rounds++;
  team.tasks.push(task);
  trim(team);
  const warning = lockWarning(team, live, task);
  if (opId) recordOp(team, opId, { kind: 'dispatch', fingerprint: fp, taskId: task.id, ...(warning ? { warning } : {}), at: now });
  return warning ? { task, warning } : { task };
}

/** Every attempt of a task: the first, and the redos that name it as their root. */
const chainOf = (team: Team, root: string) => team.tasks.filter((x) => x.id === root || x.root === root);
/** The latest attempt of the chain a task belongs to (the task itself when it was never redone). */
function latestAttempt(team: Team, task: Task): Task {
  const chain = chainOf(team, task.root || task.id);
  return chain.reduce((a, b) => (b.attempt > a.attempt ? b : a), task);
}
/** Why one more redo of a chain is over the limit (the pause's words), or null. */
function reworkOver(team: Team, root: string, attempt: number): string | null {
  const redos = attempt - 1, allowed = team.limits.maxRework + (team.reworkExtra[root] || 0);
  if (redos <= allowed) return null;
  const title = team.tasks.find((x) => x.id === root)?.title || root;
  return `"${title}" was redone ${redos - 1} time${redos - 1 === 1 ? '' : 's'}, the most the creator allows.`;
}
/** Lines of text from an agent or a page: each one cleaned, empty ones left out, at most `max`. */
function cleanList(list: unknown, max: number, len: number): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(list) ? list : list === undefined || list === null ? [] : [list]) { const s = cleanLine(x, len); if (s && !out.includes(s)) out.push(s); }
  return out.slice(0, max);
}
/** The tasks a new task may depend on: each one known, and none that ended without success. A task redone since
 *  stands for its latest attempt. */
function resolveDeps(team: Team, raw: unknown): { ids: string[] } | Fail {
  const list = Array.isArray(raw) ? raw : raw === undefined || raw === null || raw === '' ? [] : [raw];
  if (list.length > MAX_DEPS) return fail('bad', `A task may depend on at most ${MAX_DEPS} others.`);
  const ids: string[] = [];
  for (const x of list) {
    const want = cleanLine(x, 40);
    if (!want) continue;
    const found = team.tasks.find((t) => t.id === want);
    if (!found) return fail('unknown', `There is no task ${want} to depend on.`);
    const dep = latestAttempt(team, found);
    if (FAILED_END.has(dep.status)) return fail('bad', `Task ${dep.id} ended ${dep.status}: it will never be approved, so a task waiting on it would never start. Redo it first (revises), or leave it out.`);
    if (!ids.includes(dep.id)) ids.push(dep.id);
  }
  return { ids };
}
const depsReady = (team: Team, ids: string[]) => ids.every((id) => team.tasks.find((x) => x.id === id)?.status === 'approved');

/** A loop in the tasks' dependencies (depth first), as the ids that make it, or null. */
export function findCycle(tasks: Pick<Task, 'id' | 'dependsOn'>[]): string[] | null {
  const by = new Map(tasks.map((x) => [x.id, x]));
  const state = new Map<string, 1 | 2>();   // 1: on the path now, 2: done
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    const st = state.get(id);
    if (st === 2) return null;
    if (st === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1); path.push(id);
    for (const d of by.get(id)?.dependsOn || []) { if (!by.has(d)) continue; const r = visit(d); if (r) return r; }
    path.pop(); state.set(id, 2);
    return null;
  };
  for (const x of tasks) { const r = visit(x.id); if (r) return r; }
  return null;
}

/** Two folders that overlap: the same, or one inside the other. */
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
/** The folders a task writes in: its own write_scope, else its member's. Empty: not said (no lock to check). */
const scopeOf = (team: Team, task: Task) => (task.writeScope.length ? task.writeScope : team.members[task.to]?.scope || []);
/**
 * The soft file lock: another member's task waiting in its bridge or under way whose folders overlap this task's. Only
 * folders that were said count (a task and a member with none could write anywhere, which is not worth a warning each
 * time), and only for a task that can start now. Returns the warning, or null.
 */
export function lockWarning(team: Team, live: Live[], task: Task): string | null {
  // a task waiting on others runs later, when what is under way now has moved on: nothing to say yet
  const mine = ACTIVE.has(task.status) ? scopeOf(team, task) : [];
  if (!mine.length) return null;
  const hits: string[] = [];
  for (const x of team.tasks) {
    if (x.id === task.id || x.to === task.to || !ACTIVE.has(x.status)) continue;
    const theirs = scopeOf(team, x), shared = mine.filter((a) => theirs.some((b) => overlaps(a, b)));
    if (shared.length) hits.push(`${x.id} (${displayName(team, x.to, live)}, ${x.status}) also writes in ${theirs.filter((b) => mine.some((a) => overlaps(a, b))).join(', ')}`);
  }
  return hits.length ? `Folders overlap with work under way: ${hits.join('; ')}. Two members writing the same files at once can undo each other's work: make one task depend on the other (depends_on), narrow write_scope, or say in the tasks who owns which file.` : null;
}

/**
 * Moves tasks that wait on prerequisites or member capacity:
 * 1) Any task whose prerequisite ended without success (or is missing) becomes `blocked` (transitively), naming missing IDs.
 * 2) Ready tasks whose prerequisites are all approved are admitted to `queued` in FIFO order ONLY up to each member's
 *    capacity (`MAX_OPEN_PER_MEMBER = 3`, and only when its executor is not quarantined). Tasks beyond capacity remain
 *    in `waiting_deps` with `waitReason = 'capacity'` and do NOT start their execution countdown until a slot frees up.
 */
export function advanceDependencies(team: Team, now: number, live?: Live[]): { ready: Task[]; blocked: Task[] } {
  const ready: Task[] = [], blocked: Task[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const x of team.tasks) {
      if (x.status !== 'waiting_deps') continue;
      const deps = x.dependsOn.map((id) => ({ id, t: team.tasks.find((y) => y.id === id) }));
      const missing = deps.filter((d) => !d.t).map((d) => d.id);
      const bad = deps.find((d) => d.t && FAILED_END.has(d.t.status));
      if (missing.length) {
        x.status = 'blocked'; x.endedAt = now; delete x.waitReason;
        x.note = `Task${missing.length > 1 ? 's' : ''} ${missing.join(', ')} it depends on ${missing.length > 1 ? 'are' : 'is'} missing (gone), so it could not start.`;
        blocked.push(x); changed = true;
      } else if (bad) {
        x.status = 'blocked'; x.endedAt = now; delete x.waitReason;
        x.note = `Task ${bad.id} it depends on ended ${bad.t!.status}, so it could not start.`;
        blocked.push(x); changed = true;
      }
    }
  }
  // Admit ready tasks in FIFO order up to each member's active slot limit
  for (const x of team.tasks) {
    if (x.status !== 'waiting_deps') continue;
    const deps = x.dependsOn.map((id) => ({ id, t: team.tasks.find((y) => y.id === id) }));
    if (deps.every((d) => d.t && d.t.status === 'approved')) {
      if (hasMemberCapacity(team, x.to)) {
        x.status = 'queued';
        x.queuedAt = now;
        x.deadline = now + team.limits.timeoutMin * 60_000;
        delete x.waitReason;
        if (x.note.startsWith('Waiting for a free slot') || x.note.startsWith('Waiting for member executor')) x.note = '';
        const isOffline = live ? !live.some((l) => l.key === x.to) : !!team.members[x.to]?.offlineAt;
        if (isOffline && !team.offlineSince[x.to]) team.offlineSince[x.to] = now;
        ready.push(x);
      } else {
        x.waitReason = 'capacity';
        x.readyAt ??= now;
        const why = team.executorBlocked?.[x.to]
          ? 'Waiting for member executor recovery.'
          : `Waiting for a free slot (${MAX_OPEN_PER_MEMBER}/${MAX_OPEN_PER_MEMBER} active).`;
        if (!x.note || x.note.startsWith('Waiting for ')) x.note = why;
      }
    } else {
      x.waitReason = 'deps';
    }
  }
  return { ready, blocked };
}

/** The member the lead named, connected, started and not the lead itself; or why not. */
function pickMember(team: Team, live: Live[], raw: unknown, what: 'task' | 'question'): string | Fail {
  const to = resolveMember(team, live, raw);
  if (!to) {
    const away = resolveMember(team, team.order.map((k, i) => ({ bridge: '', key: k, agent: agentName(team, k, live), agentId: k.replace(/#\d$/, ''), caps: [], team: true, at: i })), raw);
    if (away && !live.some((l) => l.key === away)) return fail('busy', `${displayName(team, away, live)} is not connected now. ${what === 'task' ? 'Give the task to another member, or do it yourself.' : 'Ask another member, or decide yourself.'}`);
    const here = team.order.filter((k) => k !== team.lead && live.some((l) => l.key === k));
    return fail('unknown', `No team member called "${cleanLine(raw, 60)}". Members (pass one of these as "to"): ${here.map((k) => memberLabel(team, k, live)).join(', ') || 'none'}.`);
  }
  if (to === team.lead) return fail('bad', what === 'task' ? 'That is you. Do this part yourself.' : 'That is you. Ask the members.');
  const l = live.find((x) => x.key === to)!;
  if (!l.team) return fail('busy', `${displayName(team, to, live)} runs an older bridge that cannot work in a team. The creator can restart it to update it.`);
  if (!isReady(l)) return fail('busy', `${displayName(team, to, live)} is not running yet (it is starting, or it stopped). ${what === 'task' ? 'Give the task to another member, or wait and try again.' : 'Ask another member, or wait and try again.'}`);
  const blocked = team.executorBlocked?.[to];
  if (blocked) return fail('busy', `${displayName(team, to, live)} paused team work after an unresponsive execution (${blocked.reason}). Restart that agent or wait for the stalled execution to finish before sending new ${what === 'task' ? 'tasks' : 'questions'}.`);
  return to;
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

/**
 * A task's news from the member it was given to. Only that member's bridge may report on it, and only while the task is
 * with it. Its "done" (task_submit, or the end of its turn) is a hand-in: the task waits for review (`in_review`), or,
 * when the task needs none and the member handed it in with task_submit, it is approved at once, and the tasks waiting
 * on it move (advanceDependencies). Anything else ends it, and blocks the tasks waiting on it.
 */
export function taskUpdate(team: Team, fromKey: string, u: { taskId?: unknown; status?: unknown; result?: any; note?: unknown; sessionId?: unknown }, now: number): Task | null {
  const task = team.tasks.find((x) => x.id === String(u.taskId || ''));
  if (!task || task.to !== fromKey || !ACTIVE.has(task.status)) return null;
  const st = String(u.status || '');
  if (st === 'running') {
    if (task.status === 'queued') {
      task.status = 'running';
      task.startedAt = now;
      const execDl = now + team.limits.timeoutMin * 60_000;
      task.execDeadline = execDl;
      // When the task waited in the bridge's local queue (>= 1s), start its full execution budget from actual start
      if (task.queuedAt !== undefined && now - task.queuedAt >= 1000) task.deadline = Math.max(task.deadline, execDl);
    }
    if (typeof u.sessionId === 'string' && /^[\w.:-]{1,128}$/.test(u.sessionId)) task.sessionId = u.sessionId;
    return task;
  }
  if (!['done', 'blocked', 'failed', 'cancelled', 'timeout'].includes(st)) return null;
  const r = u.result && typeof u.result === 'object' ? u.result : {};
  const submitted = r.submitted === true;
  const criteria = cleanCriteria(r.criteria);
  const files = (Array.isArray(r.files) ? r.files : []).map((f: unknown) => cleanLine(f, 300)).filter(Boolean).slice(0, MAX_FILES);
  const outside = (Array.isArray(r.outside) ? r.outside : []).map((f: unknown) => cleanLine(f, 300)).filter(Boolean).slice(0, MAX_FILES);
  // Check criteria for require_review=false auto-approval:
  // 1) Any criterion explicitly reported met=false routes to in_review.
  // 2) If requiredCriteria was declared by the dispatcher, every required criterion must be explicitly reported met=true.
  // 3) Legacy reports with empty/omitted criteria on tasks without requiredCriteria remain auto-approved for compatibility.
  let holdReason = '';
  if (st === 'done' && submitted && !task.requireReview) {
    const failedCrit = criteria.filter((c) => !c.met).map((c) => c.criterion);
    const req = task.requiredCriteria || [];
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const missingReq = req.filter((rc) => !criteria.some((c) => same(c.criterion, rc) && c.met === true));
    const unmet = [...new Set([...failedCrit, ...missingReq])];
    if (unmet.length) holdReason = `Sent to review because acceptance criteria were not met: ${unmet.slice(0, 4).join('; ')}.`;
  }
  const checks = cleanChecks(r.checks);
  // a plugin check that did not pass never approves anything by itself: the task waits for a review
  if (st === 'done' && submitted && !task.requireReview && !holdReason) {
    const failed = checks.filter((c) => !c.ok).map((c) => `${c.plugin}/${c.name}`);
    if (failed.length) holdReason = `Sent to review because a plugin check did not pass: ${failed.slice(0, 4).join(', ')}.`;
  }
  // a write outside allowed scope or any file written by a read-only member requires human review
  if (st === 'done' && submitted && !task.requireReview && !holdReason) {
    if (outside.length > 0) holdReason = `Sent to review because files outside allowed folders were written: ${outside.slice(0, 4).join(', ')}.`;
    else if (team.members[fromKey]?.readonly && files.length > 0) holdReason = 'Sent to review because a read-only member changed files.';
  }
  // a turn that ended without task_submit (or with unmet criteria) is never approved unchecked
  task.status = st === 'done' ? (task.requireReview || !submitted || holdReason ? 'in_review' : 'approved') : st as TaskStatus;
  task.endedAt = now;
  const baseNote = cleanText(u.note, 300);
  task.note = holdReason ? cleanText(baseNote ? `${baseNote} ${holdReason}` : holdReason, 300) : baseNote;
  const unattributed = cleanList(r.unattributed, MAX_FILES, 300);
  task.result = {
    summary: cleanText(r.summary, MAX_SUMMARY),
    files,
    outside,
    stopReason: r.stopReason ? cleanLine(r.stopReason, 40) : null,
    submitted,
    criteria,
    ...(unattributed.length ? { unattributed } : {}),
    ...(checks.length ? { checks } : {}),
  };
  const metrics = cleanMetrics(r.metrics);
  if (metrics) task.result.metrics = metrics;
  delete task.progress;
  advanceDependencies(team, now);
  return task;
}

/** A count or an amount a bridge sent: a finite number, not negative; anything else is dropped. */
const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
/** A task's metrics as its bridge sent them: without a valid duration there are none; a token count or a cost that is
 *  not a finite number of at least 0 (or a cost without a currency) is left out, never stored as 0. */
export function cleanMetrics(m: unknown): TaskMetrics | null {
  if (!m || typeof m !== 'object') return null;
  const x = m as Record<string, unknown>, d = amount(x.durationMs);
  if (d === null) return null;
  const out: TaskMetrics = { durationMs: Math.round(d) };
  const i = amount(x.inputTokens), o = amount(x.outputTokens);
  if (i !== null) out.inputTokens = Math.round(i);
  if (o !== null) out.outputTokens = Math.round(o);
  const c = x.cost as Record<string, unknown> | null | undefined;
  if (c && typeof c === 'object') {
    const a = amount(c.amount), cur = typeof c.currency === 'string' ? c.currency.trim().toUpperCase() : '';
    if (a !== null && /^[A-Z0-9]{1,8}$/.test(cur)) out.cost = { amount: a, currency: cur };
  }
  return out;
}

/** A member's check of its work against the task's criteria (task_submit criteria_check). */
export function cleanCriteria(list: unknown): TaskResult['criteria'] {
  return (Array.isArray(list) ? list : []).filter((c) => c && typeof c === 'object').map((c: any) => ({ criterion: cleanLine(c.criterion, 300), met: c.met === true, note: cleanLine(c.note, 300) })).filter((c) => c.criterion).slice(0, 12);
}

/** Stops a task (waiting on others, with its member, or waiting for review): the lead's own, or any from the creator.
 *  The tasks waiting on it are blocked. Returns the task (its member is told, if it had it). */
export function cancelTask(team: Team, taskId: unknown, by: { lead?: string; creator?: boolean }, now: number): Task | Fail {
  const task = team.tasks.find((x) => x.id === String(taskId || ''));
  if (!task) return fail('unknown', 'No such task.');
  if (!by.creator && by.lead !== team.lead) return fail('not_lead', 'Only the lead or the creator can cancel a task.');
  if (!OPEN.has(task.status)) return fail('bad', `Task ${task.id} already ended (${task.status}).`);
  task.status = 'cancelled'; task.endedAt = now; task.note = by.creator ? 'Cancelled by the creator.' : 'Cancelled by the lead.';
  advanceDependencies(team, now);
  return task;
}

/**
 * The verdict on a task waiting for review, from the lead (team_review) or the creator (the page). `approve`: the task
 * succeeds, and the tasks waiting on it that have nothing else to wait for are queued (`ready`, for the hub to send).
 * `request_changes`: the task ends, and its next attempt goes to the same member with the comment (within the redo
 * limit, as a redo through dispatch is), and the tasks that waited on it wait on the new attempt instead. A refusal
 * leaves the task waiting for review.
 */
export function reviewTask(team: Team, live: Live[], by: { lead?: string; creator?: boolean }, args: { task_id?: unknown; decision?: unknown; comment?: unknown }, now: number): { task: Task; ready: Task[]; blocked: Task[]; redo?: Task; rebound: string[] } | Fail {
  if (!by.creator && by.lead !== team.lead) return fail('not_lead', 'Only the lead or the creator reviews a task.');
  const task = team.tasks.find((x) => x.id === String(args.task_id || ''));
  if (!task) return fail('unknown', `There is no task ${cleanLine(args.task_id, 40)}.`);
  if (task.status !== 'in_review') return fail('bad', `Task ${task.id} is ${task.status}, not waiting for review.`);
  const decision = String(args.decision || '');
  if (decision !== 'approve' && decision !== 'request_changes') return fail('bad', 'decision must be "approve" or "request_changes".');
  const comment = cleanText(args.comment, MAX_COMMENT), who = by.creator ? 'creator' : by.lead!;
  const told = (text: string) => { if (by.creator) addDecision(team, { at: now, by: 'creator', kind: 'note', text }); };
  if (decision === 'approve') {
    task.status = 'approved'; task.endedAt = now; task.review = { decision, comment, by: who, at: now };
    told(`The creator approved ${task.id} "${task.title}"${comment ? `: ${comment}` : '.'}`);
    return { task, rebound: [], ...advanceDependencies(team, now) };
  }
  if (!comment) return fail('bad', 'Say what to change (comment): the member gets it with the task.');
  if (!by.creator && team.paused) return fail('paused', `The team is paused: ${team.paused} Tell the creator where things stand and let them decide.`);
  const to = pickMember(team, live, task.to, 'task');
  if (typeof to !== 'string') return fail(to.code, `${to.error} The task stays waiting for review.`);
  const root = task.root || task.id, chain = chainOf(team, root);
  const attempt = Math.max(...chain.map((x) => x.attempt)) + 1;
  const over = reworkOver(team, root, attempt);
  if (over) {
    // the creator decides for themselves: the limit is said, the team not paused
    if (by.creator) return fail('limit', `${over} Raise the redo limit in the team's settings, or approve it as it is.`);
    team.paused = over; team.pausedRoot = root;
    return fail('limit', `${team.paused} Stop and ask the creator how to go on.`);
  }
  if (!by.creator) {
    if (team.rounds >= team.limits.maxRounds) {
      team.paused = `The lead handed out ${team.rounds} tasks for one message from the creator, the most the creator allows.`;
      return fail('limit', `${team.paused} Stop handing out tasks and report to the creator.`);
    }
    team.rounds++;
  }
  const admit = hasMemberCapacity(team, to);
  const redo: Task = {
    id: 'tk' + ++team.seq, to, by: team.lead || task.by, title: task.title,
    text: cleanText(`${task.text}\n\nChanges asked for in the review of ${task.id}: ${comment}`, MAX_TASK_TEXT),
    status: admit ? 'queued' : 'waiting_deps', attempt, revises: task.id, root, createdAt: now, startedAt: null, endedAt: null, deadline: now + team.limits.timeoutMin * 60_000, result: null,
    note: admit ? '' : `Waiting for a free slot (${MAX_OPEN_PER_MEMBER}/${MAX_OPEN_PER_MEMBER} active).`,
    ...(admit ? { queuedAt: now } : { waitReason: 'capacity' as const, readyAt: now }),
    clarifications: [], dependsOn: [...task.dependsOn], acceptanceCriteria: [...task.acceptanceCriteria], ...(task.requiredCriteria?.length ? { requiredCriteria: [...task.requiredCriteria] } : {}), writeScope: [...task.writeScope], requireReview: task.requireReview,
  };
  task.status = 'failed'; task.endedAt = now; task.note = `Changes requested in review; redone as ${redo.id}.`;
  task.review = { decision, comment, by: who, at: now, redo: redo.id };
  // the tasks that waited on this attempt wait on the next one: they would otherwise be blocked for good
  const rebound: string[] = [];
  for (const x of team.tasks) if (x.status === 'waiting_deps' && x.dependsOn.includes(task.id)) { x.dependsOn = x.dependsOn.map((d) => (d === task.id ? redo.id : d)).filter((d, i, a) => a.indexOf(d) === i); rebound.push(x.id); }
  team.tasks.push(redo);
  trim(team);
  told(`The creator asked for changes to ${task.id} "${task.title}" (redone as ${redo.id}): ${comment}`);
  return { task, redo, rebound, ...advanceDependencies(team, now) };
}

/** What sweep() ended: tasks, and consult turns (the hub tells their members to stop). */
export interface Swept { tasks: Task[]; turns: { thread: ConsultThread; turn: ConsultTurn }[] }
/** The question a task waits on, if it waits. */
export const openQuestion = (task: Task) => (task.status === 'awaiting_clarification' ? [...task.clarifications].reverse().find((c) => c.answer === null) || null : null);
/**
 * Tasks past their deadline, tasks whose question went unanswered for CLARIFY_TIMEOUT_MIN (blocked), consult turns past
 * theirs, and the work of agents gone longer than the grace period, end.
 */
export function sweep(team: Team, live: Live[], now: number): Swept {
  const tasks: Task[] = [], turns: Swept['turns'] = [];
  const gone = (k: string) => !live.some((l) => l.key === k) && !!team.offlineSince[k] && now - team.offlineSince[k] >= OFFLINE_GRACE_MS;
  for (const task of team.tasks) {
    if (!ACTIVE.has(task.status)) continue;
    const q = openQuestion(task);
    if (gone(task.to)) { task.status = 'failed'; task.note = 'The agent disconnected.'; task.endedAt = now; tasks.push(task); }
    // a question nobody answered: the member cannot go on, and its turn is stopped
    else if (q) { if (now > q.askedAt + CLARIFY_TIMEOUT_MIN * 60_000) { task.status = 'blocked'; task.note = `No answer to its question within ${CLARIFY_TIMEOUT_MIN} minutes: "${cleanLine(q.question, 160)}"`; task.endedAt = now; tasks.push(task); } }
    // the member stops its own turn at the deadline; a minute later the hub gives up waiting for it to say so
    else if (now > task.deadline + 60_000) { task.status = 'timeout'; task.note = `Stopped at the ${limitWords(team.limits.timeoutMin)} safety limit.`; task.endedAt = now; tasks.push(task); }
    // no sign of work for a long time: the agent is stuck (a long task that keeps working is never cut off)
    else if (task.status === 'running' && now > lastActive(task) + STALL_MIN * 60_000) { task.status = 'failed'; task.note = `No sign of work from the agent for ${STALL_MIN} minutes: it looks stuck, so the task was stopped.`; task.endedAt = now; tasks.push(task); }
  }
  for (const { thread, turn } of openTurns(team)) {
    if (gone(turn.to)) { turn.status = 'failed'; turn.note = 'The agent disconnected.'; }
    else if (now > turn.deadline) { turn.status = 'timeout'; turn.note = `No answer within ${CONSULT_TIMEOUT_MIN} minutes.`; }
    else continue;
    turn.endedAt = now; thread.updatedAt = now; turns.push({ thread, turn });
  }
  // what ended blocks the tasks that waited on it (they never reached a member: telling it is harmless)
  if (tasks.length) tasks.push(...advanceDependencies(team, now).blocked);
  for (const k of Object.keys(team.offlineSince)) if (!hasOpenWork(team, k)) delete team.offlineSince[k];
  return { tasks, turns };
}
/** The next moment sweep() or auto-lead rotation has something to do, or null. */
export function nextDeadline(team: Team, live?: Live[]): number | null {
  let at = Infinity;
  const off = (k: string) => { const t = team.offlineSince[k]; if (t) at = Math.min(at, t + OFFLINE_GRACE_MS); };
  for (const x of team.tasks) if (ACTIVE.has(x.status)) {
    const q = openQuestion(x);
    at = Math.min(at, q ? q.askedAt + CLARIFY_TIMEOUT_MIN * 60_000 + 1 : x.deadline + 60_001);
    if (!q && x.status === 'running') at = Math.min(at, lastActive(x) + STALL_MIN * 60_000 + 1);
    off(x.to);
  }
  for (const { turn } of openTurns(team)) { at = Math.min(at, turn.deadline + 1); off(turn.to); }
  const leadOff = team.lead && team.leadAuto && !team.tasks.some((x) => OPEN.has(x.status)) && !openTurns(team).length
    ? team.members[team.lead]?.offlineAt
    : undefined;
  if (leadOff !== undefined) {
    const canRotate = !live || (
      !live.some((l) => l.key === team.lead && l.team && isReady(l))
      && team.order.some((k) => k !== team.lead && live.some((l) => l.key === k && l.team && isReady(l)))
    );
    if (canRotate) at = Math.min(at, leadOff + LEAD_GRACE_MS + 1);
  }
  at = Math.min(at, recruitDeadline(team) ?? Infinity);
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
  team.rounds = 0; team.consultRounds = 0; team.paused = null; team.pausedRoot = null;
  for (const k of Object.keys(team.reworkExtra)) if (!team.tasks.some((x) => x.id === k || x.root === k)) delete team.reworkExtra[k];
}

// ----- consults: the lead asks members for their view before it hands out work -----------------------------------------
// A consult is read-only: each member asked answers in a session of its own ("Consults with …"), its bridge turning down
// any write, and the answers come back to the lead together. Consults have their own budget per message from the creator
// (maxConsults), apart from tasks.

/** Up to MAX_CONSULT_TARGETS members, asked the same question at once: each gets a turn of its own. `thread_id` adds the
 *  question to an open consult (a follow-up), else a new one starts. */
export function consultStart(
  team: Team,
  live: Live[],
  fromKey: string,
  args: { to?: unknown; topic?: unknown; question?: unknown; thread_id?: unknown; op_id?: unknown; operation_id?: unknown },
  now: number,
): { thread: ConsultThread; turns: ConsultTurn[]; deduped?: boolean } | Fail {
  if (!isActive(team, live)) return fail('not_active', inactiveReason(team, live));
  if (fromKey !== team.lead) return fail('not_lead', `Only the lead (${displayName(team, team.lead!, live)}) holds consults. You are a member: do your own task and report back.`);
  const question = cleanText(args.question, MAX_QUESTION);
  if (!question) return fail('bad', 'The question is empty. Say what you want the members\' view on.');
  const raw = (Array.isArray(args.to) ? args.to : [args.to]).filter((x) => cleanLine(x, 120));
  if (!raw.length) return fail('bad', 'Say who to ask: one member, or a list of up to ' + MAX_CONSULT_TARGETS + '.');
  if (raw.length > MAX_CONSULT_TARGETS) return fail('bad', `Ask at most ${MAX_CONSULT_TARGETS} members at once.`);
  const opId = cleanLine(args.op_id ?? args.operation_id, 80);
  const normTo = [...new Set(raw.map((r) => resolveMember(team, live, r) || cleanLine(r, 120).toLowerCase()))];
  const topic = cleanLine(args.topic, MAX_TITLE) || cleanLine(question.split('\n')[0], MAX_TITLE);
  const threadId = cleanLine(args.thread_id, 40);
  const fp = opId ? JSON.stringify({ by: fromKey, to: normTo, topic, question, thread_id: threadId }) : '';
  if (opId && team.ops?.[opId]) {
    const prev = team.ops[opId];
    if (prev.kind !== 'consult' || prev.fingerprint !== fp) return fail('conflict', `Operation ID "${opId}" was already used with different arguments.`);
    const existingThread = prev.threadId ? team.consults.find((c) => c.id === prev.threadId) : undefined;
    if (existingThread) {
      const ids = new Set(prev.turnIds || []);
      const existingTurns = existingThread.turns.filter((t) => ids.has(t.id));
      return { thread: existingThread, turns: existingTurns, deduped: true };
    }
  }
  if (team.paused) return fail('paused', `The team is paused: ${team.paused} Stop here; tell the creator where things stand and let them decide.`);
  const to: string[] = [];
  for (const r of raw) {
    const k = pickMember(team, live, r, 'question');
    if (typeof k !== 'string') return k;
    if (openTurns(team).filter((x) => x.turn.to === k).length >= MAX_OPEN_CONSULTS_PER_MEMBER) return fail('busy', `${displayName(team, k, live)} already has ${MAX_OPEN_CONSULTS_PER_MEMBER} questions waiting. Wait for its answers (team_wait).`);
    if (!to.includes(k)) to.push(k);
  }
  let thread: ConsultThread | undefined;
  if (args.thread_id !== undefined && args.thread_id !== null && args.thread_id !== '') {
    thread = team.consults.find((x) => x.id === String(args.thread_id));
    if (!thread) return fail('unknown', `There is no consult ${cleanLine(args.thread_id, 40)}. Leave thread_id out to start one.`);
    if (thread.status !== 'open') return fail('bad', `Consult ${thread.id} is closed. Leave thread_id out to start a new one.`);
  }
  if (team.consultRounds + to.length > team.limits.maxConsults) {
    team.paused = `The lead asked members ${team.consultRounds} questions for one message from the creator; ${to.length} more is over the ${team.limits.maxConsults} the creator allows.`;
    return fail('limit', `${team.paused} Stop consulting: tell the creator where things stand and let them decide.`);
  }
  team.consultRounds += to.length;
  if (!thread) {
    thread = { id: 'ct' + ++team.seq, topic, by: team.lead!, participants: [], status: 'open', turns: [], createdAt: now, updatedAt: now };
    team.consults.push(thread);
  }
  const turns: ConsultTurn[] = to.map((k) => ({ id: 'cq' + ++team.seq, to: k, question, status: 'queued', createdAt: now, startedAt: null, endedAt: null, deadline: now + CONSULT_TIMEOUT_MIN * 60_000 }));
  thread.turns.push(...turns);
  for (const k of to) if (!thread.participants.includes(k)) thread.participants.push(k);
  thread.updatedAt = now;
  trimConsults(team);
  if (opId) recordOp(team, opId, { kind: 'consult', fingerprint: fp, threadId: thread.id, turnIds: turns.map((x) => x.id), at: now });
  return { thread, turns };
}

const points = (list: unknown) => (Array.isArray(list) ? list : []).map((x) => cleanLine(x, 300)).filter(Boolean).slice(0, MAX_POINTS);

/** A member's news on its consult turn: started, or its answer. Only that member's bridge, and an ended turn stays ended. */
export function consultUpdate(team: Team, fromKey: string, u: { threadId?: unknown; turnId?: unknown; status?: unknown; answer?: unknown; recommendations?: unknown; risks?: unknown; note?: unknown }, now: number): { thread: ConsultThread; turn: ConsultTurn } | null {
  const thread = team.consults.find((x) => x.id === String(u.threadId || ''));
  const turn = thread?.turns.find((x) => x.id === String(u.turnId || ''));
  if (!thread || !turn || turn.to !== fromKey || !CONSULT_OPEN.has(turn.status)) return null;
  const st = String(u.status || '');
  if (st === 'running') { if (turn.status === 'queued') { turn.status = 'running'; turn.startedAt = now; thread.updatedAt = now; } return { thread, turn }; }
  if (st !== 'answered' && st !== 'failed' && st !== 'cancelled' && st !== 'timeout') return null;
  turn.status = st; turn.endedAt = now; thread.updatedAt = now;
  turn.answer = cleanText(u.answer, MAX_ANSWER);
  turn.recommendations = points(u.recommendations); turn.risks = points(u.risks);
  const note = cleanText(u.note, 300);
  if (note) turn.note = note;
  return { thread, turn };
}

function endThread(thread: ConsultThread, status: ConsultThread['status'], note: string, now: number): ConsultTurn[] {
  const ended = thread.turns.filter((x) => CONSULT_OPEN.has(x.status));
  for (const x of ended) { x.status = 'cancelled'; x.endedAt = now; x.note = note; }
  thread.status = status; thread.updatedAt = now;
  return ended;
}

/** The lead closes a consult with what it decided: questions still open end, and the conclusion goes on the board. */
export function consultClose(team: Team, fromKey: string, args: { thread_id?: unknown; conclusion?: unknown }, now: number): { thread: ConsultThread; cancelled: ConsultTurn[] } | Fail {
  if (fromKey !== team.lead) return fail('not_lead', 'Only the lead closes a consult.');
  const thread = team.consults.find((x) => x.id === String(args.thread_id || ''));
  if (!thread) return fail('unknown', `There is no consult ${cleanLine(args.thread_id, 40)}.`);
  if (thread.status !== 'open') return fail('bad', `Consult ${thread.id} is already closed.`);
  const conclusion = cleanText(args.conclusion, 1000);
  const cancelled = endThread(thread, 'resolved', 'The lead closed the consult.', now);
  if (conclusion) { thread.conclusion = conclusion; addDecision(team, { at: now, by: fromKey, kind: 'decision', text: `Consult "${thread.topic}": ${conclusion}` }); }
  return { thread, cancelled };
}

/** The creator takes a consult's outcome as decided (the page's "Adopt"): an open consult closes as resolved, and the
 *  conclusion goes on the board, where the lead reads it. A consult already closed can be adopted too. */
export function adoptConsult(team: Team, id: unknown, conclusion: unknown, now: number): { thread: ConsultThread; cancelled: ConsultTurn[] } | Fail {
  const thread = team.consults.find((x) => x.id === String(id || ''));
  if (!thread) return fail('unknown', 'No such consult.');
  const text = cleanText(conclusion, 1000);
  if (!text) return fail('bad', 'Write what was decided.');
  const cancelled = thread.status === 'open' ? endThread(thread, 'resolved', 'The creator closed the consult.', now) : [];
  if (thread.status === 'cancelled') thread.status = 'resolved';
  thread.conclusion = text; thread.updatedAt = now;
  addDecision(team, { at: now, by: 'creator', kind: 'decision', text: `Consult "${thread.topic}" (the creator decided): ${text}` });
  return { thread, cancelled };
}

/** Stops a consult (its id) or one member's part of it (a turn's id): the lead's, or any from the creator. */
export function cancelConsult(team: Team, id: unknown, by: { lead?: string; creator?: boolean }, now: number): { thread: ConsultThread; cancelled: ConsultTurn[] } | Fail {
  if (!by.creator && by.lead !== team.lead) return fail('not_lead', 'Only the lead or the creator can cancel a consult.');
  const want = String(id || '');
  const thread = team.consults.find((x) => x.id === want || x.turns.some((t) => t.id === want));
  if (!thread) return fail('unknown', 'No such consult.');
  const note = by.creator ? 'Cancelled by the creator.' : 'Cancelled by the lead.';
  if (thread.id === want) {
    if (thread.status !== 'open') return fail('bad', `Consult ${thread.id} already ended.`);
    return { thread, cancelled: endThread(thread, 'cancelled', note, now) };
  }
  const turn = thread.turns.find((t) => t.id === want)!;
  if (!CONSULT_OPEN.has(turn.status)) return fail('bad', `${turn.id} already ended (${turn.status}).`);
  turn.status = 'cancelled'; turn.endedAt = now; turn.note = note; thread.updatedAt = now;
  return { thread, cancelled: [turn] };
}

/** A member's bridge (re)connected: like reconcile(), for consult turns. */
export function reconcileConsults(team: Team, fromKey: string, held: unknown, now: number): { resend: { thread: ConsultThread; turn: ConsultTurn }[]; ended: ConsultTurn[] } {
  const have = new Set((Array.isArray(held) ? held : []).map(String));
  const resend: { thread: ConsultThread; turn: ConsultTurn }[] = [], ended: ConsultTurn[] = [];
  for (const x of openTurns(team)) {
    if (x.turn.to !== fromKey || have.has(x.turn.id)) continue;
    if (x.turn.status === 'queued') resend.push(x);
    else { x.turn.status = 'failed'; x.turn.endedAt = now; x.turn.note = 'The agent restarted while it answered.'; x.thread.updatedAt = now; ended.push(x.turn); }
  }
  return { resend, ended };
}

function trimConsults(team: Team) {
  let drop = team.consults.length - MAX_CONSULTS_KEPT;
  if (drop <= 0) return;
  team.consults = team.consults.filter((c) => (drop > 0 && c.status !== 'open' && !c.turns.some((x) => CONSULT_OPEN.has(x.status)) ? (drop--, false) : true));
}

// ----- questions during a task: a member asks, the lead (or the creator) answers, and the member goes on ----------------

/** A member asks about its running task (task_ask_lead). The task waits for the answer (awaiting_clarification), its
 *  deadline moved on; a task asks at most MAX_CLARIFICATIONS_PER_TASK times. */
export function askClarification(team: Team, fromKey: string, args: { taskId?: unknown; question?: unknown; options?: unknown }, now: number): { task: Task; clarification: Clarification } | Fail {
  const task = team.tasks.find((x) => x.id === String(args.taskId || ''));
  if (!task || task.to !== fromKey) return fail('unknown', 'You have no such task.');
  if (task.status === 'awaiting_clarification') return fail('busy', `Task ${task.id} already waits for an answer to your last question.`);
  if (task.status !== 'running') return fail('bad', `Task ${task.id} is ${task.status}: there is nothing to ask about.`);
  if (task.clarifications.length >= MAX_CLARIFICATIONS_PER_TASK) return fail('limit', `You asked ${MAX_CLARIFICATIONS_PER_TASK} questions on this task, the most allowed. Decide yourself and say so in task_submit, or submit with status "blocked" and say what you need.`);
  const question = cleanText(args.question, MAX_QUESTION);
  if (!question) return fail('bad', 'The question is empty.');
  const options = (Array.isArray(args.options) ? args.options : []).map((x) => cleanLine(x, 200)).filter(Boolean).slice(0, MAX_OPTIONS);
  const clarification: Clarification = { id: 'cl' + ++team.seq, askedAt: now, question, options, answeredAt: null, answeredBy: null, answer: null };
  task.clarifications.push(clarification);
  task.status = 'awaiting_clarification';
  task.deadline += CLARIFY_EXTEND_MIN * 60_000;
  return { task, clarification };
}

/** The answer to a member's question, from the lead (team_reply) or the creator (the page): the task runs again, with at
 *  least CLARIFY_EXTEND_MIN minutes left. It costs no task from the budget and is not a redo. */
export function replyClarification(team: Team, by: { lead?: string; creator?: boolean }, args: { taskId?: unknown; clarificationId?: unknown; answer?: unknown }, now: number): { task: Task; clarification: Clarification } | Fail {
  if (!by.creator && by.lead !== team.lead) return fail('not_lead', 'Only the lead or the creator answers a member\'s question.');
  const task = team.tasks.find((x) => x.id === String(args.taskId || ''));
  if (!task) return fail('unknown', 'No such task.');
  const q = openQuestion(task);
  if (!q) return fail('bad', `Task ${task.id} is not waiting for an answer (${task.status}).`);
  if (args.clarificationId !== undefined && args.clarificationId !== null && args.clarificationId !== '' && String(args.clarificationId) !== q.id) return fail('bad', `Task ${task.id} waits for an answer to ${q.id}, not ${cleanLine(args.clarificationId, 40)}.`);
  const answer = cleanText(args.answer, MAX_ANSWER);
  if (!answer) return fail('bad', 'The answer is empty.');
  q.answer = answer; q.answeredAt = now; q.answeredBy = by.creator ? 'creator' : by.lead!;
  task.status = 'running';
  task.deadline = Math.max(task.deadline, now + CLARIFY_EXTEND_MIN * 60_000);
  return { task, clarification: q };
}

export const MAX_CHECKS = 20, CHECK_OUTPUT_MAX = 2000;
const CHECK_EVENTS = new Set(['task.submitted', 'task.approved', 'task.failed']);
/** Plugin check results as a bridge sent them, cleaned: a plugin id and hook name, the event, passed or not, the output. */
export function cleanChecks(x: unknown): PluginCheck[] {
  if (!Array.isArray(x)) return [];
  const id = (v: unknown) => (typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(v) ? v : '');
  return x.filter((c) => c && typeof c === 'object').map((c: any) => ({ plugin: id(c.plugin), name: id(c.name), event: CHECK_EVENTS.has(c.event) ? c.event : 'task.submitted', ok: c.ok === true, output: cleanText(c.output, CHECK_OUTPUT_MAX) }))
    .filter((c) => c.plugin && c.name).slice(0, MAX_CHECKS);
}
/** The checks a member's bridge ran after its task was approved: a note on the task, nothing else (it stays approved). */
export function taskChecks(team: Team, fromKey: string, args: { taskId?: unknown; checks?: unknown }): Task | null {
  const task = team.tasks.find((x) => x.id === String(args.taskId || ''));
  if (!task || task.to !== fromKey || task.status !== 'approved' || !task.result) return null;
  const add = cleanChecks(args.checks).filter((c) => c.event === 'task.approved');
  if (!add.length) return null;
  task.result.checks = [...(task.result.checks || []).filter((c) => c.event !== 'task.approved'), ...add].slice(0, MAX_CHECKS);
  return task;
}

/** A member's word on how far its running task is (task_progress). Shown to the views; not kept as news. */
export function taskProgress(team: Team, fromKey: string, args: { taskId?: unknown; message?: unknown; pct?: unknown }, now: number): Task | null {
  const task = team.tasks.find((x) => x.id === String(args.taskId || ''));
  if (!task || task.to !== fromKey || task.status !== 'running') return null;
  const message = cleanLine(args.message, 300);
  if (!message) return null;
  const pct = Number(args.pct);
  task.progress = { message, updatedAt: now, ...(args.pct !== undefined && args.pct !== null && Number.isFinite(pct) ? { pct: Math.max(0, Math.min(100, Math.round(pct))) } : {}) };
  return task;
}

/** How often a task's activity is written down (and shown): the stall check needs minutes, not every message. */
export const ACTIVITY_SAVE_MS = 120_000;
/** Output from a member's agent: a sign its running task is being worked on. True when that is worth saving now. */
export function taskActivity(team: Team, fromKey: string, now: number, sessionId?: unknown): boolean {
  let save = false;
  for (const x of team.tasks) {
    if (x.to !== fromKey || x.status !== 'running') continue;
    // another session of the same agent (a chat of its own, a consult) says nothing about this task
    // (once the task names its session, output that names none, or another, is not counted either)
    if (x.sessionId && sessionId !== x.sessionId) continue;
    if (markActive(x, now)) save = true;
  }
  return save;
}
/** A sign of work on a task: its clock moves, and true when the last write of it is ACTIVITY_SAVE_MS old (the caller
 *  saves the team, so a hub that restarts reads a recent time, not the first one of a long run of steady output). */
export function markActive(task: Task, now: number): boolean {
  task.activeAt = now;
  if (now - (task.activeSavedAt || 0) < ACTIVITY_SAVE_MS) return false;
  task.activeSavedAt = now;
  return true;
}

/**
 * The lead keeps the board, which survives a change of lead: the goal, decisions worth remembering, the contracts every
 * member works to (`contract: { key, value }`, `value: null` removes it) and the risks it tracks (`risk`: without an id
 * a new one, with one a change to it). Returns the risk it added or changed.
 */
export function board(team: Team, fromKey: string, args: { goal?: unknown; decision?: unknown; contract?: unknown; risk?: unknown }, now: number): { risk?: Risk } | Fail {
  if (fromKey !== team.lead) return fail('not_lead', 'Only the lead keeps the board.');
  // checked first, so a refusal changes nothing
  const c = args.contract !== undefined && args.contract !== null ? (typeof args.contract === 'object' ? args.contract as { key?: unknown; value?: unknown } : null) : undefined;
  if (c === null) return fail('bad', 'contract must be { key, value } (value null removes it).');
  const rk = args.risk !== undefined && args.risk !== null ? (typeof args.risk === 'object' ? args.risk as { id?: unknown; text?: unknown; owner?: unknown; status?: unknown } : null) : undefined;
  if (rk === null) return fail('bad', 'risk must be { id?, text?, owner?, status? }.');
  const check = { ...team, board: { ...team.board, contracts: [...team.board.contracts], risks: team.board.risks.map((x) => ({ ...x })) } };
  if (c) { const r = setContract(check, fromKey, c, now); if ('error' in r) return r; }
  if (rk) { const r = setRisk({ ...check, seq: team.seq }, fromKey, rk, now); if ('error' in r) return r; }
  if (args.goal !== undefined) team.board.goal = cleanText(args.goal, 1000);
  const d = cleanText(args.decision, 500);
  if (d) addDecision(team, { at: now, by: fromKey, kind: 'decision', text: d });
  if (c) setContract(team, fromKey, c, now);
  return rk ? { risk: (setRisk(team, fromKey, rk, now) as { risk: Risk }).risk } : {};
}
/** Sets a contract (or removes it: value null). At most MAX_CONTRACTS keys. */
export function setContract(team: Team, by: string, c: { key?: unknown; value?: unknown }, now: number): { key: string; value: string; removed: boolean } | Fail {
  const key = cleanLine(c.key, MAX_CONTRACT_KEY);
  if (!key) return fail('bad', 'A contract needs a key (what it is about: "save format", "tile size").');
  const list = team.board.contracts, i = list.findIndex((x) => x.key.toLowerCase() === key.toLowerCase());
  if (c.value === null) {
    if (i < 0) return fail('unknown', `There is no contract "${key}".`);
    list.splice(i, 1);
    return { key, value: '', removed: true };
  }
  const value = cleanText(c.value, MAX_CONTRACT_VALUE);
  if (!value) return fail('bad', `The contract "${key}" has no value (pass value null to remove it).`);
  if (i >= 0) list[i] = { key, value, by, at: now };
  else if (list.length >= MAX_CONTRACTS) return fail('limit', `The board holds at most ${MAX_CONTRACTS} contracts: remove one first (value null).`);
  else list.push({ key, value, by, at: now });
  return { key, value, removed: false };
}
/** Adds a risk (no id: text needed), or changes one (its id: text, owner, status). At most MAX_RISKS: a new one past
 *  that drops the oldest closed one, or is refused. */
export function setRisk(team: Team, by: string, r: { id?: unknown; text?: unknown; owner?: unknown; status?: unknown }, now: number): { risk: Risk; created: boolean } | Fail {
  const status = r.status === undefined || r.status === null || r.status === '' ? undefined : String(r.status);
  if (status !== undefined && !RISK_STATUS.includes(status as RiskStatus)) return fail('bad', `A risk's status is one of ${RISK_STATUS.join(', ')}.`);
  const text = r.text === undefined ? undefined : cleanText(r.text, MAX_RISK_TEXT);
  const owner = r.owner === undefined || r.owner === null ? undefined : cleanLine(r.owner, MAX_NAME);
  const id = r.id === undefined || r.id === null || r.id === '' ? '' : cleanLine(r.id, 40);
  if (id) {
    const risk = team.board.risks.find((x) => x.id === id);
    if (!risk) return fail('unknown', `There is no risk ${id}.`);
    if (text !== undefined && !text) return fail('bad', 'A risk\'s text cannot be empty.');
    if (text) risk.text = text;
    if (owner !== undefined) risk.owner = owner;
    if (status) risk.status = status as RiskStatus;
    risk.by = by; risk.at = now;
    return { risk, created: false };
  }
  if (!text) return fail('bad', 'Say what the risk is (text), or name one to change (id).');
  if (team.board.risks.length >= MAX_RISKS) {
    const i = team.board.risks.findIndex((x) => x.status === 'closed');
    if (i < 0) return fail('limit', `The board tracks at most ${MAX_RISKS} risks: close one first.`);
    team.board.risks.splice(i, 1);
  }
  const risk: Risk = { id: 'rk' + ++team.seq, text, owner: owner || '', status: (status as RiskStatus) || 'open', by, at: now };
  team.board.risks.push(risk);
  return { risk, created: true };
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
  promoteLead(team, live, k, {
    auto: false,
    reason: 'The creator made this agent the lead.',
    decision: `The creator made ${displayName(team, k, live)} the lead${from ? ` instead of ${displayName(team, from, live)}` : ''}.`,
  }, now);
  return true;
}

/** A member's setup: its name, role, preset, folders, read-only switch and settings (each only when given). The creator's
 *  menu and recruiting (src/acp-recruit.ts) both write through here, so the same rules hold. */
export function setMember(team: Team, key: string, op: { name?: unknown; role?: unknown; preset?: unknown; scope?: unknown; readonly?: unknown; prefs?: unknown }): true | Fail {
  const m = team.members[key];
  if (!m) return fail('unknown', 'That agent is not in this team.');
  const sc = op.scope !== undefined ? parseScopes(op.scope) : null;
  if (sc && 'error' in sc) return fail('bad', sc.error);
  if (op.name !== undefined) m.name = cleanLine(op.name, MAX_NAME);
  if (op.role !== undefined) m.role = cleanText(op.role, MAX_ROLE);
  if (op.preset !== undefined) m.preset = presetKey(cleanLine(op.preset, 90));
  if (sc) m.scope = sc.scopes;
  if (typeof op.readonly === 'boolean') { if (op.readonly) m.readonly = true; else delete m.readonly; }
  if (op.prefs !== undefined) { const p = cleanPrefs(op.prefs); if (p) m.prefs = p; else delete m.prefs; }
  return true;
}

/** A change from the creator's console. */
export function configure(team: Team, live: Live[], op: Record<string, unknown>, now: number): true | Fail {
  const key = String(op.member || '');
  switch (op.op) {
    case 'lead': return setLead(team, live, op.member, now);
    case 'member': return setMember(team, key, op);
    case 'forget': {
      if (!team.members[key]) return fail('unknown', 'That agent is not in this team.');
      if (live.some((l) => l.key === key)) return fail('busy', 'Stop the agent first.');
      delete team.members[key]; team.order = team.order.filter((k) => k !== key); delete team.offlineSince[key];
      if (team.executorBlocked?.[key]) {
        delete team.executorBlocked[key];
        if (!Object.keys(team.executorBlocked).length) delete team.executorBlocked;
      }
      // its open tasks have no one to do them any more (work it handed in still waits for review)
      for (const x of team.tasks) if (x.to === key && OPEN.has(x.status) && x.status !== 'in_review') { x.status = 'failed'; x.endedAt = now; x.note = 'The creator removed this agent from the team.'; }
      advanceDependencies(team, now, live);
      for (const { thread, turn } of openTurns(team)) if (turn.to === key) { turn.status = 'failed'; turn.endedAt = now; turn.note = 'The creator removed this agent from the team.'; thread.updatedAt = now; }
      if (team.lead === key) { team.lead = null; team.leadAuto = false; team.epoch++; }
      return true;
    }
    case 'limits': team.limits = cleanLimits(op.limits as any, team.limits); return true;
    case 'resume': unpause(team); return true;
    case 'goal': team.board.goal = cleanText(op.goal, 1000); return true;
    case 'board_contract': {
      const r = setContract(team, 'creator', { key: op.key, value: op.value }, now);
      if ('error' in r) return r;
      addDecision(team, { at: now, by: 'creator', kind: 'note', text: r.removed ? `The creator removed the contract "${r.key}".` : `The creator set the contract "${r.key}": ${r.value}` });
      return true;
    }
    case 'board_risk': {
      const r = setRisk(team, 'creator', { id: op.id, text: op.text, owner: op.owner, status: op.status }, now);
      if ('error' in r) return r;
      addDecision(team, { at: now, by: 'creator', kind: 'note', text: `The creator ${r.created ? 'added' : 'updated'} risk ${r.risk.id} (${r.risk.status}): ${r.risk.text}` });
      return true;
    }
    case 'adopt_consult': { const r = adoptConsult(team, op.thread, op.conclusion, now); return 'error' in r ? r : true; }
    case 'clear': { const keep = needed(team); team.tasks = team.tasks.filter((x) => keep.has(x.id)); } team.consults = team.consults.filter((c) => c.turns.some((x) => CONSULT_OPEN.has(x.status))); team.board.decisions = []; return true;
    default: return fail('bad', 'Unknown change.');
  }
}

/** Marks or clears a member's blocked executor state (e.g., when a shared process isolated an unresponsive cancel). */
export function setExecutorBlocked(team: Team, fromKey: string, info: { reason: string; taskId?: string; bridge?: string } | null, now: number): boolean {
  if (!team.members[fromKey]) return false;
  if (!info) {
    if (!team.executorBlocked?.[fromKey]) return false;
    delete team.executorBlocked[fromKey];
    if (!Object.keys(team.executorBlocked).length) delete team.executorBlocked;
    advanceDependencies(team, now);
    return true;
  }
  const reason = cleanLine(info.reason, 300) || 'The agent did not stop after cancel.';
  const taskId = info.taskId ? cleanLine(info.taskId, 40) : undefined;
  const bridge = info.bridge ? info.bridge.slice(0, 64) : undefined;
  team.executorBlocked ||= {};
  const prev = team.executorBlocked[fromKey];
  if (prev && prev.reason === reason && prev.taskId === taskId && prev.bridge === bridge) return false;
  team.executorBlocked[fromKey] = { reason, since: now, ...(taskId ? { taskId } : {}), ...(bridge ? { bridge } : {}) };
  return true;
}

/**
 * A member's bridge (re)connected and says which tasks it holds (waiting or running). A task the hub still has open for
 * it that it does not hold was lost: one still waiting is sent again, one that was running ended with the old process.
 */
export function reconcile(team: Team, fromKey: string, held: unknown, now: number): { resend: Task[]; ended: Task[] } {
  const have = new Set((Array.isArray(held) ? held : []).map(String));
  const resend: Task[] = [], ended: Task[] = [];
  for (const x of team.tasks) {
    if (x.to !== fromKey || !ACTIVE.has(x.status) || have.has(x.id)) continue;
    if (x.status === 'queued') resend.push(x);
    else { x.status = 'failed'; x.endedAt = now; x.note = 'The agent restarted while it worked on this task.'; ended.push(x); }
  }
  if (ended.length) ended.push(...advanceDependencies(team, now).blocked);
  return { resend, ended };
}

/**
 * Clarifications answered while a member's bridge was offline, to replay on reconnect. New bridges send
 * `pendingClarifications` (`{ taskId, clarificationId }[]`) for exact matching; older bridges omit it (`undefined`), so
 * we replay the latest answered clarification on each held running task (the bridge ignores questions already resolved).
 */
export function reconcileClarifications(
  team: Team,
  fromKey: string,
  held: unknown,
  pendingClarifications?: unknown,
): { task: Task; clarification: Clarification }[] {
  const have = new Set((Array.isArray(held) ? held : []).map(String));
  const answers: { task: Task; clarification: Clarification }[] = [];
  if (Array.isArray(pendingClarifications)) {
    const seen = new Set<string>();
    for (const item of pendingClarifications) {
      if (!item || typeof item !== 'object') continue;
      const tid = String((item as any).taskId || ''), cid = String((item as any).clarificationId || '');
      if (!tid || !cid || seen.has(`${tid}|${cid}`)) continue;
      seen.add(`${tid}|${cid}`);
      const task = team.tasks.find((x) => x.id === tid && x.to === fromKey && x.status === 'running');
      const c = task?.clarifications.find((q) => q.id === cid && q.answer !== null);
      if (task && c) answers.push({ task, clarification: c });
    }
  } else if (pendingClarifications === undefined) {
    for (const x of team.tasks) {
      if (x.to !== fromKey || x.status !== 'running' || !have.has(x.id)) continue;
      const latest = [...x.clarifications].reverse().find((q) => q.answer !== null);
      if (latest) answers.push({ task: x, clarification: latest });
    }
  }
  return answers;
}

/** The creator stepped in on a member: what changed goes on the board, where the lead reads it. */
export function intervened(team: Team, live: Live[], fromKey: string, summary: unknown, files: unknown, now: number, asked?: unknown): Decision | null {
  if (!team.members[fromKey] || fromKey === team.lead) return null;
  const s = cleanText(summary, 280);
  if (!s) return null;
  const req = cleanLine(asked, 200);
  const f = (Array.isArray(files) ? files : []).map((x) => cleanLine(x, 200)).filter(Boolean).slice(0, 12);
  const d: Decision = { at: now, by: fromKey, kind: 'intervention', text: `The creator worked with ${displayName(team, fromKey, live)} directly: ${s}${req ? ` [creator asked: ${req}]` : ''}${f.length ? ` (files: ${f.join(', ')})` : ''}` };
  while (team.board.decisions.filter((x) => x.kind === 'intervention' && x.by === fromKey).length >= MAX_INTERVENTIONS_PER_MEMBER) {
    const idx = team.board.decisions.findIndex((x) => x.kind === 'intervention' && x.by === fromKey);
    if (idx < 0) break;
    team.board.decisions.splice(idx, 1);
  }
  while (team.board.decisions.filter((x) => x.kind === 'intervention').length >= MAX_INTERVENTIONS) {
    const idx = team.board.decisions.findIndex((x) => x.kind === 'intervention');
    if (idx < 0) break;
    team.board.decisions.splice(idx, 1);
  }
  addDecision(team, d);
  return d;
}

/** Tasks that stay when finished ones are dropped: open ones, every task they transitively depend on, and every attempt
 *  of a retained task's rework chain (preserving review state and redo count across trim and cold reload). */
function needed(team: Team): Set<string> {
  const keep = new Set<string>();
  const byId = new Map(team.tasks.map((x) => [x.id, x]));
  const stack: Task[] = [];
  const add = (id: string) => {
    if (!id || keep.has(id)) return;
    keep.add(id);
    const t = byId.get(id);
    if (t) stack.push(t);
  };
  for (const x of team.tasks) if (OPEN.has(x.status)) add(x.id);
  while (stack.length) {
    const x = stack.pop()!;
    for (const d of x.dependsOn) add(d);
    if (x.revises) add(x.revises);
    const root = x.root || x.id;
    for (const y of chainOf(team, root)) add(y.id);
  }
  return keep;
}
function trim(team: Team) {
  if (team.tasks.length <= MAX_TASKS_KEPT) return;
  // drop the oldest finished tasks; open ones, and what they depend on, always stay
  let drop = team.tasks.length - MAX_TASKS_KEPT;
  const keep = needed(team);
  team.tasks = team.tasks.filter((x) => (drop > 0 && !keep.has(x.id) ? (drop--, false) : true));
}

// ----- what the views and the agents see ------------------------------------------------------------------------------
export interface TeamView {
  place: string; active: boolean; lead: string | null; epoch: number;
  members: { key: string; name: string; agent: string; agentId: string; role: string; preset: string; scope: string[]; readonly: boolean; prefs?: Prefs; caps: string[]; online: boolean; bridge: string | null; canTeam: boolean; ready: boolean; executorBlocked?: { reason: string; since: number; taskId?: string } }[];
  board: Team['board']; tasks: Task[]; rounds: number; paused: string | null; limits: Limits;
  consults: ConsultThread[]; consultRounds: number;
  /** The lead's proposal of members, as it stands (src/acp-recruit.ts), and when the creator last said no to one. */
  recruit: Recruit | null; recruitDeclinedAt: number | null;
}
export function view(place: string, team: Team, live: Live[]): TeamView {
  const keys = [...team.order.filter((k) => live.some((l) => l.key === k)), ...team.order.filter((k) => !live.some((l) => l.key === k))];
  return {
    place, active: isActive(team, live), lead: team.lead, epoch: team.epoch,
    members: keys.map((k) => {
      const l = live.find((x) => x.key === k), m = team.members[k], blk = team.executorBlocked?.[k];
      return { key: k, name: m.name, agent: agentName(team, k, live), agentId: l?.agentId || k, role: m.role, preset: m.preset, scope: m.scope, readonly: m.readonly === true, ...(m.prefs ? { prefs: m.prefs } : {}), caps: l?.caps || [], online: !!l, bridge: l?.bridge || null, canTeam: !!l?.team, ready: !!l && isReady(l), ...(blk ? { executorBlocked: { reason: blk.reason, since: blk.since, ...(blk.taskId ? { taskId: blk.taskId } : {}) } } : {}) };
    }),
    board: team.board, tasks: team.tasks, rounds: team.rounds, paused: team.paused, limits: team.limits,
    consults: team.consults, consultRounds: team.consultRounds,
    recruit: team.recruit || null, recruitDeclinedAt: team.recruitDeclinedAt ?? null,
  };
}
