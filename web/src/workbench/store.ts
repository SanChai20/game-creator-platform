// The workbench's live connection: one WebSocket to the account's relay (src/acp.ts, AcpHub), through which every
// connected bridge (an agent on one of the creator's machines, acp-bridge/core.mjs) is reached. The bridge owns the
// agent's state; this keeps a copy for the page: each bridge's status, its sessions, their transcripts and the permission
// requests waiting for an answer.
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { builtinDefaults, contributionPointsFor, contributionsFor, enabledHere, featureOn, layoutFor, type ContributionPoints, type Feature, type Contributions, type ManifestDiff, type Plugin, type PluginLayout, type PluginSetting, type Switch as PluginSwitch } from '../../../src/acp-plugin-core';
import { canonicalAgent } from '../../../src/acp-team';
export type { ContributionPoints, Contributions, ManifestDiff, Plugin, PluginSwitch, PluginLayout, PluginSetting };
import { applyBatch, applyUpdate } from './sync';

export interface BridgeInfo { id: string; link?: string; at: number; agent?: string; agentId?: string; host?: string; cwd?: string; os?: string; version?: string; startedAt?: number; launch?: boolean; child?: boolean; starter?: boolean; plugins?: { id: string; entries: string[] }[] }
export interface SessionInfo {
  sessionId: string; title: string; cwd: string; createdAt: number; updatedAt: number; running: boolean; attached: boolean; stopReason: string | null; trimmed?: boolean;
  /** A member's task session (its bridge made it for the lead's tasks). */
  team?: boolean;
  modes: { currentModeId: string; availableModes: { id: string; name: string; description?: string }[] } | null;
  configOptions: ConfigOption[] | null;
  models: { currentModelId: string; availableModels: { modelId: string; name: string; description?: string }[] } | null;
  commands: { name: string; description: string; input?: { hint?: string } | null }[];
  usage: { used: number; size: number; cost?: { amount: number; currency: string } | null } | null;
}
/** While an agent starts: its first download (npx), the last line it printed, and whether it looks stuck. */
export interface StartProgress { phase: 'starting' | 'downloading'; bytes: number; total: number | null; line: string; stalled: boolean }
export interface ConfigOption { id: string; name: string; description?: string; category?: string; type: string; currentValue: string | boolean; options?: ({ value: string; name: string; description?: string } | { group: string; name: string; options: { value: string; name: string; description?: string }[] })[] }
export interface Ask { key: string; sessionId: string; params: { toolCall?: Record<string, any>; options: { optionId: string; name: string; kind: string }[] };
  /** The bridge's warning: a member limited to folders runs a command that looks like it writes. */
  warning?: { kind: 'scope_command'; scope: string[] } }
export interface Entry { sessionUpdate: string; [k: string]: any }
export interface AgentInit {
  protocolVersion: number; agentInfo?: { name: string; title?: string; version?: string };
  agentCapabilities?: { loadSession?: boolean; promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }; mcpCapabilities?: { http?: boolean; sse?: boolean }; sessionCapabilities?: Record<string, unknown> };
  authMethods?: { id: string; name: string; description?: string; type?: string }[];
}
/** One of the creator's own MCP servers as its bridge shows it (acp-bridge/mcp.mjs): never a header's value. */
export interface McpServer { name: string; kind: 'http' | 'sse' | 'stdio'; on: boolean; all: boolean; enabled: boolean; usable: boolean; url?: string; headers?: string[]; command?: string;
  /** Signs in with OAuth, through its bridge (acp-bridge/oauth.mjs; bridge 2.7.0), and whether it is signed in now. */
  auth?: 'oauth'; signedIn?: boolean }
/** The MCP servers kept on an agent's computer (bridge 2.4.0): the file, this agent's name in it, and what it gets. */
export interface McpView { file: string; agent: string; servers: McpServer[]; problems: string[]; can: { http?: boolean; sse?: boolean } }
/** An extension module of a plugin running on an agent's computer (acp-bridge/extensions.mjs; bridge 2.19.0). */
export interface ExtensionInfo { plugin: string; pluginName: string; name: string; status: 'starting' | 'running' | 'failed'; error: string; restarts: number; tools: string[]; commands: { name: string; title: string; description: string }[]; events: string[] }
export interface LibraryPending { plugin: string; name: string; version: string; hash: string; from: string; at: number; size: number; commands: { entry: string; run: string }[]; update: { version: string; added: string[]; removed: string[]; changed: string[] } | null }
export interface BridgeState {
  info: BridgeInfo; ready: boolean;   // ready: the bridge answered hello
  /** The extension modules running on its computer, with the commands they registered. */
  extensions: ExtensionInfo[];
  /** Development mode is on for its folder (bridge 2.20.0). */
  devMode: boolean;
  /** Plugins from the account's library waiting for the creator's yes on its computer (bridge 2.21.0). */
  library: LibraryPending[];
  /** The creator's own MCP servers for this agent; null from a bridge before 2.4.0. */
  mcpServers: McpView | null;
  status: string; detail: string; since: number | null; progress: StartProgress | null; init: AgentInit | null; cwd: string; stderr: string[]; mcp: boolean;
  agent: { id: string; name: string; command: string } | null;
  sessions: Map<string, SessionInfo>; transcripts: Map<string, Entry[]>; asks: Map<string, Ask>;
  answered: Map<string, string | null>;
  /** Sessions whose history the bridge is still sending (after this page said hello): they show as loading. */
  restoring: Set<string>;
  /** This page said hello and waits for the full state (a bridge also sends its state unasked when it reconnects). */
  asked: boolean;
  askedId?: string | null;
  restoringTimer?: number;
  /** The highest seq this page has of each session's transcript (web/src/workbench/sync.ts). */
  seqs: Map<string, number>;
}
export type Conn = 'connecting' | 'open' | 'closed' | 'unavailable';
/** Why the connection is unavailable (signed out, no creator license, too many pages): it is not retried. */
export let connWhy = '';

/** A folder's team, as the hub keeps it (src/acp-team.ts): who leads, the members, the board and the tasks. */
export type TaskStatus = 'waiting_deps' | 'queued' | 'running' | 'awaiting_clarification' | 'in_review' | 'approved' | 'blocked' | 'failed' | 'cancelled' | 'timeout';
/** A task with its member now: waiting in its bridge, running, or waiting for the answer to its member's question. */
export const taskActive = (s: TaskStatus) => s === 'queued' || s === 'running' || s === 'awaiting_clarification';
/** A task that has not ended: with its member, waiting for the tasks it depends on, or waiting for review. */
export const taskOpen = (s: TaskStatus) => taskActive(s) || s === 'waiting_deps' || s === 'in_review';
/** A member's report (task_submit): `submitted` false when the bridge took the end of what it said instead. */
/** What a task cost, as its member's bridge measured it (bridge 2.1.0): only what the agent reported is there. */
export interface TaskMetrics { durationMs: number; inputTokens?: number; outputTokens?: number; cost?: { amount: number; currency: string } }
export interface TaskResult { summary: string; files: string[]; outside: string[]; stopReason: string | null; submitted?: boolean; criteria?: { criterion: string; met: boolean; note: string }[]; metrics?: TaskMetrics; unattributed?: string[]; checks?: { plugin: string; name: string; event: string; ok: boolean; output: string }[] }
/** A member's question to the lead during a task, and the answer (from the lead, or the creator on this page). */
export interface Clarification { id: string; askedAt: number; question: string; options: string[]; answeredAt: number | null; answeredBy: string | null; answer: string | null }
export interface TeamTask {
  id: string; to: string; by: string; title: string; text: string; status: TaskStatus; attempt: number; revises: string | null; createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number; activeAt?: number;
  waitReason?: 'deps' | 'capacity'; readyAt?: number; queuedAt?: number; execDeadline?: number; overallDeadline?: number;
  result: TaskResult | null; note: string; clarifications?: Clarification[]; progress?: { pct?: number; message: string; updatedAt: number };
  dependsOn?: string[]; acceptanceCriteria?: string[]; requiredCriteria?: string[]; writeScope?: string[]; requireReview?: boolean;
  review?: { decision: 'approve' | 'request_changes'; comment: string; by: string; at: number; redo?: string };
}
/** One member's part of a consult: the lead's question and its answer. */
export interface ConsultTurn { id: string; to: string; question: string; status: 'queued' | 'running' | 'answered' | 'failed' | 'timeout' | 'cancelled'; answer?: string; recommendations?: string[]; risks?: string[]; note?: string; createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number }
/** A read-only discussion the lead holds with members before it hands out work. */
export interface ConsultThread { id: string; topic: string; by: string; participants: string[]; status: 'open' | 'resolved' | 'cancelled'; turns: ConsultTurn[]; conclusion?: string; createdAt: number; updatedAt: number }
export const turnOpen = (x: ConsultTurn) => x.status === 'queued' || x.status === 'running';
export interface TeamMember { key: string; name: string; agent: string; agentId: string; role: string; preset: string; scope: string[]; readonly?: boolean; prefs?: Prefs; caps: string[]; online: boolean; bridge: string | null; canTeam: boolean; ready?: boolean; executorBlocked?: { reason: string; since: number; taskId?: string } }
/** A member's preferred agent settings (src/acp-team.ts Prefs): config option id → value; "_model" for the older model list. */
export type Prefs = Record<string, string | boolean>;
/** A team's setup saved on the account (src/acp-templates.ts). */
export interface TemplateMember { key: string; agent: string; name: string; role: string; preset: string; scope: string[]; readonly?: boolean; prefs?: Prefs }
export interface TeamTemplate { v: 1; id: string; name: string; savedAt: number; lead: string | null; members: TemplateMember[]; limits: TeamLimits; board?: { goal: string; contracts: { key: string; value: string }[] } }
/** A member of an applied template not connected in the folder: agentId null for a custom agent (not startable here). */
export interface MissingMember { key: string; agent: string; name: string; agentId: string | null; run: number }
export interface TeamLimits { maxRounds: number; maxRework: number; timeoutMin: number; maxConsults: number }
export interface Team {
  place: string; active: boolean; lead: string | null; epoch: number; members: TeamMember[];
  board: {
    goal: string; decisions: { at: number; by: string; kind: string; text: string }[];
    contracts: { key: string; value: string; by: string; at: number }[];
    risks: { id: string; text: string; owner: string; status: 'open' | 'mitigated' | 'closed'; by: string; at: number }[];
  };
  tasks: TeamTask[]; rounds: number; paused: string | null; limits: TeamLimits;
  consults: ConsultThread[]; consultRounds: number;
  /** The lead's proposal of members (src/acp-recruit.ts), and when the creator last said no to one (hubs before recruiting: absent). */
  recruit?: Recruit | null; recruitDeclinedAt?: number | null;
}
/** A proposal of members, as the hub keeps it (src/acp-recruit.ts). */
export type RecruitStatus = 'proposed' | 'starting' | 'done' | 'declined' | 'withdrawn' | 'expired';
export type RecruitRowState = 'pending' | 'starting' | 'joined' | 'failed' | 'skipped';
export type RecruitSource = 'welcome' | 'composer' | 'slash' | 'add_panel' | 'side_list';
export interface RecruitRow {
  id: string; kind: 'start' | 'assign' | 'restart' | 'remove'; agentId: string; agent: string; key?: string; bridge?: string;
  name: string; role: string; preset: string; readonly: boolean; scope: string[]; reason: string;
  avail?: 'ready' | 'installed' | 'download'; was?: { name: string; role: string; preset: string; readonly: boolean; scope: string[] };
  picked: boolean; state: RecruitRowState; instance?: number; error?: string; startedAt?: number; deadline?: number; endedAt?: number; bytes?: number; total?: number | null;
}
export interface Recruit { id: string; by: string; epoch: number; at: number; expiresAt: number; status: RecruitStatus; summary: string; source: string; asked: boolean; rows: RecruitRow[]; decidedAt?: number; endedAt?: number; note?: string; warnings?: string[] }
/** The open question of a task waiting for an answer, or null. */
export const openQuestion = (x: TeamTask) => (x.status === 'awaiting_clarification' ? [...(x.clarifications || [])].reverse().find((c) => c.answer === null) || null : null);

/** Entries of one session kept in the page, as many as the bridge keeps (acp-bridge/core.mjs MAX_ENTRIES). */
const MAX_SHOWN = 20000;
/** The most a page sends in one message (the relay takes 16 MB; images are made smaller before they get here). */
export const MAX_SEND = 15 * 1024 * 1024;
/** How long a call to an agent may take before the page stops waiting (a message's whole turn is not limited). */
const RPC_TIMEOUT_MS = 180_000;
/** How long `session/new` may wait for a terminal to confirm a new session before giving up. */
const NEW_SESSION_TIMEOUT_MS = 25_000;
/** How long the page waits for the terminal bridge to accept a `session/prompt` (record user message / start running). */
export const PROMPT_ACK_MS = 12_000;
/** Longer acceptance window when a `session/prompt` first triggers `session/load` on an earlier conversation. */
const PROMPT_REOPEN_ACK_MS = 65_000;
/** How long a `ping` waits for a response from the relay before treating the browser WebSocket as dead. */
const PONG_TIMEOUT_MS = 10_000;
/** A transcript changed in place (a streamed text chunk joined its message): what folds it reads this as well as its length. */
const revs = new WeakMap<Entry[], number>();
export const transcriptRev = (entries: Entry[]) => revs.get(entries) || 0;

type Listener = () => void;
let ws: WebSocket | null = null, conn: Conn = 'closed', attempt = 0, users = 0, timer = 0, rid = 0, ver = 0, frame = 0, connGen = 0;
let activeUid: string | null | undefined = undefined;
const bridges = new Map<string, BridgeState>();
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void; timer?: number }>();
interface PromptAck { b: string; sid: string; key: string; confirm: () => void; fail: (e: any) => void; extend: (ms: number) => void }
const promptAcks = new Map<string, PromptAck>();
function confirmPromptAck(b: string, sid: string) {
  for (const a of [...promptAcks.values()]) if (a.b === b && a.sid === sid) a.confirm();
}
function extendPromptAck(b: string, sid: string, ms: number) {
  for (const a of [...promptAcks.values()]) if (a.b === b && a.sid === sid) a.extend(ms);
}
function failPromptAcksFor(b: string, why: string) {
  for (const a of [...promptAcks.values()]) if (a.b === b) a.fail(new Error(why));
}
function failAllPromptAcks(why: string) {
  for (const a of [...promptAcks.values()]) a.fail(new Error(why));
}
function settlePending(key: string) {
  const p = pending.get(key);
  if (p) { pending.delete(key); if (p.timer) clearTimeout(p.timer); }
  return p;
}
function rejectAllPending(why: string) {
  failAllPromptAcks(why);
  for (const [k, p] of pending) { pending.delete(k); if (p.timer) clearTimeout(p.timer); p.reject(new Error(why)); }
}
const listeners = new Set<Listener>();
let teams: Team[] = [];
let templates: TeamTemplate[] = [];
/** A template's missing agents being started in a folder (startMembers), by the folder's place. */
export interface StartRun { place: string; current: string | null; i: number; n: number; started: number; failed: string[]; done: boolean; at: number }
let starts = new Map<string, StartRun>();
/** The hub has said which teams there are since this page connected (before that, an agent's role is not known). */
let teamsKnown = false;
export type TeamError = { place: string; error: string; at: number } | null;
let teamError: TeamError = null;
let snapshot: { ver: number; conn: Conn; bridges: Map<string, BridgeState>; teams: Team[]; teamError: TeamError; teamsKnown: boolean; templates: TeamTemplate[]; starts: Map<string, StartRun> } = { ver: 0, conn, bridges, teams, teamError, teamsKnown, templates, starts };

function changed() {
  if (frame) return;
  // a fast stream sends hundreds of chunks a second: the page draws them once a frame
  frame = requestAnimationFrame(() => { frame = 0; ver++; snapshot = { ver, conn, bridges, teams, teamError, teamsKnown, templates, starts }; listeners.forEach((f) => f()); });
}
/** Max WS frame size for RPC/control chunking (512 KiB). */
export const MAX_CHUNK_BYTES = 512 * 1024;
const MAX_RX_CHUNKS = 8;
const MAX_RX_CHUNK_COUNT = 256;
const MAX_RX_TOTAL_BYTES = 32 * 1024 * 1024;
const utf8Encoder = new TextEncoder();
const utf8ByteLen = (s: string) => utf8Encoder.encode(s).byteLength;
const rxChunks = new Map<string, { totalChunks: number; totalBytes: number; parts: string[]; receivedBytes: number; at: number }>();
let chunkSeq = 0;

function sendRaw(msg: string) {
  if (!ws || ws.readyState !== 1) return;
  const totalBytes = utf8ByteLen(msg);
  if (totalBytes <= MAX_CHUNK_BYTES) { ws.send(msg); return; }
  const chunkId = 'c' + ++chunkSeq;
  const targetChars = Math.max(1024, Math.floor(MAX_CHUNK_BYTES * 0.65));
  const parts: string[] = [];
  let pos = 0;
  while (pos < msg.length) {
    let end = Math.min(msg.length, pos + targetChars);
    if (end < msg.length) {
      const code = msg.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
      if (end <= pos) end = Math.min(msg.length, pos + 2);
    }
    const minLen = pos + 1 < msg.length && msg.charCodeAt(pos) >= 0xd800 && msg.charCodeAt(pos) <= 0xdbff ? 2 : 1;
    let slice = msg.slice(pos, end);
    while (slice.length > minLen && utf8ByteLen(JSON.stringify({ type: 'chunk_part', chunkId, index: parts.length, data: slice })) > MAX_CHUNK_BYTES) {
      end = pos + Math.max(minLen, Math.floor((end - pos) / 2));
      if (end < msg.length) {
        const c = msg.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff && end > pos + 1) end--;
      }
      slice = msg.slice(pos, end);
    }
    parts.push(slice);
    pos = end;
  }
  const totalChunks = parts.length;
  ws.send(JSON.stringify({ type: 'chunk_start', chunkId, totalChunks, totalBytes }));
  for (let i = 0; i < totalChunks; i++) {
    ws.send(JSON.stringify({ type: 'chunk_part', chunkId, index: i, data: parts[i] }));
  }
  ws.send(JSON.stringify({ type: 'chunk_end', chunkId }));
}
const send = (m: unknown) => { if (ws && ws.readyState === 1) sendRaw(JSON.stringify(m)); };

/** What a bridge said of its MCP servers, kept only in the shape the page draws. */
function mcpView(x: any): McpView | null {
  if (!x || typeof x !== 'object' || !Array.isArray(x.servers)) return null;
  return {
    file: String(x.file || ''), agent: String(x.agent || ''), problems: (Array.isArray(x.problems) ? x.problems : []).map(String).slice(0, 8), can: { http: !!x.can?.http, sse: !!x.can?.sse },
    servers: x.servers.filter((s: any) => s && typeof s.name === 'string').slice(0, 40).map((s: any): McpServer => ({
      name: s.name, kind: s.kind === 'stdio' || s.kind === 'sse' ? s.kind : 'http', on: !!s.on, all: !!s.all, enabled: s.enabled !== false, usable: s.usable !== false,
      ...(typeof s.url === 'string' ? { url: s.url } : {}), ...(Array.isArray(s.headers) ? { headers: s.headers.map(String) } : {}), ...(typeof s.command === 'string' ? { command: s.command } : {}), ...(s.auth === 'oauth' ? { auth: 'oauth' as const, signedIn: !!s.signedIn } : {}),
    })),
  };
}

function bridge(id: string): BridgeState {
  let b = bridges.get(id);
  if (!b) {
    b = { info: { id, at: Date.now() }, ready: false, status: 'connecting', detail: '', since: null, progress: null, init: null, cwd: '', stderr: [], mcp: false, mcpServers: null, extensions: [], devMode: false, library: [], agent: null, sessions: new Map(), transcripts: new Map(), asks: new Map(), answered: new Map(), restoring: new Set(), asked: false, askedId: null, seqs: new Map() };
    bridges.set(id, b);
  }
  return b;
}

function onList(list: BridgeInfo[]) {
  const seen = new Set<string>();
  for (const info of list) {
    seen.add(info.id);
    const b = bridge(info.id), fresh = !b.info.agent && info.agent;
    b.info = info;
    // a folder's starter runs no agent and never answers hello: asking it on every list would only add traffic
    // with what it holds of each session, so the bridge sends only what is newer (Task 1.7)
    if (!info.starter && (fresh || !b.ready)) {
      const helloId = 'h' + ++rid;
      b.asked = true; b.askedId = helloId;
      send({ b: info.id, type: 'hello', helloId, since: Object.fromEntries(b.seqs) });
    }
  }
  for (const [id, b] of [...bridges.entries()]) if (!seen.has(id)) {
    if (b.restoringTimer) clearTimeout(b.restoringTimer);
    bridges.delete(id);
    failPending(id, 'The agent disconnected.');
  }
  changed();
}

/** Calls waiting on bridge `id` end now with this error. */
function failPending(id: string, why: string) {
  failPromptAcksFor(id, why);
  for (const [k, p] of pending) if (k.startsWith(id + '|')) { pending.delete(k); if (p.timer) clearTimeout(p.timer); p.reject(new Error(why)); }
}
/** A message the relay could not pass on (too large, or for an agent that left): the page says so. */
export type WorkbenchError = { b: string | null; error: string };
const errorFns = new Set<(e: WorkbenchError) => void>();
export function onWorkbenchError(fn: (e: WorkbenchError) => void): () => void { errorFns.add(fn); return () => { errorFns.delete(fn); }; }

/** Asks the bridge for what changed in a session since what this page has; until it comes, the session is loading. */
function resync(b: BridgeState, sid: string) {
  b.restoring.add(sid);
  send({ b: b.info.id, type: 'transcript_since', sessionId: sid, afterSeq: b.seqs.get(sid) || 0 });
}

function onMessage(m: any) {
  if (m.type === 'pong') return;
  if (m.type === 'chunk_start' && typeof m.chunkId === 'string') {
    const now = Date.now();
    for (const [k, v] of rxChunks) if (now - v.at > 60_000) rxChunks.delete(k);
    if (rxChunks.size >= MAX_RX_CHUNKS) rxChunks.delete(rxChunks.keys().next().value!);
    const totalChunks = Math.max(1, Math.min(MAX_RX_CHUNK_COUNT, Math.floor(Number(m.totalChunks) || 0)));
    const totalBytes = Math.max(0, Math.min(MAX_RX_TOTAL_BYTES, Math.floor(Number(m.totalBytes) || 0)));
    rxChunks.set(m.chunkId, { totalChunks, totalBytes, parts: new Array(totalChunks).fill(''), receivedBytes: 0, at: now });
    return;
  }
  if (m.type === 'chunk_part' && typeof m.chunkId === 'string' && typeof m.data === 'string') {
    const c = rxChunks.get(m.chunkId);
    const idx = Number(m.index);
    if (!c || !Number.isInteger(idx) || idx < 0 || idx >= c.totalChunks) return;
    c.receivedBytes += utf8ByteLen(m.data);
    if (c.receivedBytes > MAX_RX_TOTAL_BYTES) { rxChunks.delete(m.chunkId); return; }
    c.parts[idx] = m.data;
    return;
  }
  if (m.type === 'chunk_end' && typeof m.chunkId === 'string') {
    const c = rxChunks.get(m.chunkId);
    rxChunks.delete(m.chunkId);
    if (!c || c.parts.some((p) => p === '')) return;
    try { onMessage(JSON.parse(c.parts.join(''))); } catch { /* ignore malformed reassembled frame */ }
    return;
  }
  // hub-only control frames must never carry a bridge id (`m.b`)
  if (m.b !== undefined && (m.type === 'welcome' || m.type === 'bridges' || m.type === 'teams' || m.type === 'templates' || m.type === 'plugins' || m.type === 'plugin_reply' || m.type === 'template_reply' || m.type === 'team_op_reply' || m.type === 'team_error')) return;
  if (m.type === 'welcome' || m.type === 'bridges') return onList(m.bridges || []);
  if (m.type === 'error') { const e = { b: typeof m.b === 'string' ? m.b : null, error: String(m.message || 'The workbench could not pass that on.') }; errorFns.forEach((fn) => fn(e)); return; }
  // the agent this page wrote to has left: what waits on it ends, and the list catches up
  if (m.type === 'offline') { if (typeof m.b === 'string') { failPending(m.b, 'This agent is not connected any more.'); send({ type: 'list' }); } return; }
  if (m.type === 'teams') { teams = Array.isArray(m.teams) ? m.teams : []; teamsKnown = true; changed(); return; }
  if (m.type === 'templates') { templates = Array.isArray(m.templates) ? m.templates : []; changed(); return; }
  if (m.type === 'plugins') {
    const plugins: Plugin[] = Array.isArray(m.plugins) ? m.plugins : [];
    const switches: PluginSwitch[] = Array.isArray(m.switches) ? m.switches : [];
    const available = Array.isArray(m.available) ? m.available.filter((x: unknown): x is string => typeof x === 'string') : plugins.map((p) => p.id);
    const defaults = Array.isArray(m.builtinDefaults) ? m.builtinDefaults.filter((x: unknown): x is string => typeof x === 'string') : builtinDefaults(plugins);
    const enabled = Array.isArray(m.enabled) ? m.enabled.filter((x: unknown): x is string => typeof x === 'string') : enabledHere(plugins, switches, null).map((p) => p.id);
    setPlugins({
      plugins, switches,
      enabled, available, builtinDefaults: defaults,
      proposals: Array.isArray(m.proposals) ? m.proposals : [],
      bundles: Array.isArray(m.bundles) ? m.bundles : [],
      prefs: m.prefs && typeof m.prefs === 'object' ? m.prefs : {},
      settings: m.settings && typeof m.settings === 'object' ? m.settings : {},
      known: true,
    });
    return;
  }
  if (m.type === 'plugin_reply') {
    const p = settlePending('@plg|' + m.rid);
    if (p) m.ok ? p.resolve(m) : p.reject(new Error(m.error || 'That did not work.'));
    return;
  }
  if (m.type === 'template_reply') {
    const p = settlePending('@tpl|' + m.rid);
    if (p) m.ok ? p.resolve(m) : p.reject(new Error(m.error || 'That did not work.'));
    return;
  }
  if (m.type === 'team_op_reply') {
    const p = settlePending('@team|' + m.rid);
    if (p) m.ok ? p.resolve(m) : p.reject(Object.assign(new Error(m.error || 'That did not work.'), { code: m.code }));
    return;
  }
  if (m.type === 'team_error') { teamError = { place: String(m.place || ''), error: String(m.error || ''), at: Date.now() }; changed(); return; }
  const id = m.b as string;
  if (!id) return;
  if (m.type === 'launch_failed') { const f = { b: id, agentId: String(m.agentId || ''), error: String(m.error || 'It did not start.') }; launchFails.forEach((fn) => fn(f)); return; }
  if (m.type === 'rpc_result') {
    const key = id + '|' + m.id;
    const ack = promptAcks.get(key);
    if (ack) {
      if (!m.error || m.error.recorded) ack.confirm();
      else ack.fail(Object.assign(new Error(m.error.message || 'Error'), { code: m.error.code, data: m.error.data, log: m.error.log || [], recorded: false }));
    }
    const p = settlePending(key);
    if (p) m.error ? p.reject(Object.assign(new Error(m.error.message || 'Error'), { code: m.error.code, data: m.error.data, log: m.error.log || [], recorded: !!m.error.recorded })) : p.resolve(m.result);
    return;
  }
  if (m.type === 'file_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok && m.file ? p.resolve(m.file) : p.reject(Object.assign(new Error(m.error || 'Could not read that file.'), { code: String(m.code || 'read') }));
    return;
  }
  if (m.type === 'mcp_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(typeof m.url === 'string' ? { url: m.url, state: String(m.state || ''), local: !!m.local } : undefined) : p.reject(new Error(m.error || 'That could not be saved.'));
    return;
  }
  if (m.type === 'bundle_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(undefined) : p.reject(new Error(m.error || 'It was not installed.'));
    return;
  }
  if (m.type === 'plugin_promote_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(undefined) : p.reject(new Error(m.error || 'It was not proposed.'));
    return;
  }
  if (m.type === 'plugin_command_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(String(m.text || '')) : p.reject(new Error(m.error || 'The command did not run.'));
    return;
  }
  if (m.type === 'plugin_ui_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok && typeof m.html === 'string' ? p.resolve({ html: m.html, hash: String(m.hash || ''), reads: Array.isArray(m.reads) ? m.reads.filter((x: unknown) => typeof x === 'string') : [], connect: Array.isArray(m.connect) ? m.connect.filter((x: unknown) => typeof x === 'string') : [] }) : p.reject(new Error(m.error || 'The page could not be read.'));
    return;
  }
  if (m.type === 'plugin_ui_call_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve({ text: String(m.text || ''), data: m.data ?? null }) : p.reject(new Error(m.error || 'The tool failed.'));
    return;
  }
  if (m.type === 'plugin_view_push') { const k = `${id}|${String(m.plugin)}.${String(m.view)}`; viewPushes.forEach((f) => f(k)); return; }
  if (m.type === 'plugin_view_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(m.card ?? null) : p.reject(new Error(m.error || 'The view could not be read.'));
    return;
  }
  if (m.type === 'launch_result') {
    const p = settlePending(id + '|' + m.id);
    if (p) m.ok ? p.resolve(undefined) : p.reject(new Error(m.error || 'Could not start it.'));
    return;
  }
  if (!bridges.has(id)) return;
  const b = bridge(id);
  switch (m.type) {
    case 'state': {
      b.ready = true; b.status = m.status; b.detail = m.detail || ''; b.since = m.since ?? null; b.progress = m.progress ?? null; b.init = m.init; b.cwd = m.cwd; b.stderr = m.stderr || []; b.mcp = !!m.mcp; b.mcpServers = mcpView(m.mcpServers); b.agent = m.agent; b.extensions = Array.isArray(m.extensions) ? m.extensions : []; b.devMode = m.devMode === true; b.library = Array.isArray(m.library) ? m.library : [];
      b.sessions = new Map((m.sessions || []).map((s: SessionInfo) => [s.sessionId, s]));
      b.asks = new Map((m.asks || []).map((a: Ask) => [a.key, a]));
      for (const sid of [...b.transcripts.keys()]) if (!b.sessions.has(sid)) { b.transcripts.delete(sid); b.seqs.delete(sid); }
      const isHelloReply = b.asked && ((typeof m.helloId === 'string' && m.helloId === b.askedId) || (m.helloId === undefined && m.unsolicited !== true));
      if (isHelloReply) {
        // the answer to this page's hello: the bridge sends each session's history next; until it is all here, those
        // sessions are loading
        b.asked = false; b.askedId = null;
        b.restoring = new Set(b.sessions.keys());
      } else {
        // sent unasked (the bridge reconnected): no history follows, and what it said while it was away never reached
        // this page, so this page asks for what changed in every session since what it has (B-15, Task 1.7)
        b.restoring = new Set([...b.restoring].filter((sid) => b.sessions.has(sid)));
        for (const sid of b.sessions.keys()) if (!b.restoring.has(sid)) resync(b, sid);
      }
      if (b.restoringTimer) { clearTimeout(b.restoringTimer); b.restoringTimer = undefined; }
      if (b.restoring.size) {
        const keep = b.restoring;
        b.restoringTimer = window.setTimeout(() => {
          b.restoringTimer = undefined;
          if (b.restoring === keep && keep.size) { keep.clear(); changed(); }
        }, 120_000);
      }
      break;
    }
    case 'status':
      b.status = m.status; b.detail = m.detail || ''; b.since = m.since ?? b.since; b.progress = m.progress ?? null; if (m.init !== undefined) b.init = m.init; if (m.stderr) b.stderr = m.stderr;
      if (m.status === 'exited' || m.status === 'failed') failPromptAcksFor(id, 'The agent is not running.');
      break;
    case 'mcp': b.mcpServers = mcpView(m.mcpServers); break;
    case 'extensions': b.extensions = Array.isArray(m.extensions) ? m.extensions : []; break;
    case 'dev_mode': b.devMode = m.on === true; break;
    case 'library': b.library = Array.isArray(m.pending) ? m.pending : []; break;
    case 'progress': b.progress = m.progress ?? null; if (m.stderr) b.stderr = m.stderr; break;
    // a new Map each time, so the lists drawn from it (the side list's sessions) see the change
    case 'session':
      b.sessions = new Map(b.sessions).set(m.session.sessionId, m.session);
      if (m.session?.running === true) confirmPromptAck(id, m.session.sessionId);
      break;
    case 'session_closed': b.sessions = new Map(b.sessions); b.sessions.delete(m.sessionId); b.transcripts.delete(m.sessionId); b.restoring.delete(m.sessionId); b.seqs.delete(m.sessionId); break;
    case 'transcript': {
      // reset: the whole transcript follows (a new list); else what changed since this page's seq, merged by _id
      if (m.reset) extendPromptAck(id, m.sessionId, PROMPT_REOPEN_ACK_MS);
      const list = m.reset || !b.transcripts.has(m.sessionId) ? [] : [...b.transcripts.get(m.sessionId)!];
      const seq = applyBatch(list, Array.isArray(m.entries) ? m.entries : [], m.reset ? 0 : b.seqs.get(m.sessionId) || 0);
      b.transcripts.set(m.sessionId, list.length > MAX_SHOWN + 1000 ? list.slice(-MAX_SHOWN) : list);
      b.seqs.set(m.sessionId, seq);
      if (m.done) b.restoring.delete(m.sessionId);
      break;
    }
    case 'update': {
      if (m.entry?.sessionUpdate === 'user_message_chunk') confirmPromptAck(id, m.sessionId);
      // waiting for the state or for what changed since (they carry this update too): it is not applied twice
      if (b.asked || b.restoring.has(m.sessionId)) return;
      let list = b.transcripts.get(m.sessionId) || [];
      const r = applyUpdate(list, b.seqs.get(m.sessionId) || 0, m);
      if (r === 'skip') return;
      // text for an entry this page does not have: it missed something, and asks for what changed since
      if (r === 'gap') { resync(b, m.sessionId); break; }
      b.seqs.set(m.sessionId, m.seq);
      if (m.merge) revs.set(list, (revs.get(list) || 0) + 1);
      // as the bridge keeps it: the newest entries (a new list, a thousand at a time, so what reads it sees the change)
      else if (list.length > MAX_SHOWN + 1000) list = list.slice(-MAX_SHOWN);
      b.transcripts.set(m.sessionId, list);
      break;
    }
    case 'ask': b.asks.set(m.key, { key: m.key, sessionId: m.sessionId, params: m.params, ...(m.warning?.kind === 'scope_command' && Array.isArray(m.warning.scope) ? { warning: { kind: 'scope_command' as const, scope: m.warning.scope.map(String).slice(0, 8) } } : {}) }); break;
    case 'answered': {
      b.asks.delete(m.key); b.answered.set(m.key, m.optionId);
      // only the latest answers are worth keeping (a page that stays open for days would keep them all)
      if (b.answered.size > 500) for (const k of [...b.answered.keys()].slice(0, b.answered.size - 500)) b.answered.delete(k);
      break;
    }
    default: return;
  }
  changed();
}

let ping = 0, pongTimer = 0, closer = 0, wakeBound = false;
function clearPongTimer() {
  if (pongTimer) { clearTimeout(pongTimer); pongTimer = 0; }
}
function scheduleReconnect(gen: number) {
  if (gen !== connGen || ws || !users || conn === 'unavailable') return;
  clearTimeout(timer);
  const wait = Math.min(20_000, 600 * 2 ** attempt++) + Math.random() * 400;
  timer = window.setTimeout(open, wait);
}
function sendPing() {
  if (!ws || ws.readyState !== 1) return;
  send({ type: 'ping' });
  if (pongTimer) return;
  const gen = connGen;
  pongTimer = window.setTimeout(() => {
    pongTimer = 0;
    const dead = ws;
    if (!dead || gen !== connGen) return;
    ws = null;
    try { dead.close(4008, 'Ping timeout'); } catch { /* closed */ }
    rejectAllPending('The connection to the workbench dropped.');
    for (const b of bridges.values()) b.ready = false;
    if (conn !== 'unavailable') conn = 'closed';
    changed();
    scheduleReconnect(gen);
  }, PONG_TIMEOUT_MS);
}

function open() {
  if (ws || !users) return;
  const gen = ++connGen;
  conn = 'connecting'; changed();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/api/acp/ws`);
  ws = sock;
  let opened = false;
  sock.onopen = () => { if (ws !== sock || gen !== connGen) return; opened = true; conn = 'open'; connWhy = ''; attempt = 0; changed(); };
  sock.onmessage = (e) => { if (ws !== sock || gen !== connGen) return; clearPongTimer(); try { onMessage(JSON.parse(String(e.data))); } catch { /* ignore */ } };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    clearPongTimer();
    rxChunks.clear();
    ws = null;
    rejectAllPending('The connection to the workbench dropped.');
    for (const b of bridges.values()) b.ready = false;
    // signed out (here or elsewhere), the account may not use the workbench, or this page was closed for a newer one:
    // trying again would only be turned away (S-01)
    const why = TERMINAL[e.code];
    if (why) { conn = 'unavailable'; connWhy = why; changed(); return; }
    conn = 'closed';
    changed();
    if (!users || gen !== connGen) return;
    // a socket that never opened carries no reason: ask plainly whether this page may use the workbench at all (P-06)
    if (!opened) {
      fetch('/api/acp/overview', { credentials: 'same-origin', headers: { accept: 'application/json' } }).then((r) => {
        if (gen !== connGen || ws || !users) return;
        if (r.status === 401 || r.status === 403 || r.status === 501) { conn = 'unavailable'; connWhy = r.status === 401 ? TERMINAL[4001] : r.status === 403 ? TERMINAL[4403] : 'The workbench is not available here.'; changed(); return; }
        scheduleReconnect(gen);
      }, () => scheduleReconnect(gen));
      return;
    }
    scheduleReconnect(gen);
  };
}
const TERMINAL: Record<number, string> = {
  4001: 'You were signed out. Sign in again to use the workbench.',
  4003: 'The workbench is open in too many tabs, so this one was closed. Reload the page to use it here.',
  4403: 'This account cannot use the workbench now.',
};

function onWake() {
  if (!users) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  if (ws && ws.readyState === 1) { send({ type: 'list' }); sendPing(); }
  else if (!ws && conn !== 'unavailable') reconnectNow();
}
function subscribe(f: Listener) {
  listeners.add(f); users++;
  clearTimeout(closer);
  if (!wakeBound && typeof window !== 'undefined') {
    wakeBound = true;
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('online', onWake);
  }
  if (!ws && conn !== 'unavailable') { clearTimeout(timer); open(); }
  if (!ping) ping = window.setInterval(sendPing, 45_000);
  return () => {
    listeners.delete(f); users--;
    if (users) return;
    // a page that re-renders or moves between console tabs comes straight back: close only when it stays away
    closer = window.setTimeout(() => {
      if (users) return;
      connGen++;
      clearTimeout(timer); clearInterval(ping); ping = 0; clearPongTimer();
      if (wakeBound && typeof window !== 'undefined') {
        wakeBound = false;
        document.removeEventListener('visibilitychange', onWake);
        window.removeEventListener('online', onWake);
      }
      const s = ws; ws = null; try { s?.close(); } catch { /* closed */ }
      rejectAllPending('The workbench page closed.');
      for (const b of bridges.values()) if (b.restoringTimer) clearTimeout(b.restoringTimer);
      bridges.clear(); teams = []; templates = []; starts = new Map(); teamsKnown = false; teamError = null; conn = 'closed'; setPlugins(NO_PLUGINS);
    }, 3000);
  };
}
/** Resets and reconnects the workbench socket if the signed-in browser account changed. */
export function syncWorkbenchUser(uid: string | null) {
  if (activeUid === undefined) { activeUid = uid; return; }
  if (activeUid === uid) return;
  activeUid = uid;
  connGen++;
  clearTimeout(timer); clearPongTimer(); attempt = 0;
  const s = ws; ws = null; try { s?.close(); } catch { /* closed */ }
  rejectAllPending('Account changed.');
  for (const b of bridges.values()) if (b.restoringTimer) clearTimeout(b.restoringTimer);
  bridges.clear(); teams = []; templates = []; starts = new Map(); teamsKnown = false; teamError = null; connWhy = ''; conn = 'closed'; setPlugins(NO_PLUGINS);
  changed();
  if (users > 0 && uid) open();
}
/** A folder as its computer sees it (the hub's folderKey): F:\games, f:/games/ and F:/games are one folder on Windows. */
export const folderKey = (cwd: unknown, os: unknown) => {
  let p = String(cwd ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (/^[a-z]:$/i.test(p)) p += '/';
  return os === 'win32' || os === 'darwin' || /^[a-z]:\//i.test(p) ? p.toLowerCase() : p;
};
// one computer is one link (the connection the creator approved), never a host name two computers can share; the hub keys
// places the same way (agentPlaceKey in src/acp-team.ts)
/** A folder's place as the hub keys its team (teamPlace in src/acp-team.ts): the computer's link and the folder. */
export const placeOf = (x: BridgeState) => (x.info.link || '') + '|' + folderKey(x.info.cwd, x.info.os);
/** Development mode (acp-bridge/core.mjs setDevMode; bridge 2.20.0) for every agent of a folder: its plugins in
 *  .hearthcade/plugins/ run as they are until it is turned off or those agents stop. Only this, the creator's switch,
 *  turns it on. */
export function setDevMode(place: string, on: boolean) {
  for (const b of bridges.values()) if (placeOf(b) === place) send({ b: b.info.id, type: 'dev_mode', on });
}
/** Whether development mode is on for any agent of a folder. */
export const devModeIn = (list: Iterable<BridgeState>, place: string | null) => !!place && [...list].some((b) => b.devMode && placeOf(b) === place);
const getSnapshot = () => snapshot;
/** Pages use the connection while they are open; it closes a moment after the last one leaves. */
export function useWorkbench() { return useSyncExternalStore(subscribe, getSnapshot); }

export function rpc<T = any>(b: string, method: string, params: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'q' + ++rid, key = b + '|' + id;
    const msg = JSON.stringify({ b, type: 'rpc', id, method, params });
    // too large for the relay: said here, rather than sent and refused (B-04)
    if (msg.length > MAX_SEND) { reject(Object.assign(new Error('That message is too large to send. Attach fewer or smaller images.'), { tooLarge: true })); return; }
    // a message's turn takes as long as the agent works; any other call that gets no answer ends (B-04)
    const timeoutMs = method === 'session/new' ? NEW_SESSION_TIMEOUT_MS
      : (method === 'session/load' || method === 'authenticate') ? RPC_TIMEOUT_MS * 2
      : RPC_TIMEOUT_MS;
    const t = method !== 'session/prompt' ? window.setTimeout(() => {
      if (settlePending(key)) {
        send({ type: 'list' }); sendPing();
        reject(new Error('The agent did not answer in time. Try again.'));
      }
    }, timeoutMs) : undefined;
    pending.set(key, { resolve, reject, timer: t });
    sendRaw(msg);
  });
}

/**
 * Sends a `session/prompt` and returns two promises:
 * - `accepted`: resolves once the terminal bridge confirms receipt (records `user_message_chunk`, emits `session.running = true`, or finishes), or rejects if offline / rejected / timed out without terminal response.
 * - `done`: resolves/rejects when the full turn ends.
 */
export function sendPrompt(b: string, sessionId: string, params: Record<string, unknown>): { accepted: Promise<void>; done: Promise<any> } {
  const rejected = (err: any) => {
    const accepted = Promise.reject(err);
    const done = Promise.reject(err);
    done.catch(() => {});
    return { accepted, done };
  };
  if (!ws || ws.readyState !== 1) return rejected(new Error('Not connected to the workbench.'));
  if (!bridges.has(b)) return rejected(new Error('This agent is not connected any more.'));
  const id = 'q' + ++rid, key = b + '|' + id;
  const msg = JSON.stringify({ b, type: 'rpc', id, method: 'session/prompt', params: { ...params, sessionId } });
  if (msg.length > MAX_SEND) return rejected(Object.assign(new Error('That message is too large to send. Attach fewer or smaller images.'), { tooLarge: true }));

  let resolveDone!: (v: any) => void, rejectDone!: (e: any) => void;
  const done = new Promise<any>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  done.catch(() => {});
  pending.set(key, { resolve: resolveDone, reject: rejectDone });

  let resolveAck!: () => void, rejectAck!: (e: any) => void;
  const accepted = new Promise<void>((resolve, reject) => { resolveAck = resolve; rejectAck = reject; });

  let ackTimer = 0;
  let extended = false;
  const arm = (ms: number) => {
    clearTimeout(ackTimer);
    ackTimer = window.setTimeout(() => {
      if (!promptAcks.delete(key)) return;
      const p = settlePending(key);
      if (p) p.resolve(undefined);
      send({ type: 'list' }); sendPing();
      rejectAck(Object.assign(new Error('No response from your terminal — the message was not sent. Check the terminal connection and try again.'), { timeout: true }));
    }, ms);
  };
  promptAcks.set(key, {
    b,
    sid: sessionId,
    key,
    confirm: () => { clearTimeout(ackTimer); promptAcks.delete(key); resolveAck(); },
    fail: (e: any) => { clearTimeout(ackTimer); promptAcks.delete(key); rejectAck(e); },
    extend: (ms: number) => { if (!extended && promptAcks.has(key)) { extended = true; arm(ms); } },
  });
  arm(PROMPT_ACK_MS);

  try {
    sendRaw(msg);
  } catch (e) {
    const ack = promptAcks.get(key);
    if (ack) ack.fail(e);
    const p = settlePending(key);
    if (p) p.reject(e);
  }
  return { accepted, done };
}
/** A file or folder in the agent's folder, as its bridge reads it (acp-bridge/files.mjs; bridge 2.2.0). */
export type FolderFile =
  | { kind: 'image' | 'audio'; path: string; name: string; size: number; mtime: number; mime: string; data: string }
  | { kind: 'text'; path: string; name: string; size: number; mtime: number; text: string; truncated: boolean }
  | { kind: 'binary'; path: string; name: string; size: number; mtime: number }
  | { kind: 'dir'; path: string; name: string; entries: { name: string; dir: boolean; size: number }[]; more: number };
/** Reads `path` (relative to the agent's folder, or a full path inside it) through bridge `b`, wherever it runs. */
export function readFile(b: string, path: string, pluginUi = false): Promise<FolderFile> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'f' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 45_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'read_file', id, path, ...(pluginUi ? { pluginUi: true } : {}) });
  });
}
/** Starts another agent from the catalog in the same folder, on the computer that runs bridge `b`. */
export function launchAgent(b: string, agentId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'l' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 90_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'launch', id, agentId });
  });
}
/** Lists or changes the creator's own MCP servers of an agent, on its computer (acp-bridge/mcp.mjs; bridge 2.4.0). */
export function mcpOp(b: string, op: 'list' | 'save' | 'remove' | 'toggle' | 'oauth_start' | 'oauth_finish' | 'oauth_signout', args: Record<string, unknown> = {}): Promise<{ url: string; state: string; local?: boolean } | undefined> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'm' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'mcp', id, op, ...args });
  });
}
/** A plugin view's content, from the computer of agent `b` (acp-bridge/views.mjs; bridge 2.17.0): the card its tool
 *  returned, not yet cleaned. Only the plugin and the view are sent: the computer knows which tool that is. */
export function pluginView(b: string, plugin: string, view: string, force = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'v' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(Object.assign(new Error('That computer did not answer. Its bridge may need an update (2.17.0 or later).'), { code: 'timeout' })); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'plugin_view', id, plugin, view, ...(force ? { force: true } : {}) });
  });
}
/** A plugin's own page (a view drawn by a "ui" entry), from the computer of agent `b` (bridge 2.31.0): the HTML of the
 *  file confirmed there, which the page runs only in its isolated pane (PluginFrame). Only the plugin and the view are
 *  sent. */
export function pluginUi(b: string, plugin: string, view: string): Promise<{ html: string; hash: string; reads: string[]; connect: string[] }> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'u' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(Object.assign(new Error('That computer did not answer. Its bridge may need an update (2.31.0 or later).'), { code: 'timeout' })); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'plugin_ui', id, plugin, view });
  });
}
/** A plugin page calls one of its own plugin's tools (hc.call; bridge 2.32.0): its text and structured content. */
export function pluginUiCall(b: string, plugin: string, view: string, tool: string, args: unknown): Promise<{ text: string; data: unknown }> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'uc' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer. Its bridge may need an update (2.32.0 or later).')); }, 60_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'plugin_ui_call', id, plugin, view, tool, args });
  });
}
/** A plugin page's small store in the account (hc.state), isolated by `(pluginId, place)`: read, or write (null clears it). */
export const uiStateGet = (plugin: string, uiPlace = 'panel', devPlace?: string | null) =>
  pluginCall<{ value: unknown }>('ui_state', { plugin, uiPlace, place: devPlace || uiPlace, ...(devPlace ? { devPlace } : {}) }).then((r) => r.value ?? null);
export const uiStateSet = (plugin: string, value: unknown, uiPlace = 'panel', devPlace?: string | null) =>
  pluginCall<unknown>('ui_state', { plugin, uiPlace, place: devPlace || uiPlace, ...(devPlace ? { devPlace } : {}), value });
/** Views an extension redrew ("<bridge>|<plugin>.<view>"): a view on screen fetches itself again. */
const viewPushes = new Set<(key: string) => void>();
export function onViewPush(f: (key: string) => void): () => void { viewPushes.add(f); return () => { viewPushes.delete(f); }; }
/** Runs a command an extension registered, on the computer of agent `b` (acp-bridge/extensions.mjs; bridge 2.19.0): by
 *  plugin and name, with the selected text. The text it returns is for the message box, never sent. */
/** Asks an agent's computer to propose its plugin in development (by id only), so the creator can install it for every
 *  folder and computer on the proposal card. */
export function promotePlugin(b: string, plugin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'pp' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'plugin_promote', id, plugin });
  });
}
export function pluginCommand(b: string, plugin: string, name: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'x' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: 'plugin_command', id, plugin, name, input: input.slice(0, 4000) });
  });
}
/** A change to the account's team templates (src/acp.ts templateOp), answered by the hub. */
function templateCall<T>(op: string, args: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 't' + ++rid, key = '@tpl|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('The workbench did not answer. Try again.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ type: 'template', op, rid: id, ...args });
  });
}
/** Saves a folder's team as a template (a template with the same name is replaced). `prefs`: each member's settings now. */
export const saveTemplate = (place: string, name: string, board: boolean, prefs: Record<string, Prefs>) => templateCall<{ template: TeamTemplate }>('save', { place, name, board, prefs });
export const importTemplate = (template: unknown) => templateCall<{ template: TeamTemplate }>('import', { template });
export const deleteTemplate = (id: string) => templateCall<unknown>('delete', { id });
/** Sets a folder's team up from a template; says which of its agents are not connected there. */
export const applyTemplate = (place: string, id: string) => templateCall<{ missing: MissingMember[] }>('apply', { place, id });
// ----- plugins (src/acp-plugins.ts): what the account has installed and switched on, kept apart from the snapshot so
// only the parts that show plugins draw again when they change
/** A plugin kept in the account's library (acp-bridge/library.mjs): which computer it came from and when. */
export interface PluginBundle { plugin: string; version: string; hash: string; size: number; from: string; at: number }
/** The creator's workbench choices that follow the account: the theme in use ("<plugin> <theme>", or none). */
export interface PluginPrefs { theme?: string; layout?: PluginLayout }
/** The account's values for plugin settings, by plugin and setting (never a secret one). */
export type PluginSettingValues = Record<string, Record<string, boolean | number | string>>;
export interface PluginsState { plugins: Plugin[]; switches: PluginSwitch[]; enabled: string[]; available: string[]; builtinDefaults: string[]; proposals: PluginProposal[]; bundles: PluginBundle[]; prefs: PluginPrefs; settings: PluginSettingValues; known: boolean }
const NO_PLUGINS: PluginsState = { plugins: [], switches: [], enabled: [], available: [], builtinDefaults: [], proposals: [], bundles: [], prefs: {}, settings: {}, known: false };
export type { Proposal as PluginProposal } from '../../../src/acp-plugin-proposals';
import type { Proposal as PluginProposal } from '../../../src/acp-plugin-proposals';
let pluginsNow: PluginsState = NO_PLUGINS;
const pluginFns = new Set<Listener>();
function setPlugins(x: PluginsState) { pluginsNow = x; pluginFns.forEach((f) => f()); }
const subPlugins = (fn: Listener) => { pluginFns.add(fn); return () => { pluginFns.delete(fn); }; };
export function usePlugins(): PluginsState { return useSyncExternalStore(subPlugins, () => pluginsNow); }
/** What the plugins switched on in a folder bring there (place null: the account). */
export function usePluginContributions(place: string | null): Contributions {
  const p = usePlugins();
  return useMemo(() => contributionsFor(p.plugins, p.switches, place), [p, place]);
}
/** Formal ContributionPoints registry for a folder (panels, modals, railItems, commands, agents, mcpTools, hooks, settingsSchema, statusItems). */
export function useContributionPoints(place: string | null): ContributionPoints {
  const p = usePlugins();
  return useMemo(() => contributionPointsFor(p.plugins, p.switches, place), [p, place]);
}
function pluginCall<T>(op: string, args: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'p' + ++rid, key = '@plg|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('The workbench did not answer. Try again.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ type: 'plugin', op, rid: id, ...args });
  });
}
export interface PluginCheck { plugin: Plugin; notes: string[]; installed?: string; diff?: ManifestDiff }
/** What installing a manifest would keep, and for an update what it changes; nothing is saved. */
export const checkPlugin = (manifest: unknown, from?: string) => pluginCall<PluginCheck>('check', { manifest, ...(from ? { from } : {}) });
export const installPlugin = (manifest: unknown, from?: string) => pluginCall<PluginCheck>('install', { manifest, ...(from ? { from } : {}) });
export const uninstallPlugin = (plugin: string) => pluginCall<unknown>('uninstall', { plugin });
/** The creator's answer to a plugin an agent proposed: install (leaving out some entries) or turn it down. */
export const decideProposal = (id: string, decision: 'approve' | 'reject', drop: string[], comment: string) => pluginCall<unknown>('proposal', { id, decision, drop, comment });
/** One switch: a plugin (entry null) or one of its entries, for the account (place null) or a folder. */
/** on: null takes a folder's switch away, so the folder follows the account again. */
export const switchPlugin = (plugin: string, entry: string | null, place: string | null, on: boolean | null, member: string | null = null) => pluginCall<unknown>('switch', { plugin, entry, place, on, ...(member ? { member } : {}) });
/** The theme in use, for the account (every computer and browser). */
export const setAccountTheme = (theme: string) => pluginCall<unknown>('prefs', { theme });
/** Whether one of the workbench's own features (an official plugin's) is on in a folder. */
export function useFeature(place: string | null, feature: Feature): boolean {
  const p = usePlugins();
  return featureOn(p.plugins, p.switches, place, feature);
}
/** How the panels are arranged, for the account (null: as the plugins and the site arrange them). */
export const setAccountLayout = (layout: PluginLayout | null) => pluginCall<unknown>('prefs', { layout });
/** A value for a plugin's setting, kept in the account (null: back to its default). */
export const setPluginSetting = (plugin: string, id: string, value: boolean | number | string | null) => pluginCall<unknown>('setting', { plugin, id, value });
/** The panels' arrangement in a folder: the creator's own, else the first plugin's on here, else the site's. */
export function usePanelLayout(place: string | null): PluginLayout {
  const { prefs } = usePlugins();
  const from = usePluginContributions(place).layout;
  return useMemo(() => layoutFor(from, prefs.layout ?? null), [from, prefs.layout]);
}

/** Per-project workspace layout persistence (panel dock, sizes, open/active tabs, folds). */
export interface WorkspaceLayout {
  dock?: 'right' | 'bottom' | 'left';
  sideW?: number;
  railW?: number;
  previewW?: number;
  bottomHeight?: number;
  bottomCollapsed?: boolean;
  bottomTab?: string;
  openTabs?: string[];
  activeTab?: string | null;
  railFolds?: Record<string, boolean>;
  /** The workbench's own rail sections a plugin's layout hides that the creator chose to show again in this folder. */
  railShown?: string[];
}
const WS_LAYOUT_PREFIX = 'wb.workspace-layout:';
const wsLayoutSubs = new Set<() => void>();
const wsLayoutKey = (place: string | null) => WS_LAYOUT_PREFIX + (place || 'default');
export function readWorkspaceLayout(place: string | null): WorkspaceLayout {
  try {
    const raw = localStorage.getItem(wsLayoutKey(place));
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
export function writeWorkspaceLayout(place: string | null, patch: Partial<WorkspaceLayout>): WorkspaceLayout {
  const next = { ...readWorkspaceLayout(place), ...patch };
  try { localStorage.setItem(wsLayoutKey(place), JSON.stringify(next)); } catch { /* private mode */ }
  wsLayoutSubs.forEach((f) => f());
  return next;
}
export function useWorkspaceLayout(place: string | null): [WorkspaceLayout, (patch: Partial<WorkspaceLayout>) => WorkspaceLayout] {
  const key = wsLayoutKey(place);
  const raw = useSyncExternalStore(
    (f) => { wsLayoutSubs.add(f); return () => { wsLayoutSubs.delete(f); }; },
    () => { try { return localStorage.getItem(key) || ''; } catch { return ''; } },
    () => '',
  );
  const layout = useMemo(() => {
    try { const x = raw ? JSON.parse(raw) : null; return x && typeof x === 'object' && !Array.isArray(x) ? x as WorkspaceLayout : {}; } catch { return {}; }
  }, [raw]);
  const update = useCallback((patch: Partial<WorkspaceLayout>) => writeWorkspaceLayout(place, patch), [place]);
  return [layout, update];
}
/** The creator's answer to the library's card on one computer (acp-bridge/library.mjs; bridge 2.21.0): install the
 *  plugin it downloaded, with the hash they were shown, or not. */
export function answerBundle(b: string, plugin: string, hash: string, install: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'l' + ++rid, key = b + '|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('That computer did not answer.')); }, 30_000);
    pending.set(key, { resolve, reject, timer: t });
    send({ b, type: install ? 'bundle_confirm' : 'bundle_decline', id, plugin, hash });
  });
}
/** A plugin's board template onto a folder's board. */
export const applyPluginBoard = (place: string, key: string) => pluginCall<{ contracts: number }>('board', { place, key });
/** Sets a folder's team up from a plugin's team template (by its key); says which of its agents are not here. */
export const applyPluginTemplate = (place: string, key: string) => templateCall<{ missing: MissingMember[] }>('apply', { place, key });

/** How long one agent may take to connect and start (a first download included) before the next one starts. */
const START_WAIT_MS = 4 * 60_000;
/**
 * Starts a template's agents that are not running in a folder, one at a time: each only once the one before has
 * connected and started (or failed). Runs of one agent started together can take the same run number (only one is let
 * in), and first downloads in one folder at once can trip over each other. It runs here, not in a panel, so closing
 * the panel (a click anywhere else) does not lose track of it; its progress is in the snapshot (`starts`).
 */
export async function startMembers(place: string, launcher: string, list: { agentId: string; label: string }[], words = { timeout: 'it did not connect in time' }): Promise<StartRun> {
  const run: StartRun = { place, current: null, i: 0, n: list.length, started: 0, failed: [], done: false, at: Date.now() };
  const set = (x: Partial<StartRun>) => { Object.assign(run, x); starts = new Map(starts).set(place, { ...run }); changed(); };
  for (const [i, m] of list.entries()) {
    set({ current: m.label, i: i + 1 });
    const want = canonicalAgent(m.agentId);
    const before = new Set(bridges.keys());
    let why: string | null = null;
    const off = onLaunchFail((f) => { if (f.b === launcher && canonicalAgent(f.agentId) === want) why = f.error; });
    try {
      await launchAgent(launcher, m.agentId);
      const end = Date.now() + START_WAIT_MS;
      for (;;) {
        const got = [...bridges.values()].find((x) => !before.has(x.info.id) && canonicalAgent(x.info.agentId) === want && placeOf(x) === place);
        if (got && ['ready', 'failed', 'error', 'exited'].includes(got.status)) { if (got.status !== 'ready') why = got.detail || got.status; break; }
        if (why || Date.now() > end) { why ||= words.timeout; break; }
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch (e: any) { why = String(e?.message || e); }
    off();
    if (why) set({ failed: [...run.failed, `${m.label}: ${why}`] }); else set({ started: run.started + 1 });
  }
  set({ current: null, done: true, at: Date.now() });
  return run;
}
/** An agent started from the console that stopped again right away (bridge 1.3.1 and later say so, with why). */
export type LaunchFail = { b: string; agentId: string; error: string };
const launchFails = new Set<(f: LaunchFail) => void>();
export function onLaunchFail(fn: (f: LaunchFail) => void): () => void { launchFails.add(fn); return () => { launchFails.delete(fn); }; }
/** Stops an agent that was started from the console. */
export const quitAgent = (b: string) => send({ b, type: 'quit' });
export const answer = (b: string, key: string, optionId: string | null) => send({ b, type: 'answer', key, optionId });
export const cancel = (b: string, sessionId: string) => send({ b, type: 'cancel', sessionId });
/** The creator is looking at this session of the lead: the members' reports wake the lead there. */
/** Asks the bridge again for a session's history (the pane found none for a session that has some). */
export function requestTranscript(id: string, sid: string) { const b = bridges.get(id); if (!b || !b.sessions.has(sid)) return; b.seqs.delete(sid); resync(b, sid); changed(); }
export const focusSession = (b: string, sessionId: string) => send({ b, type: 'focus_session', sessionId });
export const restart = (b: string, force = false) => send({ b, type: 'restart', ...(force ? { force: true } : {}) });
/** A change to a folder's team from the creator (src/acp-team.ts, configure): mode, lead, a member's name, role or folders, limits. */
export const teamOp = (place: string, op: string, args: Record<string, unknown> = {}) => send({ type: 'team', place, op, ...args });
/** A team operation that waits for hub confirmation (`team_op_reply` by request id) and rejects on disconnect or refusal. */
export function teamOpAck(place: string, op: string, args: Record<string, unknown> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench. Check connection and try again.')); return; }
    const id = 'to' + ++rid, key = '@team|' + id;
    const t = window.setTimeout(() => { if (settlePending(key)) reject(new Error('No reply from the workbench. Your text was kept; try again.')); }, 15_000);
    pending.set(key, { resolve, reject, timer: t });
    ws.send(JSON.stringify({ type: 'team', place, op, rid: id, ...args }));
  });
}
/** The creator's decision on the lead's proposal of members: the rows kept, or no team at all. Only a page can send it. */
export const recruitDecide = (place: string, id: string, picked: string[]) => teamOpAck(place, 'recruit_decide', { id, picked });
export const recruitDecline = (place: string, id: string) => teamOpAck(place, 'recruit_decide', { id, decline: true });
/** An agent of the proposal that did not start: try it again, or leave it. */
export const recruitRetry = (place: string, id: string, row: string) => teamOpAck(place, 'recruit_retry', { id, row });
export const recruitSkip = (place: string, id: string, row: string) => teamOpAck(place, 'recruit_skip', { id, row });
/** Stops the agents of the proposal that have not started yet (the one starting goes on). */
export const recruitStop = (place: string, id: string) => teamOpAck(place, 'recruit_stop', { id });
/** Which entry point the creator used, so the proposal that follows says where it came from. */
export const recruitIntent = (place: string, source: RecruitSource) => teamOp(place, 'recruit_intent', { source });
/** The creator answers a member's question in the lead's stead: resolves once accepted by the hub. */
export const replyClarification = (place: string, task: string, clarification: string, answer: string) => teamOpAck(place, 'reply_clarification', { task, clarification, answer });
/** Stops a whole consult (its id) or one member's part of it (a turn's id). */
export const cancelConsult = (place: string, id: string) => teamOp(place, 'cancel_consult', id.startsWith('cq') ? { turn: id } : { thread: id });
/** The creator takes a consult's outcome as decided: resolves once accepted by the hub. */
export const adoptConsult = (place: string, thread: string, conclusion: string) => teamOpAck(place, 'adopt_consult', { thread, conclusion });
/** The creator's verdict on a task waiting for review, in the lead's stead: resolves once accepted by the hub. */
export const reviewTask = (place: string, task: string, decision: 'approve' | 'request_changes', comment = '') => teamOpAck(place, 'review_task', { task, decision, comment });
/** The studio board from the page: a contract (value null removes it) or a risk (no id: a new one). */
export const setContract = (place: string, key: string, value: string | null) => teamOp(place, 'board_contract', { key, value });
export const setRisk = (place: string, risk: { id?: string; text?: string; owner?: string; status?: 'open' | 'mitigated' | 'closed' }) => teamOp(place, 'board_risk', risk);
export const reconnectNow = () => { if (!ws && users) { clearTimeout(timer); attempt = 0; open(); } };

// ----- turning a transcript into what the page shows ----------------------------------------------------------------
export type Item =
  | { kind: 'user'; key: string; blocks: any[]; task?: { id: string; title: string; from: string; attempt?: number }; consult?: { threadId: string; turnId: string; topic: string; from: string }; intervene?: boolean; reports?: { id: string; title: string; from: string; status: string; kind?: 'consult' | 'clarification'; task?: string }[]; patrol?: { id: string; title: string; from: string; status: string; quietMin?: number; pct?: number }[] }
  | { kind: 'agent'; key: string; text: string; blocks: any[] }
  | { kind: 'thought'; key: string; text: string }
  | { kind: 'tool'; key: string; call: ToolCall }
  | { kind: 'end'; key: string; stopReason: string; by?: 'you' | 'agent'; error?: string; code?: number | null; log?: string[] }
  | { kind: 'notice'; key: string; text: string };
export interface ToolCall { toolCallId: string; title: string; kind: string; status: string; content: any[]; locations: { path: string; line?: number }[]; rawInput?: unknown; rawOutput?: unknown; meta?: unknown }
export type Plan = { content: string; priority: string; status: string }[] | { markdown: string };

const textOf = (c: any) => (c && c.type === 'text' ? String(c.text ?? '') : '');

/** Folds a transcript (the agent's session/update stream plus the bridge's own records) into items. */
/** A plan step's state as agents spell it: "done" and "complete" are completed, "active" and "in-progress" in progress. */
export function stepStatus(x: unknown): string {
  const v = String(x ?? '').toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(completed?|done|finished|success(ful)?|checked|true)$/.test(v)) return 'completed';
  if (/^(in_?progress|active|running|doing|started|current)$/.test(v)) return 'in_progress';
  if (/^(cancell?ed|skipped|abandoned)$/.test(v)) return 'cancelled';
  return 'pending';
}
const planOf = (list: any[]): { content: string; priority: string; status: string; id?: string }[] => {
  const steps = list.filter((x) => x && typeof x === 'object').map((x) => ({ content: String(x.content ?? x.title ?? x.text ?? x.description ?? ''), priority: String(x.priority ?? 'medium'), status: stepStatus(x.status ?? (x.done || x.completed ? 'completed' : '')), ...(x.id != null ? { id: String(x.id) } : {}) }));
  return steps;
};

/** A message as the agent read it, without the team's framing (acp-bridge/team.mjs): the briefing, notes and a task's wrapper. */
const STRIP_FRAME_RE = /<(workbench_team|creator_note|member_report|team_news|consult_report|clarification_request|answer|recruit_report|plugin_guidance|plugin_check|plugin_report|plugin_context|handoff)\b[^>]*>[\s\S]*?<\/\1>\s*/gi;
export function unframe(text: string): string {
  if (!/<(workbench_team|creator_note|member_report|team_news|consult_report|clarification_request|answer|recruit_report|plugin_guidance|plugin_check|plugin_report|plugin_context|handoff|task|consult)\b/i.test(text)) return text;
  return text.replace(STRIP_FRAME_RE, '')
    .replace(/<(task|consult)\b[^>]*>\n?([\s\S]*?)\n?<\/\1>/gi, '$2').trim();
}

export function fold(entries: Entry[]): { items: Item[]; plan: Plan | null; files: Map<string, string>; planStale: boolean } {
  const items: Item[] = [], tools = new Map<string, number>(), files = new Map<string, string>();
  let plan: Plan | null = null, planAt = -1, endAt = -1;
  const plans = new Map<string, Plan>();
  entries.forEach((e, i) => {
    const last = items[items.length - 1];
    switch (e.sessionUpdate) {
      case 'user_message_chunk':
        // a message the bridge recorded (_final: one block each) or one the agent replays in chunks. A new message starts
        // where the one before ended: another messageId, or a record of the bridge after the agent's replay (or the other
        // way round), or another sender (B-15)
        if (last?.kind === 'user' && (last as any).mid === (e.messageId ?? null) && !!(last as any).rec === !!e._final && (last as any).by === (e._by ?? null)) {
          const lb = last.blocks[last.blocks.length - 1];
          if (!e._final && lb?.type === 'text' && e.content?.type === 'text') last.blocks[last.blocks.length - 1] = { ...lb, text: lb.text + e.content.text };
          else last.blocks.push(e.content);
        } else items.push({ kind: 'user', key: 'u' + i, blocks: [e.content], mid: e.messageId ?? null, rec: !!e._final, by: e._by ?? null, ...(e._task && typeof e._task === 'object' ? { task: e._task } : {}), ...(e._consult && typeof e._consult === 'object' ? { consult: e._consult } : {}), ...(e._intervene ? { intervene: true } : {}), ...(Array.isArray(e._reports) ? { reports: e._reports } : {}), ...(Array.isArray(e._patrol) ? { patrol: e._patrol } : {}) } as Item);
        break;
      case '_notice': items.push({ kind: 'notice', key: 'n' + i, text: String(e.text || '') }); break;
      case 'agent_message_chunk':
        if (last?.kind === 'agent' && (last as any).mid === (e.messageId ?? null)) { last.text += textOf(e.content); if (e.content?.type !== 'text') last.blocks.push(e.content); }
        else items.push({ kind: 'agent', key: 'a' + i, text: textOf(e.content), blocks: e.content?.type !== 'text' ? [e.content] : [], mid: e.messageId ?? null } as Item);
        break;
      case 'agent_thought_chunk':
        if (last?.kind === 'thought') last.text += textOf(e.content);
        else items.push({ kind: 'thought', key: 't' + i, text: textOf(e.content) });
        break;
      case 'tool_call':
      case 'tool_call_update': {
        // a call with no id is its own (two of them are never one call)
        const id = e.toolCallId != null && e.toolCallId !== '' ? String(e.toolCallId) : 'anon' + i;
        let at = tools.get(id);
        if (at === undefined) {
          at = items.length; tools.set(id, at);
          items.push({ kind: 'tool', key: 'c' + id + i, call: { toolCallId: id, title: '', kind: 'other', status: 'pending', content: [], locations: [] } });
        }
        const c = (items[at] as Extract<Item, { kind: 'tool' }>).call;
        if (e.title) c.title = e.title;
        if (e.kind) c.kind = e.kind;
        if (e.status) c.status = e.status;
        if (Array.isArray(e.content)) c.content = e.content;
        if (Array.isArray(e.locations)) c.locations = e.locations;
        if (e.rawInput != null) c.rawInput = e.rawInput;
        if (e.rawOutput != null) c.rawOutput = e.rawOutput;
        if (e._meta != null) c.meta = e._meta;
        for (const l of c.locations) if (l?.path) files.set(l.path, c.kind);
        for (const x of c.content) if (x?.type === 'diff' && x.path) files.set(x.path, 'edit');
        // a to-do tool (Cursor's todo_write, Claude's TodoWrite) is the agent's plan when it sends no plan updates;
        // with merge it changes only the steps it names
        const todos = c.rawInput && typeof c.rawInput === 'object' ? (c.rawInput as any).todos : null;
        if (Array.isArray(todos) && e.rawInput != null) {
          const next = planOf(todos);
          if ((c.rawInput as any).merge && Array.isArray(plan)) {
            const cur = (plan as any[]).map((x) => ({ ...x }));
            for (const n of next) { const at = n.id != null ? cur.findIndex((x) => x.id === n.id) : -1; if (at >= 0) cur[at] = { ...cur[at], ...(n.content ? { content: n.content } : {}), status: n.status }; else if (n.content) cur.push(n); }
            plan = cur;
          } else plan = next;
          planAt = i;
        }
        break;
      }
      case 'plan': plan = Array.isArray(e.entries) ? planOf(e.entries) : null; planAt = i; break;
      case 'plan_update': if (e.plan?.planId) { plans.set(e.plan.planId, e.plan.type === 'markdown' ? { markdown: String(e.plan.content || '') } : planOf(e.plan.entries || [])); plan = plans.get(e.plan.planId)!; planAt = i; } break;
      case 'plan_removed': plans.delete(e.planId); plan = [...plans.values()].pop() || null; break;
      case '_turn_end': if (e.stopReason === 'end_turn') endAt = i; items.push({ kind: 'end', key: 'e' + i, stopReason: e.stopReason, by: e.by === 'you' || e.by === 'agent' ? e.by : undefined, error: e.error, code: e.code ?? null, log: e.log || [] }); break;
      case 'current_mode_update': break;
      default: break;
    }
  });
  // a session the agent replays (session/load) gives back what the agent read, team framing included: show the creator's
  // or the lead's own words
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    // only what the agent replays: the bridge's own records are the creator's words as written (B-15)
    if (it.kind !== 'user' || (it as any).rec) continue;
    it.blocks = it.blocks.map((c) => (c?.type === 'text' ? { ...c, text: unframe(String(c.text ?? '')) } : c)).filter((c) => c?.type !== 'text' || c.text);
    if (!it.blocks.length) items.splice(i, 1);
  }
  // a finished turn that left steps open, with no plan update after it: the agent did not keep its plan current
  const last = plan as Plan | null;
  const planStale = Array.isArray(last) && endAt > planAt && last.some((p) => p.status === 'pending' || p.status === 'in_progress');
  return { items, plan, files, planStale };
}

/** The agent's name for people: what it reports, else the catalog's. */
// a custom agent keeps the name the creator gave it; a listed one shows what the agent calls itself
export const agentTitle = (b: BridgeState) => (b.info.agentId === 'custom' && b.info.agent) || b.init?.agentInfo?.title || b.info.agent || b.agent?.name || b.init?.agentInfo?.name || 'Agent';

/** What the creator typed into an agent's message box and has not sent: kept per agent and session for as long as the
 *  page is open, so switching to another agent or session and back finds it again. Sending clears it. */
export interface Draft { text: string; imgs: { mimeType: string; data: string; name: string }[]; docs?: { name: string; text: string; size: number; mimeType: string }[] }
const drafts = new Map<string, Draft>();
export const draftKey = (b: string, sessionId: string | null | undefined) => `${b}|${sessionId || ''}`;
export const getDraft = (key: string): Draft | undefined => drafts.get(key);
/** Whether anything typed and not sent is kept in this tab (it lives only here: a reload would lose it). */
export const hasDrafts = () => drafts.size > 0;
export function setDraft(key: string, d: Draft) { if (d.text || d.imgs.length || d.docs?.length) drafts.set(key, d); else drafts.delete(key); }
