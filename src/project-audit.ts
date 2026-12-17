// The project activity log (design doc §10; docs/collaboration.md "Activity log"): every change to a project by its
// owner or a member, from the console (one middleware over the project routes) or an agent connection (the MCP server,
// after a tool call that changes something), with who, through what, and a before/after summary of the project's
// fields. Kept with the project; no route deletes entries. Read by the owner and admins on the Team page.
import type { Env } from './env';
import { accessFor } from './collab';
import { changes as mcpChanges } from './mcp/untrusted';

/** The project fields a change is summarised by: what they were before and after the request. */
const FIELDS = ['status', 'title', 'tagline', 'price_cents', 'sale_price_cents', 'sale_ends_at', 'trial_minutes', 'skill_price_cents', 'open_implementation',
  'key_color', 'cover_key', 'coming_soon_at', 'board_off', 'clips_off', 'levels_off', 'live_version'] as const;
type Snap = Record<string, unknown>;

export interface AuditEntry {
  pid: string; userId: string | null; name: string; via: string; action: string;
  object?: string | null; before?: Snap | null; after?: Snap | null; sensitive?: boolean;
}

export async function audit(env: Env, e: AuditEntry, at = Date.now()): Promise<void> {
  const j = (v: unknown) => (v && Object.keys(v as object).length ? JSON.stringify(v).slice(0, 2000) : null);
  await env.DB.prepare('INSERT INTO project_audit (project_id, at, user_id, user_name, via, action, object, before, after, sensitive) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(e.pid, at, e.userId, (e.name || '').slice(0, 80), e.via.slice(0, 80), e.action.slice(0, 80), e.object ? String(e.object).slice(0, 120) : null, j(e.before), j(e.after), e.sensitive ? 1 : 0).run();
}

/** A request's own fields, shortened: long text cut, pictures and secrets left out. */
export function summarise(body: unknown): Snap | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Snap = {};
  for (const [k, v] of Object.entries(body as Snap).slice(0, 20)) {
    if (/pass|secret|token|code|confirm|ack|image|picture|shot|data/i.test(k)) continue;
    if (typeof v === 'string') out[k] = v.length > 120 ? v.slice(0, 119) + '…' : v;
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = `[${v.length}]`;
    else if (typeof v === 'object') out[k] = summarise(v);
  }
  return Object.keys(out).length ? out : null;
}

async function snap(env: Env, pid: string): Promise<{ id: string; owner_id: string; fields: Snap } | null> {
  const r = await env.DB.prepare(`SELECT id, owner_id, ${FIELDS.join(', ')} FROM projects WHERE id = ?1 OR slug = ?1 ORDER BY id = ?1 DESC LIMIT 1`).bind(pid).first<Snap>();
  if (!r) return null;
  const fields: Snap = {};
  for (const f of FIELDS) fields[f] = r[f] ?? null;
  return { id: String(r.id), owner_id: String(r.owner_id), fields };
}
/** The fields that changed, as they were and as they are. */
export function diff(a: Snap, b: Snap): { before: Snap; after: Snap } {
  const before: Snap = {}, after: Snap = {};
  for (const k of Object.keys(b)) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) { before[k] = a[k]; after[k] = b[k]; }
  return { before, after };
}

// ---- the console: which requests are logged and the project each is about -----------------------------------------
type Target = { pid?: string; caseId?: string; inviteId?: string; changeId?: string; slug?: string; action: string; object?: string | null };
/** The project a console request changes, and how it is named in the log; null for requests that are not logged. */
export function auditTarget(method: string, path: string): Target | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  let m: RegExpMatchArray | null;
  const name = (rest: string) => `${method} ${rest.replace(/\/[A-Za-z0-9_-]{8,}(?=\/|$)/g, '/:id') || 'project'}`;
  if ((m = path.match(/^\/api(?:\/v1)?\/console\/projects\/([^/]+)(?:\/(.*))?$/))) {
    const rest = m[2] || '';
    // playing the preview, test bots, the feedback queue and upload addresses are not changes to the project
    // (and looking up the payout account form: a lookup, not a change)
    if (/^(preview|bots|feedback|upload-url|export|payout\/requirements)(\/|$)/.test(rest)) return null;
    return { pid: decodeURIComponent(m[1]), action: name(rest), object: rest.match(/\/([A-Za-z0-9_-]{8,})(?:\/|$)/)?.[1] || null };
  }
  if ((m = path.match(/^\/api(?:\/v1)?\/collab\/projects\/([^/]+)\/(.+)$/))) return { pid: decodeURIComponent(m[1]), action: name(m[2]), object: m[2].split('/')[1] || null };
  if ((m = path.match(/^\/api(?:\/v1)?\/collab\/invites\/([^/]+)\/(accept|decline)$/))) return { inviteId: m[1], action: `invite ${m[2]}`, object: m[1] };
  if ((m = path.match(/^\/api(?:\/v1)?\/console\/purchase-help\/([^/]+)\/(reply|refund|refund-request)$/))) return { caseId: m[1], action: `buyer conversation ${m[2]}`, object: m[1] };
  if ((m = path.match(/^\/api(?:\/v1)?\/console\/payout-changes\/([^/]+)\/(confirm|reject)$/))) return { changeId: m[1], action: `payout change ${m[2]}`, object: m[1] };
  if ((m = path.match(/^\/api(?:\/v1)?\/games\/([^/]+)\/(board|clips|levels)$/))) return { slug: decodeURIComponent(m[1]), action: `${method} ${m[2]}` };
  if ((m = path.match(/^\/api(?:\/v1)?\/games\/([^/]+)\/board\/posts\/([^/]+)(?:\/(moderate|hide))?$/)) && method !== 'POST') return { slug: decodeURIComponent(m[1]), action: `${method} board post`, object: m[2] };
  if ((m = path.match(/^\/api(?:\/v1)?\/games\/([^/]+)\/reviews\/([^/]+)\/reply$/))) return { slug: decodeURIComponent(m[1]), action: `${method} review reply`, object: m[2] };
  return null;
}

/** Hono middleware: logs a console change made by the project's owner or a member (players' own posts are not logged). */
export async function auditRequest(c: any, next: () => Promise<void>) {
  const tgt = auditTarget(c.req.method, new URL(c.req.url).pathname), u = c.get('user');
  if (!tgt || !u) return next();
  const env: Env = c.env;
  let pid = tgt.pid || null;
  try {
    if (tgt.caseId) pid = (await env.DB.prepare('SELECT project_id FROM purchase_cases WHERE id = ?').bind(tgt.caseId).first<{ project_id: string }>())?.project_id || null;
    else if (tgt.changeId) pid = (await env.DB.prepare('SELECT project_id FROM payout_changes WHERE id = ?').bind(tgt.changeId).first<{ project_id: string }>())?.project_id || null;
    else if (tgt.inviteId) pid = (await env.DB.prepare('SELECT project_id FROM project_invites WHERE id = ?').bind(tgt.inviteId).first<{ project_id: string }>())?.project_id || null;
    else if (tgt.slug) pid = tgt.slug;
  } catch { pid = null; }
  const before = pid ? await snap(env, pid).catch(() => null) : null;
  if (!before) return next();
  const type = c.req.header('content-type') || '', len = Number(c.req.header('content-length') || 0);
  // a payout request's body is never kept: an account's details go only to the payout partner
  const body = type.includes('json') && len < 50_000 && !/payout/.test(tgt.action) ? await c.req.raw.clone().json().catch(() => null) : null;
  await next();
  if (c.res.status >= 400) return;
  try {
    // only the team's changes: the owner or someone with access (an invitee answering counts once they are in)
    const access = await accessFor(env, u, { id: before.id, owner_id: before.owner_id });
    if (!access && !tgt.inviteId) return;
    const after = await snap(env, before.id), d = after ? diff(before.fields, after.fields) : { before: {}, after: {} };
    await audit(env, { pid: before.id, userId: u.id, name: u.name || '', via: 'console', action: tgt.action, object: tgt.object,
      before: d.before, after: { ...d.after, ...(summarise(body) ? { request: summarise(body) } : {}) },
      // refunds and payout or tax changes are money details: shown only to people with finance read
      sensitive: /refund|payout/.test(tgt.action) });
  } catch (e) { console.error('audit failed', e); }
}

// ---- agent connections ----------------------------------------------------------------------------------------------
/** Tools that change something even without an `action`, beyond the sensitive ones (src/mcp/untrusted.ts changes). */
const MCP_WRITES = new Set(['deploy_preview', 'checkout_version', 'branches', 'change_requests', 'buyer_messages', 'build_skill', 'game_room', 'game_metadata']);
const READS = new Set(['summary', 'list', 'get', 'leaderboard', 'reviews', 'threads', 'thread', 'invitations', 'results', 'status', 'diff', 'show']);
export function mcpLogged(tool: string, args: Record<string, unknown>): boolean {
  if (args.dry_run === true) return false;
  if (mcpChanges(tool, args)) return true;
  if (!MCP_WRITES.has(tool)) return false;
  if (tool === 'game_metadata') return Object.keys(args).some((k) => k !== 'project' && k !== 'version' && k !== 'branch');
  return args.action === undefined ? tool === 'deploy_preview' || tool === 'checkout_version' : !READS.has(String(args.action));
}
/** After a tool call that changed something: one entry per project it touched, naming the connection. */
export async function auditTool(env: Env, user: { id: string; name?: string }, client: string, tool: string, args: Record<string, unknown>, projects: string[]) {
  if (!projects.length || !mcpLogged(tool, args)) return;
  const action = `${tool}${typeof args.action === 'string' ? '.' + args.action : ''}`;
  const { project: _p, ...rest } = args;
  for (const pid of projects.slice(0, 5)) {
    await audit(env, { pid, userId: user.id, name: user.name || '', via: `agent:${client}`, action, after: summarise(rest) ? { request: summarise(rest) } : null }).catch((e) => console.error('audit failed', e));
  }
}

// ---- reading ---------------------------------------------------------------------------------------------------------
export async function auditList(env: Env, pid: string, opts: { limit: number; offset: number; details: boolean }) {
  const [rows, tot] = await Promise.all([
    env.DB.prepare('SELECT id, at, user_id, user_name, via, action, object, before, after, sensitive FROM project_audit WHERE project_id = ? ORDER BY at DESC, id DESC LIMIT ? OFFSET ?').bind(pid, opts.limit, opts.offset).all<any>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM project_audit WHERE project_id = ?').bind(pid).first<{ n: number }>(),
  ]);
  const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return {
    total: tot?.n || 0,
    entries: rows.results.map((r) => {
      const hide = r.sensitive && !opts.details;
      return { id: r.id, at: r.at, user: r.user_name || null, user_id: r.user_id, via: r.via, action: r.action, object: r.object,
        before: hide ? null : parse(r.before), after: hide ? null : parse(r.after), sensitive: !!r.sensitive };
    }),
  };
}
