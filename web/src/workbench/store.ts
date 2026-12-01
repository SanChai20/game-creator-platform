// The workbench's live connection: one WebSocket to the account's relay (src/acp.ts, AcpHub), through which every
// connected bridge (an agent on one of the creator's machines, acp-bridge/core.mjs) is reached. The bridge owns the
// agent's state; this keeps a copy for the page: each bridge's status, its sessions, their transcripts and the permission
// requests waiting for an answer.
import { useSyncExternalStore } from 'react';

export interface BridgeInfo { id: string; link?: string; at: number; agent?: string; agentId?: string; host?: string; cwd?: string; os?: string; version?: string; startedAt?: number; launch?: boolean; child?: boolean; starter?: boolean }
export interface SessionInfo {
  sessionId: string; title: string; cwd: string; createdAt: number; updatedAt: number; running: boolean; attached: boolean; stopReason: string | null; trimmed?: boolean;
  modes: { currentModeId: string; availableModes: { id: string; name: string; description?: string }[] } | null;
  configOptions: ConfigOption[] | null;
  models: { currentModelId: string; availableModels: { modelId: string; name: string; description?: string }[] } | null;
  commands: { name: string; description: string; input?: { hint?: string } | null }[];
  usage: { used: number; size: number; cost?: { amount: number; currency: string } | null } | null;
}
/** While an agent starts: its first download (npx), the last line it printed, and whether it looks stuck. */
export interface StartProgress { phase: 'starting' | 'downloading'; bytes: number; total: number | null; line: string; stalled: boolean }
export interface ConfigOption { id: string; name: string; description?: string; category?: string; type: string; currentValue: string | boolean; options?: ({ value: string; name: string; description?: string } | { group: string; name: string; options: { value: string; name: string; description?: string }[] })[] }
export interface Ask { key: string; sessionId: string; params: { toolCall?: Record<string, any>; options: { optionId: string; name: string; kind: string }[] } }
export interface Entry { sessionUpdate: string; [k: string]: any }
export interface AgentInit {
  protocolVersion: number; agentInfo?: { name: string; title?: string; version?: string };
  agentCapabilities?: { loadSession?: boolean; promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }; mcpCapabilities?: { http?: boolean; sse?: boolean }; sessionCapabilities?: Record<string, unknown> };
  authMethods?: { id: string; name: string; description?: string; type?: string }[];
}
export interface BridgeState {
  info: BridgeInfo; ready: boolean;   // ready: the bridge answered hello
  status: string; detail: string; since: number | null; progress: StartProgress | null; init: AgentInit | null; cwd: string; stderr: string[]; mcp: boolean;
  agent: { id: string; name: string; command: string } | null;
  sessions: Map<string, SessionInfo>; transcripts: Map<string, Entry[]>; asks: Map<string, Ask>;
  answered: Map<string, string | null>;
  /** Sessions whose history the bridge is still sending (after this page said hello): they show as loading. */
  restoring: Set<string>;
  /** This page said hello and waits for the full state (a bridge also sends its state unasked when it reconnects). */
  asked: boolean;
}
export type Conn = 'connecting' | 'open' | 'closed' | 'unavailable';

/** A folder's team, as the hub keeps it (src/acp-team.ts): who leads, the members, the board and the tasks. */
export interface TeamTask { id: string; to: string; by: string; title: string; text: string; status: 'queued' | 'running' | 'done' | 'blocked' | 'failed' | 'cancelled' | 'timeout'; attempt: number; revises: string | null; createdAt: number; startedAt: number | null; endedAt: number | null; deadline: number; result: { summary: string; files: string[]; outside: string[]; stopReason: string | null } | null; note: string }
export interface TeamMember { key: string; name: string; agent: string; agentId: string; role: string; preset: string; scope: string[]; caps: string[]; online: boolean; bridge: string | null; canTeam: boolean; ready?: boolean }
export interface Team {
  place: string; mode: 'lead'; active: boolean; lead: string | null; epoch: number; members: TeamMember[];
  board: { goal: string; decisions: { at: number; by: string; kind: string; text: string }[] };
  tasks: TeamTask[]; rounds: number; paused: string | null; limits: { maxRounds: number; maxRework: number; timeoutMin: number };
}

/** Entries of one session kept in the page, as many as the bridge keeps (acp-bridge/core.mjs MAX_ENTRIES). */
const MAX_SHOWN = 20000;

type Listener = () => void;
let ws: WebSocket | null = null, conn: Conn = 'closed', attempt = 0, users = 0, timer = 0, rid = 0, ver = 0, frame = 0;
const bridges = new Map<string, BridgeState>();
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>();
const listeners = new Set<Listener>();
let teams: Team[] = [];
export type TeamError = { place: string; error: string; at: number } | null;
let teamError: TeamError = null;
let snapshot: { ver: number; conn: Conn; bridges: Map<string, BridgeState>; teams: Team[]; teamError: TeamError } = { ver: 0, conn, bridges, teams, teamError };

function changed() {
  if (frame) return;
  // a fast stream sends hundreds of chunks a second: the page draws them once a frame
  frame = requestAnimationFrame(() => { frame = 0; ver++; snapshot = { ver, conn, bridges, teams, teamError }; listeners.forEach((f) => f()); });
}
const send = (m: unknown) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

function bridge(id: string): BridgeState {
  let b = bridges.get(id);
  if (!b) {
    b = { info: { id, at: Date.now() }, ready: false, status: 'connecting', detail: '', since: null, progress: null, init: null, cwd: '', stderr: [], mcp: false, agent: null, sessions: new Map(), transcripts: new Map(), asks: new Map(), answered: new Map(), restoring: new Set(), asked: false };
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
    if (!info.starter && (fresh || !b.ready)) { b.asked = true; send({ b: info.id, type: 'hello' }); }
  }
  for (const id of [...bridges.keys()]) if (!seen.has(id)) {
    bridges.delete(id);
    for (const [k, p] of pending) if (k.startsWith(id + '|')) { pending.delete(k); p.reject(new Error('The agent disconnected.')); }
  }
  changed();
}

function onMessage(m: any) {
  if (m.type === 'welcome' || m.type === 'bridges') return onList(m.bridges || []);
  if (m.type === 'pong') return;
  if (m.type === 'teams') { teams = Array.isArray(m.teams) ? m.teams : []; changed(); return; }
  if (m.type === 'team_error') { teamError = { place: String(m.place || ''), error: String(m.error || ''), at: Date.now() }; changed(); return; }
  const id = m.b as string;
  if (!id) return;
  if (m.type === 'launch_failed') { const f = { b: id, agentId: String(m.agentId || ''), error: String(m.error || 'It did not start.') }; launchFails.forEach((fn) => fn(f)); return; }
  if (m.type === 'rpc_result') {
    const p = pending.get(id + '|' + m.id);
    if (p) { pending.delete(id + '|' + m.id); m.error ? p.reject(Object.assign(new Error(m.error.message || 'Error'), { code: m.error.code, data: m.error.data, log: m.error.log || [], recorded: !!m.error.recorded })) : p.resolve(m.result); }
    return;
  }
  if (m.type === 'launch_result') {
    const p = pending.get(id + '|' + m.id);
    if (p) { pending.delete(id + '|' + m.id); m.ok ? p.resolve(undefined) : p.reject(new Error(m.error || 'Could not start it.')); }
    return;
  }
  if (!bridges.has(id)) return;
  const b = bridge(id);
  switch (m.type) {
    case 'state':
      b.ready = true; b.status = m.status; b.detail = m.detail || ''; b.since = m.since ?? null; b.progress = m.progress ?? null; b.init = m.init; b.cwd = m.cwd; b.stderr = m.stderr || []; b.mcp = !!m.mcp; b.agent = m.agent;
      b.sessions = new Map((m.sessions || []).map((s: SessionInfo) => [s.sessionId, s]));
      b.asks = new Map((m.asks || []).map((a: Ask) => [a.key, a]));
      for (const sid of [...b.transcripts.keys()]) if (!b.sessions.has(sid)) b.transcripts.delete(sid);
      if (b.asked) {
        // the answer to this page's hello: the bridge sends each session's history next; until it is all here, those
        // sessions are loading
        b.asked = false;
        b.restoring = new Set(b.sessions.keys());
      } else {
        // sent unasked (the bridge reconnected): no history follows, so this page asks for what it does not have
        b.restoring = new Set([...b.restoring].filter((sid) => b.sessions.has(sid)));
        for (const sid of b.sessions.keys()) if (!b.transcripts.has(sid) && !b.restoring.has(sid)) { b.restoring.add(sid); send({ b: id, type: 'transcript', sessionId: sid }); }
      }
      if (b.restoring.size) { const keep = b.restoring; setTimeout(() => { if (b.restoring === keep && keep.size) { keep.clear(); changed(); } }, 120_000); }
      break;
    case 'status':
      b.status = m.status; b.detail = m.detail || ''; b.since = m.since ?? b.since; b.progress = m.progress ?? null; if (m.init !== undefined) b.init = m.init; if (m.stderr) b.stderr = m.stderr;
      break;
    case 'progress': b.progress = m.progress ?? null; if (m.stderr) b.stderr = m.stderr; break;
    // a new Map each time, so the lists drawn from it (the side list's sessions) see the change
    case 'session': b.sessions = new Map(b.sessions).set(m.session.sessionId, m.session); break;
    case 'session_closed': b.sessions = new Map(b.sessions); b.sessions.delete(m.sessionId); b.transcripts.delete(m.sessionId); b.restoring.delete(m.sessionId); break;
    case 'transcript': {
      const cur = m.first || !b.transcripts.has(m.sessionId) ? [] : b.transcripts.get(m.sessionId)!;
      b.transcripts.set(m.sessionId, cur.concat(m.entries || []));
      if (m.done) b.restoring.delete(m.sessionId);
      break;
    }
    case 'update': {
      let list = b.transcripts.get(m.sessionId) || [];
      list.push(m.entry);
      // as the bridge keeps it: the newest entries (a new list, a thousand at a time, so what reads it sees the change)
      if (list.length > MAX_SHOWN + 1000) list = list.slice(-MAX_SHOWN);
      b.transcripts.set(m.sessionId, list);
      break;
    }
    case 'ask': b.asks.set(m.key, { key: m.key, sessionId: m.sessionId, params: m.params }); break;
    case 'answered': b.asks.delete(m.key); b.answered.set(m.key, m.optionId); break;
    default: return;
  }
  changed();
}

function open() {
  if (ws || !users) return;
  conn = 'connecting'; changed();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/api/acp/ws`);
  ws = sock;
  sock.onopen = () => { conn = 'open'; attempt = 0; changed(); };
  sock.onmessage = (e) => { try { onMessage(JSON.parse(String(e.data))); } catch { /* ignore */ } };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    ws = null;
    for (const [k, p] of pending) { pending.delete(k); p.reject(new Error('The connection to the workbench dropped.')); }
    for (const b of bridges.values()) b.ready = false;
    conn = 'closed';
    changed();
    if (!users) return;
    const wait = Math.min(20_000, 600 * 2 ** attempt++) + Math.random() * 400;
    timer = window.setTimeout(open, wait);
  };
}

let ping = 0, closer = 0;
function subscribe(f: Listener) {
  listeners.add(f); users++;
  clearTimeout(closer);
  if (!ws) { clearTimeout(timer); open(); }
  if (!ping) ping = window.setInterval(() => send({ type: 'ping' }), 25_000);
  return () => {
    listeners.delete(f); users--;
    if (users) return;
    // a page that re-renders or moves between console tabs comes straight back: close only when it stays away
    closer = window.setTimeout(() => {
      if (users) return;
      clearTimeout(timer); clearInterval(ping); ping = 0;
      const s = ws; ws = null; try { s?.close(); } catch { /* closed */ }
      bridges.clear(); teams = []; teamError = null; conn = 'closed';
    }, 3000);
  };
}
const getSnapshot = () => snapshot;
/** Pages use the connection while they are open; it closes a moment after the last one leaves. */
export function useWorkbench() { return useSyncExternalStore(subscribe, getSnapshot); }

export function rpc<T = any>(b: string, method: string, params: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'q' + ++rid;
    pending.set(b + '|' + id, { resolve, reject });
    send({ b, type: 'rpc', id, method, params });
  });
}
/** Starts another agent from the catalog in the same folder, on the computer that runs bridge `b`. */
export function launchAgent(b: string, agentId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error('Not connected to the workbench.')); return; }
    const id = 'l' + ++rid, key = b + '|' + id;
    pending.set(key, { resolve, reject });
    send({ b, type: 'launch', id, agentId });
    setTimeout(() => { if (pending.delete(key)) reject(new Error('That computer did not answer.')); }, 90_000);
  });
}
/** An agent started from the console that stopped again right away (bridge 1.3.1 and later say so, with why). */
export type LaunchFail = { b: string; agentId: string; error: string };
const launchFails = new Set<(f: LaunchFail) => void>();
export function onLaunchFail(fn: (f: LaunchFail) => void): () => void { launchFails.add(fn); return () => { launchFails.delete(fn); }; }
/** Stops an agent that was started from the console. */
export const quitAgent = (b: string) => send({ b, type: 'quit' });
export const answer = (b: string, key: string, optionId: string | null) => send({ b, type: 'answer', key, optionId });
export const cancel = (b: string, sessionId: string) => send({ b, type: 'cancel', sessionId });
export const restart = (b: string, force = false) => send({ b, type: 'restart', ...(force ? { force: true } : {}) });
/** A change to a folder's team from the creator (src/acp-team.ts, configure): mode, lead, a member's name, role or folders, limits. */
export const teamOp = (place: string, op: string, args: Record<string, unknown> = {}) => send({ type: 'team', place, op, ...args });
export const reconnectNow = () => { if (!ws && users) { clearTimeout(timer); attempt = 0; open(); } };

// ----- turning a transcript into what the page shows ----------------------------------------------------------------
export type Item =
  | { kind: 'user'; key: string; blocks: any[]; task?: { id: string; title: string; from: string; attempt?: number }; intervene?: boolean; reports?: { id: string; title: string; from: string; status: string }[] }
  | { kind: 'agent'; key: string; text: string; blocks: any[] }
  | { kind: 'thought'; key: string; text: string }
  | { kind: 'tool'; key: string; call: ToolCall }
  | { kind: 'end'; key: string; stopReason: string; by?: 'you' | 'agent'; error?: string; code?: number | null; log?: string[] }
  | { kind: 'notice'; key: string; text: string };
export interface ToolCall { toolCallId: string; title: string; kind: string; status: string; content: any[]; locations: { path: string; line?: number }[]; rawInput?: unknown; rawOutput?: unknown }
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
export function unframe(text: string): string {
  if (!/<(workbench_team|creator_note|task)\b/.test(text)) return text;
  return text.replace(/<workbench_team>[\s\S]*?<\/workbench_team>\s*/g, '').replace(/<creator_note>[\s\S]*?<\/creator_note>\s*/g, '')
    .replace(/<task\b[^>]*>\n?([\s\S]*?)\n?<\/task>/g, '$1').trim();
}

export function fold(entries: Entry[]): { items: Item[]; plan: Plan | null; files: Map<string, string>; planStale: boolean } {
  const items: Item[] = [], tools = new Map<string, number>(), files = new Map<string, string>();
  let plan: Plan | null = null, planAt = -1, endAt = -1;
  const plans = new Map<string, Plan>();
  entries.forEach((e, i) => {
    const last = items[items.length - 1];
    switch (e.sessionUpdate) {
      case 'user_message_chunk':
        // a message the bridge recorded (_final: one block each) or one the agent replays in chunks
        if (last?.kind === 'user') {
          const lb = last.blocks[last.blocks.length - 1];
          if (!e._final && lb?.type === 'text' && e.content?.type === 'text') last.blocks[last.blocks.length - 1] = { ...lb, text: lb.text + e.content.text };
          else last.blocks.push(e.content);
        } else items.push({ kind: 'user', key: 'u' + i, blocks: [e.content], ...(e._task && typeof e._task === 'object' ? { task: e._task } : {}), ...(e._intervene ? { intervene: true } : {}), ...(Array.isArray(e._reports) ? { reports: e._reports } : {}) });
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
        const id = String(e.toolCallId || '');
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
    if (it.kind !== 'user') continue;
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
